'use strict';

const api = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);
const numberFormat = new Intl.NumberFormat();
const fmt = (n) => numberFormat.format(n);
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

const RULESET_ABOUT = {
  ads: (r) => `${fmt(r.rules)} ad networks, plus ${fmt(r.selectors)} kinds of empty ad slot to hide`,
  trackers: (r) => `${fmt(r.rules)} analytics, session-recording and tracking services`,
};
const LIST_ABOUT = {
  easylist: 'The main ad-blocking list, used by most ad blockers.',
  easyprivacy: 'Tracking scripts, pixels and analytics.',
  'peter-lowe': 'A compact list of ad and tracking servers.',
  'fanboy-annoyance': 'Cookie notices, newsletter pop-ups and social media widgets.',
};

let languageNames = null;
try {
  languageNames = new Intl.DisplayNames('en', { type: 'language', fallback: 'none' }); // the page is in English
} catch (_) {}
const languageName = (code) => {
  try {
    return (languageNames && languageNames.of(code)) || null;
  } catch (_) {
    return null;
  }
};

/** "For German, Luxembourgish and Romansh sites." from a regional list's languages. */
function regionalAbout(list) {
  const names = [...new Set((list.languages || []).map(languageName).filter(Boolean))]; // rare codes without a name are left out
  const shown = names.slice(0, 4);
  if (names.length > shown.length) shown.push(`${names.length - shown.length} more`);
  let joined = shown.join(', ');
  try {
    joined = new Intl.ListFormat('en', { type: 'conjunction' }).format(shown);
  } catch (_) {}
  return joined ? `For ${joined} sites.` : list.url;
}

let state = null;
let regionalOpened = false; // open the regional group once if any of its lists are on
let savedFilters = null; // My filters as last saved, to spot unsaved edits

async function send(message) {
  const res = await api.runtime.sendMessage(message);
  if (!res || !res.ok) throw new Error((res && res.error) || 'Muffle isn’t responding. Try reloading this page.');
  return res;
}

let toastTimer = 0;
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 5000);
}

function ago(time) {
  const seconds = Math.round((time - Date.now()) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 45) return 'just now';
  if (abs < 3600) return relative.format(Math.round(seconds / 60), 'minute');
  if (abs < 86400) return relative.format(Math.round(seconds / 3600), 'hour');
  return relative.format(Math.round(seconds / 86400), 'day');
}

/** Tiny element builder: h('p', { class: 'x' }, 'text', child) */
function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === false || value == null) continue;
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children) if (child != null && child !== false) node.append(child);
  return node;
}

/** Run a change, then show the new state; errors appear as a toast. */
async function change(message) {
  try {
    state = await send(message);
    render();
  } catch (err) {
    toast(err.message);
    render();
  }
}

function switchFor(checked, label, onToggle, key) {
  const button = h('button', { class: 'switch', type: 'button', role: 'switch', 'aria-checked': String(checked), 'aria-label': label, 'data-key': key }, h('span', { class: 'knob' }));
  button.addEventListener('click', async () => {
    if (button.dataset.busy) return; // not `disabled`: that would drop keyboard focus
    button.dataset.busy = '1';
    button.setAttribute('aria-checked', String(!checked)); // move right away; render() confirms
    await onToggle(!checked);
  });
  return button;
}

function meter(lit, segments) {
  const el = h('span', { class: 'meter', 'aria-hidden': 'true' });
  for (let i = 0; i < segments; i++) el.append(h('i', { class: i < lit ? 'on' : null }));
  return el;
}

// ---- sections --------------------------------------------------------------

function renderRulesets() {
  $('rulesets').replaceChildren(
    ...state.rulesets.map((r) =>
      h('li', { class: 'row' },
        switchFor(r.enabled, r.title, (on) => change({ type: 'options:setRuleset', id: r.id, enabled: on }), 'ruleset:' + r.id),
        h('div', { class: 'row-text' },
          h('p', { class: 'row-title' }, r.title),
          h('p', { class: 'row-about' }, RULESET_ABOUT[r.id] ? RULESET_ABOUT[r.id](r) : `${fmt(r.rules)} rules`),
        ),
      ),
    ),
  );
}

function listStatus(list) {
  if (list.updating) return { text: 'Downloading…', tone: 'busy' };
  if (list.enabled && list.error) {
    return {
      text: list.updated
        ? `Couldn’t update: ${list.error}. Using the copy from ${ago(list.updated)}.`
        : `Couldn’t download: ${list.error}. Muffle will try again within the hour.`,
      tone: 'error',
    };
  }
  if (!list.enabled) return null;
  if (!list.updated) return { text: 'Waiting to download…', tone: 'busy' };
  let text = `Updated ${ago(list.updated)}.`;
  if (list.stats) text += ` ${fmt(list.stats.filters - list.stats.skipped)} filters in use.`;
  if (list.totalRules && list.activeRules < list.totalRules) text += ' Part of it didn’t fit under the browser’s rule limit.';
  return { text };
}

function listRow(list) {
  const status = listStatus(list);
  const actions = h('div', { class: 'row-actions' });
  if (list.enabled) {
    actions.append(
      h('button', { class: 'button quiet', type: 'button', 'data-key': 'update:' + list.id, disabled: list.updating, onclick: () => change({ type: 'options:updateLists', ids: [list.id] }) }, 'Update'),
    );
  }
  if (!list.builtin) {
    actions.append(h('button', { class: 'button quiet', type: 'button', onclick: () => change({ type: 'options:removeList', id: list.id }) }, 'Remove'));
  }
  const skippedNote = list.stats && list.stats.skipped
    ? `${fmt(list.stats.skipped)} filters use features Muffle doesn’t support yet`
    : null;
  return h('li', { class: 'row' },
    switchFor(list.enabled, list.title, (on) => change({ type: 'options:setList', id: list.id, enabled: on }), 'list:' + list.id),
    h('div', { class: 'row-text' },
      h('p', { class: 'row-title' }, list.title),
      h('p', { class: 'row-about' }, LIST_ABOUT[list.id] || (list.region ? regionalAbout(list) : list.url)),
      status && h('p', { class: 'row-status ' + (status.tone || ''), title: skippedNote }, status.text),
    ),
    actions,
  );
}

function renderLists() {
  const regional = state.lists.filter((l) => l.region);
  $('lists').replaceChildren(...state.lists.filter((l) => !l.region).map(listRow));
  $('regional-lists').replaceChildren(...regional.map(listRow));
  const on = regional.filter((l) => l.enabled).length;
  $('regional').hidden = !regional.length;
  $('regional-count').textContent = on ? `${fmt(on)} on` : 'all off';
  if (!regionalOpened && on) $('regional').open = true;
  regionalOpened = true;

  const used = state.lists.reduce((n, l) => n + (l.enabled && l.activeRules ? l.activeRules : 0), 0);
  const capacity = state.limits.lists;
  const segments = 40;
  const lit = used ? Math.max(1, Math.round((used / capacity) * segments)) : 0;
  $('capacity').replaceChildren(
    meter(lit, segments),
    h('p', {}, `Filter lists use ${fmt(used)} of the ${fmt(capacity)} network rules the browser lets Muffle add for them.`),
  );
  $('update-all').disabled = !state.lists.some((l) => l.enabled) || state.lists.some((l) => l.updating);
}

function renderMyFilters() {
  const area = $('my-filters');
  const hasEdits = savedFilters !== null && area.value !== savedFilters;
  if (!hasEdits) area.value = state.myFilters;
  savedFilters = state.myFilters;
  updateSaveButton();
  renderFilterResult(state.myFiltersResult);
}

function updateSaveButton() {
  $('save-filters').disabled = $('my-filters').value === savedFilters;
}

function renderFilterResult(result, prefix = '') {
  const problems = (result && result.problems) || [];
  let text = '';
  if (result && result.filters) text = `${fmt(result.active)} of ${fmt(result.filters)} filters in use.`;
  else if (result) text = 'No filters yet.';
  $('save-status').textContent = prefix + text;
  $('problems').replaceChildren(
    ...problems.map((p) =>
      h('li', {},
        h('span', { class: 'line' }, p.line ? `Line ${p.line}` : ''),
        p.text ? h('code', { title: p.text }, p.text) : null,
        h('span', { class: 'reason' }, p.reason.charAt(0).toUpperCase() + p.reason.slice(1)),
      ),
    ),
  );
}

async function saveFilters() {
  const text = $('my-filters').value;
  $('save-filters').disabled = true;
  $('save-status').textContent = 'Saving…';
  try {
    const { result } = await send({ type: 'options:saveMyFilters', text });
    savedFilters = text;
    state.myFilters = text;
    state.myFiltersResult = result;
    renderFilterResult(result, 'Saved. ');
  } catch (err) {
    $('save-status').textContent = err.message;
  }
  updateSaveButton();
}

function renderPaused() {
  const list = $('paused');
  if (!state.paused.length) {
    list.replaceChildren(h('li', { class: 'empty' }, 'No paused sites. Muffle is blocking everywhere.'));
    return;
  }
  list.replaceChildren(
    ...state.paused.map((site) =>
      h('li', {},
        h('span', { class: 'site' }, site),
        h('button', { class: 'button quiet', type: 'button', 'aria-label': `Stop pausing ${site}`, onclick: () => change({ type: 'options:removePaused', site }) }, 'Remove'),
      ),
    ),
  );
}

function render() {
  if (!state) return;
  // Re-rendering replaces the controls; put keyboard focus back where it was.
  const focused = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.key : null;
  $('version').textContent = `Version ${state.version}`;
  renderRulesets();
  renderLists();
  renderMyFilters();
  renderPaused();
  if (focused) {
    const again = document.querySelector(`[data-key="${CSS.escape(focused)}"]`);
    if (again) again.focus();
  }
}

// ---- forms -----------------------------------------------------------------

async function submitInline(event, inputId, errorId, message) {
  event.preventDefault();
  const input = $(inputId);
  const error = $(errorId);
  error.hidden = true;
  try {
    state = await send(message(input.value));
    input.value = '';
    render();
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
    input.focus();
  }
}

$('add-list').addEventListener('submit', (e) => submitInline(e, 'list-url', 'add-list-error', (url) => ({ type: 'options:addList', url })));
$('add-paused').addEventListener('submit', (e) => submitInline(e, 'paused-site', 'paused-error', (site) => ({ type: 'options:addPaused', site })));
$('update-all').addEventListener('click', () => change({ type: 'options:updateLists' }));
$('save-filters').addEventListener('click', saveFilters);
$('my-filters').addEventListener('input', updateSaveButton);
$('my-filters').addEventListener('keydown', (e) => {
  if (e.key === 's' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    if (!$('save-filters').disabled) saveFilters();
  }
});
window.addEventListener('beforeunload', (e) => {
  if (savedFilters !== null && $('my-filters').value !== savedFilters) e.preventDefault();
});

// ---- keeping up with changes made elsewhere (popup, picker, list updates) ---

const WATCHED = /^(rulesets|lists|paused|myFilters|myFiltersResult|listRanges)$/;
let refreshTimer = 0;
async function refresh() {
  try {
    state = await send({ type: 'options:state' });
    render();
  } catch (err) {
    toast(err.message);
  }
}
api.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !Object.keys(changes).some((k) => WATCHED.test(k))) return;
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, 150);
});
setInterval(() => state && renderLists(), 60 * 1000); // keep "updated 5 minutes ago" current

refresh();
