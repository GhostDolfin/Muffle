/*
 * Muffle content script. Runs in every frame as soon as it starts loading.
 *
 * 1. Says hello: the background injects this site's hiding CSS (as a user
 *    stylesheet, which pages can't override) and says whether generic hiding
 *    applies here.
 * 2. If it does, reports the class names and ids that appear on the page: once
 *    its HTML has loaded, then as they're added. The background answers by
 *    injecting only the generic rules that need one of them, instead of all ~41,000.
 * 3. Tells the popup when the page was loaded, so it can count blocked requests.
 */
(() => {
  'use strict';
  const api = globalThis.browser ?? globalThis.chrome;
  if (!api || !api.runtime || !api.runtime.id) return;

  const MAX_TOKENS = 50000; // pages that invent more class names than this get no more reports
  const BATCH = 2000;
  const INTERVAL = 250; // ms between reports; each one makes the page restyle, so not too often
  const LOADING_RESCAN = 500; // ms between scans while a slow page is still loading
  const seen = new Set();
  let pending = [];
  let ready = false; // the background said generic hiding applies here
  let observer = null;
  let timer = 0;
  let loadingTimer = 0;
  let lastFlush = 0;

  function add(token) {
    if (token.length > 257 || seen.has(token) || seen.size >= MAX_TOKENS) return;
    seen.add(token);
    pending.push(token);
  }

  function collect(el) {
    if (el.id && typeof el.id === 'string') add('#' + el.id.toLowerCase());
    const classes = el.classList;
    if (classes) for (let i = 0; i < classes.length; i++) add('.' + classes[i].toLowerCase());
  }

  function collectTree(root) {
    if (!root) return;
    collect(root);
    if (root.firstElementChild) for (const el of root.querySelectorAll('[id],[class]')) collect(el);
  }

  function flush() {
    clearTimeout(timer);
    timer = 0;
    lastFlush = performance.now();
    if (!ready || !pending.length) return;
    const tokens = pending.splice(0, BATCH);
    api.runtime.sendMessage({ type: 'frame:tokens', tokens }).catch(stop);
    if (pending.length) schedule();
  }

  function schedule() {
    if (timer || !ready || !pending.length) return;
    timer = setTimeout(flush, Math.max(0, INTERVAL - (performance.now() - lastFlush)));
  }

  function stop() {
    ready = false;
    clearTimeout(loadingTimer);
    if (observer) observer.disconnect();
    observer = null;
    pending = [];
  }

  // Watching every element while the HTML is parsed costs more than it saves, so:
  // while the page loads, scan it now and then (only slow pages get a second look);
  // once its HTML is in, scan it once and from then on follow changes as they happen.
  function scanWhileLoading() {
    if (!ready || document.readyState !== 'loading') return;
    collectTree(document.documentElement);
    flush();
    loadingTimer = setTimeout(scanWhileLoading, LOADING_RESCAN);
  }

  function onLoaded() {
    if (!ready) return;
    clearTimeout(loadingTimer);
    collectTree(document.documentElement);
    flush();
    observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'attributes') collect(record.target);
        else for (const node of record.addedNodes) if (node.nodeType === 1) collectTree(node);
      }
      schedule();
    });
    observer.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'id'] });
  }

  api.runtime
    .sendMessage({ type: 'frame:hello' })
    .then((res) => {
      if (!res || !res.generic) return stop(); // paused, no generic hiding here, or not a web page
      ready = true;
      if (document.readyState === 'loading') {
        loadingTimer = setTimeout(scanWhileLoading, LOADING_RESCAN);
        document.addEventListener('DOMContentLoaded', onLoaded, { once: true });
      } else {
        onLoaded();
      }
    })
    .catch(stop); // the extension was reloaded or the frame went away

  if (window === window.top) {
    api.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (message && message.type === 'page:info') {
        sendResponse({ timeOrigin: performance.timeOrigin, url: location.href });
      }
    });
  }
})();
