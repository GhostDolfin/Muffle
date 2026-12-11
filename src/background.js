/*
 * Muffle — background script
 * (a service worker in Chrome, Edge and Brave; an event page in Firefox)
 *
 * Blocking is done by the browser itself through declarativeNetRequest (DNR):
 *   • static rulesets (rules/*.json): the built-in Ads and Trackers lists
 *   • dynamic rules, which we manage here:
 *       id 1              paused sites (one "allow everything" rule)
 *       ids 1000–99999    My filters (the user's own filters)
 *       ids 100000+       subscribed filter lists such as EasyList
 *
 * Element hiding: content.js says hello from every frame as it starts, and we
 * answer by injecting the CSS that hides that site's ad slots.
 *
 * Every change to settings goes through `exclusive()` so two changes never
 * interleave (e.g. a popup toggle while a list update is being applied).
 */
'use strict';

if (typeof importScripts === 'function' && !self.MuffleCompiler) {
  importScripts('/src/shared/filter-compiler.js'); // Firefox loads it from the manifest instead
}

const api = globalThis.browser ?? globalThis.chrome;
const dnr = api.declarativeNetRequest;
const { compile, buildCss, normalizeDomain, selectorProblem, CosmeticIndex } = self.MuffleCompiler;

// ---------------------------------------------------------------------------
// Constants and settings
// ---------------------------------------------------------------------------

const BUILTIN_LISTS = [
  { id: 'easylist', title: 'EasyList', url: 'https://easylist.to/easylist/easylist.txt', on: true },
  { id: 'easyprivacy', title: 'EasyPrivacy', url: 'https://easylist.to/easylist/easyprivacy.txt' },
  {
    id: 'peter-lowe',
    title: "Peter Lowe's ad server list",
    url: 'https://pgl.yoyo.org/adservers/serverlist.php?hostformat=adblockplus&showintro=0&mimetype=plaintext',
  },
  { id: 'fanboy-annoyance', title: "Fanboy's Annoyances", url: 'https://secure.fanboy.co.nz/fanboy-annoyance.txt' },
];

const RULE_IDS = { paused: 1, mineFirst: 1000, mineLast: 99_999, listsFirst: 100_000 };
const PRIORITY_OFFSET = { lists: 0, mine: 10 }; // My filters win over subscribed lists
const PAUSED_PRIORITY = 100; // pausing a site wins over everything
const DEFAULT_LIST_EXPIRY_HOURS = 96;
const RULES_SETTLE_MS = 150; // see setPausedForTab
const RETRY_AFTER_FAILURE_MS = 60 * 60 * 1000;
const MAX_LIST_BYTES = 30 * 1000 * 1000; // EasyList is about 2 MB
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const UPDATE_ALARM = 'muffle-update-lists';
const CATALOG_PATH = 'filters/catalog.json'; // regional lists, with mirrors and licences
const REGIONAL_PREFIX = 'region-';
const MAX_AUTO_REGIONAL = 3; // most lists switched on for the browser's languages at install
const RESTRICTED_HOSTS = ['chromewebstore.google.com', 'chrome.google.com', 'addons.mozilla.org', 'microsoftedge.microsoft.com'];
const ICONS = {
  on: { 16: '/icons/icon-16.png', 32: '/icons/icon-32.png' },
  off: { 16: '/icons/icon-off-16.png', 32: '/icons/icon-off-32.png' },
};

const MANIFEST = api.runtime.getManifest();
const STATIC_RULESETS = MANIFEST.declarative_net_request.rule_resources.map((r) => ({ id: r.id, path: r.path }));
const EXTENSION_ORIGIN = api.runtime.getURL('');
const DYNAMIC_RULESET = dnr.DYNAMIC_RULESET_ID || '_dynamic';

// Settings the user controls. Everything else in storage is derived from these.
const DEFAULTS = {
  rulesets: Object.fromEntries(STATIC_RULESETS.map((r) => [r.id, true])),
  paused: [], // sites where Muffle is switched off, e.g. "example.com"
  myFilters: '', // the user's own filters, Adblock Plus syntax
  lists: BUILTIN_LISTS.map((l) => newList(l.id, l.title, l.url, { enabled: !!l.on, builtin: true })),
};

function newList(id, title, url, extra) {
  return { id, title, url, enabled: true, builtin: false, updated: 0, error: null, stats: null, ...extra };
}

const store = api.storage.local;

async function getSettings(keys = Object.keys(DEFAULTS)) {
  const found = await store.get(keys);
  const out = {};
  for (const key of keys) out[key] = found[key] !== undefined ? found[key] : structuredClone(DEFAULTS[key]);
  return out;
}

let queue = Promise.resolve();
/** Run `task` after every earlier exclusive task has finished. Never nest calls. */
function exclusive(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const errorMessage = (err) => String((err && err.message) || err);
const quietly = (promise) => Promise.resolve(promise).catch(() => {});

function hostOf(url) {
  try {
    const u = new URL(url);
    return /^(https?|wss?):$/.test(u.protocol) ? u.hostname : '';
  } catch (_) {
    return '';
  }
}

/** "www.example.com" -> "example.com": what pausing a site applies to. */
const siteOf = (host) => host.replace(/^www\d*\./, '');
const matchesSite = (host, site) => host === site || host.endsWith('.' + site);
const isRestricted = (host) => RESTRICTED_HOSTS.includes(host);

async function fetchJson(path) {
  const response = await fetch(api.runtime.getURL(path));
  return response.json();
}

let rulesetIndexPromise = null;
const rulesetIndex = () => (rulesetIndexPromise ||= fetchJson('rules/index.json').catch(() => ({})));

function dynamicRuleLimit() {
  return dnr.MAX_NUMBER_OF_DYNAMIC_RULES || dnr.MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES || 5000;
}
const myFiltersCapacity = () => Math.min(RULE_IDS.mineLast - RULE_IDS.mineFirst + 1, Math.floor(dynamicRuleLimit() / 10));
const listsCapacity = () => dynamicRuleLimit() - 1 - myFiltersCapacity();
const redirectCapacity = () => (dnr.MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES || 5000) - 500;

// ---------------------------------------------------------------------------
// Regional lists (filters/catalog.json)
// ---------------------------------------------------------------------------

/** Lists only come over https (plain http could be rewritten on the way), or plain http from this computer. */
const isSafeListUrl = (url) => {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || (u.protocol === 'http:' && LOCAL_HOSTS.includes(u.hostname));
  } catch (_) {
    return false;
  }
};

let catalogPromise = null;
/** The regional lists from the catalogue, in the shape stored in settings. */
function regionalCatalog() {
  catalogPromise ||= fetchJson(CATALOG_PATH)
    .then((catalog) =>
      (catalog.regional || [])
        .filter((entry) => entry && entry.id && isSafeListUrl(entry.url))
        .map((entry) => ({
          id: REGIONAL_PREFIX + String(entry.id).toLowerCase(),
          title: entry.name,
          url: entry.url,
          mirrors: (entry.mirrors || []).filter(isSafeListUrl),
          languages: (entry.languages || []).map((l) => String(l).toLowerCase()),
          regions: entry.regions || [],
          homepage: entry.homepage || null,
          license: entry.license || null,
        })),
    )
    .catch((err) => {
      console.error('Muffle: could not read the regional list catalogue:', err);
      catalogPromise = null;
      return [];
    });
  return catalogPromise;
}

/** The browser's languages as primary subtags, most preferred first: ["de", "en"]. */
async function browserLanguages() {
  const tags = [];
  try {
    tags.push(...((await api.i18n.getAcceptLanguages()) || []));
  } catch (_) {}
  try {
    tags.push(api.i18n.getUILanguage());
  } catch (_) {}
  const out = [];
  for (const tag of tags) {
    const primary = String(tag || '').toLowerCase().split(/[-_]/)[0];
    if (primary && !out.includes(primary)) out.push(primary);
  }
  return out;
}

/** Regional lists that suit these languages, best match first, at most MAX_AUTO_REGIONAL. */
function regionalListsFor(languages, catalog) {
  const picked = [];
  for (const language of languages) {
    if (language === 'en') continue; // EasyList already covers English-language sites
    for (const entry of catalog) {
      if (entry.languages.includes(language) && !picked.includes(entry.id)) picked.push(entry.id);
    }
  }
  return picked.slice(0, MAX_AUTO_REGIONAL);
}

// ---------------------------------------------------------------------------
// Applying settings to the browser
// ---------------------------------------------------------------------------

async function migrateSettings() {
  const current = await store.get([...Object.keys(DEFAULTS), 'regionalAuto']);
  const next = {};
  for (const [key, value] of Object.entries(DEFAULTS)) {
    if (current[key] === undefined) next[key] = structuredClone(value);
  }

  // Keep the user's choices, but pick up new or renamed built-in lists.
  let lists = (current.lists || structuredClone(DEFAULTS.lists)).map((list) => {
    const builtin = BUILTIN_LISTS.find((b) => b.id === list.id);
    return builtin ? { ...list, title: builtin.title, url: builtin.url, builtin: true, updating: false } : { ...list, updating: false };
  });
  for (const b of BUILTIN_LISTS) {
    if (!lists.some((l) => l.id === b.id)) lists.push(newList(b.id, b.title, b.url, { enabled: false, builtin: true }));
  }

  // Regional lists follow the catalogue: new ones are added switched off, changed
  // addresses are picked up, and ones dropped from the catalogue are removed.
  const catalog = await regionalCatalog();
  if (catalog.length) {
    const dropped = lists.filter((l) => l.region && !catalog.some((c) => c.id === l.id));
    lists = lists.filter((l) => !dropped.includes(l));
    if (dropped.length) await store.remove(dropped.flatMap((l) => ['listRules:' + l.id, 'listCosmetic:' + l.id]));
    for (const entry of catalog) {
      const { id, title, ...info } = entry;
      const existing = lists.find((l) => l.id === id);
      const fields = { ...info, title, builtin: true, region: true };
      if (existing) Object.assign(existing, fields);
      else lists.push(newList(id, title, entry.url, { ...fields, enabled: false }));
    }

    // Once per install: switch on the lists for the browser's languages.
    if (!current.regionalAuto) {
      const languages = await browserLanguages();
      const ids = regionalListsFor(languages, catalog);
      for (const list of lists) if (ids.includes(list.id)) list.enabled = true;
      next.regionalAuto = { at: Date.now(), languages, enabled: ids };
    }
  }

  next.lists = lists;
  await store.set(next);
}

async function applyRulesets() {
  const { rulesets } = await getSettings(['rulesets']);
  const ids = STATIC_RULESETS.map((r) => r.id);
  await dnr.updateEnabledRulesets({
    enableRulesetIds: ids.filter((id) => rulesets[id] !== false),
    disableRulesetIds: ids.filter((id) => rulesets[id] === false),
  });
}

async function applyPaused() {
  const { paused } = await getSettings(['paused']);
  await dnr.updateDynamicRules({
    removeRuleIds: [RULE_IDS.paused],
    addRules: paused.length
      ? [{
          id: RULE_IDS.paused,
          priority: PAUSED_PRIORITY,
          action: { type: 'allowAllRequests' },
          condition: { requestDomains: paused, resourceTypes: ['main_frame'] },
        }]
      : [],
  });
}

/** Compile My filters and install them. Returns a summary shown in the options page. */
async function applyMyFilters() {
  const { myFilters } = await getSettings(['myFilters']);
  const out = compile(myFilters, { priorityBase: PRIORITY_OFFSET.mine, group: false });
  const capacity = myFiltersCapacity();
  const rules = capacity >= out.rules.length ? out.rules : out.rules.slice(0, capacity);
  const toAdd = rules.map((rule, i) => ({ id: RULE_IDS.mineFirst + i, ...rule }));

  const existing = await dnr.getDynamicRules();
  const remove = existing.filter((r) => r.id >= RULE_IDS.mineFirst && r.id <= RULE_IDS.mineLast).map((r) => r.id);
  const rejected = await replaceDynamicRules(remove, toAdd);

  const problems = out.skipped.map(({ line, text, reason }) => ({ line, text, reason }));
  const lines = String(myFilters).split(/\r\n|\r|\n/);
  for (const { rule, error } of rejected) {
    const line = out.ruleLines[rule.id - RULE_IDS.mineFirst];
    problems.push({ line, text: (lines[line - 1] || '').trim(), reason: `the browser rejected it (${error})` });
  }
  if (out.rules.length > rules.length) {
    problems.push({ line: 0, text: '', reason: `only the first ${capacity} network filters fit` });
  }
  problems.sort((a, b) => a.line - b.line);

  const result = {
    filters: out.stats.filters,
    active: out.stats.filters - problems.filter((p) => p.line).length,
    problems,
  };
  await store.set({ myCosmetic: out.cosmetic, myCosmeticStamp: Date.now(), myFiltersResult: result });
  invalidateCosmetics();
  return result;
}

/** Install every enabled list's rules, as many as the browser allows, in list order. */
async function applyListRules() {
  const { lists } = await getSettings(['lists']);
  let budget = listsCapacity();
  let redirects = redirectCapacity();
  let nextId = RULE_IDS.listsFirst;
  const toAdd = [];
  const ranges = {};

  for (const list of lists.filter((l) => l.enabled)) {
    const key = 'listRules:' + list.id;
    const rules = (await store.get(key))[key];
    if (!rules) continue;
    const take = Math.max(0, Math.min(rules.length, budget));
    const first = nextId;
    for (let i = 0; i < take; i++) {
      let rule = rules[i];
      if (rule.action.type === 'redirect' && redirects-- <= 0) rule = { ...rule, action: { type: 'block' } };
      toAdd.push({ id: nextId++, ...rule });
    }
    budget -= take;
    ranges[list.id] = { first, last: nextId - 1, total: rules.length, active: take };
  }

  const existing = await dnr.getDynamicRules();
  const remove = existing.filter((r) => r.id >= RULE_IDS.listsFirst).map((r) => r.id);
  const rejected = await replaceDynamicRules(remove, toAdd);
  for (const { rule } of rejected) {
    for (const range of Object.values(ranges)) if (rule.id >= range.first && rule.id <= range.last) range.active--;
  }
  await store.set({ listRanges: ranges });
}

/**
 * Remove some dynamic rules and add others. The browser rejects a whole batch
 * if one rule is invalid, so failing batches are split until the bad rules are
 * found. Returns [{ rule, error }] for rules that could not be added.
 */
async function replaceDynamicRules(removeRuleIds, addRules) {
  if (removeRuleIds.length) await dnr.updateDynamicRules({ removeRuleIds });
  const rejected = [];
  const state = { limitReached: false };
  for (let i = 0; i < addRules.length; i += 5000) {
    await addRulesSafely(addRules.slice(i, i + 5000), rejected, state);
  }
  return rejected;
}

async function addRulesSafely(rules, rejected, state) {
  let batch = rules;
  for (let attempt = 0; batch.length; attempt++) {
    if (state.limitReached) {
      for (const rule of batch) rejected.push({ rule, error: 'browser rule limit reached' });
      return;
    }
    try {
      await dnr.updateDynamicRules({ addRules: batch });
      return;
    } catch (err) {
      const message = errorMessage(err);
      if (batch.length === 1) {
        rejected.push({ rule: batch[0], error: message });
        if (/exceed|limit|maximum|quota/i.test(message)) state.limitReached = true;
        return;
      }
      const match = /rule with id (\d+)/i.exec(message);
      const bad = match && attempt < 50 ? batch.find((r) => r.id === Number(match[1])) : null;
      if (bad) {
        rejected.push({ rule: bad, error: message });
        batch = batch.filter((r) => r !== bad);
        continue;
      }
      const mid = batch.length >> 1;
      await addRulesSafely(batch.slice(0, mid), rejected, state);
      await addRulesSafely(batch.slice(mid), rejected, state);
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// Filter list subscriptions
// ---------------------------------------------------------------------------

function isDue(list) {
  if (list.error && list.lastAttempt && Date.now() - list.lastAttempt < RETRY_AFTER_FAILURE_MS) return false;
  if (!list.updated) return true;
  return Date.now() - list.updated > (list.expiresHours || DEFAULT_LIST_EXPIRY_HOURS) * 3600 * 1000;
}

function looksLikeFilterList(text) {
  const head = text.slice(0, 5000);
  if (/<html[\s>]|<!doctype html/i.test(head)) return false;
  return /^\s*(\[adblock|!|\|\||@@|##|(0\.0\.0\.0|127\.0\.0\.1)\s|[\w.,~-]+#@?#)/im.test(head);
}

function patchList(id, patch) {
  return exclusive(async () => {
    const { lists } = await getSettings(['lists']);
    await store.set({ lists: lists.map((l) => (l.id === id ? { ...l, ...patch } : l)) });
  });
}

const downloading = new Set(); // list ids being downloaded right now

/** Read a response as text, giving up once it passes maxBytes (so a hostile server can't exhaust memory). */
async function readCapped(response, maxBytes) {
  const declared = Number(response.headers.get('content-length'));
  if (declared > maxBytes) throw new Error(`the list is too large (over ${maxBytes / 1e6} MB)`);
  if (!response.body) return response.text();
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      reader.cancel().catch(() => {});
      throw new Error(`the list is too large (over ${maxBytes / 1e6} MB)`);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** Download one address and check it is a filter list. */
async function fetchListTextFrom(url) {
  let response;
  try {
    response = await fetch(url, { cache: 'no-cache', credentials: 'omit' });
  } catch (_) {
    throw new Error('the server couldn’t be reached'); // fetch() only says "Failed to fetch"
  }
  if (!response.ok) throw new Error(`download failed (HTTP ${response.status})`);
  const text = await readCapped(response, MAX_LIST_BYTES);
  if (!looksLikeFilterList(text)) throw new Error("this doesn't look like a filter list");
  return text;
}

/** The list's text, from its own address or, if that fails, from one of its mirrors. */
async function fetchListText(list) {
  const urls = [list.url, ...(list.mirrors || []).filter((u) => u !== list.url && isSafeListUrl(u))];
  let firstError = null;
  for (const url of urls) {
    try {
      return await fetchListTextFrom(url);
    } catch (err) {
      firstError ||= err;
      if (/too large/.test(errorMessage(err))) break; // a mirror would be just as large
    }
  }
  throw firstError;
}

/** Download and compile one list. Its rules are installed later by applyListRules. */
async function downloadList(id) {
  const { lists } = await getSettings(['lists']);
  const list = lists.find((l) => l.id === id);
  if (!list) return;
  downloading.add(id);
  await patchList(id, { updating: true });
  let patch;
  try {
    const text = await fetchListText(list);
    const out = compile(text, { priorityBase: PRIORITY_OFFSET.lists });
    const stored = await exclusive(async () => {
      // The list may have been removed while it was downloading.
      if (!(await getSettings(['lists'])).lists.some((l) => l.id === id)) return false;
      await store.set({ ['listRules:' + id]: out.rules, ['listCosmetic:' + id]: out.cosmetic });
      return true;
    });
    if (!stored) {
      downloading.delete(id);
      return;
    }
    patch = {
      updated: Date.now(),
      error: null,
      expiresHours: out.meta.expiresHours,
      title: list.builtin ? list.title : out.meta.title || list.title,
      stats: { filters: out.stats.filters, network: out.stats.network, cosmetic: out.stats.cosmetic, skipped: out.stats.skipped },
    };
  } catch (err) {
    patch = { error: errorMessage(err) };
  }
  downloading.delete(id);
  await patchList(id, { ...patch, updating: false, lastAttempt: Date.now() });
}

let updateChain = Promise.resolve();
/** Update enabled lists that are due (or the given ones, when forced), then reinstall rules. */
function updateLists({ ids = null, force = false } = {}) {
  const run = async () => {
    const { lists } = await getSettings(['lists']);
    const targets = lists.filter((l) => l.enabled && (!ids || ids.includes(l.id)) && (force || isDue(l)));
    if (!targets.length) return;
    for (const list of targets) await downloadList(list.id);
    await exclusive(applyListRules);
    invalidateCosmetics();
  };
  updateChain = updateChain.then(run, run);
  return updateChain;
}

// ---------------------------------------------------------------------------
// Element hiding
// ---------------------------------------------------------------------------

// Hiding happens in two steps, so pages only get rules they can use:
//   1. frame:hello   a frame starts loading: inject the site's own selectors and the
//                    few generic ones that every page needs.
//   2. frame:tokens  the page reports the class names and ids it contains; inject the
//                    generic selectors that need one of them (98% of EasyList's).
// All rules live in one CosmeticIndex, saved as a ready-made bundle so that a
// freshly started background worker loads it with a single read.

let cosmeticsPromise = null;
let cosmeticsGeneration = 0;
function invalidateCosmetics() {
  cosmeticsPromise = null;
  cosmeticsGeneration++;
}
function getCosmetics() {
  if (!cosmeticsPromise) {
    const generation = cosmeticsGeneration;
    cosmeticsPromise = loadCosmetics(generation).catch((err) => {
      if (generation === cosmeticsGeneration) cosmeticsPromise = null;
      throw err;
    });
  }
  return cosmeticsPromise;
}

async function loadCosmetics(generation) {
  const saved = await store.get(['rulesets', 'lists', 'myCosmeticStamp', 'cosmeticBundle']);
  const rulesets = saved.rulesets || DEFAULTS.rulesets;
  const lists = (saved.lists || DEFAULTS.lists).filter((l) => l.enabled);
  const staticIds = STATIC_RULESETS.map((r) => r.id).filter((id) => rulesets[id] !== false);
  // Changes whenever any source of hiding rules changes.
  const signature = JSON.stringify([
    CosmeticIndex.VERSION, MANIFEST.version, staticIds, lists.map((l) => [l.id, l.updated]), saved.myCosmeticStamp || 0,
  ]);
  if (saved.cosmeticBundle && saved.cosmeticBundle.signature === signature) {
    return new CosmeticIndex(saved.cosmeticBundle.index);
  }

  const index = new CosmeticIndex();
  const counts = await rulesetIndex();
  for (const id of staticIds) {
    // The built-in selectors are few and catch the commonest ad slots: every page gets them at once.
    if (counts[id] && counts[id].selectors) index.add(await fetchJson(`rules/${id}.cosmetic.json`), { everyPage: true });
  }
  const keys = lists.map((l) => 'listCosmetic:' + l.id).concat('myCosmetic');
  const data = await store.get(keys);
  for (const key of keys) index.add(data[key]);
  if (generation === cosmeticsGeneration) await store.set({ cosmeticBundle: { signature, index: index.toBundle() } });
  return index;
}

let pausedCache = null;
async function getPaused() {
  if (!pausedCache) pausedCache = (await getSettings(['paused'])).paused;
  return pausedCache;
}
const pausedEntryFor = async (host) => (await getPaused()).find((site) => matchesSite(host, site)) || null;

api.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.paused) pausedCache = changes.paused.newValue || [];
  if (changes.rulesets || changes.myCosmetic || Object.keys(changes).some((k) => k.startsWith('listCosmetic:'))) {
    invalidateCosmetics();
  }
  if (changes.lists) {
    const enabled = (v) => (v || []).filter((l) => l.enabled).map((l) => l.id).join();
    if (enabled(changes.lists.oldValue) !== enabled(changes.lists.newValue)) invalidateCosmetics();
  }
});

/** Where a content script's frame is, or null when Muffle shouldn't touch it (paused site etc.). */
async function frameFor(sender) {
  const tab = sender.tab;
  if (!tab || tab.id < 0) return null;
  const frameUrl = sender.url || '';
  // The page decides whether Muffle is paused; the frame decides which selectors apply.
  const pageHost = hostOf(sender.frameId === 0 ? frameUrl : tab.url || frameUrl);
  if (!pageHost || isRestricted(pageHost) || (await pausedEntryFor(pageHost))) return null;
  return {
    host: hostOf(frameUrl) || hostOf(sender.origin || '') || pageHost,
    // documentIds pins the CSS to this exact document, even if the frame has moved on
    target: sender.documentId ? { tabId: tab.id, documentIds: [sender.documentId] } : { tabId: tab.id, frameIds: [sender.frameId] },
  };
}

const injectCss = (target, css) => quietly(api.scripting.insertCSS({ target, css, origin: 'USER' }));

async function onFrameHello(sender) {
  const frame = await frameFor(sender);
  if (!frame) return { active: false };
  const index = await getCosmetics();
  const css = index.cssForPage(frame.host);
  if (css) await injectCss(frame.target, css);
  const found = index.lookup(frame.host);
  // Pages only need to report class names and ids if some rule is waiting for them.
  return { active: true, generic: !!(found && found.generic && index.usesTokens) };
}

const TOKEN_RE = /^[.#][^\s]{1,256}$/;

async function onFrameTokens({ tokens }, sender) {
  if (!Array.isArray(tokens) || !tokens.length) return {};
  const frame = await frameFor(sender);
  if (!frame) return {};
  const clean = tokens.slice(0, 5000).filter((t) => typeof t === 'string' && TOKEN_RE.test(t));
  const css = (await getCosmetics()).cssForTokens(frame.host, clean);
  if (css) await injectCss(frame.target, css);
  return {};
}

// ---------------------------------------------------------------------------
// Toolbar icon
// ---------------------------------------------------------------------------

function setUpBadge() {
  if (dnr.setExtensionActionOptions) quietly(dnr.setExtensionActionOptions({ displayActionCountAsBadgeText: true }));
  quietly(api.action.setBadgeBackgroundColor({ color: '#0F766E' }));
  if (api.action.setBadgeTextColor) quietly(api.action.setBadgeTextColor({ color: '#FFFFFF' }));
}

async function updateTabIcon(tabId, url) {
  const host = hostOf(url || '');
  const paused = !!host && !!(await pausedEntryFor(host));
  await quietly(api.action.setIcon({ tabId, path: paused ? ICONS.off : ICONS.on }));
}

/** After the paused sites change, put the right icon on every open tab. */
async function refreshTabIcons() {
  const tabs = await api.tabs.query({});
  await Promise.all(tabs.map((t) => updateTabIcon(t.id, t.url)));
}

api.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!changeInfo.url && changeInfo.status !== 'loading') return;
  // With no paused sites every tab has the normal icon (refreshTabIcons saw to that).
  if (!(await getPaused()).length) return;
  updateTabIcon(tabId, changeInfo.url || tab.url);
});

// ---------------------------------------------------------------------------
// Popup
// ---------------------------------------------------------------------------

async function popupState(tabId) {
  const tab = await api.tabs.get(tabId);
  const url = tab.url || tab.pendingUrl || '';
  const host = hostOf(url);
  const supported = !!host && !isRestricted(host);
  const pausedEntry = supported ? await pausedEntryFor(host) : null;
  return { host, site: host ? siteOf(host) : '', supported, paused: !!pausedEntry, pausedEntry };
}

async function setPausedForTab(tabId, paused) {
  const tab = await api.tabs.get(tabId);
  const host = hostOf(tab.url || '');
  if (!host || isRestricted(host)) throw new Error("Muffle can't run on this page");
  await exclusive(async () => {
    let { paused: sites } = await getSettings(['paused']);
    if (paused) {
      if (!sites.some((s) => matchesSite(host, s))) sites = [...sites, siteOf(host)].sort();
    } else {
      sites = sites.filter((s) => !matchesSite(host, s));
    }
    await store.set({ paused: sites });
    pausedCache = sites;
    await applyPaused();
  });
  await refreshTabIcons();
  // The browser confirms new rules slightly before its network code uses them; a
  // reload sent at once can still be blocked by the old ones.
  await new Promise((resolve) => setTimeout(resolve, RULES_SETTLE_MS));
  await api.tabs.reload(tabId);
  return popupState(tabId);
}

const staticRuleCache = new Map();
async function staticRules(rulesetId) {
  if (!staticRuleCache.has(rulesetId)) {
    const ruleset = STATIC_RULESETS.find((r) => r.id === rulesetId);
    const rules = ruleset ? await fetchJson(ruleset.path) : [];
    staticRuleCache.set(rulesetId, new Map(rules.map((r) => [r.id, r])));
  }
  return staticRuleCache.get(rulesetId);
}

/** A short, human label for what a blocking rule matched, e.g. "doubleclick.net". */
function describeRule(rule, source) {
  if (!rule || (rule.action.type !== 'block' && rule.action.type !== 'redirect')) return null;
  const c = rule.condition;
  if (c.requestDomains) return c.requestDomains.length === 1 ? c.requestDomains[0] : source;
  if (c.urlFilter) {
    const host = /^\|\|([a-z0-9.-]+)/i.exec(c.urlFilter);
    if (host) return host[1];
    return c.urlFilter.length > 36 ? c.urlFilter.slice(0, 35) + '…' : c.urlFilter;
  }
  return source;
}

async function sourceOfDynamicRule(id) {
  if (id >= RULE_IDS.mineFirst && id <= RULE_IDS.mineLast) return 'My filters';
  const { listRanges = {} } = await store.get('listRanges');
  const { lists } = await getSettings(['lists']);
  for (const [listId, range] of Object.entries(listRanges)) {
    if (id >= range.first && id <= range.last) return (lists.find((l) => l.id === listId) || {}).title || 'Filter list';
  }
  return 'Filter list';
}

/** How many requests were blocked in a tab since `since` (ms), and by what. */
async function blockedStats(tabId, since) {
  if (typeof dnr.getMatchedRules !== 'function') return { available: false };
  let matched;
  try {
    matched = await dnr.getMatchedRules(since ? { tabId, minTimeStamp: Math.floor(since) } : { tabId });
  } catch (_) {
    // e.g. the browser's rate limit for this call; the badge still has the count
    const count = parseInt(await api.action.getBadgeText({ tabId }).catch(() => ''), 10);
    return Number.isFinite(count) ? { available: true, total: count, top: [] } : { available: false };
  }

  const counts = new Map();
  for (const { rule } of matched.rulesMatchedInfo) {
    const key = `${rule.rulesetId}|${rule.ruleId}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }

  const dynamicIds = [];
  const labels = new Map();
  const index = await rulesetIndex();
  for (const key of counts.keys()) {
    const [rulesetId, ruleIdText] = key.split('|');
    const ruleId = Number(ruleIdText);
    if (rulesetId === DYNAMIC_RULESET) dynamicIds.push(ruleId);
    else if (STATIC_RULESETS.some((r) => r.id === rulesetId)) {
      const rule = (await staticRules(rulesetId)).get(ruleId);
      labels.set(key, describeRule(rule, (index[rulesetId] || {}).title || rulesetId));
    }
  }
  if (dynamicIds.length) {
    let rules;
    try {
      rules = await dnr.getDynamicRules({ ruleIds: dynamicIds });
    } catch (_) {
      rules = (await dnr.getDynamicRules()).filter((r) => dynamicIds.includes(r.id));
    }
    for (const rule of rules) labels.set(`${DYNAMIC_RULESET}|${rule.id}`, describeRule(rule, await sourceOfDynamicRule(rule.id)));
  }

  const byLabel = new Map();
  let total = 0;
  for (const [key, count] of counts) {
    const label = labels.get(key);
    if (!label) continue; // allow rules, or rules that no longer exist
    total += count;
    byLabel.set(label, (byLabel.get(label) || 0) + count);
  }
  const top = [...byLabel].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  return { available: true, total, top: top.slice(0, 6), more: Math.max(0, top.length - 6) };
}

async function startPicker(tabId) {
  await api.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['src/content/picker.js'] });
  return {};
}

/** The element picker chose a selector: save "site##selector" to My filters and hide it now. */
async function addPickedFilter({ selector }, sender) {
  const host = hostOf(sender.url || '');
  selector = typeof selector === 'string' ? selector.trim() : '';
  if (!host || !selector || selectorProblem(selector)) throw new Error('That selector can’t be used');
  const line = `${siteOf(host)}##${selector}`;
  await exclusive(async () => {
    const { myFilters } = await getSettings(['myFilters']);
    if (myFilters.split(/\r\n|\r|\n/).some((l) => l.trim() === line)) return;
    await store.set({ myFilters: (myFilters.trimEnd() ? myFilters.trimEnd() + '\n' : '') + line + '\n' });
    await applyMyFilters();
  });
  await quietly(api.scripting.insertCSS({ target: { tabId: sender.tab.id, frameIds: [sender.frameId] }, css: buildCss([selector]), origin: 'USER' }));
  return { filter: line };
}

// ---------------------------------------------------------------------------
// Options page
// ---------------------------------------------------------------------------

async function optionsState() {
  const settings = await getSettings();
  const { myFiltersResult = null, listRanges = {} } = await store.get(['myFiltersResult', 'listRanges']);
  const index = await rulesetIndex();
  return {
    version: MANIFEST.version,
    rulesets: STATIC_RULESETS.map(({ id }) => ({
      id,
      title: (index[id] || {}).title || id,
      rules: (index[id] || {}).rules || 0,
      selectors: (index[id] || {}).selectors || 0,
      enabled: settings.rulesets[id] !== false,
    })),
    lists: settings.lists.map((list) => {
      const range = list.enabled ? listRanges[list.id] : null;
      return {
        ...list,
        updating: downloading.has(list.id), // a stored flag can be stale if the worker was restarted
        activeRules: range ? range.active : null,
        totalRules: range ? range.total : null,
      };
    }),
    paused: settings.paused,
    myFilters: settings.myFilters,
    myFiltersResult,
    limits: { dynamic: dynamicRuleLimit(), lists: listsCapacity(), mine: myFiltersCapacity() },
  };
}

async function setRuleset(id, enabled) {
  if (!STATIC_RULESETS.some((r) => r.id === id)) throw new Error('Unknown list');
  await exclusive(async () => {
    const { rulesets } = await getSettings(['rulesets']);
    await store.set({ rulesets: { ...rulesets, [id]: !!enabled } });
    await applyRulesets();
  });
  invalidateCosmetics();
  return optionsState();
}

async function setListEnabled(id, enabled) {
  let needsDownload = false;
  await exclusive(async () => {
    const { lists } = await getSettings(['lists']);
    const list = lists.find((l) => l.id === id);
    if (!list) throw new Error('Unknown list');
    await store.set({ lists: lists.map((l) => (l.id === id ? { ...l, enabled: !!enabled } : l)) });
    needsDownload = !!enabled && !list.updated;
    if (!needsDownload) await applyListRules();
  });
  invalidateCosmetics();
  if (needsDownload) updateLists({ ids: [id], force: true }).catch(console.error);
  return optionsState();
}

async function addCustomList(input) {
  let url;
  try {
    url = new URL(String(input || '').trim());
  } catch (_) {
    throw new Error('Enter the full address of the list, starting with https://');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL_HOSTS.includes(url.hostname))) {
    // Over plain http, anyone on the network path could rewrite the list (e.g. switch blocking off).
    throw new Error('Use an https:// address. Lists downloaded over plain http can be changed on the way.');
  }
  const id = 'custom-' + Date.now().toString(36);
  await exclusive(async () => {
    const { lists } = await getSettings(['lists']);
    if (lists.some((l) => l.url === url.href)) throw new Error('That list is already added');
    await store.set({ lists: [...lists, newList(id, url.hostname + url.pathname, url.href)] });
  });
  updateLists({ ids: [id], force: true }).catch(console.error);
  return optionsState();
}

async function removeList(id) {
  await exclusive(async () => {
    const { lists } = await getSettings(['lists']);
    const list = lists.find((l) => l.id === id);
    if (!list) throw new Error('Unknown list');
    if (list.builtin) throw new Error('Built-in lists can be switched off but not removed');
    await store.set({ lists: lists.filter((l) => l.id !== id) });
    await store.remove(['listRules:' + id, 'listCosmetic:' + id]);
    await applyListRules();
  });
  invalidateCosmetics();
  return optionsState();
}

async function saveMyFilters(text) {
  if (typeof text !== 'string') throw new Error('Filters must be text');
  const result = await exclusive(async () => {
    await store.set({ myFilters: text });
    return applyMyFilters();
  });
  return { result };
}

/** "https://www.example.com/page" -> "example.com" (null if it isn't a site). */
function toSite(input) {
  let value = String(input || '').trim().toLowerCase();
  if (!value) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(value)) value = hostOf(value);
  value = value.replace(/^\*\./, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '');
  const domain = value && normalizeDomain(value);
  return domain && domain.includes('.') ? siteOf(domain) : null;
}

async function changePausedSites(change) {
  await exclusive(async () => {
    const { paused } = await getSettings(['paused']);
    const next = [...new Set(change(paused))].sort();
    await store.set({ paused: next });
    pausedCache = next;
    await applyPaused();
  });
  await refreshTabIcons();
  return optionsState();
}

function addPausedSite(input) {
  const site = toSite(input);
  if (!site) throw new Error('Enter a site like example.com');
  return changePausedSites((sites) => {
    if (sites.includes(site)) throw new Error(`${site} is already paused`);
    return [...sites, site];
  });
}

const removePausedSite = (site) => changePausedSites((sites) => sites.filter((s) => s !== site));

// ---------------------------------------------------------------------------
// Messages and lifecycle
// ---------------------------------------------------------------------------

const handlers = {
  // from content scripts
  'frame:hello': (msg, sender) => onFrameHello(sender),
  'frame:tokens': (msg, sender) => onFrameTokens(msg, sender),
  'picker:add': (msg, sender) => addPickedFilter(msg, sender),
  // from the popup
  'popup:state': ({ tabId }) => popupState(tabId),
  'popup:setPaused': ({ tabId, paused }) => setPausedForTab(tabId, paused),
  'popup:stats': ({ tabId, since }) => blockedStats(tabId, since),
  'popup:pick': ({ tabId }) => startPicker(tabId),
  // from the options page
  'options:state': () => optionsState(),
  'options:setRuleset': ({ id, enabled }) => setRuleset(id, enabled),
  'options:setList': ({ id, enabled }) => setListEnabled(id, enabled),
  'options:updateLists': ({ ids }) => {
    updateLists({ ids, force: true }).catch(console.error); // progress shows up through storage changes
    return optionsState();
  },
  'options:addList': ({ url }) => addCustomList(url),
  'options:removeList': ({ id }) => removeList(id),
  'options:saveMyFilters': ({ text }) => saveMyFilters(text),
  'options:addPaused': ({ site }) => addPausedSite(site),
  'options:removePaused': ({ site }) => removePausedSite(site),
};
const CONTENT_SCRIPT_MESSAGES = new Set(['frame:hello', 'frame:tokens', 'picker:add']);

api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const type = message && message.type;
  const handler = typeof type === 'string' && Object.hasOwn(handlers, type) ? handlers[type] : null;
  if (!handler || sender.id !== api.runtime.id) return false;
  // Settings can only be changed from Muffle's own pages, never from a web page's frame.
  const fromExtensionPage = typeof sender.url === 'string' && sender.url.startsWith(EXTENSION_ORIGIN);
  if (!fromExtensionPage && !CONTENT_SCRIPT_MESSAGES.has(type)) return false;

  Promise.resolve()
    .then(() => handler(message, sender))
    .then(
      (result) => sendResponse({ ok: true, ...result }),
      (err) => sendResponse({ ok: false, error: errorMessage(err) }),
    );
  return true; // we answer asynchronously
});

api.runtime.onInstalled.addListener(() => {
  exclusive(async () => {
    await migrateSettings();
    await applyRulesets(); // the browser resets enabled rulesets on every update
    await applyPaused();
    await applyMyFilters();
    await applyListRules();
  })
    .catch((err) => console.error('Muffle setup failed:', err))
    .finally(() => {
      setUpBadge();
      scheduleUpdates();
      updateLists().catch(console.error); // first install: downloads EasyList
    });
});

api.runtime.onStartup.addListener(() => {
  setUpBadge();
  scheduleUpdates();
});

function scheduleUpdates() {
  quietly(api.alarms.create(UPDATE_ALARM, { delayInMinutes: 5, periodInMinutes: 60 }));
}

api.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === UPDATE_ALARM) updateLists().catch(console.error);
});
