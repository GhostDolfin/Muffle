// Performance measurements: what Muffle costs on a heavy page, how fast filter lists
// compile and install, and how much memory and storage it uses.
//
//   npm run test:perf
//   npm run test:perf -- --lists ~/lists   (a folder with easylist.txt, easyprivacy.txt,
//                                          fanboy-annoyance.txt; synthetic lists otherwise)
//   other options: --runs N (page loads per setup), --ext <folder> (another copy of Muffle),
//                  --out <file> (where to write the JSON results)
//
// Everything is served from this machine, so the time Muffle saves by not downloading
// ads on a real network is not part of these numbers; they show its overhead.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { compile } = require('../src/shared/filter-compiler.js');

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null);
const root = arg('--ext') ? path.resolve(arg('--ext')) : repo;
const OUT = arg('--out') || path.join(repo, 'test', 'perf-results.json');
const PORT = 8790;
const DEBUG_PORT = 9340;
const RUNS = Number(arg('--runs')) || 7;
const listsDir = arg('--lists');

// ---- lists ------------------------------------------------------------------

function syntheticList(seed) {
  const lines = ['[Adblock Plus 2.0]', `! Title: Synthetic ${seed}`];
  for (let i = 0; i < 20000; i++) lines.push(`||ad${i}.net${seed}${i % 97}.com^$third-party`);
  for (let i = 0; i < 6000; i++) lines.push(`/banner-${seed}-${i}/*$image`);
  for (let i = 0; i < 12000; i++) lines.push(`##.ad-${seed}-${i}`);
  for (let i = 0; i < 15000; i++) lines.push(`site${i % 2000}.com##.sponsor-${seed}-${i}`);
  return lines.join('\n');
}
const LIST_NAMES = ['easylist', 'easyprivacy', 'fanboy-annoyance'];
const LISTS = Object.fromEntries(
  LIST_NAMES.map((name, i) => [name, listsDir ? fs.readFileSync(path.join(listsDir.replace(/^~/, os.homedir()), `${name}.txt`), 'utf8') : syntheticList(i)]),
);

// ---- heavy test page ----------------------------------------------------------

const CLASSES = ['article-body', 'para', 'nav-item', 'card', 'thumb', 'byline', 'meta', 'related', 'footer-link', 'tag'];
function articlePage() {
  const parts = [];
  for (let i = 0; i < 3000; i++) {
    const cls = `${CLASSES[i % CLASSES.length]} ${CLASSES[(i * 7) % CLASSES.length]}-${i % 13}`;
    parts.push(i % 3 ? `<span class="${cls}">word ${i}</span>` : `<div class="${cls}"><p>Paragraph ${i} of the article text.</p></div>`);
    if (i % 150 === 0) parts.push(i % 300 ? `<div id="div-gpt-ad-${i}" style="height:90px">ad</div>` : `<ins class="adsbygoogle" style="display:block;height:90px">ad</ins>`);
  }
  const third = ['securepubads.g.doubleclick.net/tag/js/gpt.js', 'pagead2.googlesyndication.com/pagead/js/adsbygoogle.js',
    'static.criteo.net/js/ld/publishertag.js', 'cdn.taboola.com/libtrc/site/loader.js', 'www.google-analytics.com/analytics.js',
    'static.hotjar.com/c/hotjar-1.js', 'c.amazon-adsystem.com/aax2/apstag.js', 'widgets.outbrain.com/outbrain.js',
    'sb.scorecardresearch.com/beacon.js', 'cdn.segment.com/analytics.js'];
  const scripts = [];
  for (let i = 0; i < 20; i++) scripts.push(`<script async src="http://${third[i % third.length]}?n=${i}"></script>`);
  for (let i = 0; i < 20; i++) scripts.push(`<script async src="http://cdn.content.test/asset-${i}.js"></script>`);
  const frames = Array.from({ length: 6 }, (_, i) => `<iframe src="http://frame-${i}.test/embed" width="300" height="120"></iframe>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Heavy article</title>${scripts.join('')}</head><body>
<ins class="adsbygoogle" id="probe" style="display:block;height:90px">ad</ins>
<div class="${LIST_ONLY_CLASS}" id="probe2" style="height:90px">ad</div>
<script>
  for (const [id, key] of [['probe', '__hiddenAt'], ['probe2', '__listHiddenAt']]) {
    (function poll() {
      const el = document.getElementById(id);
      if (el && getComputedStyle(el).display === 'none') window[key] = performance.now();
      else requestAnimationFrame(poll);
    })();
  }
</script>
${frames}${parts.join('')}</body></html>`;
}
function embedPage(i) {
  return `<!doctype html><body>${Array.from({ length: 300 }, (_, j) => `<div class="embed-${j % 9}">item ${j}</div>`).join('')}<ins class="adsbygoogle">ad ${i}</ins></body>`;
}
// A second ad slot that only a subscribed list's generic rule hides (not a built-in one),
// to time that path separately.
const BUILTIN_HIDE = new Set(JSON.parse(fs.readFileSync(path.join(root, 'rules/ads.cosmetic.json'), 'utf8')).hide);
const LIST_ONLY_CLASS = compile(LISTS.easylist).cosmetic.hide.find((x) => /^\.[a-zA-Z][\w-]*$/.test(x) && !BUILTIN_HIDE.has(x)).slice(1);
const ARTICLE = articlePage();

const server = http.createServer((req, res) => {
  const host = (req.headers.host || '').split(':')[0];
  const { pathname } = new URL(req.url, 'http://x');
  if (pathname.startsWith('/lists/')) {
    const body = LISTS[pathname.slice(7).replace(/\.txt$/, '')];
    return body ? res.writeHead(200, { 'content-type': 'text/plain' }).end(body) : res.writeHead(404).end();
  }
  if (host === 'news.test') return res.writeHead(200, { 'content-type': 'text/html' }).end(ARTICLE);
  if (pathname === '/embed') return res.writeHead(200, { 'content-type': 'text/html' }).end(embedPage(host));
  if (pathname === '/fetch') return res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' }).end('ok');
  if (pathname.endsWith('.js')) return res.writeHead(200, { 'content-type': 'application/javascript' }).end('void 0;');
  res.writeHead(200).end('');
});
await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));

// ---- helpers ----------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};
async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(100);
  }
}

async function launch(withExtension) {
  const args = [
    `--host-resolver-rules=MAP * 127.0.0.1:${PORT}, EXCLUDE localhost`,
    '--disable-features=HttpsUpgrades,HttpsFirstBalancedMode',
    `--remote-debugging-port=${DEBUG_PORT}`,
  ];
  if (withExtension) args.push(`--disable-extensions-except=${root}`, `--load-extension=${root}`);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'muffle-perf-'));
  const context = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, viewport: { width: 1280, height: 900 }, args });
  let sw = null;
  if (withExtension) {
    sw = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
    await waitFor(async () => (await sw.evaluate(() => chrome.storage.local.get('lists'))).lists?.[0]?.lastAttempt, 20000, 'setup');
  }
  return { context, sw, profile };
}

/** DevTools connection to the extension's service worker, for heap measurements. */
async function workerHeap(extensionId) {
  const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
  const target = targets.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${extensionId}/`));
  if (!target) return null;
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let id = 0;
  const call = (method, params = {}) =>
    new Promise((resolve) => {
      const my = ++id;
      const onMessage = (event) => {
        const msg = JSON.parse(event.data);
        if (msg.id === my) {
          ws.removeEventListener('message', onMessage);
          resolve(msg.result);
        }
      };
      ws.addEventListener('message', onMessage);
      ws.send(JSON.stringify({ id: my, method, params }));
    });
  await call('HeapProfiler.collectGarbage');
  const heap = await call('Runtime.getHeapUsage');
  ws.close();
  return heap.usedSize;
}

async function loadArticle(context) {
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  const metric = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
  let started = 0;
  let failedCount = 0;
  page.on('request', () => started++);
  page.on('requestfailed', (r) => r.failure()?.errorText === 'net::ERR_BLOCKED_BY_CLIENT' && failedCount++);
  const before = await metric();
  await page.goto('http://news.test/article', { waitUntil: 'load' });
  await sleep(600);
  const after = await metric();
  const nav = await page.evaluate(() => {
    const n = performance.getEntriesByType('navigation')[0];
    return { dcl: n.domContentLoadedEventEnd, load: n.loadEventEnd, hiddenAt: window.__hiddenAt ?? null, listHiddenAt: window.__listHiddenAt ?? null, fcp: performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? null };
  });
  const result = {
    domContentLoaded: nav.dcl,
    load: nav.load,
    firstPaint: nav.fcp,
    adHiddenAt: nav.hiddenAt,
    listAdHiddenAt: nav.listHiddenAt,
    styleRecalc: (after.RecalcStyleDuration - before.RecalcStyleDuration) * 1000,
    layout: (after.LayoutDuration - before.LayoutDuration) * 1000,
    script: (after.ScriptDuration - before.ScriptDuration) * 1000,
    pageHeapMB: after.JSHeapUsedSize / 1e6,
    requests: started,
    blocked: failedCount,
  };
  await page.close();
  return result;
}

async function measurePages(context, label) {
  await loadArticle(context); // warm-up
  const runs = [];
  for (let i = 0; i < RUNS; i++) runs.push(await loadArticle(context));
  const out = { label };
  for (const key of Object.keys(runs[0])) out[key] = median(runs.map((r) => r[key]).filter((v) => v !== null));
  return out;
}

async function fetchLoop(context) {
  const page = await context.newPage();
  await page.goto('http://news.test/article', { waitUntil: 'domcontentloaded' });
  const ms = await page.evaluate(async () => {
    const t = performance.now();
    for (let i = 0; i < 300; i++) await fetch(`http://cdn.content.test/fetch?i=${i}`);
    return performance.now() - t;
  });
  await page.close();
  return ms;
}

// ---- run ---------------------------------------------------------------------------

const report = { lists: listsDir ? 'real' : 'synthetic', runs: RUNS, pages: [], lists: {}, background: {} };

// Compile speed in Node (same code the extension runs)
for (const name of LIST_NAMES) {
  const times = [];
  let out;
  for (let i = 0; i < 5; i++) {
    const t = performance.now();
    out = compile(LISTS[name]);
    times.push(performance.now() - t);
  }
  report.lists[name] = { lines: LISTS[name].split('\n').length, filters: out.stats.filters, skipped: out.stats.skipped, rules: out.rules.length, compileMs: median(times) };
}

// A: no extension
{
  const { context, profile } = await launch(false);
  report.pages.push(await measurePages(context, 'A. no extension'));
  report.background.fetchLoopNoExtensionMs = await fetchLoop(context);
  await context.close();
  fs.rmSync(profile, { recursive: true, force: true });
}

// B and C: Muffle
{
  const { context, sw, profile } = await launch(true);
  const extensionId = new URL(sw.url()).host;
  // Chrome stops an idle extension worker and starts a new one later, so after setup
  // everything goes through an extension page, which stays put.
  const ext = await context.newPage();
  await ext.goto(`chrome-extension://${extensionId}/src/options/options.html`);
  const inExt = (fn, arg) => ext.evaluate(fn, arg);
  report.background.heapBuiltInMB = (await workerHeap(extensionId)) / 1e6;
  report.pages.push(await measurePages(context, 'B. Muffle, built-in lists'));

  for (const name of LIST_NAMES) {
    const t = Date.now();
    const url = `http://localhost:${PORT}/lists/${name}.txt`;
    const res = await ext.evaluate((u) => chrome.runtime.sendMessage({ type: 'options:addList', url: u }), url);
    if (!res.ok) throw new Error(res.error);
    const id = res.lists.find((l) => l.url === url).id; // not endsWith: the built-in EasyList ends the same way
    await waitFor(async () => ((await inExt(() => chrome.storage.local.get('listRanges'))).listRanges || {})[id], 60000, `install ${name}`);
    report.lists[name].installMs = Date.now() - t;
  }
  const ranges = (await inExt(() => chrome.storage.local.get('listRanges'))).listRanges;
  report.background.dynamicRules = Object.values(ranges).reduce((n, r) => n + r.active, 0);
  report.background.ruleLimit = await inExt(() => chrome.declarativeNetRequest.MAX_NUMBER_OF_DYNAMIC_RULES);
  report.background.storageMB = (await inExt(async () => JSON.stringify(await chrome.storage.local.get(null)).length)) / 1e6;

  report.pages.push(await measurePages(context, 'C. Muffle + EasyList, EasyPrivacy, Fanboy'));
  report.background.heapWithListsMB = (await workerHeap(extensionId)) / 1e6;
  report.background.fetchLoopWithListsMs = await fetchLoop(context);

  // Popup and settings render times with all lists on
  const tabPage = await context.newPage();
  await tabPage.goto('http://news.test/article', { waitUntil: 'load' });
  const tabId = await inExt(async () => (await chrome.tabs.query({})).find((t) => (t.url || '').includes('news.test')).id);
  const popupTimes = [];
  const optionsTimes = [];
  for (let i = 0; i < 5; i++) {
    const p = await context.newPage();
    let t = Date.now();
    await p.goto(`chrome-extension://${extensionId}/src/popup/popup.html?tabId=${tabId}`);
    await p.waitForFunction(() => /^Blocked/.test(document.querySelector('#summary').textContent));
    popupTimes.push(Date.now() - t);
    t = Date.now();
    await p.goto(`chrome-extension://${extensionId}/src/options/options.html`);
    await p.waitForFunction(() => document.querySelectorAll('#lists .row').length >= 7);
    optionsTimes.push(Date.now() - t);
    await p.close();
  }
  report.background.popupReadyMs = median(popupTimes);
  report.background.settingsReadyMs = median(optionsTimes);

  // Cold start: stop the service worker, then time how soon a new page's ads are hidden
  const cdp = await context.newCDPSession(tabPage);
  await cdp.send('ServiceWorker.enable');
  const cold = [];
  for (let i = 0; i < 3; i++) {
    await cdp.send('ServiceWorker.stopAllWorkers');
    await sleep(500);
    const r = await loadArticle(context);
    cold.push(r.adHiddenAt);
  }
  report.background.coldStartAdHiddenAtMs = median(cold);
  await context.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
server.close();

// ---- print ---------------------------------------------------------------------------

const ms = (v) => (v == null ? '–' : `${Math.round(v)} ms`);
console.log(`\nPage: heavy article (3,000 elements, 6 cross-site iframes, 40 third-party scripts). Median of ${RUNS} loads.\n`);
console.log('Setup'.padEnd(44), 'DOM ready', '  Load', '  Ad hidden', ' List ad hidden', ' Style', ' Layout', ' Blocked');
for (const p of report.pages) {
  console.log(p.label.padEnd(44), ms(p.domContentLoaded).padStart(9), ms(p.load).padStart(7), ms(p.adHiddenAt).padStart(10),
    ms(p.listAdHiddenAt).padStart(15), ms(p.styleRecalc).padStart(6), ms(p.layout).padStart(7), `${p.blocked}/${p.requests}`.padStart(8));
}
console.log(`\nLists (${report.lists === undefined ? '' : listsDir ? 'real' : 'synthetic'}):`);
for (const [name, l] of Object.entries(report.lists)) {
  console.log(`  ${name.padEnd(17)} ${String(l.filters).padStart(6)} filters -> ${String(l.rules).padStart(5)} browser rules, compile ${ms(l.compileMs)}, download+compile+install ${ms(l.installMs)}`);
}
const b = report.background;
console.log(`\nBackground: ${b.dynamicRules} of ${b.ruleLimit} dynamic rules used, storage ${b.storageMB.toFixed(1)} MB`);
console.log(`  worker memory: ${b.heapBuiltInMB.toFixed(1)} MB built-in only, ${b.heapWithListsMB.toFixed(1)} MB with all three lists`);
console.log(`  300 fetches: ${ms(b.fetchLoopNoExtensionMs)} without Muffle, ${ms(b.fetchLoopWithListsMs)} with all lists`);
console.log(`  popup ready ${ms(b.popupReadyMs)}, settings ready ${ms(b.settingsReadyMs)}, ad hidden after a cold worker start ${ms(b.coldStartAdHiddenAtMs)}`);
fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
