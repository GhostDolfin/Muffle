// Regional lists: loads Muffle into a German-language Chromium and checks that
// the catalogue's lists appear, the German one is switched on, a list falls back
// to its mirror when its address fails, and "!#if" blocks are honoured.
// Every hostname is pointed at a local server, so nothing leaves the machine.
//
//   npm install && npx playwright install chromium
//   npm run test:regional
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalog = JSON.parse(readFileSync(path.join(root, 'filters', 'catalog.json'), 'utf8'));
const PORT = 8767;
const LOCAL = `http://localhost:${PORT}`;

const GERMAN_LIST = `[Adblock Plus 2.0]
! Title: Test German list
||werbung.test^
!#if env_firefox
||firefox-only.test^
!#else
||not-firefox.test^
!#endif
!#if ext_ublock
||ublock-only.test^
!#endif
##.anzeige
`;

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Nachrichten</title></head><body>
<h1>Nachrichten</h1>
<div class="anzeige" style="height:40px">ANZEIGE</div>
<script src="http://werbung.test/ad.js"></script>
<script src="http://firefox-only.test/a.js"></script>
<script src="http://not-firefox.test/b.js"></script>
<script src="http://ublock-only.test/c.js"></script>
</body></html>`;

const hits = {};
const server = http.createServer((req, res) => {
  const host = (req.headers.host || '').split(':')[0];
  const { pathname } = new URL(req.url, 'http://x');
  hits[pathname] = (hits[pathname] || 0) + 1;
  if (host === 'nachrichten.test' && pathname === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
  if (pathname === '/mirror/de.txt') return res.writeHead(200, { 'content-type': 'text/plain' }).end(GERMAN_LIST);
  if (pathname === '/broken/de.txt') return res.writeHead(503).end('down');
  if (pathname.endsWith('.js')) {
    return res.writeHead(200, { 'content-type': 'application/javascript' }).end(`(window.__loaded = window.__loaded || []).push(${JSON.stringify(host)});`);
  }
  res.writeHead(404).end();
});
await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));

const context = await chromium.launchPersistentContext('', {
  channel: 'chromium',
  headless: true,
  locale: 'de-DE',
  args: [
    `--disable-extensions-except=${root}`,
    `--load-extension=${root}`,
    '--lang=de-DE',
    '--accept-lang=de-DE,de',
    `--host-resolver-rules=MAP * 127.0.0.1:${PORT}, EXCLUDE localhost`,
    '--disable-features=HttpsUpgrades,HttpsFirstBalancedMode',
  ],
});

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(['ok', name]);
    console.log('ok  ', name);
  } catch (err) {
    results.push(['FAIL', name, err]);
    console.log('FAIL', name, '\n     ', err.message.split('\n').join('\n      '));
  }
}
const waitFor = async (fn, ms = 10000, step = 100) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, step));
  }
  throw new Error('timed out waiting');
};

try {
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker');
  const extUrl = (p) => `chrome-extension://${new URL(sw.url()).host}/${p}`;
  const storage = (key) => sw.evaluate((k) => chrome.storage.local.get(k), key);
  const listById = async (id) => (await storage('lists')).lists.find((l) => l.id === id);

  await check('every catalogue list is offered, and the German one is on for a German browser', async () => {
    const { regionalAuto } = await waitFor(() => storage('regionalAuto').then((s) => s.regionalAuto && s));
    assert.ok(regionalAuto.languages.includes('de'), JSON.stringify(regionalAuto));
    assert.ok(regionalAuto.enabled.includes('region-deu'), JSON.stringify(regionalAuto));
    assert.ok(regionalAuto.enabled.length <= 3);
    const { lists } = await storage('lists');
    const regional = lists.filter((l) => l.region);
    assert.equal(regional.length, catalog.regional.length);
    assert.equal(lists[0].id, 'easylist', 'EasyList stays first, so it gets the rule budget first');
    assert.ok(regional.find((l) => l.id === 'region-deu').enabled);
    assert.ok(!regional.find((l) => l.id === 'region-fra').enabled);
  });

  await check('a list whose address fails is downloaded from its mirror', async () => {
    await sw.evaluate(async ({ broken, mirror }) => {
      const { lists } = await chrome.storage.local.get('lists');
      for (const l of lists) if (l.id === 'region-deu') Object.assign(l, { url: broken, mirrors: [mirror], updated: 0, error: null, lastAttempt: 0 });
      await chrome.storage.local.set({ lists });
    }, { broken: `${LOCAL}/broken/de.txt`, mirror: `${LOCAL}/mirror/de.txt` });
    const options = await context.newPage();
    await options.goto(extUrl('src/options/options.html'));
    await options.evaluate(() => chrome.runtime.sendMessage({ type: 'options:updateLists', ids: ['region-deu'] }));
    const list = await waitFor(async () => {
      const l = await listById('region-deu');
      return l.updated ? l : null;
    });
    assert.equal(list.error, null);
    assert.ok(hits['/broken/de.txt'] >= 1, 'tried the main address first');
    assert.ok(hits['/mirror/de.txt'] >= 1, 'then the mirror');
    await options.close();
  });

  await check('the regional list blocks and hides, keeping only the !#if blocks for this browser', async () => {
    const page = await context.newPage();
    const failed = [];
    page.on('requestfailed', (r) => failed.push(new URL(r.url()).hostname));
    await waitFor(async () => {
      failed.length = 0;
      await page.goto('http://nachrichten.test/');
      await page.waitForTimeout(300);
      return failed.includes('werbung.test');
    });
    const loaded = await page.evaluate(() => window.__loaded || []);
    assert.ok(failed.includes('werbung.test'), 'plain filter blocks');
    assert.ok(failed.includes('not-firefox.test'), 'the !#else branch applies in Chromium');
    assert.ok(loaded.includes('firefox-only.test'), 'the Firefox-only block is left out');
    assert.ok(loaded.includes('ublock-only.test'), 'the uBlock-only block is left out');
    const display = await waitFor(() => page.$eval('.anzeige', (el) => getComputedStyle(el).display).then((d) => (d === 'none' ? d : null)));
    assert.equal(display, 'none');
    await page.close();
  });

  await check('settings page shows the regional lists in their own group', async () => {
    const options = await context.newPage();
    await options.goto(extUrl('src/options/options.html'));
    await options.waitForSelector('#regional-lists .row');
    const info = await options.evaluate(() => ({
      open: document.querySelector('#regional').open,
      rows: document.querySelectorAll('#regional-lists .row').length,
      mainRows: [...document.querySelectorAll('#lists .row .row-title')].map((e) => e.textContent),
      count: document.querySelector('#regional-count').textContent,
      german: [...document.querySelectorAll('#regional-lists .row')].find((r) => r.innerText.includes('EasyList Germany')).innerText,
    }));
    assert.ok(info.open, 'opens when one of its lists is on');
    assert.equal(info.rows, catalog.regional.length);
    assert.ok(!info.mainRows.some((t) => /Germany|Liste AR/.test(t)), 'regional lists are not mixed into the main group');
    assert.match(info.count, /on/);
    assert.match(info.german, /For German, Luxembourgish,? and Romansh sites/);
    await options.close();
  });

  await check('switching a regional list off stops it blocking', async () => {
    const options = await context.newPage();
    await options.goto(extUrl('src/options/options.html'));
    await options.evaluate(() => chrome.runtime.sendMessage({ type: 'options:setList', id: 'region-deu', enabled: false }));
    await options.close();
    const page = await context.newPage();
    await waitFor(async () => {
      await page.goto('http://nachrichten.test/');
      await page.waitForTimeout(300);
      return (await page.evaluate(() => window.__loaded || [])).includes('werbung.test');
    });
    await page.close();
  });
} finally {
  await context.close();
  server.close();
}

const failures = results.filter((r) => r[0] === 'FAIL');
console.log(`\n${results.length - failures.length} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
