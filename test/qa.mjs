// QA suite: functional edge cases and security checks beyond test/e2e.mjs.
// Loads Muffle into Chromium; every hostname points at a local server.
//
//   npm install && npx playwright install chromium
//   npm run test:qa
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { compile } = require('../src/shared/filter-compiler.js');

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8765;
const LISTS = `http://localhost:${PORT}/lists`;
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

// ---------------------------------------------------------------------------
// Test site
// ---------------------------------------------------------------------------

const page = (body, head = '') => `<!doctype html><html><head><meta charset="utf-8"><title>QA</title>${head}</head><body>${body}</body></html>`;
const GPT = '<script src="http://securepubads.g.doubleclick.net/tag/js/gpt.js"></script>';

const PAGES = {
  'site.test/': page('<ins class="adsbygoogle" style="display:block;height:90px">ad</ins><p>Article</p>', GPT),
  'site.test/frames': page(
    `<iframe id="xo" src="http://frame.test/inner"></iframe><iframe id="blank"></iframe>
     <script>const d = document.getElementById('blank').contentDocument;
       d.open(); d.write('<ins class="adsbygoogle" style="display:block;height:50px">ad</ins>'); d.close();</script>`,
  ),
  'frame.test/inner': page('<ins class="adsbygoogle" style="display:block;height:50px">ad</ins>'),
  'www.site2.test/': page('<p>site two</p>', GPT),
  'news.site2.test/': page('<p>news on site two</p>', GPT),
  'site.test/picker': page(
    `<div id="wrap" style="padding:30px"><div class="card" style="padding:30px;background:#e2e8f0">
       <span class="inner" style="display:inline-block;width:220px;height:70px;background:#7dd3fc">thing</span></div></div>`,
  ),
  'site.test/css': page('<div class="ok-5">5</div><div class="ok-25">25</div><div class="ok-39">39</div><div class="has-style">styled?</div>'),
  'wild.test/': page('<div class="wildcard-ad">wildcard</div><div class="entity-ad">entity</div>'),
  'other.test/': page('<div class="entity-ad">entity</div>'),
};

const LIST_FILES = {
  'sample.txt': '! Title: Sample\n||listblocked.test^\n',
  'xss.txt': '[Adblock Plus 2.0]\n! Title: <img src=x onerror="document.title=\'pwned\'">Evil list\n||evil-ads.test^\n',
  'css.txt': ['! Title: Malformed selectors', '##div[data-broken', '##.comment-start/*', '##*/ .comment-end', '##.has-style { color: red }',
    ...Array.from({ length: 40 }, (_, i) => `##.ok-${i}`)].join('\n'),
  'wild.txt': '! Title: Wildcards\nwild.test,other.*##.wildcard-ad\nother.*##.entity-ad\n',
  'flaky.txt': '! Title: Flaky\n||flaky-ads.test^\n',
  'overflow.txt': ['! Title: Overflow', ...Array.from({ length: 30000 }, (_, i) => `/overflow-path-${i}/*`),
    ...Array.from({ length: 10 }, (_, i) => `@@||exception-${i}.test/ok.js`)].join('\n'),
  'slow.txt': '! Title: Slow\n||slow-ads.test^\n',
};
const hits = {};

const server = http.createServer((req, res) => {
  const host = (req.headers.host || '').split(':')[0];
  const { pathname } = new URL(req.url, 'http://x');
  hits[pathname] = (hits[pathname] || 0) + 1;
  if (pathname.startsWith('/lists/')) {
    const name = pathname.slice(7);
    if (name === 'flaky.txt' && hits[pathname] > 1) return res.writeHead(500).end('server error');
    if (name === 'huge.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      const chunk = ('! padding ' + 'x'.repeat(90) + '\n').repeat(10000); // ~1 MB
      for (let i = 0; i < 35; i++) res.write(chunk);
      return res.end();
    }
    const body = LIST_FILES[name];
    if (!body) return res.writeHead(404).end();
    const send = () => res.writeHead(200, { 'content-type': 'text/plain' }).end(body);
    return name === 'slow.txt' ? setTimeout(send, 800) : send();
  }
  const html = PAGES[host + pathname];
  if (html) return res.writeHead(200, { 'content-type': 'text/html' }).end(html);
  if (pathname.endsWith('.js')) {
    return res.writeHead(200, { 'content-type': 'application/javascript' })
      .end(`(window.__loaded = window.__loaded || []).push(${JSON.stringify(host + pathname)});`);
  }
  if (pathname.endsWith('.gif')) return res.writeHead(200, { 'content-type': 'image/gif' }).end(GIF);
  res.writeHead(404).end();
});
await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'muffle-qa-'));
const launch = () =>
  chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: true,
    viewport: { width: 1100, height: 760 },
    args: [
      `--disable-extensions-except=${root}`,
      `--load-extension=${root}`,
      `--host-resolver-rules=MAP * 127.0.0.1:${PORT}, EXCLUDE localhost`,
      '--disable-features=HttpsUpgrades,HttpsFirstBalancedMode',
    ],
  });
let context = await launch();

const results = [];
async function check(id, name, fn) {
  try {
    await fn();
    results.push({ id, name, ok: true });
    console.log(`ok    ${id}  ${name}`);
  } catch (err) {
    results.push({ id, name, ok: false, error: err.message });
    console.log(`FAIL  ${id}  ${name}\n        ${err.message.split('\n').slice(0, 4).join('\n        ')}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 8000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (_) {}
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

let sw = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
const extensionId = new URL(sw.url()).host;
const extUrl = (p) => `chrome-extension://${extensionId}/${p}`;
await waitFor(async () => {
  const { lists } = await sw.evaluate(() => chrome.storage.local.get('lists'));
  return lists && lists[0].lastAttempt;
}, 20000, 'first-run setup');

let ext = await context.newPage(); // an extension page to send settings messages from
await ext.goto(extUrl('src/options/options.html'));
const send = (message) => ext.evaluate((m) => chrome.runtime.sendMessage(m), message);
const storage = (keys) => sw.evaluate((k) => chrome.storage.local.get(k), keys);
const dynamicRules = () => sw.evaluate(() => chrome.declarativeNetRequest.getDynamicRules());

const tab = await context.newPage();
let failed = [];
tab.on('requestfailed', (r) => failed.push({ url: r.url(), error: r.failure() && r.failure().errorText }));
const blocked = (part) => failed.some((f) => f.url.includes(part) && f.error === 'net::ERR_BLOCKED_BY_CLIENT');
async function visit(url, p = tab) {
  failed = [];
  await p.goto(url, { waitUntil: 'load' });
  await sleep(350);
}
const display = (sel, p = tab) => p.evaluate((s) => getComputedStyle(document.querySelector(s)).display, sel);
const tabIdOf = (urlPart) => sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => (t.url || '').includes(u)).id, urlPart);

async function addList(file) {
  const res = await send({ type: 'options:addList', url: `${LISTS}/${file}` });
  if (!res.ok) throw new Error(res.error);
  const list = res.lists.find((l) => l.url.endsWith(file));
  await waitFor(async () => {
    const { lists } = await storage('lists');
    const l = lists.find((x) => x.id === list.id);
    return l && !l.updating && (l.updated || l.error) && l.lastAttempt;
  }, 20000, `list ${file}`);
  await sleep(300);
  return list.id;
}
const removeList = (id) => send({ type: 'options:removeList', id });
const myFilters = async () => (await storage('myFilters')).myFilters || '';
const setMyFilters = (text) => send({ type: 'options:saveMyFilters', text });

/**
 * Send runtime messages from the content-script world of a tab, exactly as a content
 * script (or a page that had taken one over) would.
 */
const messagesFromContentScript = (tabId, messages) =>
  sw.evaluate(
    async ({ tabId, messages }) => {
      const [r] = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'ISOLATED',
        args: [messages],
        func: async (list) => {
          const out = [];
          for (const m of list) {
            out.push(await chrome.runtime.sendMessage(m).then((r) => r || null, (e) => 'refused: ' + e.message));
          }
          return out;
        },
      });
      return r.result;
    },
    { tabId, messages },
  );

// Closed shadow roots are invisible to page scripts; the DevTools protocol can still see them.
async function pickerQuery(p, predicate) {
  const cdp = await context.newCDPSession(p);
  const { root: doc } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const walk = (n, f) => {
    if (f(n)) return n;
    for (const c of [...(n.children || []), ...(n.shadowRoots || [])]) {
      const hit = walk(c, f);
      if (hit) return hit;
    }
    return null;
  };
  const host = walk(doc, (n) => n.nodeName === 'MUFFLE-PICKER');
  if (!host) return { cdp, node: null };
  const textOf = (n) => (n.children || []).map((c) => (c.nodeType === 3 ? c.nodeValue : textOf(c))).join('');
  return { cdp, node: walk(host.shadowRoots[0], (n) => predicate(n, textOf)) };
}
async function pickerClick(p, label) {
  const { cdp, node } = await pickerQuery(p, (n, text) => n.nodeName === 'BUTTON' && text(n).trim() === label);
  if (!node) throw new Error(`picker button "${label}" not found`);
  const { model } = await cdp.send('DOM.getBoxModel', { nodeId: node.nodeId });
  const q = model.content;
  await p.mouse.click((q[0] + q[4]) / 2, (q[1] + q[5]) / 2);
  await sleep(150);
}
async function pickerProp(p, predicate, fnBody) {
  const { cdp, node } = await pickerQuery(p, predicate);
  if (!node) return null;
  const { object } = await cdp.send('DOM.resolveNode', { nodeId: node.nodeId });
  const { result } = await cdp.send('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: `function () { ${fnBody} }`, returnByValue: true });
  return result.value;
}
const pickerValue = (p) => pickerProp(p, (n) => n.nodeName === 'INPUT', 'return this.value');
const classOf = (n) => { const a = n.attributes || []; const i = a.indexOf('class'); return i === -1 ? '' : a[i + 1]; };
const pickerCount = (p) => pickerProp(p, (n) => n.nodeName === 'SPAN' && classOf(n).split(' ').includes('count'), 'return this.textContent');
const pickerHideDisabled = (p) => pickerProp(p, (n, t) => n.nodeName === 'BUTTON' && t(n).trim() === 'Hide', 'return this.disabled');
const pickerOpen = (p) => p.evaluate(() => !!document.querySelector('muffle-picker'));
async function openPicker(url) {
  await visit(url);
  const tabId = await tabIdOf(url);
  const res = await send({ type: 'popup:pick', tabId });
  if (!res.ok) throw new Error(res.error);
  await waitFor(() => pickerOpen(tab), 3000, 'picker');
  return tabId;
}
async function clickElement(selector) {
  const box = await tab.locator(selector).boundingBox();
  await tab.mouse.move(box.x + 15, box.y + 15);
  await tab.mouse.click(box.x + 15, box.y + 15);
  await sleep(200);
}

// ---------------------------------------------------------------------------
// Functional
// ---------------------------------------------------------------------------

await check('F1', 'ad slots are hidden inside cross-origin iframes', async () => {
  await visit('http://site.test/frames');
  const frame = await waitFor(() => tab.frames().find((f) => f.url().includes('frame.test')), 3000, 'iframe');
  await waitFor(async () => (await frame.evaluate(() => getComputedStyle(document.querySelector('ins')).display)) === 'none', 3000, 'hidden in iframe');
});

await check('F2', 'ad slots are hidden inside script-written about:blank iframes', async () => {
  const frame = tab.frames().find((f) => f.url() === 'about:blank');
  assert.ok(frame, 'no about:blank frame');
  await waitFor(async () => (await frame.evaluate(() => getComputedStyle(document.querySelector('ins')).display)) === 'none', 3000, 'hidden in about:blank frame');
});

await check('F3', 'pausing covers subdomains; resuming from a subdomain lifts it', async () => {
  await visit('http://www.site2.test/');
  assert.ok(blocked('gpt.js'));
  try {
  let reloaded = tab.waitForEvent('load');
  const r1 = await send({ type: 'popup:setPaused', tabId: await tabIdOf('www.site2.test'), paused: true });
  await reloaded;
  assert.deepEqual((await storage('paused')).paused, ['site2.test']);
  assert.equal(r1.paused, true);
  await visit('http://news.site2.test/');
  assert.ok(!blocked('gpt.js'), 'subdomain should be paused too');
  reloaded = tab.waitForEvent('load');
  const r2 = await send({ type: 'popup:setPaused', tabId: await tabIdOf('news.site2.test'), paused: false });
  await reloaded;
  assert.equal(r2.paused, false);
  assert.deepEqual((await storage('paused')).paused, []);
  await visit('http://www.site2.test/');
  assert.ok(blocked('gpt.js'));
  } finally {
    await send({ type: 'options:removePaused', site: 'site2.test' });
  }
});

await check('F4', 'a My filters exception (@@) overrides the built-in lists', async () => {
  await setMyFilters('@@||doubleclick.net^\n');
  await visit('http://site.test/');
  assert.ok(!blocked('gpt.js'), 'gpt.js should load');
  await setMyFilters('');
  await visit('http://site.test/');
  assert.ok(blocked('gpt.js'));
});

await check('F5', 'toolbar badge shows the number of blocked requests', async () => {
  await visit('http://site.test/');
  const tabId = await tabIdOf('site.test/');
  // Chrome records blocked requests a moment after the fact, so give the count a second to land.
  const { badge, stats } = await waitFor(async () => {
    const b = await sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);
    const st = await send({ type: 'popup:stats', tabId });
    return b && st.total ? { badge: b, stats: st } : null;
  }, 3000, 'blocked count');
  assert.equal(badge, String(stats.total));
  assert.equal(stats.total, 1);
});

await check('F6', 'a failed list update keeps the last good copy working', async () => {
  const id = await addList('flaky.txt');
  const has = async () => (await dynamicRules()).some((r) => (r.condition.requestDomains || []).includes('flaky-ads.test'));
  assert.ok(await has(), 'rules installed after first download');
  const before = (await storage('lists')).lists.find((l) => l.id === id).lastAttempt;
  await send({ type: 'options:updateLists', ids: [id] });
  await waitFor(async () => (await storage('lists')).lists.find((l) => l.id === id).lastAttempt > before, 8000, 'second attempt');
  await sleep(300);
  const list = (await storage('lists')).lists.find((l) => l.id === id);
  assert.match(list.error, /HTTP 500/);
  assert.ok(await has(), 'rules must survive the failed update');
  await ext.reload();
  await ext.waitForSelector('#lists .row');
  const row = await ext.$$eval('#lists .row', (rows) => rows.find((r) => r.innerText.includes('Flaky')).innerText);
  assert.match(row, /Couldn’t update: download failed \(HTTP 500\)\. Using the copy from/);
  globalThis.flakyId = id;
});

await check('F7', 'switching a list off and on re-applies it without downloading again', async () => {
  const id = globalThis.flakyId;
  const has = async () => (await dynamicRules()).some((r) => (r.condition.requestDomains || []).includes('flaky-ads.test'));
  const downloads = hits['/lists/flaky.txt'];
  await send({ type: 'options:setList', id, enabled: false });
  assert.ok(!(await has()), 'rules removed when off');
  await send({ type: 'options:setList', id, enabled: true });
  assert.ok(await has(), 'rules back when on');
  assert.equal(hits['/lists/flaky.txt'], downloads, 'no new download');
  await removeList(id);
});

await check('F8', 'a list too big for the browser keeps its exceptions and says so', async () => {
  const id = await addList('overflow.txt');
  try {
  const range = await waitFor(async () => ((await storage('listRanges')).listRanges || {})[id], 20000, 'rules installed');
  assert.ok(range.active < range.total, `active ${range.active} of ${range.total}`);
  const rules = await dynamicRules();
  const exceptions = rules.filter((r) => r.action.type === 'allow' && /exception-\d/.test(r.condition.urlFilter || ''));
  assert.equal(exceptions.length, 10, 'all exceptions kept');
  await ext.reload();
  await ext.waitForSelector('#lists .row');
  const row = await ext.$$eval('#lists .row', (rows) => rows.find((r) => r.innerText.includes('Overflow')).innerText);
  assert.match(row, /Part of it didn’t fit under the browser’s rule limit/);
  } finally {
    await removeList(id);
  }
});

await check('F9', 'element picker: Bigger, Smaller, invalid selectors, whole-page guard, Escape', async () => {
  await openPicker('http://site.test/picker');
  await clickElement('.inner');
  assert.ok(await pickerOpen(tab), 'picker closed after the click');
  assert.equal(await pickerValue(tab), 'span.inner');
  await pickerClick(tab, 'Bigger');
  assert.equal(await pickerValue(tab), 'div.card');
  await pickerClick(tab, 'Smaller');
  assert.equal(await pickerValue(tab), 'span.inner');
  const { cdp, node } = await pickerQuery(tab, (n) => n.nodeName === 'INPUT');
  await cdp.send('DOM.focus', { nodeId: node.nodeId });
  await tab.keyboard.press('Control+A');
  await tab.keyboard.type('div[');
  assert.equal(await pickerCount(tab), 'That isn’t a valid CSS selector');
  assert.equal(await pickerHideDisabled(tab), true);
  await tab.keyboard.press('Control+A');
  await tab.keyboard.type('body');
  assert.equal(await pickerCount(tab), 'That would hide the whole page');
  assert.equal(await pickerHideDisabled(tab), true);
  await tab.keyboard.press('Escape');
  await waitFor(async () => !(await pickerOpen(tab)), 2000, 'picker closed');
  assert.equal(await myFilters(), '');
});

await check('F10', 'popup and settings work from the keyboard', async () => {
  await visit('http://site.test/');
  const tabId = await tabIdOf('site.test/');
  const popup = await context.newPage();
  await popup.goto(extUrl(`src/popup/popup.html?tabId=${tabId}`));
  await popup.waitForSelector('#summary:not(:empty)');
  await popup.keyboard.press('Tab');
  await popup.keyboard.press('Tab');
  assert.equal(await popup.evaluate(() => document.activeElement.id), 'toggle');
  assert.notEqual(await popup.evaluate(() => getComputedStyle(document.activeElement).outlineStyle), 'none', 'focus ring visible');
  const reloaded = tab.waitForEvent('load');
  await popup.keyboard.press('Space');
  await reloaded;
  assert.deepEqual((await storage('paused')).paused, ['site.test']);
  const back = tab.waitForEvent('load');
  await popup.keyboard.press('Space');
  await back;
  assert.deepEqual((await storage('paused')).paused, []);
  await popup.close();

  await ext.reload();
  await ext.waitForSelector('#rulesets .switch');
  await ext.focus('#rulesets .switch');
  await ext.keyboard.press('Space');
  await waitFor(async () => !(await sw.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets())).includes('ads'), 3000, 'ads off');
  await ext.waitForSelector('#rulesets .switch[aria-checked="false"]');
  assert.equal(await ext.evaluate(() => document.activeElement.dataset.key), 'ruleset:ads', 'focus kept on the switch');
  await ext.keyboard.press('Space');
  await waitFor(async () => (await sw.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets())).includes('ads'), 3000, 'ads on');
});

await check('F11', 'filters with a wildcard domain (site.*) still apply to their other sites', async () => {
  const id = await addList('wild.txt');
  await visit('http://wild.test/');
  const wildcard = await display('.wildcard-ad');
  await visit('http://other.test/');
  const entity = await display('.entity-ad');
  await removeList(id);
  assert.deepEqual({ wildcard, entity }, { wildcard: 'none', entity: 'none' });
});

await check('F12', 'a list removed while downloading leaves nothing behind', async () => {
  const res = await send({ type: 'options:addList', url: `${LISTS}/slow.txt` });
  const id = res.lists.find((l) => l.url.endsWith('slow.txt')).id;
  await sleep(200);
  await removeList(id);
  await sleep(1500);
  const keys = Object.keys(await storage(null)).filter((k) => k.endsWith(':' + id));
  assert.deepEqual(keys, []);
});

// ---------------------------------------------------------------------------
// Security
// ---------------------------------------------------------------------------

await check('S1', 'settings can’t be changed from a content script (page) context', async () => {
  await visit('http://site.test/');
  const tabId = await tabIdOf('site.test/');
  const attempts = await messagesFromContentScript(tabId, [
    { type: 'options:saveMyFilters', text: '@@*$document' },
    { type: 'options:addList', url: 'https://evil.test/list.txt' },
    { type: 'options:setRuleset', id: 'ads', enabled: false },
    { type: 'options:state' },
  ]);
  assert.equal(attempts.length, 4);
  for (const a of attempts) assert.ok(!a || !a.ok, `accepted: ${JSON.stringify(a)}`);
  assert.equal(await myFilters(), '');
  assert.ok(!(await storage('lists')).lists.some((l) => l.url.includes('evil.test')));
  assert.ok((await sw.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets())).includes('ads'));
});

await check('S2', 'web pages have no channel to Muffle', async () => {
  const reach = await tab.evaluate(async (id) => {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) return 'no runtime API';
    try {
      return await chrome.runtime.sendMessage(id, { type: 'options:state' });
    } catch (e) {
      return 'refused';
    }
  }, extensionId);
  assert.ok(reach === 'no runtime API' || reach === 'refused', String(reach));
});

await check('S3', 'HTML in list titles and filters is shown as text, never run', async () => {
  const id = await addList('xss.txt');
  await setMyFilters('<img src=x onerror="document.title=1">##.x\n');
  await ext.reload();
  await ext.waitForSelector('#lists .row');
  const info = await ext.evaluate(() => ({
    title: document.title,
    imgs: document.querySelectorAll('main img').length,
    listText: document.querySelector('#lists').innerText.includes('<img src=x onerror='),
    problemText: document.querySelector('#problems').innerText.includes('<img src=x'),
  }));
  await removeList(id);
  await setMyFilters('');
  assert.deepEqual(info, { title: 'Muffle settings', imgs: 0, listText: true, problemText: true });
});

await check('S4', 'pages can’t drive the element picker with synthetic events', async () => {
  await openPicker('http://site.test/picker');
  await clickElement('.inner');
  await tab.evaluate(() => {
    const host = document.querySelector('muffle-picker');
    for (const key of ['Enter', 'Escape']) host.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  await sleep(600);
  const filters = await myFilters();
  const stillOpen = await pickerOpen(tab);
  if (stillOpen) await tab.keyboard.press('Escape');
  await setMyFilters('');
  assert.ok(!filters.includes('span.inner'), `page-made Enter saved a filter: ${filters.trim()}`);
  assert.ok(stillOpen, 'page-made Escape closed the picker');
});

await check('S5', 'malformed selectors from a list can’t break other hiding rules or add styles', async () => {
  const id = await addList('css.txt');
  await visit('http://site.test/css');
  const shown = await tab.evaluate(() => ['.ok-5', '.ok-25', '.ok-39'].map((s) => getComputedStyle(document.querySelector(s)).display));
  const color = await tab.evaluate(() => getComputedStyle(document.querySelector('.has-style')).color);
  await removeList(id);
  assert.deepEqual(shown, ['none', 'none', 'none'], 'later selectors must still hide');
  assert.notEqual(color, 'rgb(255, 0, 0)', 'no style injection');
});

await check('S6', 'element-picker filters always use the page’s own site', async () => {
  await visit('http://site.test/');
  const [res] = await messagesFromContentScript(await tabIdOf('site.test/'), [
    { type: 'picker:add', selector: '.qa-binding', hostname: 'bank.test', site: 'bank.test' },
  ]);
  const filters = await myFilters();
  await setMyFilters('');
  assert.equal(res && res.filter, 'site.test##.qa-binding');
  assert.ok(!filters.includes('bank.test'));
});

await check('S7', 'lists must come over https (plain http only from this computer)', async () => {
  const res = await send({ type: 'options:addList', url: 'http://lists.test/sample.txt' });
  if (res.ok) {
    const added = res.lists.find((l) => l.url === 'http://lists.test/sample.txt');
    if (added) await removeList(added.id);
  }
  assert.ok(!res.ok, 'plain-http list from another computer was accepted');
  assert.match(res.error, /https/);
  const local = await send({ type: 'options:addList', url: `${LISTS}/sample.txt` });
  assert.ok(local.ok, local.error);
  await removeList(local.lists.find((l) => l.url.endsWith('sample.txt')).id);
});

await check('S8', 'oversized lists are refused instead of exhausting memory', async () => {
  const id = await addList('huge.txt');
  const list = (await storage('lists')).lists.find((l) => l.id === id);
  await removeList(id);
  assert.match(String(list.error), /too large/);
});

await check('S9', 'hostile filter text compiles quickly (no catastrophic backtracking)', async () => {
  const inputs = {
    'one 5 MB line': '||' + 'a'.repeat(5_000_000),
    '200k dollar signs': '/ad' + '$'.repeat(200_000),
    '200k hashes': 'a' + '#'.repeat(200_000),
    'deep parentheses': '##' + ':not('.repeat(50_000) + 'a' + ')'.repeat(50_000),
    '100k-domain list': Array.from({ length: 100_000 }, (_, i) => `d${i}.com`).join(',') + '##.ad',
    'long domain chain': '||' + 'a.'.repeat(1_000_000) + 'com^',
    '200k domain= entries': '||x.com^$domain=' + Array.from({ length: 200_000 }, (_, i) => `s${i}.com`).join('|'),
  };
  const slow = [];
  for (const [name, text] of Object.entries(inputs)) {
    const t = performance.now();
    compile(text);
    const ms = performance.now() - t;
    if (ms > 1500) slow.push(`${name}: ${Math.round(ms)} ms`);
  }
  assert.deepEqual(slow, []);
});

await check('S10', 'extension pages: no inline script, no eval, default security policy', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  assert.equal(manifest.content_security_policy, undefined);
  assert.equal(manifest.externally_connectable, undefined);
  for (const file of ['src/popup/popup.html', 'src/options/options.html']) {
    const html = fs.readFileSync(path.join(root, file), 'utf8');
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), `${file} has an inline script`);
    assert.ok(!/\son[a-z]+=/i.test(html), `${file} has an inline event handler`);
  }
  const code = ['src/background.js', 'src/content/content.js', 'src/content/picker.js', 'src/popup/popup.js', 'src/options/options.js', 'src/shared/filter-compiler.js']
    .map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
  assert.ok(!/\beval\(|new Function\(/.test(code), 'eval or new Function used');
});

await check('S11', 'sites can’t detect Muffle by probing its files', async () => {
  await visit('http://site.test/');
  assert.ok(blocked('gpt.js'), 'Muffle must be running for this check to mean anything');
  const probe = await tab.evaluate(async (id) => {
    try {
      const r = await fetch(`chrome-extension://${id}/src/surrogates/noop.js`);
      return `readable (${r.status})`;
    } catch (_) {
      return 'blocked';
    }
  }, extensionId);
  assert.equal(probe, 'blocked');
});

await check('S12', 'message names like "constructor" aren’t treated as commands', async () => {
  assert.equal((await send({ type: 'options:state' })).ok, true, 'Muffle must be answering');
  const answers = [];
  for (const type of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    answers.push(await send({ type }).then((r) => r || null, () => null));
  }
  assert.deepEqual(answers, [null, null, null, null]);
});

await check('S13', 'nothing about browsing history is stored', async () => {
  const dump = JSON.stringify(await storage(null));
  for (const visited of ['http://site.test', 'news.site2.test', 'frame.test', 'wild.test']) {
    assert.ok(!dump.includes(visited), `storage mentions ${visited}`);
  }
});

await check('F13', 'settings and blocking survive a browser restart', async () => {
  await send({ type: 'options:addPaused', site: 'example.com' });
  await setMyFilters('||mytracker.test^\n');
  await send({ type: 'options:setRuleset', id: 'trackers', enabled: false });
  await context.close();
  context = await launch();
  sw = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
  await sleep(1500);
  const enabled = await sw.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets());
  const rules = await sw.evaluate(() => chrome.declarativeNetRequest.getDynamicRules());
  ext = await context.newPage();
  await ext.goto(extUrl('src/options/options.html'));
  const p = await context.newPage();
  const fails = [];
  p.on('requestfailed', (r) => fails.push(r.url()));
  await p.goto('http://site.test/', { waitUntil: 'load' });
  await sleep(300);
  await send({ type: 'options:removePaused', site: 'example.com' });
  await setMyFilters('');
  await send({ type: 'options:setRuleset', id: 'trackers', enabled: true });
  assert.deepEqual(enabled, ['ads']);
  assert.ok(rules.some((r) => r.id === 1 && r.condition.requestDomains.includes('example.com')), 'paused rule');
  assert.ok(rules.some((r) => (r.condition.requestDomains || []).includes('mytracker.test')), 'My filters rule');
  assert.ok(fails.some((u) => u.includes('gpt.js')), 'still blocking after restart');
});

await context.close();
server.close();
fs.rmSync(profile, { recursive: true, force: true });

const bad = results.filter((r) => !r.ok);
console.log(`\n${results.length - bad.length} passed, ${bad.length} failed`);
fs.writeFileSync(path.join(root, 'test', 'qa-results.json'), JSON.stringify(results, null, 2));
process.exit(bad.length ? 1 : 0);
