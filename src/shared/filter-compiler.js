/*
 * Muffle — filter compiler
 *
 * Turns Adblock Plus / EasyList style filter text into two things:
 *
 *   1. declarativeNetRequest (DNR) rules. The browser applies these itself and
 *      cancels matching requests before they leave the machine.
 *   2. Cosmetic data: CSS selectors for ad slots that should be hidden.
 *
 * The same file runs in the extension (background, popup, options) and in
 * Node (build script and tests), so it has no dependencies.
 *
 * Filter syntax: https://help.adblockplus.org/hc/en-us/articles/360062733293
 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MuffleCompiler = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  // When several rules match one request, the highest priority wins.
  // Sources add an offset (e.g. "My filters" sit above subscribed lists).
  const PRIORITY = { block: 1, redirect: 2, allow: 3, important: 4 };

  // ABP option name -> DNR resource type
  const RESOURCE_TYPES = {
    script: 'script',
    image: 'image',
    stylesheet: 'stylesheet',
    css: 'stylesheet',
    object: 'object',
    'object-subrequest': 'object',
    xmlhttprequest: 'xmlhttprequest',
    xhr: 'xmlhttprequest',
    subdocument: 'sub_frame',
    frame: 'sub_frame',
    ping: 'ping',
    beacon: 'ping',
    media: 'media',
    font: 'font',
    websocket: 'websocket',
    other: 'other',
  };

  // Cosmetic syntax that plain CSS can't express (procedural filters, scriptlets…)
  const PROCEDURAL_RE =
    /:-?abp-|:has-text\(|:contains\(|:xpath\(|:matches-(?:css|path|attr|prop|media)|:upward\(|:remove(?:-attr|-class)?\(|:style\(|:min-text-length\(|:watch-attr\(|:others\(|:if(?:-not)?\(|:nth-ancestor\(|\[-ext-|:properties\(/i;

  const DOMAIN_RE = /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?)*$/;
  const HOSTS_LINE_RE = /^(?:0\.0\.0\.0|127\.0\.0\.1|::1?)\s+(.+)$/;
  const HOSTS_IGNORE = new Set([
    'localhost', 'localhost.localdomain', 'local', 'broadcasthost', '0.0.0.0',
    'ip6-localhost', 'ip6-loopback', 'ip6-localnet', 'ip6-mcastprefix',
    'ip6-allnodes', 'ip6-allrouters', 'ip6-allhosts',
  ]);
  const OPTION_TOKEN_RE = /^~?[a-z0-9_-]+(?:=.*)?$/i;
  const MAX_SKIPPED_SAMPLES = 100;

  // "$redirect=name" -> harmless stand-in shipped with the extension (src/surrogates).
  // Names follow uBlock Origin's, so lists written for it work here too.
  const REDIRECT_RESOURCES = {
    'google-analytics_analytics.js': '/src/surrogates/ga.js',
    'google-analytics.com/analytics.js': '/src/surrogates/ga.js',
    'googletagmanager_gtm.js': '/src/surrogates/gtm.js',
    'googletagmanager.com/gtm.js': '/src/surrogates/gtm.js',
    noopjs: '/src/surrogates/noop.js',
    'noop.js': '/src/surrogates/noop.js',
    noopframe: '/src/surrogates/noop.html',
    'noop.html': '/src/surrogates/noop.html',
    nooptext: '/src/surrogates/noop.txt',
    'noop.txt': '/src/surrogates/noop.txt',
    '1x1.gif': '/src/surrogates/1x1.gif',
    '1x1-transparent.gif': '/src/surrogates/1x1.gif',
  };

  /** Lower-case ASCII (punycode) domain, or null if it can't be used in a rule. */
  function normalizeDomain(input) {
    let domain = String(input).trim().toLowerCase();
    if (domain.endsWith('.')) domain = domain.slice(0, -1);
    if (!domain || domain.includes('*') || domain === '__proto__') return null;
    if (!DOMAIN_RE.test(domain)) {
      if (/[\s/:?#@\\]/.test(domain)) return null;
      try {
        domain = new URL('http://' + domain + '/').hostname; // bücher.de -> xn--bcher-kva.de
      } catch (_) {
        return null;
      }
      if (!DOMAIN_RE.test(domain)) return null;
    }
    return domain;
  }

  /** "example.*" -> "example.*" (any top-level domain), or null. */
  function normalizeEntity(input) {
    const m = /^(.+)\.\*$/.exec(String(input).trim().toLowerCase());
    const base = m && normalizeDomain(m[1]);
    return base ? base + '.*' : null;
  }

  /**
   * "a.com|~b.a.com" -> { include: ['a.com'], exclude: ['b.a.com'] }, or null if unusable.
   * Network rules can't express "example.*" (any top-level domain), so those entries are
   * dropped there; cosmetic filters keep them (mode 'cosmetic'). An entry that can't be
   * used in an exclusion makes the whole filter unusable, since dropping it would widen
   * the filter; an unusable inclusion is only dropped, which narrows it.
   */
  function parseDomainList(value, separator, mode) {
    const include = [];
    const exclude = [];
    let dropped = 0;
    for (const raw of value.split(separator)) {
      let item = raw.trim();
      if (!item) continue;
      const negated = item[0] === '~';
      if (negated) item = item.slice(1);
      const domain = normalizeDomain(item) || (mode === 'cosmetic' ? normalizeEntity(item) : null);
      if (domain) (negated ? exclude : include).push(domain);
      else if (negated) return null;
      else dropped++;
    }
    if (dropped && !include.length) return null;
    return { include, exclude };
  }

  /**
   * Why a selector can't be used, or null. One broken selector would otherwise take
   * the CSS around it down with it: an unclosed "[" or "(" swallows the rules that
   * follow, and braces or comments could change what gets injected.
   */
  function selectorProblem(selector) {
    if (!selector) return 'invalid selector';
    if (/\{[^}]*\}\s*$/.test(selector)) return 'CSS style rules are not supported';
    if (/[{}]|\/\*|\*\/|[\u0000-\u001f\u007f]/.test(selector)) return 'invalid selector';
    const stack = [];
    let quote = null;
    for (let i = 0; i < selector.length; i++) {
      const ch = selector[i];
      if (ch === '\\') {
        i++;
        continue;
      }
      if (quote) {
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '[') stack.push(']');
      else if (ch === '(') {
        const isHas = selector.slice(Math.max(0, i - 4), i).toLowerCase() === ':has';
        if (isHas && stack.includes('has')) return 'browsers don’t allow :has() inside :has()';
        stack.push(isHas ? 'has' : ')');
      } else if (ch === ']' || ch === ')') {
        const open = stack.pop();
        if (open !== ch && !(open === 'has' && ch === ')')) return 'invalid selector';
      }
    }
    if (quote || stack.length || selector.endsWith('\\')) return 'invalid selector';
    return null;
  }

  /** "a.b.example.com" -> ["a.b.example.com", "b.example.com", "example.com", "com"] */
  function domainSuffixes(hostname) {
    const out = [];
    let host = String(hostname || '').toLowerCase();
    while (host) {
      out.push(host);
      const dot = host.indexOf('.');
      if (dot === -1) break;
      host = host.slice(dot + 1);
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Network filters
  // ---------------------------------------------------------------------------

  /** Split "pattern$options" at the last "$" when what follows looks like options. */
  function splitOptions(text) {
    const i = text.lastIndexOf('$');
    if (i === -1) return [text, ''];
    const tail = text.slice(i + 1);
    if (tail && tail.split(',').every((t) => OPTION_TOKEN_RE.test(t.trim()))) {
      return [text.slice(0, i), tail];
    }
    return [text, ''];
  }

  function parseOptions(optionText) {
    const opts = {
      types: [],
      excludedTypes: [],
      domainType: null,
      include: [],
      exclude: [],
      important: false,
      matchCase: false,
      document: false,
      elemhide: false,
      generichide: false,
      redirect: null,
    };
    if (!optionText) return opts;

    for (let token of optionText.split(',')) {
      token = token.trim();
      if (!token) continue;
      let negated = false;
      if (token[0] === '~') {
        negated = true;
        token = token.slice(1);
      }
      const eq = token.indexOf('=');
      const name = (eq === -1 ? token : token.slice(0, eq)).toLowerCase();
      const value = eq === -1 ? '' : token.slice(eq + 1);

      const type = RESOURCE_TYPES[name];
      if (type) {
        const list = negated ? opts.excludedTypes : opts.types;
        if (!list.includes(type)) list.push(type);
        continue;
      }

      switch (name) {
        case 'third-party':
        case '3p':
          opts.domainType = negated ? 'firstParty' : 'thirdParty';
          break;
        case 'first-party':
        case '1p':
          opts.domainType = negated ? 'thirdParty' : 'firstParty';
          break;
        case 'domain':
        case 'from': {
          if (negated) return { error: 'unsupported option "~domain"' };
          const list = parseDomainList(value, '|', 'network');
          if (!list) return { error: 'unsupported domain in "domain=" option' };
          opts.include = list.include;
          opts.exclude = list.exclude;
          break;
        }
        case 'important':
          opts.important = !negated;
          break;
        case 'match-case':
          opts.matchCase = !negated;
          break;
        case 'document':
        case 'doc':
          if (negated) return { error: 'unsupported option "~document"' };
          opts.document = true;
          break;
        case 'elemhide':
        case 'ehide':
          opts.elemhide = true;
          break;
        case 'generichide':
        case 'ghide':
          opts.generichide = true;
          break;
        case 'redirect':
          if (negated || !value) return { error: 'unsupported "redirect" option' };
          opts.redirect = value;
          break;
        case 'all':
          break; // uBO "every type": sub-resources are already the default
        default:
          return { error: `unsupported option "${name}"` };
      }
    }
    if (opts.types.length) opts.excludedTypes = [];
    return opts;
  }

  /** Patterns like "||", "^", "|https://" match nearly everything; browsers accept them, so refuse here. */
  function isTrivialPattern(pattern) {
    const core = pattern.replace(/[|*^]/g, '');
    return core.length < 2 || /^(?:https?|wss?)?:?\/*$/i.test(core);
  }

  /** "||example.com^" -> "example.com" (only for plain domain patterns). */
  function hostOfPattern(pattern) {
    const m = /^\|\|([a-z0-9._-]+)\^?\|?$/i.exec(pattern);
    return m ? normalizeDomain(m[1]) : null;
  }

  function compileNetworkFilter(line, ctx) {
    let text = line;
    const isException = text.startsWith('@@');
    if (isException) text = text.slice(2);

    const [rawPattern, optionText] = splitOptions(text);
    const opts = parseOptions(optionText);
    if (opts.error) return { skip: opts.error };

    let pattern = rawPattern;
    if (pattern.length > 1 && pattern.startsWith('/') && pattern.endsWith('/')) {
      return { skip: 'regular-expression filters are not supported' };
    }
    if (/[^\x21-\x7e]/.test(pattern)) return { skip: 'non-ASCII characters in pattern' };

    const result = {};

    // Exceptions that switch cosmetic filtering off for a site,
    // e.g. "@@||example.com^$elemhide" or "@@||example.com^$document".
    if (opts.elemhide || opts.generichide || (isException && opts.document)) {
      if (!isException) return { skip: '$elemhide and $generichide only work on @@ exceptions' };
      const host = hostOfPattern(pattern);
      const domains = opts.include.length ? opts.include : host ? [host] : [];
      if (domains.length) {
        result.cosmeticException = {
          kind: opts.elemhide || opts.document ? 'noCosmetic' : 'noGeneric',
          domains,
        };
      } else if (!opts.document) {
        return { skip: 'unsupported pattern for $elemhide/$generichide' };
      }
      if (!opts.document) return result;
    }

    if (pattern === '*') pattern = '';
    if (pattern.startsWith('||*')) pattern = pattern.slice(2); // DNR rejects "||*"
    const inner = pattern.replace(/^\|\|?/, '').replace(/\|$/, '');
    if (inner.includes('|')) return { skip: 'unsupported "|" inside pattern' };

    const condition = {};
    const plainHost = /^\|\|[a-z0-9._-]+\^$/i.test(pattern) ? hostOfPattern(pattern) : null;
    if (plainHost) {
      condition.requestDomains = [plainHost]; // matches the domain and its subdomains, like "||"
    } else if (pattern) {
      condition.urlFilter = pattern; // DNR urlFilter understands ||, |, ^ and * like ABP
      if (opts.matchCase) condition.isUrlFilterCaseSensitive = true;
    }
    if (opts.domainType) condition.domainType = opts.domainType;
    if (opts.include.length) condition.initiatorDomains = opts.include;
    if (opts.exclude.length) condition.excludedInitiatorDomains = opts.exclude;

    let action;
    let priority;
    if (isException && opts.document) {
      // "@@...$document": switch everything off on matching pages
      action = { type: 'allowAllRequests' };
      condition.resourceTypes = ['main_frame', 'sub_frame'];
      priority = PRIORITY.allow;
    } else {
      if (opts.document) return { skip: 'blocking whole pages ($document) is not supported' };
      if (opts.types.length) condition.resourceTypes = opts.types;
      // With excludedResourceTypes, DNR would otherwise also match top-level pages.
      else if (opts.excludedTypes.length) condition.excludedResourceTypes = ['main_frame', ...opts.excludedTypes];

      if (isException) {
        action = { type: 'allow' };
        priority = PRIORITY.allow;
      } else if (opts.redirect && ctx.redirects[opts.redirect.replace(/:\d+$/, '')]) {
        action = { type: 'redirect', redirect: { extensionPath: ctx.redirects[opts.redirect.replace(/:\d+$/, '')] } };
        priority = PRIORITY.redirect;
      } else {
        action = { type: 'block' };
        priority = opts.important ? PRIORITY.important : PRIORITY.block;
      }
    }

    const broad = condition.urlFilter ? isTrivialPattern(condition.urlFilter) : !condition.requestDomains;
    if (broad && !condition.initiatorDomains) {
      return { skip: 'filter is too broad (it would match almost every request)' };
    }
    result.rule = { priority: priority + ctx.priorityBase, action, condition };
    return result;
  }

  // ---------------------------------------------------------------------------
  // Cosmetic filters
  // ---------------------------------------------------------------------------

  /** "example.com##.ad" -> { domains: 'example.com', separator: '##', body: '.ad' } */
  function splitCosmetic(line) {
    const hash = line.indexOf('#');
    if (hash === -1) return null;
    const m = /^#@?[?$%]?#/.exec(line.slice(hash));
    if (!m) return null;
    const domains = line.slice(0, hash);
    if (domains && !/^[^\s/|^$#]+$/.test(domains)) return null; // a URL containing "#", not a domain list
    return { domains, separator: m[0], body: line.slice(hash + m[0].length).trim() };
  }

  function createCosmeticBuilder() {
    const hide = new Set();
    const keep = new Set();
    const hideOn = new Map();
    const keepOn = new Map();
    const noCosmetic = new Set();
    const noGeneric = new Set();
    const addTo = (map, domain, selector) => {
      let set = map.get(domain);
      if (!set) map.set(domain, (set = new Set()));
      set.add(selector);
    };
    const mapToObject = (map) => {
      const out = {};
      for (const [domain, set] of map) out[domain] = [...set];
      return out;
    };
    return {
      hide, keep, hideOn, keepOn, noCosmetic, noGeneric, addTo,
      toJSON() {
        return {
          hide: [...hide],
          keep: [...keep],
          hideOn: mapToObject(hideOn),
          keepOn: mapToObject(keepOn),
          noCosmetic: [...noCosmetic],
          noGeneric: [...noGeneric],
        };
      },
    };
  }

  function compileCosmetic({ domains, separator, body }, cos) {
    const isException = separator.includes('@');
    if (separator.includes('$') || separator.includes('%')) return { skip: 'CSS/script injection rules are not supported' };
    if (body.startsWith('+js(')) return { skip: 'scriptlets are not supported' };
    if (body.startsWith('^')) return { skip: 'HTML filtering is not supported' };

    const selector = body.replace(/:-abp-has\(/g, ':has(');
    if (PROCEDURAL_RE.test(selector)) return { skip: 'procedural cosmetic filters are not supported' };
    const problem = selectorProblem(selector);
    if (problem) return { skip: problem };

    let list = { include: [], exclude: [] };
    if (domains) {
      list = parseDomainList(domains, ',', 'cosmetic');
      if (!list) return { skip: 'unsupported domain in cosmetic filter' };
    }

    if (isException) {
      if (!list.include.length) {
        if (list.exclude.length) return { skip: 'unsupported cosmetic exception' };
        cos.keep.add(selector);
      } else {
        for (const d of list.include) cos.addTo(cos.keepOn, d, selector);
      }
    } else {
      if (list.include.length) {
        for (const d of list.include) cos.addTo(cos.hideOn, d, selector);
      } else {
        cos.hide.add(selector);
      }
      for (const d of list.exclude) cos.addTo(cos.keepOn, d, selector);
    }
    return { cosmetic: true };
  }

  // ---------------------------------------------------------------------------
  // Whole lists
  // ---------------------------------------------------------------------------

  function parseHeader(line, meta) {
    const m = /^!\s*([A-Za-z][\w ]*?)\s*:\s*(.+)$/.exec(line);
    if (!m) return;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === 'title') meta.title = value;
    else if (key === 'homepage') meta.homepage = value;
    else if (key === 'expires') {
      const e = /(\d+)\s*(day|hour)/i.exec(value);
      if (e) meta.expiresHours = Number(e[1]) * (e[2].toLowerCase() === 'day' ? 24 : 1);
    }
  }

  // ---------------------------------------------------------------------------
  // Preprocessor: "!#if env_firefox" … "!#else" … "!#endif"
  // ---------------------------------------------------------------------------
  // uBlock Origin and AdGuard lists wrap filters meant for one platform in these
  // blocks. Muffle is neither, so only the browser tokens are true; blocks for
  // uBO, AdGuard, Safari, mobile etc. are left out (they mostly use syntax
  // Muffle can't run anyway).

  /** The preprocessor tokens that are true for Muffle in this browser. */
  function defaultEnv() {
    const ua = typeof navigator === 'object' && navigator && navigator.userAgent ? navigator.userAgent : '';
    const firefox = /\bFirefox\//.test(ua);
    const env = new Set(['env_mv3']);
    if (firefox) env.add('env_firefox');
    else env.add('env_chromium');
    if (/\bEdg\//.test(ua)) env.add('env_edge');
    return env;
  }

  /**
   * Evaluate a "!#if" condition: tokens joined with !, &&, || and brackets.
   * Unknown tokens are false. Returns null when the condition can't be read.
   */
  function evalCondition(expr, env) {
    const tokens = String(expr).match(/!|&&|\|\||\(|\)|[\w.-]+|\S/g) || [];
    let pos = 0;
    const peek = () => tokens[pos];
    function primary() {
      const t = tokens[pos++];
      if (t === '!') {
        const v = primary();
        return v === null ? null : !v;
      }
      if (t === '(') {
        const v = or();
        if (tokens[pos++] !== ')') return null;
        return v;
      }
      if (t && /^[\w.-]+$/.test(t)) return t === 'true' || env.has(t);
      return null;
    }
    function and() {
      let v = primary();
      while (v !== null && peek() === '&&') {
        pos++;
        const r = primary();
        v = r === null ? null : v && r;
      }
      return v;
    }
    function or() {
      let v = and();
      while (v !== null && peek() === '||') {
        pos++;
        const r = and();
        v = r === null ? null : v || r;
      }
      return v;
    }
    const value = or();
    return value === null || pos !== tokens.length ? null : value;
  }

  function compileLine(line, ctx, cos) {
    const hosts = HOSTS_LINE_RE.exec(line);
    if (hosts) {
      const rules = [];
      for (const name of hosts[1].split('#')[0].trim().split(/\s+/)) {
        const domain = normalizeDomain(name);
        if (domain && !HOSTS_IGNORE.has(domain)) {
          rules.push({
            priority: PRIORITY.block + ctx.priorityBase,
            action: { type: 'block' },
            condition: { requestDomains: [domain] },
          });
        }
      }
      return rules.length ? { rules } : { skip: 'hosts entry has no usable domain' };
    }

    const parts = splitCosmetic(line);
    if (parts) return compileCosmetic(parts, cos);
    if (/^[^/|*]*\$@?\$/.test(line)) return { skip: 'HTML filtering is not supported' };

    const res = compileNetworkFilter(line, ctx);
    if (res.skip) return res;
    if (res.cosmeticException) {
      const target = res.cosmeticException.kind === 'noCosmetic' ? cos.noCosmetic : cos.noGeneric;
      for (const d of res.cosmeticException.domains) target.add(d);
    }
    return { rules: res.rule ? [res.rule] : [], cosmeticException: !!res.cosmeticException };
  }

  /**
   * Merge "||a.com^", "||b.com^" … that share every other setting into one rule
   * with requestDomains: ['a.com', 'b.com', …]. Browsers cap how many rules an
   * extension may add, so this lets far more of a big list fit.
   * Exceptions go first, so that if a list must be cut short we drop blocking
   * rules rather than the exceptions that keep sites working.
   */
  function finalizeRules(entries, ctx) {
    const items = [];
    const groups = new Map();
    const seen = new Set();
    for (const { rule, line } of entries) {
      const c = rule.condition;
      if (ctx.group && c.requestDomains && c.requestDomains.length === 1) {
        const { requestDomains, ...rest } = c;
        const key = JSON.stringify([rule.priority, rule.action, rest]);
        let group = groups.get(key);
        if (!group) {
          group = { base: { priority: rule.priority, action: rule.action, rest }, domains: new Set(), line };
          groups.set(key, group);
          items.push(group);
        }
        group.domains.add(requestDomains[0]);
      } else {
        const key = JSON.stringify(rule);
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({ rule, line });
      }
    }

    const out = [];
    for (const item of items) {
      if (!item.domains) {
        out.push(item);
        continue;
      }
      const domains = [...item.domains];
      for (let i = 0; i < domains.length; i += ctx.maxGroupSize) {
        out.push({
          rule: {
            priority: item.base.priority,
            action: item.base.action,
            condition: { requestDomains: domains.slice(i, i + ctx.maxGroupSize), ...item.base.rest },
          },
          line: item.line,
        });
      }
    }

    const rank = ({ rule: r }) =>
      r.action.type === 'allow' || r.action.type === 'allowAllRequests' ? 0 : r.condition.requestDomains ? 1 : 2;
    return out
      .map((entry, index) => ({ entry, index }))
      .sort((a, b) => rank(a.entry) - rank(b.entry) || a.index - b.index)
      .map((x) => x.entry);
  }

  /**
   * Compile filter-list text.
   * options.priorityBase  number added to every rule priority (default 0)
   * options.redirects     { resourceName: '/path/in/extension.js' } for $redirect=
   *                       (default: REDIRECT_RESOURCES)
   * options.group         merge plain domain rules (default true)
   * options.maxGroupSize  max domains per merged rule (default 500)
   * options.env           Set of true "!#if" tokens (default: this browser's)
   */
  function compile(text, options = {}) {
    const env = options.env || defaultEnv();
    // One entry per open "!#if": is the block's current branch in use?
    const conditions = [];
    const active = () => conditions.every((c) => c.on);
    const ctx = {
      priorityBase: options.priorityBase || 0,
      redirects: options.redirects || REDIRECT_RESOURCES,
      group: options.group !== false,
      maxGroupSize: options.maxGroupSize || 500,
    };
    const meta = { title: null, homepage: null, expiresHours: null };
    const stats = { filters: 0, network: 0, cosmetic: 0, skipped: 0, rules: 0 };
    const skipped = [];
    const skippedReasons = {};
    const entries = []; // { rule, line }
    const cos = createCosmeticBuilder();

    const lines = String(text || '').split(/\r\n|\r|\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      if (line.startsWith('!#')) {
        const directive = /^!#(if|else|endif)\b\s*(.*)$/.exec(line);
        if (directive && directive[1] === 'if') {
          // A condition Muffle can't read is treated as false: skip rather than guess.
          conditions.push({ on: evalCondition(directive[2], env) === true });
        } else if (directive && directive[1] === 'else') {
          if (conditions.length) conditions[conditions.length - 1].on = !conditions[conditions.length - 1].on;
        } else if (directive && directive[1] === 'endif') {
          conditions.pop();
        }
        continue; // "!#include" and other directives are not followed
      }
      if (!active()) continue;
      if (line[0] === '!' || line[0] === '[') {
        parseHeader(line, meta);
        continue;
      }
      if (line[0] === '#' && !/^#@?[?$%]?#/.test(line)) continue; // hosts-file comment

      stats.filters++;
      const res = compileLine(line, ctx, cos);
      if (res.skip) {
        stats.skipped++;
        skippedReasons[res.skip] = (skippedReasons[res.skip] || 0) + 1;
        if (skipped.length < MAX_SKIPPED_SAMPLES) skipped.push({ line: i + 1, text: line.slice(0, 200), reason: res.skip });
      } else if (res.cosmetic || (res.cosmeticException && !res.rules.length)) {
        stats.cosmetic++;
      } else {
        stats.network++;
        for (const rule of res.rules) entries.push({ rule, line: i + 1 });
      }
    }

    const final = finalizeRules(entries, ctx);
    stats.rules = final.length;
    return {
      rules: final.map((e) => e.rule),
      ruleLines: final.map((e) => e.line), // source line of each rule (first line for merged ones)
      cosmetic: cos.toJSON(),
      meta,
      stats,
      skipped,
      skippedReasons,
    };
  }

  // ---------------------------------------------------------------------------
  // Runtime lookup: which selectors to hide on a given site
  // ---------------------------------------------------------------------------

  /**
   * The keys "example.*" filters are stored under, for a hostname. Without the public
   * suffix list, the last label counts as the top-level part, or the last two when the
   * second-to-last is short (co.uk, com.au).
   */
  function entityKeys(hostname) {
    const labels = String(hostname || '').toLowerCase().split('.');
    const keys = new Set();
    for (const tld of [1, 2]) {
      if (labels.length <= tld || (tld === 2 && labels[labels.length - 2].length > 3)) continue;
      const head = labels.slice(0, labels.length - tld);
      for (let i = 0; i < head.length; i++) keys.add(head.slice(i).join('.') + '.*');
    }
    return [...keys];
  }

  /** CSS that hides the selectors. Grouped in small chunks: one invalid selector only drops its own chunk. */
  function buildCss(selectors, chunkSize = 20) {
    let css = '';
    for (let i = 0; i < selectors.length; i += chunkSize) {
      css += selectors.slice(i, i + chunkSize).join(',\n') + '\n{ display: none !important; }\n';
    }
    return css;
  }

  const IDENT_RE = /^-?[_a-zA-Z -￿][\w -￿-]*/;

  /**
   * A class or id that a generic selector needs, lower-cased: ".ad-banner > img" gives
   * ".ad-banner", "div > #ad-slot" gives "#ad-slot". Every part of a selector must match
   * some element, so a page with no element carrying that class or id can't match it;
   * the selector is only sent to pages that have one. Null when there is no such token
   * (e.g. "[id^=ad-]"); those go to every page.
   */
  function genericToken(selector) {
    let depth = 0;
    let quote = null;
    let token = null;
    for (let i = 0; i < selector.length; i++) {
      const ch = selector[i];
      if (ch === '\\') {
        i++;
        continue;
      }
      if (quote) {
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '(' || ch === '[') depth++;
      else if (ch === ')' || ch === ']') depth--;
      else if (depth === 0) {
        if (ch === ',') return null; // a selector list: each part would need its own token
        if (!token && (ch === '.' || ch === '#')) {
          // only outside :not(), :has() and [...], where a class or id is a requirement
          const m = IDENT_RE.exec(selector.slice(i + 1, i + 257));
          if (m && selector[i + 1 + m[0].length] !== '\\') token = ch + m[0].toLowerCase();
        }
      }
    }
    return token;
  }

  const BUNDLE_VERSION = 2;
  const own = (obj, key) => (Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined);

  /**
   * Every hiding rule from every source, arranged for quick lookups:
   *   hideOn / keepOn   site-specific selectors and exceptions, by domain
   *   byToken           generic selectors, by the class or id they need
   *   always            generic selectors that need none, sent to every page
   *   keep              exceptions that apply everywhere
   * It saves as a plain object (toBundle) that loads back without any rebuilding,
   * which keeps the background quick to start.
   */
  class CosmeticIndex {
    constructor(bundle) {
      const b = bundle && bundle.v === BUNDLE_VERSION ? bundle : null;
      this.always = b ? b.always : [];
      this.byToken = b ? b.byToken : {};
      this.hideOn = b ? b.hideOn : {};
      this.keepOn = b ? b.keepOn : {};
      this.keep = b ? b.keep : [];
      this.noCosmetic = b ? b.noCosmetic : [];
      this.noGeneric = b ? b.noGeneric : [];
      this._seen = null;
      this._sets = null;
      this._alwaysCss = null;
    }

    /**
     * Merge compiled cosmetic data (the `cosmetic` field returned by compile).
     * options.everyPage: send its generic selectors to every page straight away
     * (for small, common sets, like Muffle's built-in one).
     */
    add(data, options = {}) {
      if (!data) return this;
      if (!this._seen) this._seen = new Set(this.always.concat(...Object.values(this.byToken)));
      for (const selector of data.hide || []) {
        if (this._seen.has(selector)) continue;
        this._seen.add(selector);
        const token = options.everyPage ? null : genericToken(selector);
        if (!token) this.always.push(selector);
        else if (own(this.byToken, token)) this.byToken[token].push(selector);
        else this.byToken[token] = [selector];
      }
      const merge = (target, source) => {
        for (const key of Object.keys(source || {})) {
          if (own(target, key)) for (const s of source[key]) target[key].push(s);
          else target[key] = source[key].slice();
        }
      };
      merge(this.hideOn, data.hideOn);
      merge(this.keepOn, data.keepOn);
      for (const s of data.keep || []) this.keep.push(s);
      for (const d of data.noCosmetic || []) this.noCosmetic.push(d);
      for (const d of data.noGeneric || []) this.noGeneric.push(d);
      this._sets = null;
      this._alwaysCss = null;
      return this;
    }

    toBundle() {
      const { always, byToken, hideOn, keepOn, keep, noCosmetic, noGeneric } = this;
      return { v: BUNDLE_VERSION, always, byToken, hideOn, keepOn, keep, noCosmetic, noGeneric };
    }

    sets() {
      if (!this._sets) {
        this._sets = { keep: new Set(this.keep), noCosmetic: new Set(this.noCosmetic), noGeneric: new Set(this.noGeneric) };
      }
      return this._sets;
    }

    /** What applies on a hostname: { generic, keepHere, specific }, or null when hiding is off there. */
    lookup(hostname) {
      const { keep, noCosmetic, noGeneric } = this.sets();
      const suffixes = domainSuffixes(hostname);
      if (suffixes.some((d) => noCosmetic.has(d))) return null;
      const keys = suffixes.concat(entityKeys(hostname));
      const keepHere = new Set();
      for (const k of keys) for (const s of own(this.keepOn, k) || []) keepHere.add(s);
      const specific = new Set();
      for (const k of keys) {
        for (const s of own(this.hideOn, k) || []) if (!keep.has(s) && !keepHere.has(s)) specific.add(s);
      }
      return { generic: !suffixes.some((d) => noGeneric.has(d)), keepHere, specific: [...specific] };
    }

    /** CSS for a frame as it starts: the site's own selectors, plus generic ones every page gets. */
    cssForPage(hostname) {
      const found = this.lookup(hostname);
      if (!found) return '';
      let css = buildCss(found.specific);
      if (found.generic) {
        const { keep } = this.sets();
        if (found.keepHere.size === 0) {
          if (this._alwaysCss === null) this._alwaysCss = buildCss(this.always.filter((s) => !keep.has(s)));
          css = this._alwaysCss + css;
        } else {
          css = buildCss(this.always.filter((s) => !keep.has(s) && !found.keepHere.has(s))) + css;
        }
      }
      return css;
    }

    /** CSS for the generic selectors that need one of `tokens` (".class" or "#id", lower-case). */
    cssForTokens(hostname, tokens) {
      const found = this.lookup(hostname);
      if (!found || !found.generic) return '';
      const { keep } = this.sets();
      const out = [];
      for (const token of tokens) {
        for (const s of own(this.byToken, token) || []) if (!keep.has(s) && !found.keepHere.has(s)) out.push(s);
      }
      return buildCss(out);
    }

    /** Whether any generic selector waits for a page's class names and ids. */
    get usesTokens() {
      for (const key in this.byToken) if (own(this.byToken, key)) return true;
      return false;
    }

    get selectorCount() {
      let n = this.always.length;
      for (const list of Object.values(this.byToken)) n += list.length;
      for (const list of Object.values(this.hideOn)) n += list.length;
      return n;
    }
  }
  CosmeticIndex.VERSION = BUNDLE_VERSION;

  return {
    PRIORITY,
    REDIRECT_RESOURCES,
    compile,
    evalCondition,
    normalizeDomain,
    selectorProblem,
    domainSuffixes,
    buildCss,
    genericToken,
    CosmeticIndex,
  };
});
