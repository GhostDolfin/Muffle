'use strict';

const api = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);
const numberFormat = new Intl.NumberFormat();

let tab = null;
let state = null;

async function send(message) {
  const res = await api.runtime.sendMessage(message);
  if (!res || !res.ok) throw new Error((res && res.error) || 'Muffle isn’t responding. Try reopening this window.');
  return res;
}

async function currentTab() {
  const forced = new URLSearchParams(location.search).get('tabId'); // used by the automated tests
  if (forced) return api.tabs.get(Number(forced));
  const [active] = await api.tabs.query({ active: true, currentWindow: true });
  return active;
}

/** When the page in the tab started loading, so we only count this page's blocks. */
async function pageStart() {
  try {
    const info = await api.tabs.sendMessage(tab.id, { type: 'page:info' }, { frameId: 0 });
    return info && info.timeOrigin;
  } catch (_) {
    return undefined; // page loaded before Muffle was installed, or not scriptable
  }
}

function showNote(text, tone) {
  $('note').textContent = text;
  $('note').className = 'note' + (tone ? ' ' + tone : '');
  $('note').hidden = false;
}

function render() {
  const { supported, paused, host } = state;
  document.body.classList.toggle('paused', supported && paused);
  document.body.classList.toggle('unsupported', !supported);
  $('site').hidden = !supported;
  $('actions').hidden = !supported || paused;
  $('report').hidden = true;
  $('note').hidden = true;

  if (!supported) {
    showNote('Muffle doesn’t run on browser pages or extension stores. Open a website to see what it blocks.');
    return;
  }
  $('host').textContent = host;
  $('host').title = host;
  $('toggle').setAttribute('aria-checked', String(!paused));
  $('switch-label').textContent = paused ? 'Paused on this site' : 'Blocking ads on this site';
  if (paused) {
    showNote('Ads and trackers load normally here. Turn Muffle back on to block them again.');
  }
}

/** Ten segments, lit by this source's share of everything blocked on the page. */
function meter(value, total) {
  const el = document.createElement('span');
  el.className = 'meter';
  el.setAttribute('aria-hidden', 'true');
  const lit = Math.max(1, Math.round((value / total) * 10));
  for (let i = 0; i < 10; i++) {
    const segment = document.createElement('i');
    if (i < lit) segment.className = 'on';
    el.appendChild(segment);
  }
  return el;
}

function renderStats(stats) {
  const report = $('report');
  const summary = $('summary');
  const list = $('sources');
  list.textContent = '';
  $('more').hidden = true;
  report.hidden = false;

  if (!stats.available) {
    summary.textContent = 'Blocking is on. This browser doesn’t share how many requests were blocked.';
    return;
  }
  if (!stats.total) {
    summary.textContent = 'Nothing blocked on this page yet.';
    return;
  }

  summary.textContent = '';
  const count = document.createElement('strong');
  count.textContent = numberFormat.format(stats.total);
  summary.append('Blocked ', count, stats.total === 1 ? ' request on this page' : ' requests on this page');

  for (const { label, count: n } of stats.top) {
    const row = document.createElement('li');
    row.className = 'source';
    const name = document.createElement('span');
    name.className = 'source-name';
    name.textContent = label;
    name.title = label;
    const number = document.createElement('span');
    number.className = 'source-count';
    number.textContent = numberFormat.format(n);
    row.append(name, meter(n, stats.total), number);
    list.appendChild(row);
  }
  if (stats.more) {
    $('more').textContent = stats.more === 1 ? 'and 1 more source' : `and ${stats.more} more sources`;
    $('more').hidden = false;
  }
}

async function loadStats() {
  if (!state.supported || state.paused) return;
  try {
    renderStats(await send({ type: 'popup:stats', tabId: tab.id, since: await pageStart() }));
  } catch (err) {
    $('report').hidden = false;
    $('summary').textContent = err.message;
  }
}

let busy = false;
async function togglePaused() {
  if (busy) return;
  busy = true; // not `disabled`: that would drop keyboard focus
  const toggle = $('toggle');
  toggle.setAttribute('aria-busy', 'true');
  try {
    state = await send({ type: 'popup:setPaused', tabId: tab.id, paused: !state.paused });
    render();
    if (!state.paused) {
      $('report').hidden = false;
      $('summary').textContent = 'Reloading the page…';
      setTimeout(loadStats, 1200);
      setTimeout(loadStats, 3500);
    }
  } catch (err) {
    showNote(err.message, 'error');
  } finally {
    busy = false;
    toggle.removeAttribute('aria-busy');
  }
}

async function startPicker() {
  try {
    await send({ type: 'popup:pick', tabId: tab.id });
    window.close();
  } catch (err) {
    showNote(`Couldn’t start the picker: ${err.message}`, 'error');
  }
}

async function init() {
  $('open-settings').addEventListener('click', () => {
    api.runtime.openOptionsPage();
    window.close();
  });
  $('toggle').addEventListener('click', togglePaused);
  $('pick').addEventListener('click', startPicker);

  tab = await currentTab();
  if (!tab) {
    state = { supported: false };
    render();
    return;
  }
  state = await send({ type: 'popup:state', tabId: tab.id });
  render();
  await loadStats();
}

init().catch((err) => showNote(err.message, 'error'));
