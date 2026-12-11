// Unit tests for the filter compiler. Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { compile, CosmeticIndex, normalizeDomain, selectorProblem, genericToken, PRIORITY } = require('../src/shared/filter-compiler.js');

/** The selectors in CSS built by buildCss. */
const selectorsOf = (css) => css.split(/\n?\{ display: none !important; \}\n/).filter(Boolean).flatMap((c) => c.split(',\n'));

const one = (text, options) => {
  const out = compile(text, options);
  assert.equal(out.stats.skipped, 0, JSON.stringify(out.skipped));
  assert.equal(out.rules.length, 1, JSON.stringify(out.rules));
  return out.rules[0];
};

test('plain domain filter becomes requestDomains', () => {
  assert.deepEqual(one('||doubleclick.net^'), {
    priority: PRIORITY.block,
    action: { type: 'block' },
    condition: { requestDomains: ['doubleclick.net'] },
  });
});

test('domain filters with the same options are merged into one rule', () => {
  const out = compile('||a.com^\n||b.com^\n||c.com^$third-party\n||d.com^$third-party\n||a.com^');
  assert.equal(out.rules.length, 2);
  assert.deepEqual(out.rules[0].condition, { requestDomains: ['a.com', 'b.com'] });
  assert.deepEqual(out.rules[1].condition, { requestDomains: ['c.com', 'd.com'], domainType: 'thirdParty' });
});

test('grouping can be turned off, duplicates still removed', () => {
  const out = compile('||a.com^\n||b.com^\n||a.com^', { group: false });
  assert.equal(out.rules.length, 2);
});

test('path filter with types, party and domains', () => {
  const rule = one('||example.com/ads/*$script,image,third-party,domain=news.com|~sports.news.com');
  assert.deepEqual(rule.condition, {
    urlFilter: '||example.com/ads/*',
    domainType: 'thirdParty',
    initiatorDomains: ['news.com'],
    excludedInitiatorDomains: ['sports.news.com'],
    resourceTypes: ['script', 'image'],
  });
});

test('negated types exclude main_frame too', () => {
  const rule = one('/banner/*$~script');
  assert.deepEqual(rule.condition.excludedResourceTypes, ['main_frame', 'script']);
});

test('exceptions become allow rules with higher priority', () => {
  const rule = one('@@||example.com/ads.js$script');
  assert.equal(rule.action.type, 'allow');
  assert.equal(rule.priority, PRIORITY.allow);
  assert.deepEqual(rule.condition.resourceTypes, ['script']);
});

test('$document exceptions allow everything and switch off hiding', () => {
  const out = compile('@@||trusted.com^$document');
  assert.equal(out.rules[0].action.type, 'allowAllRequests');
  assert.deepEqual(out.rules[0].condition.resourceTypes, ['main_frame', 'sub_frame']);
  assert.deepEqual(out.cosmetic.noCosmetic, ['trusted.com']);
});

test('$elemhide and $generichide exceptions', () => {
  const out = compile('@@||a.com^$elemhide\n@@||b.com^$generichide\n||c.com^$generichide');
  assert.equal(out.rules.length, 0);
  assert.deepEqual(out.cosmetic.noCosmetic, ['a.com']);
  assert.deepEqual(out.cosmetic.noGeneric, ['b.com']);
  assert.equal(out.stats.skipped, 1);
});

test('important and priority offsets', () => {
  assert.equal(one('||x.com^$important').priority, PRIORITY.important);
  assert.equal(one('||x.com^', { priorityBase: 10 }).priority, PRIORITY.block + 10);
});

test('known redirects map to extension resources, unknown ones just block', () => {
  const redirects = { noopjs: '/src/surrogates/noop.js' };
  const r1 = one('||x.com/a.js$script,redirect=noopjs:100', { redirects });
  assert.deepEqual(r1.action, { type: 'redirect', redirect: { extensionPath: '/src/surrogates/noop.js' } });
  assert.equal(r1.priority, PRIORITY.redirect);
  assert.equal(one('||x.com/b.js$script,redirect=mystery.js', { redirects }).action.type, 'block');
});

test('unsupported filters are skipped with a reason', () => {
  const out = compile(['/ads[0-9]+/', '||x.com^$popup', '||x.com^$csp=script-src none', 'example.com#$#abort-on-property-read x',
    'example.com##+js(nobab)', 'example.com##^script', 'example.com$$script[tag-content="ad"]', 'exa mple.com##.ad',
    'example.com##.ad:has-text(Sponsored)', '$third-party', '||x.com^$document'].join('\n'));
  assert.equal(out.rules.length, 0);
  assert.equal(out.stats.skipped, 11, JSON.stringify(out.skipped, null, 1));
  assert.match(out.skipped[0].reason, /regular-expression/);
});

test('patterns that would match almost everything are refused', () => {
  const out = compile(['||', '|', '^', '|*', '|https://', '@@||', '**'].join('\n'));
  assert.equal(out.rules.length, 0);
  assert.equal(out.stats.skipped, 7);
  // ...unless they are limited to some sites
  assert.deepEqual(one('|https://$script,third-party,domain=example.com').condition.initiatorDomains, ['example.com']);
  assert.equal(one('/ads/*').condition.urlFilter, '/ads/*');
});

test('match-case and wildcard host anchors', () => {
  assert.equal(one('||Example.com/AD$match-case').condition.isUrlFilterCaseSensitive, true);
  assert.equal(one('||cacheserve.*/promodisplay/').condition.urlFilter, '||cacheserve.*/promodisplay/');
  assert.equal(one('||*/ads/$image').condition.urlFilter, '*/ads/');
});

test('internationalised domains are converted to punycode', () => {
  assert.equal(normalizeDomain('Bücher.de'), 'xn--bcher-kva.de');
  assert.equal(normalizeDomain('exa mple.com'), null);
  assert.equal(normalizeDomain('example.*'), null);
});

test('hosts-file lines', () => {
  const out = compile('# comment\n0.0.0.0 ads.example.com\n127.0.0.1 localhost\n0.0.0.0 t1.com t2.com # trailing\n::1 ip6-localhost');
  assert.deepEqual(out.rules, [
    { priority: 1, action: { type: 'block' }, condition: { requestDomains: ['ads.example.com', 't1.com', 't2.com'] } },
  ]);
});

test('header metadata', () => {
  const out = compile('[Adblock Plus 2.0]\n! Title: Test List\n! Expires: 4 days (update frequency)\n||a.com^');
  assert.equal(out.meta.title, 'Test List');
  assert.equal(out.meta.expiresHours, 96);
});

test('exceptions are ordered before block rules', () => {
  const out = compile('/ads/*\n||a.com^\n@@||a.com/ok.js');
  assert.deepEqual(out.rules.map((r) => r.action.type), ['allow', 'block', 'block']);
  assert.ok(out.rules[1].condition.requestDomains);
});

test('cosmetic filters', () => {
  const out = compile([
    '##.ad-banner',
    '###sidebar-ad',
    'example.com,~shop.example.com##.promo',
    'example.com#@#.ad-banner',
    '#@#.legit-ad',
    'news.com#?#div:-abp-has(> .sponsored)',
    '~wiki.org##.advert',
  ].join('\n'));
  assert.equal(out.stats.cosmetic, 7);
  assert.deepEqual(out.cosmetic.hide, ['.ad-banner', '#sidebar-ad', '.advert']);
  assert.deepEqual(out.cosmetic.hideOn, { 'example.com': ['.promo'], 'news.com': ['div:has(> .sponsored)'] });
  assert.deepEqual(out.cosmetic.keepOn, { 'shop.example.com': ['.promo'], 'example.com': ['.ad-banner'], 'wiki.org': ['.advert'] });
  assert.deepEqual(out.cosmetic.keep, ['.legit-ad']);
});

test('a URL with # is a network filter, not cosmetic', () => {
  assert.equal(one('||example.com/page#ad').condition.urlFilter, '||example.com/page#ad');
});

test('CosmeticIndex picks the right selectors per site', () => {
  const idx = new CosmeticIndex().add(compile([
    '##.ad', '##.banner', 'example.com##.promo', 'shop.example.com#@#.promo', 'example.com#@#.banner',
    '@@||quiet.com^$generichide', 'quiet.com##.only-here', '@@||off.com^$elemhide', '#@#.legit', '##.legit', '##[id^="ad-"]',
  ].join('\n')).cosmetic);
  const tokens = ['.ad', '.banner', '.promo', '.only-here', '.legit'];
  const sel = (host) => selectorsOf(idx.cssForPage(host) + idx.cssForTokens(host, tokens)).sort();
  assert.deepEqual(sel('other.com'), ['.ad', '.banner', '[id^="ad-"]']);
  assert.deepEqual(sel('www.example.com'), ['.ad', '.promo', '[id^="ad-"]']);
  assert.deepEqual(sel('shop.example.com'), ['.ad', '[id^="ad-"]']);
  assert.deepEqual(sel('quiet.com'), ['.only-here']);
  assert.deepEqual(sel('off.com'), []);
});

test('generic selectors only go to pages that have their class or id', () => {
  const idx = new CosmeticIndex().add(compile('##.ad-box\n##div > #sponsor\n##a[href*="doubleclick"]').cosmetic);
  assert.deepEqual(selectorsOf(idx.cssForPage('a.com')), ['a[href*="doubleclick"]']);
  assert.deepEqual(selectorsOf(idx.cssForTokens('a.com', ['.ad-box'])), ['.ad-box']);
  assert.deepEqual(selectorsOf(idx.cssForTokens('a.com', ['#sponsor', '.other'])), ['div > #sponsor']);
  assert.equal(idx.cssForTokens('a.com', ['.nothing-here']), '');
  assert.equal(idx.usesTokens, true);
  assert.equal(new CosmeticIndex().add(compile('##.ad').cosmetic, { everyPage: true }).usesTokens, false);
});

test('genericToken finds a class or id the selector needs', () => {
  const cases = {
    '.ad-banner > img': '.ad-banner', 'div#Ad-Slot': '#ad-slot', 'div > .ad': '.ad', 'a[href] + #sp': '#sp',
    '[id^="ad-"]': null, 'a[href*=".ad"]': null, '.a, .b': null, '*:not(.x)': null, 'div:has(.ad)': null, '.ad\\:slot': null,
  };
  for (const [selector, token] of Object.entries(cases)) assert.equal(genericToken(selector), token, selector);
});

test('the index saves and loads as a plain bundle', () => {
  const idx = new CosmeticIndex().add(compile('##.ad\nexample.com##.promo\nfoo.*##.x\n##[data-ad]\nexample.com#@#.ad').cosmetic);
  const loaded = new CosmeticIndex(JSON.parse(JSON.stringify(idx.toBundle())));
  for (const host of ['example.com', 'foo.co.uk', 'other.org']) {
    assert.equal(loaded.cssForPage(host), idx.cssForPage(host));
    assert.equal(loaded.cssForTokens(host, ['.ad']), idx.cssForTokens(host, ['.ad']));
  }
  assert.equal(new CosmeticIndex({ v: 1, always: ['.x'] }).selectorCount, 0, 'an old bundle format is ignored');
  assert.equal(compile('__proto__##.x').stats.skipped, 1);
});

test('generic CSS is split into small chunks', () => {
  const idx = new CosmeticIndex().add(compile(Array.from({ length: 45 }, (_, i) => `##.ad-${i}`).join('\n')).cosmetic);
  const css = idx.cssForTokens('a.com', Array.from({ length: 45 }, (_, i) => `.ad-${i}`));
  assert.equal(css.match(/display: none/g).length, 3);
});

test('wildcard domains (site.*) are dropped from network rules but kept for hiding', () => {
  assert.deepEqual(one('||x.com^$domain=a.com|shell.*').condition.initiatorDomains, ['a.com']);
  const skipped = compile('||x.com^$domain=shell.*\n||x.com^$domain=a.com|~shell.*');
  assert.equal(skipped.stats.skipped, 2, 'all-wildcard includes, or a wildcard exclusion, make the filter unusable');
  const out = compile('a.com,softonic.*##.promo\n~softonic.*##.generic-ad');
  assert.equal(out.stats.skipped, 0);
  assert.deepEqual(out.cosmetic.hideOn, { 'a.com': ['.promo'], 'softonic.*': ['.promo'] });
  const idx = new CosmeticIndex().add(out.cosmetic);
  assert.match(idx.cssForPage('www.softonic.com'), /\.promo/);
  assert.match(idx.cssForPage('softonic.co.uk'), /\.promo/);
  assert.doesNotMatch(idx.cssForPage('softonic.example.com'), /\.promo/);
  assert.equal(idx.cssForTokens('softonic.de', ['.generic-ad']), '');
  assert.match(idx.cssForTokens('other.org', ['.generic-ad']), /generic-ad/);
});

test('selectors that could break the CSS around them are refused', () => {
  for (const bad of ['div[data-x', '.a/*', '*/ .b', '.c { color: red }', 'a:not(.x', 'a]', '[title="x]', 'p\\',
    'div:has(span:has(a))', 'li:has(> div:has(button))']) {
    assert.ok(selectorProblem(bad), `should refuse ${bad}`);
  }
  for (const good of ['div[data-x="a)b"]', 'a:not(.x):has(> span)', '[class*="ad["]', 'div:has(> a) + div:has(b)',
    '#ad\\:slot', 'ins.adsbygoogle[data-ad-slot]', 'div:not(:has(img))']) {
    assert.equal(selectorProblem(good), null, `should accept ${good}`);
  }
  const out = compile('##.ok\n##div[broken\n##.x { color: red }\n##div:has(a:has(b))\n##[style]:abp-contains(Join)');
  assert.deepEqual(out.cosmetic.hide, ['.ok']);
  assert.deepEqual(out.skipped.map((s) => s.reason), ['invalid selector', 'CSS style rules are not supported',
    'browsers don’t allow :has() inside :has()', 'procedural cosmetic filters are not supported']);
});

// ---- "!#if" blocks in uBlock Origin / AdGuard lists -------------------------

const { evalCondition } = require('../src/shared/filter-compiler.js');
const chromium = new Set(['env_chromium', 'env_mv3']);

test('!#if conditions are evaluated with !, &&, || and brackets', () => {
  assert.equal(evalCondition('env_chromium', chromium), true);
  assert.equal(evalCondition('env_firefox', chromium), false);
  assert.equal(evalCondition('!env_firefox', chromium), true);
  assert.equal(evalCondition('env_chromium && !ext_ubol', chromium), true);
  assert.equal(evalCondition('env_firefox || (env_chromium && env_mv3)', chromium), true);
  assert.equal(evalCondition('adguard', chromium), false);
  assert.equal(evalCondition('env_chromium &&', chromium), null);
  assert.equal(evalCondition('(env_chromium', chromium), null);
});

test('filters inside a false !#if block are left out, !#else flips it', () => {
  const text = [
    '||always.com^',
    '!#if env_firefox',
    '||firefox-only.com^',
    '!#else',
    '||not-firefox.com^',
    '!#endif',
    '!#if ext_ublock',
    'example.com##+js(set, a, 1)',
    '!#endif',
    '!#if env_chromium',
    '!#if !ext_ubol',
    '||nested.com^',
    '!#endif',
    '!#endif',
    '!#include extra.txt',
    '||after.com^',
  ].join('\n');
  const out = compile(text, { env: chromium });
  assert.equal(out.stats.skipped, 0, JSON.stringify(out.skipped));
  assert.deepEqual(out.rules.flatMap((r) => r.condition.requestDomains).sort(), ['after.com', 'always.com', 'nested.com', 'not-firefox.com']);
  const firefox = compile(text, { env: new Set(['env_firefox']) });
  assert.ok(firefox.rules.some((r) => r.condition.requestDomains.includes('firefox-only.com')));
  assert.ok(!firefox.rules.some((r) => r.condition.requestDomains.includes('not-firefox.com')));
});

test('an unreadable !#if condition skips its block, and stray !#endif lines are harmless', () => {
  const out = compile('!#if env_chromium &&\n||broken.com^\n!#endif\n!#endif\n||fine.com^', { env: chromium });
  assert.deepEqual(out.rules.flatMap((r) => r.condition.requestDomains), ['fine.com']);
});
