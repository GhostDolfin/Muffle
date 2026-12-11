/*
 * Muffle element picker. Injected into the page when you choose
 * "Hide an element" in the popup: point at something, click it, adjust the
 * selection, and Muffle saves a "site##selector" filter to My filters.
 *
 * The UI lives in a closed shadow root so the page's CSS can't touch it,
 * and only real (trusted) clicks are accepted.
 */
(() => {
  'use strict';
  const api = globalThis.browser ?? globalThis.chrome;
  if (window.__mufflePickerOpen) return;
  window.__mufflePickerOpen = true;

  const site = location.hostname.replace(/^www\d*\./, '');

  const STYLE = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    .target, .box { position: fixed; pointer-events: none; border-radius: 3px; }
    .target { border: 2px solid #14b8a6; background: rgba(20, 184, 166, 0.18); }
    .box { border: 1px dashed #14b8a6; background: rgba(20, 184, 166, 0.10); }
    .tag {
      position: absolute; left: -2px; bottom: calc(100% + 4px); max-width: 360px;
      padding: 3px 7px; border-radius: 6px; background: #141b1a; color: #e4ece9;
      font: 500 11px/1.3 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .target.low .tag { bottom: auto; top: calc(100% + 4px); }
    .bar {
      position: fixed; left: 50%; bottom: 20px; transform: translateX(-50%);
      width: min(560px, calc(100vw - 24px)); pointer-events: auto;
      padding: 12px 14px; border-radius: 14px; background: #141b1a; color: #e4ece9;
      box-shadow: 0 12px 40px rgba(6, 14, 12, 0.45), 0 0 0 1px rgba(149, 164, 160, 0.22);
      font: 400 13px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    }
    .row { display: flex; align-items: center; gap: 8px; }
    .mark { flex: none; width: 22px; height: 22px; border-radius: 50%; background: #0f766e; position: relative; }
    .mark::after { content: ""; position: absolute; left: 5px; right: 5px; top: 9px; height: 4px; border-radius: 2px; background: #fff; }
    .text { flex: 1; min-width: 0; display: flex; flex-direction: column; }
    .title { font-weight: 600; font-size: 13.5px; }
    .hint, .count { color: #95a4a0; font-size: 12px; }
    .count.bad { color: #fca5a5; }
    .edit { margin-top: 10px; display: flex; flex-direction: column; gap: 8px; }
    .selector {
      width: 100%; padding: 8px 10px; border-radius: 8px; outline: none;
      border: 1px solid rgba(149, 164, 160, 0.3); background: rgba(149, 164, 160, 0.1); color: #e4ece9;
      font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .selector:focus { border-color: #14b8a6; }
    .spacer { flex: 1; }
    button {
      font: 600 12.5px/1 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; cursor: pointer;
      padding: 8px 12px; border-radius: 8px; border: 1px solid rgba(149, 164, 160, 0.3);
      background: transparent; color: #e4ece9;
    }
    button:hover:not(:disabled) { background: rgba(149, 164, 160, 0.14); }
    button.primary { background: #0f766e; border-color: #0f766e; color: #fff; }
    button.primary:hover:not(:disabled) { background: #0d8a80; }
    button:disabled { opacity: 0.45; cursor: default; }
    button:focus-visible, .selector:focus-visible { outline: 2px solid #5eead4; outline-offset: 2px; }
  `;

  const host = document.createElement('muffle-picker');
  host.style.cssText =
    'all: initial !important; position: fixed !important; inset: 0 !important; display: block !important;' +
    'z-index: 2147483647 !important; pointer-events: none !important;';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `
    <style>${STYLE}</style>
    <div class="boxes"></div>
    <div class="target" hidden><div class="tag"></div></div>
    <div class="bar" role="dialog" aria-label="Muffle element picker">
      <div class="row">
        <div class="mark" aria-hidden="true"></div>
        <div class="text">
          <span class="title">Click the thing you want gone</span>
          <span class="hint">Press Esc to cancel</span>
        </div>
        <button data-act="cancel">Cancel</button>
      </div>
      <div class="edit" hidden>
        <input class="selector" spellcheck="false" autocomplete="off" aria-label="CSS selector of what to hide">
        <div class="row">
          <span class="count" aria-live="polite"></span>
          <span class="spacer"></span>
          <button data-act="smaller" title="Go back to a smaller part">Smaller</button>
          <button data-act="bigger" title="Include the surrounding box">Bigger</button>
          <button data-act="hide" class="primary">Hide</button>
        </div>
      </div>
    </div>`;
  (document.documentElement || document).appendChild(host);

  const $ = (selector) => root.querySelector(selector);
  const ui = {
    boxes: $('.boxes'), target: $('.target'), tag: $('.tag'), title: $('.title'), hint: $('.hint'),
    edit: $('.edit'), input: $('.selector'), count: $('.count'),
    hide: $('[data-act="hide"]'), bigger: $('[data-act="bigger"]'), smaller: $('[data-act="smaller"]'),
  };

  let hovered = null; // element under the pointer
  let selected = null; // element the user clicked (then adjusted with Bigger/Smaller)
  let trail = []; // where "Smaller" goes back to
  let frame = 0;

  // ---- choosing a selector -------------------------------------------------

  /** Class names like "css-1q2w3e" or "xh8yej3" change on every deploy; skip them. */
  function looksGenerated(token) {
    if (/^(css|sc|jsx|svelte|emotion|tw|chakra)-/i.test(token)) return true;
    const digits = (token.match(/\d/g) || []).length;
    return token.length >= 6 && !/[-_]/.test(token) && digits >= 2 && digits < token.length;
  }

  const esc = (s) => CSS.escape(s);
  const count = (selector) => {
    try {
      return document.querySelectorAll(selector).length;
    } catch (_) {
      return -1;
    }
  };

  function selectorFor(el) {
    const tag = el.localName;
    if (el.id && !looksGenerated(el.id) && count('#' + esc(el.id)) === 1) return '#' + esc(el.id);

    const classes = [...el.classList].filter((c) => !looksGenerated(c)).slice(0, 3);
    if (classes.length) {
      const selector = tag + classes.map((c) => '.' + esc(c)).join('');
      const n = count(selector);
      if (n > 0 && n <= 12) return selector; // a few look-alike ad slots is usually what you want
    }

    for (const attr of ['data-ad-slot', 'data-ad-unit', 'data-ad', 'data-google-query-id']) {
      if (el.hasAttribute(attr) && count(`${tag}[${attr}]`) > 0) return `${tag}[${attr}]`;
    }

    // Fall back to a path from the nearest ancestor with a stable id (or from <body>).
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== document.body && node !== document.documentElement && parts.length < 6) {
      if (node !== el && node.id && !looksGenerated(node.id)) {
        parts.unshift('#' + esc(node.id));
        break;
      }
      let part = node.localName;
      const cls = [...node.classList].find((c) => !looksGenerated(c));
      if (cls) part += '.' + esc(cls);
      const parent = node.parentElement;
      if (parent) {
        const sameTag = [...parent.children].filter((c) => c.localName === node.localName);
        if (sameTag.length > 1) part += `:nth-of-type(${sameTag.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      node = parent;
    }
    if (node === document.body) parts.unshift('body');
    return parts.join(' > ');
  }

  function currentMatches() {
    const selector = ui.input.value.trim();
    if (!selector) return null;
    try {
      return [...document.querySelectorAll(selector)].filter((el) => el !== host);
    } catch (_) {
      return null;
    }
  }

  // ---- drawing -------------------------------------------------------------

  function place(box, el) {
    const r = el && el.isConnected ? el.getBoundingClientRect() : null;
    if (!r || (!r.width && !r.height)) {
      box.hidden = true;
      return null;
    }
    box.hidden = false;
    box.style.left = r.left + 'px';
    box.style.top = r.top + 'px';
    box.style.width = r.width + 'px';
    box.style.height = r.height + 'px';
    return r;
  }

  function describe(el, r) {
    let text = el.localName;
    if (el.id) text += '#' + el.id;
    else if (el.classList.length) text += '.' + [...el.classList].slice(0, 2).join('.');
    return `${text}  ${Math.round(r.width)}×${Math.round(r.height)}`;
  }

  function draw() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const focus = selected || hovered;
      const r = place(ui.target, focus);
      if (r) {
        ui.tag.textContent = describe(focus, r);
        ui.target.classList.toggle('low', r.top < 28);
      }
      ui.boxes.textContent = '';
      if (!selected) return;
      for (const el of (currentMatches() || []).slice(0, 100)) {
        if (el === selected) continue;
        const box = document.createElement('div');
        box.className = 'box';
        if (place(box, el)) ui.boxes.appendChild(box);
      }
    });
  }

  function refresh() {
    const list = currentMatches();
    let problem = '';
    if (!list) problem = 'That isn’t a valid CSS selector';
    else if (!list.length) problem = 'Nothing on the page matches this';
    else if (list.includes(document.body) || list.includes(document.documentElement)) problem = 'That would hide the whole page';
    ui.count.classList.toggle('bad', !!problem);
    ui.count.textContent = problem || (list.length === 1 ? 'Matches 1 element' : `Matches ${list.length} elements`);
    ui.hide.disabled = !!problem;
    ui.smaller.disabled = !trail.length;
    const parent = selected && selected.parentElement;
    ui.bigger.disabled = !parent || parent === document.body || parent === document.documentElement;
    draw();
  }

  // ---- actions -------------------------------------------------------------

  function select(el, keepTrail) {
    selected = el;
    if (!keepTrail) trail = [];
    ui.input.value = selectorFor(el);
    ui.edit.hidden = false;
    ui.title.textContent = `Hide this on ${site}?`;
    ui.hint.textContent = 'Adjust the selection, or click something else';
    refresh();
    if (!ui.hide.disabled) ui.hide.focus({ preventScroll: true }); // Enter confirms
  }

  function bigger() {
    const parent = selected && selected.parentElement;
    if (!parent || parent === document.body || parent === document.documentElement) return;
    trail.push(selected);
    select(parent, true);
  }

  function smaller() {
    if (trail.length) select(trail.pop(), true);
  }

  async function hide() {
    const list = currentMatches();
    if (ui.hide.disabled || !list || !list.length) return;
    ui.hide.disabled = true;
    try {
      const res = await api.runtime.sendMessage({ type: 'picker:add', selector: ui.input.value.trim() });
      if (!res || !res.ok) throw new Error((res && res.error) || 'Muffle didn’t answer. Try reloading the page.');
      for (const el of list) el.style.setProperty('display', 'none', 'important');
      selected = hovered = null;
      ui.edit.hidden = true;
      ui.title.textContent = 'Hidden';
      ui.hint.textContent = `Saved to My filters as ${res.filter}`;
      draw();
      setTimeout(close, 1800);
    } catch (err) {
      ui.count.classList.add('bad');
      ui.count.textContent = err.message;
      ui.hide.disabled = false;
    }
  }

  function close() {
    for (const [type, fn] of listeners) window.removeEventListener(type, fn, true);
    cancelAnimationFrame(frame);
    host.remove();
    delete window.__mufflePickerOpen;
  }

  // ---- events --------------------------------------------------------------

  const ours = (e) => e.composedPath().includes(host);
  const isPageElement = (el) => el && el !== host && el !== document.documentElement && el !== document.body;

  // Only real input counts: a page can fake events, but not trusted ones.
  function onMove(e) {
    if (!e.isTrusted || selected || ours(e)) return;
    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (isPageElement(el) && el !== hovered) {
      hovered = el;
      draw();
    }
  }

  function onClick(e) {
    if (ours(e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!e.isTrusted) return;
    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (isPageElement(el)) select(el);
  }

  function swallow(e) {
    if (ours(e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function onKey(e) {
    if (!e.isTrusted) return;
    if (e.type === 'keydown' && e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
      return;
    }
    if (!ours(e)) return;
    e.stopImmediatePropagation(); // typing in the selector box shouldn't trigger the page's shortcuts
    if (e.type === 'keydown' && e.key === 'Enter' && !ui.edit.hidden) {
      e.preventDefault();
      hide();
    }
  }

  const listeners = [
    ['mousemove', onMove],
    ['click', onClick],
    ['mousedown', swallow],
    ['mouseup', swallow],
    ['pointerdown', swallow],
    ['pointerup', swallow],
    ['dblclick', swallow],
    ['auxclick', swallow],
    ['contextmenu', swallow],
    ['keydown', onKey],
    ['keyup', onKey],
    ['keypress', onKey],
    ['scroll', draw],
    ['resize', draw],
  ];
  for (const [type, fn] of listeners) window.addEventListener(type, fn, true);

  root.addEventListener('click', (e) => {
    const button = e.target.closest && e.target.closest('button');
    if (!button || !e.isTrusted) return;
    const act = button.dataset.act;
    if (act === 'cancel') close();
    else if (act === 'bigger') bigger();
    else if (act === 'smaller') smaller();
    else if (act === 'hide') hide();
  });
  ui.input.addEventListener('input', refresh);
})();
