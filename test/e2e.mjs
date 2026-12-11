// End-to-end test: loads Muffle into Chromium and checks every feature against
// a local test site. Every hostname is pointed at a local server, so nothing
// leaves the machine.
//
//   npm install && npx playwright install chromium
//   npm run test:e2e
import http from 'node:http';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const shots = path.join(root, 'test', 'screenshots');
mkdirSync(shots, { recursive: true });

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Muffle test page</title>
<style>body{font:16px system-ui;margin:24px;max-width:760px} .slot{margin:12px 0}</style>
<script>window.dataLayer = [];</script>
<script src="http://securepubads.g.doubleclick.net/tag/js/gpt.js"></script>
<script src="http://cdn.content.test/app.js"></script>
<script src="http://www.googletagmanager.com/gtm.js?id=GTM-TEST"></script>
</head><body>
<h1>Local news</h1>
<p>An article about the harbour bridge. The council met on Tuesday.</p>
<ins class="adsbygoogle slot" style="display:block;width:300px;height:250px;background:#fcd34d">ADSENSE SLOT</ins>
<div class="promo slot" style="height:60px;background:#f0abfc">Promo box</div>
<div class="list-hidden slot" style="height:40px;background:#fda4af">Hidden by the subscribed list</div>
<div class="never-hidden slot" style="height:40px;background:#bbf7d0">Hidden everywhere except this site</div>
<div id="sidebar-thing" class="slot" style="width:240px;height:120px;background:#7dd3fc">Annoying sidebar thing</div>
<img id="pixel" src="http://pixel.mytracker.test/p.gif" width="1" height="1">
<script src="http://ads.listblocked.test/ad.js"></script>
<script>dataLayer.push({ event: 'buy', eventCallback: function () { window.cbFired = true; } });</script>
</body></html>`;

const SAMPLE_LIST = `[Adblock Plus 2.0]
! Title: Sample test list
! Expires: 2 days
||listblocked.test^
##.list-hidden
##.never-hidden
site.test#@#.never-hidden
||x.com^$popup
/regex-not-supported/
`;

const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

const server = http.createServer((req, res) => {
  const host = (req.headers.host || '').split(':')[0];
  const { pathname } = new URL(req.url, 'http://x');
  if (host === 'site.test' && pathname === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
  if (pathname.endsWith('.txt')) return res.writeHead(200, { 'content-type': 'text/plain' }).end(SAMPLE_LIST);
  if (pathname.endsWith('.js')) {
    return res
      .writeHead(200, { 'content-type': 'application/javascript' })
      .end(`(window.__loaded = window.__loaded || []).push(${JSON.stringify(host + pathname)});`);
  }
  if (pathname.endsWith('.gif')) return res.writeHead(200, { 'content-type': 'image/gif' }).end(GIF);
  res.writeHead(404).end();
});
const PORT = 8765;
await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));

const context = await chromium.launchPersistentContext('', {
  channel: 'chromium',
  headless: true,
  viewport: { width: 1100, height: 760 },
  args: [
    `--disable-extensions-except=${root}`,
    `--load-extension=${root}`,
    `--host-resolver-rules=MAP * 127.0.0.1:${PORT}, EXCLUDE localhost`, // every host -> our server
    '--disable-features=HttpsUpgrades,HttpsFirstBalancedMode',
  ],
});

const results = [];
const pageErrors = [];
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
const waitFor = async (fn, ms = 8000, step = 100) => {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, step));
  }
  throw new Error('timed out waiting');
};
const watch = (p, label) => {
  p.on('pageerror', (e) => pageErrors.push(`${label}: ${e.message}`));
  p.on('console', (m) => m.type() === 'error' && pageErrors.push(`${label} console: ${m.text()}`));
  return p;
};

try {
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker');
  const extensionId = new URL(sw.url()).host;
  const extUrl = (p) => `chrome-extension://${extensionId}/${p}`;

  await check('extension installs and sets itself up', async () => {
    // onInstalled: settings, rulesets, then the first EasyList download attempt (no network here)
    const lists = await waitFor(async () => {
      const { lists } = await sw.evaluate(() => chrome.storage.local.get('lists'));
      return lists && lists[0].lastAttempt ? lists : null;
    }, 15000);
    const enabled = await sw.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets());
    assert.deepEqual(enabled.sort(), ['ads', 'trackers']);
    assert.equal(lists[0].id, 'easylist');
    assert.equal(lists[0].error, 'the server couldn’t be reached');
  });

  const page = watch(await context.newPage(), 'test page');
  let failed = [];
  page.on('requestfailed', (r) => failed.push({ url: r.url(), error: r.failure() && r.failure().errorText }));
  const blocked = (part) => failed.some((f) => f.url.includes(part) && f.error === 'net::ERR_BLOCKED_BY_CLIENT');
  const loaded = () => page.evaluate(() => window.__loaded || []);
  const display = (selector) => page.evaluate((s) => getComputedStyle(document.querySelector(s)).display, selector);
  const reload = async () => {
    failed = [];
    await page.goto('http://site.test/', { waitUntil: 'load' });
    await page.waitForTimeout(400);
  };
  await reload();
  const tabId = await sw.evaluate(async () => (await chrome.tabs.query({ url: 'http://site.test/*' }))[0].id);

  await check('ad server requests are blocked, normal ones load', async () => {
    assert.ok(blocked('securepubads.g.doubleclick.net/tag/js/gpt.js'), JSON.stringify(failed));
    assert.ok((await loaded()).includes('cdn.content.test/app.js'));
  });

  await check('empty ad slots are hidden', async () => {
    assert.equal(await display('ins.adsbygoogle'), 'none');
    assert.equal(await display('.promo'), 'block');
  });

  await check('Tag Manager is swapped for the stand-in and callbacks still fire', async () => {
    const result = await page.evaluate(() => ({ cb: window.cbFired, gtm: typeof window.google_tag_manager }));
    assert.deepEqual(result, { cb: true, gtm: 'object' });
    assert.ok(!(await loaded()).some((u) => u.includes('googletagmanager')));
  });

  const popup = watch(await context.newPage(), 'popup');
  await popup.setViewportSize({ width: 320, height: 400 });
  const openPopup = async () => {
    await popup.goto(extUrl(`src/popup/popup.html?tabId=${tabId}`));
    await popup.waitForFunction(() => /Blocked|Nothing|Paused|doesn’t/.test(document.body.innerText));
  };

  await check('popup shows the count and what was blocked', async () => {
    await openPopup();
    const summary = await popup.textContent('#summary');
    assert.match(summary, /^Blocked \d+ requests? on this page$/);
    const names = await popup.$$eval('.source-name', (els) => els.map((e) => e.textContent));
    assert.ok(names.includes('doubleclick.net'), names.join());
    assert.ok(names.includes('googletagmanager.com'), names.join());
    await popup.screenshot({ path: path.join(shots, 'popup.png') });
    await popup.emulateMedia({ colorScheme: 'dark' });
    await popup.screenshot({ path: path.join(shots, 'popup-dark.png') });
    await popup.emulateMedia({ colorScheme: 'light' });
  });

  await check('pausing a site lets everything load, resuming blocks again', async () => {
    const reloaded = page.waitForEvent('load');
    await popup.click('#toggle');
    await reloaded;
    await page.waitForTimeout(400);
    assert.equal(await popup.getAttribute('#toggle', 'aria-checked'), 'false');
    assert.ok((await loaded()).includes('securepubads.g.doubleclick.net/tag/js/gpt.js'));
    assert.equal(await display('ins.adsbygoogle'), 'block');
    const { paused } = await sw.evaluate(() => chrome.storage.local.get('paused'));
    assert.deepEqual(paused, ['site.test']);
    await popup.screenshot({ path: path.join(shots, 'popup-paused.png') });

    failed = [];
    const reloadedAgain = page.waitForEvent('load');
    await popup.click('#toggle');
    await reloadedAgain;
    await page.waitForTimeout(400);
    assert.ok(blocked('doubleclick.net'));
    assert.equal(await display('ins.adsbygoogle'), 'none');
  });

  await check('unsupported pages get a clear message', async () => {
    const other = await context.newPage();
    await other.goto('about:blank');
    const blankId = await sw.evaluate(async () => (await chrome.tabs.query({})).find((t) => !t.url).id);
    const p = watch(await context.newPage(), 'popup (blank)');
    await p.setViewportSize({ width: 320, height: 300 });
    await p.goto(extUrl(`src/popup/popup.html?tabId=${blankId}`));
    await p.waitForSelector('#note:not([hidden])');
    assert.match(await p.textContent('#note'), /doesn’t run on browser pages/);
    await p.close();
    await other.close();
  });

  const options = watch(await context.newPage(), 'options');
  await options.goto(extUrl('src/options/options.html'));
  await options.waitForSelector('#lists .row');

  await check('My filters block and hide, and report lines they cannot use', async () => {
    await options.fill('#my-filters', '! my rules\n||mytracker.test^\nsite.test##.promo\n||x.com^$popup\n');
    await options.click('#save-filters');
    await options.waitForFunction(() => document.querySelector('#save-status').textContent.startsWith('Saved'));
    assert.equal(await options.textContent('#save-status'), 'Saved. 2 of 3 filters in use.');
    const problems = await options.$$eval('#problems li', (els) => els.map((e) => e.innerText.replace(/\s+/g, ' ')));
    assert.deepEqual(problems, ['Line 4 ||x.com^$popup Unsupported option "popup"']);
    await reload();
    assert.ok(blocked('pixel.mytracker.test/p.gif'), JSON.stringify(failed));
    assert.equal(await display('.promo'), 'none');
  });

  await check('a subscribed list downloads, compiles and applies', async () => {
    await options.fill('#list-url', `http://localhost:${PORT}/sample-list.txt`);
    await options.click('#add-list button[type=submit]');
    await options.waitForFunction(
      () => [...document.querySelectorAll('#lists .row')].some((r) => r.innerText.includes('Sample test list') && /Updated/.test(r.innerText)),
      null,
      { timeout: 10000 },
    );
    const row = await options.$$eval('#lists .row', (rows) => rows.find((r) => r.innerText.includes('Sample test list')).innerText);
    assert.match(row, /4 filters in use/);
    await reload();
    assert.ok(blocked('ads.listblocked.test/ad.js'), JSON.stringify(failed));
    assert.equal(await display('.list-hidden'), 'none');
    assert.equal(await display('.never-hidden'), 'block'); // site-specific exception
    await options.screenshot({ path: path.join(shots, 'options.png'), fullPage: true });
    await options.emulateMedia({ colorScheme: 'dark' });
    await options.screenshot({ path: path.join(shots, 'options-dark.png'), fullPage: true });
    await options.emulateMedia({ colorScheme: 'light' });
  });

  await check('switching built-in Ads off stops blocking and hiding', async () => {
    await options.click('#rulesets .row:first-child .switch');
    await waitFor(async () => !(await sw.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets())).includes('ads'));
    await reload();
    assert.ok((await loaded()).includes('securepubads.g.doubleclick.net/tag/js/gpt.js'));
    assert.equal(await display('ins.adsbygoogle'), 'block');
    await options.click('#rulesets .row:first-child .switch');
    await waitFor(async () => (await sw.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets())).includes('ads'));
    await reload();
    assert.ok(blocked('doubleclick.net'));
  });

  await check('paused sites can be added and removed in settings', async () => {
    await options.fill('#paused-site', 'https://www.Example.com/some/page');
    await options.click('#add-paused button[type=submit]');
    await options.waitForFunction(() => document.querySelector('#paused').innerText.includes('example.com'));
    await options.fill('#paused-site', 'not a site');
    await options.click('#add-paused button[type=submit]');
    await options.waitForSelector('#paused-error:not([hidden])');
    assert.equal(await options.textContent('#paused-error'), 'Enter a site like example.com');
    await options.click('#paused button');
    await options.waitForFunction(() => document.querySelector('#paused').innerText.includes('No paused sites'));
  });

  await check('element picker saves a filter and hides the element', async () => {
    await openPopup();
    await popup.click('#pick');
    await page.waitForFunction(() => !!document.querySelector('muffle-picker'));
    const box = await page.locator('#sidebar-thing').boundingBox();
    await page.mouse.move(box.x + 30, box.y + 30);
    await page.mouse.click(box.x + 30, box.y + 30);
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(shots, 'picker.png') });
    await page.keyboard.press('Enter');
    await waitFor(async () => (await display('#sidebar-thing')) === 'none');
    const { myFilters } = await sw.evaluate(() => chrome.storage.local.get('myFilters'));
    assert.ok(myFilters.includes('site.test###sidebar-thing'), myFilters);
    await page.waitForFunction(() => !document.querySelector('muffle-picker'), null, { timeout: 4000 });
    await reload();
    assert.equal(await display('#sidebar-thing'), 'none');
    // the options page picked up the new filter by itself
    await options.waitForFunction(() => document.querySelector('#my-filters').value.includes('site.test###sidebar-thing'));
  });

  await check('no errors in pages or the console', async () => {
    const relevant = pageErrors.filter((e) => !/ERR_BLOCKED_BY_CLIENT|Failed to load resource/.test(e));
    assert.deepEqual(relevant, []);
  });
} finally {
  await context.close();
  server.close();
}

const failures = results.filter((r) => r[0] === 'FAIL');
console.log(`\n${results.length - failures.length} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
