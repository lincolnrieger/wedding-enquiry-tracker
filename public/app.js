// Wedding Enquiry Tracker — single-page frontend (no build step).

// ---------------------------------------------------------------------------
// Tiny DOM helper. Strings are always added as text nodes, so user data can't inject HTML.

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

const $app = document.getElementById('app');

function toast(message, isError = false) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.className = 'toast show' + (isError ? ' error' : '');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.className = 'toast'), 2600);
}

// Browsers refuse keepalive requests with bodies over 64 KB ("Failed to fetch"), so only small
// saves use it. Big uploads such as imports never do.
const KEEPALIVE_MAX_BYTES = 60 * 1024;

async function api(path, { method = 'GET', body } = {}) {
  const text = body !== undefined ? JSON.stringify(body) : undefined;
  const small = text === undefined || new Blob([text]).size < KEEPALIVE_MAX_BYTES;
  const res = await fetch('/api/' + path, {
    method,
    headers: text !== undefined ? { 'content-type': 'application/json' } : {},
    body: text,
    credentials: 'same-origin',
    // Let a small save finish even if the tab is closed straight after.
    keepalive: method !== 'GET' && small && !path.startsWith('admin/import'),
  });
  const data = await res.json().catch(() => ({}));
  if (data.code === 'config') {
    renderConfigError(data.error);
    throw new Error(data.error);
  }
  if (res.status === 401 && !path.startsWith('login')) {
    state.config = null;
    renderAuth();
    throw new Error(data.error || 'Please sign in.');
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// ---------------------------------------------------------------------------
// State

const state = {
  config: null, // { appName, fields, stages, users, me }
  enquiries: [],
  view: localStorage.getItem('wet_view') || 'list',
  adminTab: 'fields',
  search: '',
  stageFilter: '',
  sort: { key: '_created', dir: -1 },
};

const isAdmin = () => state.config?.me.role === 'admin';
const activeFields = () => state.config.fields.filter((f) => !f.archived);
const stageById = (id) => state.config.stages.find((s) => s.id === id);
const userById = (id) => state.config.users.find((u) => u.id === id);

function titleOf(enquiry) {
  const first = activeFields().find((f) => f.type === 'text');
  return (first && enquiry.data[first.key]) || `Enquiry #${enquiry.id}`;
}

// ---------------------------------------------------------------------------
// Formatting

function fmtDate(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' });
}

function fmtDateTime(sqlUtc) {
  if (!sqlUtc) return '';
  return new Date(sqlUtc.replace(' ', 'T') + 'Z').toLocaleString('en-AU', {
    day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}

function daysBetween(fromIso, toIso) {
  if (!fromIso || !toIso) return null;
  const a = Date.UTC(...fromIso.split('-').map((n, i) => (i === 1 ? n - 1 : +n)));
  const b = Date.UTC(...toIso.split('-').map((n, i) => (i === 1 ? n - 1 : +n)));
  return Math.round((b - a) / 86400000);
}

function durationValue(field, data) {
  return daysBetween(data[field.config.from], data[field.config.to]);
}

function fmtDuration(days) {
  if (days === null) return '';
  const label = `${days} day${Math.abs(days) === 1 ? '' : 's'}`;
  if (Math.abs(days) >= 60) return `${label} (≈ ${Math.round(days / 30.4)} mths)`;
  if (Math.abs(days) >= 14) return `${label} (≈ ${Math.round(days / 7)} wks)`;
  return label;
}

function displayValue(field, data) {
  const v = data[field.key];
  switch (field.type) {
    case 'date': return fmtDate(v);
    case 'checkbox': return v ? '✓' : '';
    case 'duration': return fmtDuration(durationValue(field, data));
    default: return v ?? '';
  }
}

function sortValue(field, data) {
  if (field.type === 'duration') return durationValue(field, data);
  const v = data[field.key];
  if (v === undefined || v === null || v === '') return null;
  return typeof v === 'string' ? v.toLowerCase() : Number(v);
}

function stagePill(stage) {
  if (!stage) return h('span', { class: 'muted' }, '—');
  return h('span', { class: 'pill', style: { background: stage.color + '22', color: stage.color, borderColor: stage.color + '55' } },
    h('span', { class: 'dot', style: { background: stage.color } }), stage.name);
}

// ---------------------------------------------------------------------------
// Boot & auth

async function boot() {
  const invite = new URLSearchParams(location.hash.slice(1)).get('invite');
  if (invite) return renderInvite(invite);
  try {
    const setup = await fetch('/api/setup').then((r) => r.json());
    document.title = setup.appName;
    if (setup.configError) return renderConfigError(setup.configError);
    if (setup.needsSetup) return renderSetup(setup.appName);
    await loadAll();
    renderApp();
  } catch {
    // loadAll() hits 401 → api() already rendered the sign-in screen.
    if (!state.config && !$app.querySelector('.auth')) renderAuth();
  }
}

async function loadAll() {
  const [config, list] = await Promise.all([api('config'), api('enquiries')]);
  state.config = config;
  state.enquiries = list.enquiries;
  document.title = config.appName;
}

function authShell(title, subtitle, form) {
  $app.replaceChildren(
    h('div', { class: 'auth' },
      h('div', { class: 'auth-card' },
        h('h1', {}, title),
        subtitle && h('p', { class: 'muted', style: { textAlign: 'center', margin: 0 } }, subtitle),
        form))
  );
  form.querySelector('input')?.focus();
}

function renderAuth() {
  const err = h('div', { class: 'error hidden', role: 'alert' });
  const form = h('form', { class: 'stack' },
    h('label', { class: 'field' }, 'Email', h('input', { name: 'email', type: 'email', required: true, autocomplete: 'username' })),
    h('label', { class: 'field' }, 'Password', h('input', { name: 'password', type: 'password', required: true, autocomplete: 'current-password' })),
    err,
    h('button', { class: 'primary big', type: 'submit' }, 'Sign in'),
    h('p', { class: 'muted small center' }, 'Forgotten your password? Ask an admin to send you a reset link.'));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.classList.add('hidden');
    try {
      const r = await api('login', { method: 'POST', body: { email: form.email.value, password: form.password.value } });
      if (r.needsCode) return renderCodeStep(r.challenge);
      await loadAll();
      renderApp();
    } catch (ex) {
      err.textContent = ex.message;
      err.classList.remove('hidden');
    }
  });
  authShell(document.title || 'Wedding Enquiries', 'Sign in to manage enquiries', form);
}

// Second step for people who have turned on two-step sign-in.
function renderCodeStep(challenge) {
  const err = h('div', { class: 'error hidden', role: 'alert' });
  const form = h('form', { class: 'stack' },
    h('label', { class: 'field' }, 'Code from your authenticator app',
      h('input', { name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', required: true, placeholder: '6 numbers', maxlength: '11' })),
    h('p', { class: 'muted small' }, 'Lost your phone? Type one of your recovery codes instead.'),
    err,
    h('button', { class: 'primary big', type: 'submit' }, 'Continue'),
    h('button', { type: 'button', class: 'ghost', onclick: renderAuth }, 'Back to sign in'));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.classList.add('hidden');
    try {
      await api('login/verify', { method: 'POST', body: { challenge, code: form.code.value } });
      await loadAll();
      renderApp();
    } catch (ex) {
      err.textContent = ex.message;
      err.classList.remove('hidden');
      if (/sign in again/i.test(ex.message)) setTimeout(renderAuth, 2500);
    }
  });
  authShell('Two-step sign-in', 'Open your authenticator app and type the code it shows.', form);
}

// The server refuses to run without its encryption key. Say what the admin needs to do.
function renderConfigError(message) {
  state.config = null;
  $app.replaceChildren(h('div', { class: 'auth' }, h('div', { class: 'auth-card' },
    h('h1', {}, document.title || 'Wedding Enquiries'),
    h('div', { class: 'error', role: 'alert' }, message),
    h('p', { class: 'muted small' }, 'Your enquiries are safe. Nothing can be saved or shown until this is fixed.'),
    h('button', { class: 'primary', onclick: () => location.reload() }, 'Try again'))));
}

const PASSWORD_HINT = 'Try three random words, like teapot-river-garden.';

async function renderInvite(token) {
  const goToSignIn = () => {
    history.replaceState(null, '', location.pathname);
    boot();
  };
  let info;
  try {
    info = await api(`invite?token=${encodeURIComponent(token)}`);
  } catch (ex) {
    const box = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
      h('div', { class: 'error' }, ex.message),
      h('button', { class: 'primary', onclick: goToSignIn }, 'Go to sign in'));
    return authShell(document.title || 'Wedding Enquiries', null, box);
  }
  const err = h('div', { class: 'error hidden' });
  const form = h('form', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
    h('label', { class: 'field' }, 'Email', h('input', { type: 'email', value: info.email, disabled: true, autocomplete: 'username' })),
    h('label', { class: 'field' }, info.isNew ? 'Choose a password' : 'New password',
      h('input', { name: 'password', type: 'password', required: true, autocomplete: 'new-password' }),
      h('span', { class: 'hint' }, info.role === 'admin' ? `At least 8 characters. ${PASSWORD_HINT}` : PASSWORD_HINT)),
    h('label', { class: 'field' }, 'Type it again', h('input', { name: 'confirm', type: 'password', required: true, autocomplete: 'new-password' })),
    err,
    h('button', { class: 'primary', type: 'submit' }, info.isNew ? 'Create my account' : 'Save new password'));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.classList.add('hidden');
    if (form.password.value !== form.confirm.value) {
      err.textContent = "The two passwords don't match.";
      return err.classList.remove('hidden');
    }
    try {
      await api('invite', { method: 'POST', body: { token, password: form.password.value } });
      history.replaceState(null, '', location.pathname);
      await loadAll();
      renderApp();
      toast(info.isNew ? `Welcome, ${info.name}!` : 'Password updated');
    } catch (ex) {
      err.textContent = ex.message;
      err.classList.remove('hidden');
    }
  });
  authShell(`Hi ${info.name}`, info.isNew ? 'Choose a password to finish setting up your account.' : 'Choose a new password.', form);
  form.password.focus();
}

function renderSetup(appName) {
  const err = h('div', { class: 'error hidden' });
  const form = h('form', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
    h('label', { class: 'field' }, 'Your name', h('input', { name: 'name', required: true })),
    h('label', { class: 'field' }, 'Email', h('input', { name: 'email', type: 'email', required: true, autocomplete: 'username' })),
    h('label', { class: 'field' }, 'Password', h('input', { name: 'password', type: 'password', required: true, autocomplete: 'new-password', minlength: '8' }),
      h('span', { class: 'hint' }, `At least 8 characters. ${PASSWORD_HINT}`)),
    err,
    h('button', { class: 'primary big', type: 'submit' }, 'Create admin account'));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('setup', { method: 'POST', body: { name: form.name.value, email: form.email.value, password: form.password.value } });
      await loadAll();
      renderApp();
      toast('Welcome! Your admin account is ready.');
    } catch (ex) {
      err.textContent = ex.message;
      err.classList.remove('hidden');
    }
  });
  authShell(appName, 'First-time setup — create the admin account.', form);
}

// ---------------------------------------------------------------------------
// App shell

function setView(view) {
  state.view = view;
  try { localStorage.setItem('wet_view', view); } catch {}
  renderApp();
  syncFromServer({ explicit: true });
}

// Set by the list and board views: redraws only the results under the toolbar, so the
// search box is never rebuilt while someone is typing in it.
let redrawResults = null;

function renderApp() {
  if (!state.config) return renderAuth();
  needsRender = false;
  redrawResults = null;
  if (state.view === 'admin' && !isAdmin()) state.view = 'list';
  const views = { list: renderList, board: renderBoard, summary: renderSummary, admin: renderAdmin };
  const wide = state.view === 'list' || state.view === 'board';
  $app.replaceChildren(buildHeader(), h('main', { class: wide ? 'wide' : '', 'data-view': state.view }, views[state.view]()));
  updateSyncStatus();
}

// Redraw what's on screen after data changes. On the list and board, the toolbar (search box,
// stage filter) stays the very same element, so focus, cursor and half-typed words are untouched.
function refresh({ configChanged = false } = {}) {
  if (!state.config) return;
  const main = $app.querySelector(':scope > main');
  if (!redrawResults || !main || main.dataset.view !== state.view) return renderApp();
  needsRender = false;
  if (configChanged) $app.querySelector(':scope > header.top')?.replaceWith(buildHeader());
  updateToolbar();
  redrawResults();
  updateSyncStatus();
}

function buildHeader() {
  const tabs = [
    ['list', 'Enquiries'],
    ['board', 'Board'],
    ['summary', 'Summary'],
    ...(isAdmin() ? [['admin', 'Admin settings']] : []),
  ];
  const me = state.config.me;
  return h('header', { class: 'top' },
    h('h1', {}, state.config.appName),
    h('nav', { class: 'tabs' }, tabs.map(([key, label]) =>
      h('button', { class: state.view === key ? 'active' : '', onclick: () => setView(key) }, label))),
    h('div', { class: 'user-menu' },
      h('button', { id: 'sync-status', class: 'ghost sync-status', title: 'Check for changes now', onclick: () => syncFromServer({ explicit: true }) }),
      // Staff share venue computers, so whoever is signed in is always shown.
      h('button', { class: 'account-btn', 'aria-haspopup': 'menu', 'aria-label': `Signed in as ${me.name}. Account menu`, onclick: openAccountMenu },
        h('span', { class: 'avatar', 'aria-hidden': 'true' }, initials(me.name)),
        h('span', { class: 'who' }, h('strong', {}, me.name), h('span', { class: 'muted small' }, me.role === 'admin' ? 'Admin' : 'Wedding staff')),
        h('span', { 'aria-hidden': 'true' }, '▾'))));
}

const initials = (name) => String(name).split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '?';

function openAccountMenu(ev) {
  const btn = ev.currentTarget;
  document.querySelector('.menu-overlay')?.remove();
  const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey, true); btn.focus(); };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  const item = (label, fn, cls = '') => h('button', { role: 'menuitem', class: cls, onclick: () => { close(); fn(); } }, label);
  const me = state.config.me;
  const rect = btn.getBoundingClientRect();
  const menu = h('div', { class: 'menu', role: 'menu', style: { top: `${rect.bottom + 6}px`, right: `${Math.max(8, innerWidth - rect.right)}px` } },
    h('div', { class: 'menu-head' }, h('strong', {}, me.name), h('div', { class: 'muted small' }, me.email)),
    item('Change my password', openPasswordModal),
    me.role === 'admin' ? item(me.twoStep ? 'Two-step sign-in: on' : 'Turn on two-step sign-in', openTwoStep) : null,
    item('Sign out', signOut),
    item('Sign out on every device', signOutEverywhere, 'danger-text'));
  const overlay = h('div', { class: 'menu-overlay', onmousedown: (e) => { if (e.target === overlay) close(); } }, menu);
  document.body.append(overlay);
  document.addEventListener('keydown', onKey, true);
  menu.querySelector('[role=menuitem]').focus();
}

// The app's own "are you sure?" box (instead of the browser's). Resolves true or false.
async function confirmDialog(title, text, yesLabel, { danger = false, noLabel = 'Cancel' } = {}) {
  const choice = await choiceDialog(title, text, [[noLabel, null, 'left'], [yesLabel, true, danger ? 'danger-solid' : 'primary']]);
  return choice === true;
}

async function signOutEverywhere() {
  const ok = await confirmDialog('Sign out on every device?',
    'This signs you out here and on every other computer, tablet or phone where you’re signed in. Use it if you forgot to sign out somewhere.',
    'Sign out everywhere', { danger: true });
  if (!ok) return;
  await api('me/logout-everywhere', { method: 'POST', body: {} }).catch(() => {});
  state.config = null;
  renderAuth();
  toast('Signed out on every device');
}

// ---------------------------------------------------------------------------
// Live refresh: pull the latest from the database when you switch tabs, close a form,
// finish saving, come back to the window, and every 15 seconds while the page is open —
// so everyone using the system at once sees each other's changes.

const SYNC_INTERVAL_MS = 15000;
let lastSync = null;
let syncing = false;
let syncAgain = false;
let needsRender = false;

// Don't redraw under someone who is mid-way through picking from a dropdown or dragging a card.
const isInteracting = () => dragging !== null || !!document.activeElement?.matches?.('main .results select');

function mergeEnquiries(serverList) {
  const me = state.config.me;
  const local = new Map(state.enquiries.filter((e) => e.id != null).map((e) => [e.id, e]));
  const serverIds = new Set(serverList.map((e) => e.id));
  let changed = 0, byOthers = 0;
  const next = serverList.map((s) => {
    const mine = local.get(s.id);
    const differs = !mine || mine.updated_at !== s.updated_at || mine.stage_id !== s.stage_id ||
      mine.assigned_to !== s.assigned_to || JSON.stringify(mine.data) !== JSON.stringify(s.data);
    if (!differs) return mine;
    changed++;
    if (s.updated_by_name !== me.name) byOthers++;
    if (!mine) return s;
    Object.assign(mine, s); // update in place so an open form keeps pointing at the same enquiry
    return mine;
  });
  const removed = [...local.keys()].filter((id) => !serverIds.has(id)).length;
  // Enquiries still being created (no id yet) stay at the top until their save finishes.
  state.enquiries = [...state.enquiries.filter((e) => e.id == null), ...next];
  return { changed: changed + removed, byOthers: byOthers + removed };
}

async function syncFromServer({ explicit = false } = {}) {
  if (!state.config) return;
  // Never overwrite changes that are still on their way to the database; sync once they land.
  if (syncing || pendingSaves) { syncAgain = true; return; }
  syncing = true;
  updateSyncStatus();
  try {
    const [config, list] = await Promise.all([api('config'), api('enquiries')]);
    if (pendingSaves) { syncAgain = true; return; }
    const configChanged = JSON.stringify(config) !== JSON.stringify(state.config);
    if (configChanged) {
      state.config = config;
      document.title = config.appName;
    }
    const { changed, byOthers } = mergeEnquiries(list.enquiries);
    lastSync = new Date();
    if (byOthers && !explicit) toast(`${byOthers} update${byOthers === 1 ? '' : 's'} from others`);
    // Admin forms are only redrawn when you click into them, so background refreshes never wipe typing.
    const canRedraw = explicit || state.view !== 'admin';
    if ((changed || configChanged || needsRender) && canRedraw) {
      if (isInteracting()) needsRender = true;
      else if (explicit && state.view === 'admin') renderApp();
      else refresh({ configChanged });
    }
  } catch {
    // Offline or signed out: api() already handles sign-out; just try again next time.
  } finally {
    syncing = false;
    updateSyncStatus();
    if (syncAgain && !pendingSaves) { syncAgain = false; syncFromServer(); }
  }
}

setInterval(() => { if (document.visibilityState === 'visible') syncFromServer(); }, SYNC_INTERVAL_MS);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncFromServer(); });
window.addEventListener('focus', () => syncFromServer());

// ---------------------------------------------------------------------------
// Background saving: the screen updates instantly and the database catches up behind it.
// Saves for the same enquiry run in order, so a quick drag-then-tick never arrives out of order.

const saveQueues = new WeakMap();
const queuedCount = new WeakMap();
let pendingSaves = 0;

function updateSyncStatus() {
  const el = document.getElementById('sync-status');
  if (!el) return;
  const time = lastSync?.toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  el.textContent = pendingSaves ? 'Saving…' : syncing ? 'Checking for updates…' : lastSync ? `✓ Up to date · ${time}` : '';
  el.classList.toggle('busy', !!(pendingSaves || syncing));
}

let flushOpenForm = null; // saves whatever is typed in an open enquiry form right now

window.addEventListener('beforeunload', (e) => {
  flushOpenForm?.();
  if (pendingSaves) e.preventDefault();
});

function queueSave(enquiry, task) {
  const prev = saveQueues.get(enquiry) || Promise.resolve();
  queuedCount.set(enquiry, (queuedCount.get(enquiry) || 0) + 1);
  pendingSaves++;
  updateSyncStatus();
  const run = prev.then(task).catch((ex) => {
    toast(`Couldn't save: ${ex.message}`, true);
    // A new enquiry that failed to save is taken back off the screen; the refresh below restores the rest.
    if (enquiry.id == null) state.enquiries = state.enquiries.filter((e) => e !== enquiry);
    syncAgain = true;
    needsRender = true;
  }).finally(() => {
    queuedCount.set(enquiry, queuedCount.get(enquiry) - 1);
    pendingSaves--;
    updateSyncStatus();
    if (!pendingSaves) syncFromServer(); // every save is followed by a fresh read from the database
  });
  saveQueues.set(enquiry, run);
  return run;
}

const whenSaved = (enquiry) => saveQueues.get(enquiry) || Promise.resolve();

// Copy what the server saved, unless newer local changes are still waiting to go out.
function settle(enquiry, saved) {
  const { data, stage_id, assigned_to, ...meta } = saved;
  Object.assign(enquiry, meta);
  if (queuedCount.get(enquiry) <= 1) Object.assign(enquiry, { data, stage_id, assigned_to });
}

function applyLocal(enquiry, body) {
  if ('stage_id' in body) enquiry.stage_id = body.stage_id;
  if ('assigned_to' in body) enquiry.assigned_to = body.assigned_to;
  if (body.data) {
    enquiry.data = { ...enquiry.data };
    for (const [k, v] of Object.entries(body.data)) {
      if (v === '' || v === null || v === undefined) delete enquiry.data[k];
      else enquiry.data[k] = v;
    }
  }
}

async function signOut() {
  flushOpenForm?.();
  closeModal(true);
  await api('logout', { method: 'POST', body: {} }).catch(() => {});
  state.config = null;
  renderAuth();
}

async function refreshEnquiries() {
  state.enquiries = (await api('enquiries')).enquiries;
}

async function refreshConfig() {
  state.config = await api('config');
  document.title = state.config.appName;
}

// ---------------------------------------------------------------------------
// Enquiry list

// ---- Search: every word must appear somewhere, in any order. Case, accents and punctuation are
// ignored, phone numbers compare digits only, and dates match however people tend to write them.

const fold = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const squashText = (s) => fold(s).replace(/[^\p{L}\p{N}]/gu, '');
const DATE_WORD = /^\d{1,4}[/.-]\d{1,2}([/.-]\d{2,4})?$/;

// All the ways a stored date might be typed: 2026-11-01, 1 Nov 2026, 1/11/2026, 01/11/2026, 1/11/26.
function dateForms(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
  if (!m) return [];
  const [, y, mo, d] = m;
  const dd = String(Number(d)), mm = String(Number(mo));
  const long = MONTH_NAMES[mo - 1], short = long.slice(0, 3);
  return [iso, `${dd}/${mm}/${y}`, `${d}/${mo}/${y}`, `${dd}/${mm}/${y.slice(2)}`, `${d}/${mo}/${y.slice(2)}`,
    `${dd} ${short} ${y}`, `${long} ${y}`];
}

const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

// "1 Nov 2026" or "1 November" is one search term, not three separate words.
const MONTHS = 'jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec';
const DATE_PHRASE = new RegExp(`\\b\\d{1,2}\\s+(?:${MONTHS})[a-z]*(?:\\s+\\d{4})?\\b`, 'g');

// Date terms must not sit inside a longer number: "1/11/2026" is not "11/11/2026".
function includesDate(hay, term) {
  for (let i = hay.indexOf(term); i !== -1; i = hay.indexOf(term, i + 1)) {
    if (!/\d/.test(hay[i - 1] || '') && !/\d/.test(hay[i + term.length] || '')) return true;
  }
  return false;
}

function searchIndex(enquiry) {
  const values = [];
  for (const f of activeFields()) {
    const v = enquiry.data[f.key];
    if (f.type === 'date') values.push(...dateForms(v));
    else if (f.type === 'checkbox') continue;
    else values.push(displayValue(f, enquiry.data));
  }
  values.push(stageById(enquiry.stage_id)?.name, userById(enquiry.assigned_to)?.name);
  const texts = values.filter((v) => v !== undefined && v !== null && v !== '').map(String);
  return {
    plain: texts.map(fold).join('\n'),
    squashed: texts.map(squashText).join('\n'),
    digits: texts.map((t) => t.replace(/\D/g, '')).filter((t) => t.length >= 6).join('\n'),
  };
}

function matchesSearch(enquiry, words) {
  if (!words.length) return true;
  const idx = searchIndex(enquiry);
  return words.every((w) => {
    if (/^#\d+$/.test(w)) return String(enquiry.id) === w.slice(1);
    if (DATE_WORD.test(w) || /\d\s+[a-z]/.test(w)) return includesDate(idx.plain, normaliseDateTerm(w));
    if (idx.plain.includes(w)) return true;
    const sq = squashText(w);
    if (sq && idx.squashed.includes(sq)) return true;
    const digits = w.replace(/\D/g, '');
    return digits.length >= 4 && /^[\d\s()+.-]+$/.test(w) && idx.digits.includes(digits);
  });
}

// "1 november 2026" is written "1 nov 2026" in the index; "1.11.2026" and "1-11-2026" mean 1/11/2026.
function normaliseDateTerm(w) {
  const m = /^(\d{1,2})\s+([a-z]+)(.*)$/.exec(w);
  if (m) return `${m[1]} ${m[2].slice(0, 3)}${m[3].replace(/\s+/g, ' ')}`;
  return /^\d{4}-/.test(w) ? w : w.replace(/[.-]/g, '/');
}

function searchWords() {
  const q = fold(state.search);
  const phrases = q.match(DATE_PHRASE) || [];
  const rest = q.replace(DATE_PHRASE, ' ');
  return [...phrases.map((p) => p.replace(/\s+/g, ' ')), ...rest.split(/\s+/).filter(Boolean)];
}

function filteredEnquiries() {
  const words = searchWords();
  return state.enquiries.filter((e) => {
    if (state.stageFilter && String(e.stage_id) !== state.stageFilter) return false;
    return matchesSearch(e, words);
  });
}

// ---- Toolbar. Built once per visit to the list or board and never rebuilt while you type:
// phone and tablet keyboards garble words if the box is replaced mid-word.

let searchTimer = null;

function clearSearch() {
  clearTimeout(searchTimer);
  state.search = '';
  const input = $app.querySelector('.search-input');
  if (input) {
    input.value = '';
    input.closest('.search-box')?.classList.remove('has-text');
    input.focus();
  }
  redrawResults?.();
}

function toolbar(extra) {
  let composing = false;
  const box = h('div', { class: 'search-box' + (state.search ? ' has-text' : '') });
  const input = h('input', {
    type: 'search', class: 'search-input', placeholder: 'Search name, email, phone, date…', value: state.search,
    'aria-label': 'Search enquiries', autocomplete: 'off', spellcheck: 'false', enterkeyhint: 'search',
  });
  const apply = () => {
    clearTimeout(searchTimer);
    state.search = input.value;
    redrawResults?.();
  };
  const schedule = () => {
    box.classList.toggle('has-text', !!input.value);
    clearTimeout(searchTimer);
    searchTimer = setTimeout(apply, 150);
  };
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => { composing = false; schedule(); });
  input.addEventListener('input', (e) => { if (!composing && !e.isComposing) schedule(); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !composing) apply(); });
  box.append(input, h('button', { type: 'button', class: 'search-clear', 'aria-label': 'Clear search', title: 'Clear search', onclick: clearSearch }, '✕'));

  const stageSel = h('select', { class: 'stage-filter', 'aria-label': 'Show stage', onchange: (e) => { state.stageFilter = e.target.value; redrawResults?.(); } });
  fillStageFilter(stageSel);
  return h('div', { class: 'toolbar' },
    box, stageSel, h('div', { class: 'grow' }), extra,
    h('button', { onclick: exportCsv }, 'Export CSV'),
    h('button', { class: 'primary add-enquiry', onclick: () => openEnquiry(null) }, addButtonLabel()));
}

const addButtonLabel = () => (loadDraft() ? '+ Resume draft enquiry' : '+ Add new enquiry');

function fillStageFilter(sel) {
  if (state.stageFilter && !stageById(Number(state.stageFilter))) state.stageFilter = '';
  sel.replaceChildren(h('option', { value: '' }, 'All stages'),
    ...state.config.stages.map((s) => h('option', { value: String(s.id) }, s.name)));
  sel.value = state.stageFilter;
}

// Bring the toolbar up to date in place (new stages, draft button), without replacing it.
function updateToolbar() {
  const sel = $app.querySelector('.stage-filter');
  if (sel && document.activeElement !== sel) {
    const wanted = ['', ...state.config.stages.map((s) => `${s.id}:${s.name}`)].join('|');
    const have = [...sel.options].map((o) => (o.value ? `${o.value}:${o.textContent}` : '')).join('|');
    if (wanted !== have) fillStageFilter(sel);
  }
  const add = $app.querySelector('.add-enquiry');
  if (add) add.textContent = addButtonLabel();
}

// Replace a results area while keeping keyboard focus on the same control, if it's redrawn.
function swapResults(container, nodes) {
  const key = document.activeElement?.dataset?.fk;
  container.replaceChildren(...nodes);
  if (key) container.querySelector(`[data-fk="${CSS.escape(key)}"]`)?.focus();
}

function noMatches() {
  if (!state.enquiries.length) {
    return h('div', { class: 'empty' }, 'No enquiries yet. Click “Add new enquiry” to log the first one.');
  }
  if (state.search.trim()) {
    return h('div', { class: 'empty' },
      h('p', {}, `No enquiries match “${state.search.trim()}”`),
      h('button', { class: 'primary big', onclick: clearSearch }, 'Clear search'));
  }
  return h('div', { class: 'empty' },
    h('p', {}, 'No enquiries in this stage.'),
    h('button', { class: 'primary big', onclick: () => { state.stageFilter = ''; updateToolbar(); fillStageFilter($app.querySelector('.stage-filter')); redrawResults?.(); } }, 'Show all stages'));
}

function sortRows(rows, fields, tickFields) {
  const { key, dir } = state.sort;
  const sortField = fields.find((f) => f.key === key) || tickFields.find((f) => f.key === key);
  return rows.sort((a, b) => {
    let va, vb;
    if (key === '_stage') { va = stageById(a.stage_id)?.position ?? 999; vb = stageById(b.stage_id)?.position ?? 999; }
    else if (sortField) { va = sortValue(sortField, a.data); vb = sortValue(sortField, b.data); }
    else { va = a.created_at + String(a.id).padStart(8, '0'); vb = b.created_at + String(b.id).padStart(8, '0'); }
    if (va === vb) return 0;
    if (va === null || va === undefined) return 1;
    if (vb === null || vb === undefined) return -1;
    return (va < vb ? -1 : 1) * dir;
  });
}

function renderList() {
  const count = h('span', { class: 'muted result-count', 'aria-live': 'polite' });
  const results = h('div', { class: 'card table-wrap results' });

  redrawResults = () => {
    const fields = activeFields().filter((f) => f.show_in_list);
    const tickFields = activeFields().filter((f) => f.type === 'checkbox');
    const rows = sortRows(filteredEnquiries(), fields, tickFields);
    count.textContent = `${rows.length} of ${state.enquiries.length}`;
    if (!rows.length) return swapResults(results, [noMatches()]);

    const sortHead = (label, k, cls = '') => h('th', {
      class: cls,
      onclick: () => { state.sort = { key: k, dir: state.sort.key === k ? -state.sort.dir : 1 }; redrawResults(); },
    }, label, state.sort.key === k ? (state.sort.dir === 1 ? ' ▲' : ' ▼') : '');

    const tickCols = tickFields.filter((f) => !f.show_in_list);
    swapResults(results, [h('table', {},
      h('thead', {}, h('tr', {},
        sortHead('Stage', '_stage'),
        fields.map((f) => sortHead(f.label, f.key, f.type === 'checkbox' ? 'center' : '')),
        tickCols.length ? h('th', { class: 'nosort' }, 'Checklist') : null)),
      h('tbody', {}, rows.map((e) => h('tr', { onclick: () => openEnquiry(e) },
        h('td', { onclick: (ev) => ev.stopPropagation() }, stageSelect(e)),
        fields.map((f) => f.type === 'checkbox' ? tickCell(e, f) : h('td', {}, displayValue(f, e.data))),
        tickCols.length ? h('td', { onclick: (ev) => ev.stopPropagation() }, h('div', { class: 'ticks' }, tickCols.map((f) => tickChip(e, f)))) : null))))]);
  };
  redrawResults();
  return h('div', {}, toolbar(count), results);
}

function stageSelect(enquiry) {
  const stage = stageById(enquiry.stage_id);
  return h('select', {
    class: 'stage-select', 'data-fk': `stage-${enquiry.id}`, 'aria-label': `Stage for ${titleOf(enquiry)}`,
    style: stage ? { color: stage.color, borderColor: stage.color + '88', background: stage.color + '14' } : {},
    onchange: (e) => quickUpdate(enquiry, { stage_id: Number(e.target.value) }),
  }, state.config.stages.map((s) => h('option', { value: s.id, selected: s.id === enquiry.stage_id }, s.name)));
}

function tickCell(enquiry, field) {
  return h('td', { class: 'center', onclick: (e) => e.stopPropagation() },
    h('input', {
      type: 'checkbox', checked: !!enquiry.data[field.key], title: field.label, 'aria-label': field.label,
      'data-fk': `tick-${enquiry.id}-${field.key}`,
      onchange: (e) => quickUpdate(enquiry, { data: { [field.key]: e.target.checked } }),
    }));
}

function tickChip(enquiry, field) {
  const on = !!enquiry.data[field.key];
  return h('button', {
    type: 'button', class: 'tick-chip' + (on ? ' on' : ''), title: on ? `Untick “${field.label}”` : `Tick “${field.label}”`,
    'aria-pressed': String(on), 'data-fk': `chip-${enquiry.id}-${field.key}`,
    onclick: (ev) => {
      ev.stopPropagation(); // on the board, ticking shouldn't also open the enquiry
      quickUpdate(enquiry, { data: { [field.key]: !on } });
    },
  }, (on ? '✓ ' : '') + field.label);
}

function quickUpdate(enquiry, body) {
  applyLocal(enquiry, body);
  refresh();
  queueSave(enquiry, async () => {
    const { enquiry: saved } = await api(`enquiries/${enquiry.id}`, { method: 'PATCH', body });
    settle(enquiry, saved);
  });
}

// "Move to ▾": the touch-friendly way to change stage (drag-and-drop doesn't work on iPads or phones).
function pickStage(enquiry, currentId = enquiry?.stage_id) {
  return new Promise((resolve) => {
    const done = (value) => {
      box.remove();
      document.removeEventListener('keydown', onKey, true);
      resolve(value);
    };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(null); } };
    const box = h('div', { class: 'choice-overlay', onmousedown: (e) => { if (e.target === box) done(null); } },
      h('div', { class: 'modal narrow', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Move to stage' },
        h('div', { class: 'modal-head' }, h('h2', {}, enquiry ? `Move “${titleOf(enquiry)}” to…` : 'Move to…'),
          h('button', { class: 'ghost icon', 'aria-label': 'Close', onclick: () => done(null) }, '✕')),
        h('div', { class: 'modal-body stage-picker' }, state.config.stages.map((s) =>
          h('button', {
            class: 'stage-choice' + (s.id === currentId ? ' current' : ''), disabled: s.id === currentId,
            style: { borderLeftColor: s.color }, onclick: () => done(s.id),
          }, h('span', { class: 'dot', style: { background: s.color } }), s.name, s.id === currentId ? h('span', { class: 'muted small' }, ' (now)') : null)))));
    document.body.append(box);
    document.addEventListener('keydown', onKey, true);
    box.querySelector('.stage-choice:not([disabled])')?.focus();
  });
}

function moveButton(enquiry, onPick, currentId = () => enquiry?.stage_id) {
  return h('button', {
    type: 'button', class: 'move-btn', 'data-fk': `move-${enquiry?.id}`,
    onclick: async (ev) => {
      ev.stopPropagation();
      const id = await pickStage(enquiry, currentId());
      if (id) onPick(id);
    },
  }, 'Move to ▾');
}

// ---------------------------------------------------------------------------
// Board: drag cards between stages with a mouse, or use "Move to ▾" on any screen.

let dragging = null;

function renderBoard() {
  const count = h('span', { class: 'muted result-count', 'aria-live': 'polite' });
  const results = h('div', { class: 'results' });

  redrawResults = () => {
    const rows = filteredEnquiries();
    count.textContent = `${rows.length} of ${state.enquiries.length}`;
    if (!rows.length) return swapResults(results, [h('div', { class: 'card' }, noMatches())]);
    const listFields = activeFields().filter((f) => f.show_in_list && f.type !== 'checkbox').slice(1, 4);
    const ticks = activeFields().filter((f) => f.type === 'checkbox');

    const columns = state.config.stages.map((stage) => {
      const items = rows.filter((e) => e.stage_id === stage.id);
      const body = h('div', { class: 'column-body' }, items.map((e) =>
        h('div', {
          class: 'board-card', draggable: 'true',
          ondragstart: (ev) => { dragging = e; ev.dataTransfer.setData('text/plain', ''); },
          ondragend: () => { dragging = null; if (needsRender) refresh(); },
          onclick: () => openEnquiry(e),
        },
          h('div', { class: 'title' }, titleOf(e)),
          h('div', { class: 'meta' }, listFields.map((f) => {
            const v = displayValue(f, e.data);
            return v !== '' ? h('span', {}, `${f.label}: ${v}`) : null;
          })),
          ticks.length ? h('div', { class: 'ticks' }, ticks.map((f) => tickChip(e, f))) : null,
          h('div', { class: 'card-actions' }, moveButton(e, (id) => quickUpdate(e, { stage_id: id }))))));
      const col = h('div', { class: 'column' },
        h('div', { class: 'column-head' }, h('span', { class: 'dot pill', style: { background: stage.color, width: '10px', height: '10px', padding: 0 } }), stage.name, h('span', { class: 'count' }, items.length)),
        body);
      col.addEventListener('dragover', (ev) => { ev.preventDefault(); col.classList.add('drag-over'); });
      col.addEventListener('dragleave', () => col.classList.remove('drag-over'));
      col.addEventListener('drop', (ev) => {
        ev.preventDefault();
        col.classList.remove('drag-over');
        const e = dragging;
        dragging = null;
        if (e && e.stage_id !== stage.id) quickUpdate(e, { stage_id: stage.id });
      });
      return col;
    });

    const unstaged = rows.filter((e) => !stageById(e.stage_id));
    // Keep the board's sideways scroll position when it's redrawn.
    const scroll = results.querySelector('.board')?.scrollLeft || 0;
    swapResults(results, [h('div', { class: 'board' }, columns),
      unstaged.length ? h('p', { class: 'muted' }, `${unstaged.length} enquiries have no stage. Find them in the Enquiries tab.`) : null].filter(Boolean));
    results.querySelector('.board').scrollLeft = scroll;
  };
  redrawResults();
  return h('div', {}, toolbar(count), h('p', { class: 'muted small board-hint' }, 'Use “Move to ▾” on a card to change its stage. With a mouse, you can also drag cards between columns.'), results);
}

// ---------------------------------------------------------------------------
// Summary

function renderSummary() {
  const all = state.enquiries;
  const stages = state.config.stages;
  const won = all.filter((e) => stageById(e.stage_id)?.is_won).length;
  const lost = all.filter((e) => stageById(e.stage_id)?.is_lost).length;
  const open = all.length - won - lost;
  const decided = won + lost;

  const stat = (label, value, hint) => h('div', { class: 'card stat' },
    h('div', { class: 'label' }, label), h('div', { class: 'value' }, value), hint ? h('div', { class: 'muted small' }, hint) : null);

  const tiles = [
    stat('Total enquiries', all.length),
    stat('Open', open),
    stat('Booked', won),
    stat('Conversion rate', all.length ? Math.round((won / all.length) * 100) + '%' : '—',
      decided ? `${Math.round((won / decided) * 100)}% of decided enquiries` : null),
  ];
  for (const f of activeFields().filter((x) => x.type === 'duration')) {
    const vals = all.map((e) => durationValue(f, e.data)).filter((v) => v !== null);
    if (vals.length) tiles.push(stat(`Avg. ${f.label.toLowerCase()}`, Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) + 'd', `across ${vals.length} enquiries`));
  }

  const bars = (title, entries) => {
    const max = Math.max(1, ...entries.map(([, n]) => n));
    return h('div', { class: 'card' }, h('h3', {}, title),
      entries.length ? entries.map(([name, n, color]) => h('div', { class: 'bar-row' },
        h('span', { class: 'name', title: name }, name),
        h('div', { class: 'bar' }, h('span', { style: { width: (n / max) * 100 + '%', background: color || 'var(--accent)' } })),
        h('span', { class: 'n' }, n))) : h('p', { class: 'muted' }, 'No data yet.'));
  };

  const panels = [bars('By stage', stages.map((s) => [s.name, all.filter((e) => e.stage_id === s.id).length, s.color]))];
  for (const f of activeFields().filter((x) => x.type === 'select')) {
    const counts = {};
    for (const e of all) {
      const v = e.data[f.key] || 'Not set';
      counts[v] = (counts[v] || 0) + 1;
    }
    panels.push(bars(`By ${f.label.toLowerCase()}`, Object.entries(counts).sort((a, b) => b[1] - a[1])));
  }
  const ticks = activeFields().filter((f) => f.type === 'checkbox');
  if (ticks.length) panels.push(bars('Checklist progress', ticks.map((f) => [f.label, all.filter((e) => e.data[f.key]).length])));

  const byMonth = {};
  for (const e of all) {
    const dateField = activeFields().find((f) => f.type === 'date');
    const d = (dateField && e.data[dateField.key]) || e.created_at.slice(0, 10);
    const m = d.slice(0, 7);
    byMonth[m] = (byMonth[m] || 0) + 1;
  }
  const months = Object.keys(byMonth).sort().slice(-12);
  panels.push(bars('Enquiries per month', months.map((m) => {
    const [y, mo] = m.split('-').map(Number);
    return [new Date(y, mo - 1, 1).toLocaleDateString('en-AU', { month: 'short', year: 'numeric' }), byMonth[m]];
  })));

  return h('div', {}, h('div', { class: 'stats' }, tiles), funnelPanel(all, stages), h('div', { class: 'summary-grid' }, panels));
}

// How far enquiries get through the workflow, and where the lost ones dropped out.
// Uses every stage each enquiry has been in, so "Toured → Lost" and "Booked → Lost" are told apart.
function funnelPanel(all, stages) {
  const flow = stages.filter((s) => !s.is_lost);
  if (!flow.length || !all.length) return null;
  const lostIds = new Set(stages.filter((s) => s.is_lost).map((s) => s.id));
  // Index (in flow order) of the furthest non-lost stage an enquiry has reached. Every enquiry counts as reaching the first.
  const furthest = (e) => {
    const seen = new Set([...(e.stage_history || []), e.stage_id]);
    let best = 0;
    flow.forEach((s, i) => { if (seen.has(s.id)) best = Math.max(best, i); });
    return best;
  };
  const reachedIdx = all.map(furthest);
  const reached = flow.map((_, i) => reachedIdx.filter((r) => r >= i).length);
  const lostAfter = flow.map((_, i) => all.filter((e, k) => lostIds.has(e.stage_id) && reachedIdx[k] === i).length);
  const pct = (a, b) => (b ? Math.round((a / b) * 100) + '%' : '—');

  return h('div', { class: 'card funnel' },
    h('h3', {}, 'Conversion & drop-off'),
    h('p', { class: 'muted small' }, 'How many enquiries reached each step, how many moved on to the next one, and how many were lost after it. Based on every stage an enquiry has been in, so an enquiry that toured and was then lost counts as “lost after Toured”.'),
    h('div', { class: 'table-wrap funnel-table' }, h('table', {},
      h('thead', {}, h('tr', {},
        h('th', { class: 'nosort' }, 'Step'), h('th', { class: 'nosort' }, 'Reached'), h('th', { class: 'nosort' }, '% of all enquiries'),
        h('th', { class: 'nosort' }, 'Went on to next step'), h('th', { class: 'nosort' }, 'Lost after this step'))),
      h('tbody', {}, flow.map((s, i) => h('tr', {},
        h('td', {}, stagePill(s)),
        h('td', {}, h('div', { class: 'funnel-bar' },
          h('div', { class: 'bar' }, h('span', { style: { width: (reached[i] / all.length) * 100 + '%', background: s.color } })),
          h('strong', {}, reached[i]))),
        h('td', {}, pct(reached[i], all.length)),
        h('td', {}, i < flow.length - 1 ? `${pct(reached[i + 1], reached[i])} → ${flow[i + 1].name}` : '—'),
        h('td', { class: lostAfter[i] ? 'lost' : 'muted' }, lostAfter[i] ? `${lostAfter[i]} (${pct(lostAfter[i], reached[i])})` : '0')))))));
}

// ---------------------------------------------------------------------------
// Enquiry modal (add + edit)

// A guard can stop a form closing (e.g. to ask about unsaved changes). Return false to keep it open.
let modalGuard = null;

function closeModal(force = false) {
  const overlay = document.querySelector('.overlay');
  if (!overlay) return;
  if (!force && modalGuard && modalGuard() === false) return;
  modalGuard = null;
  flushOpenForm = null;
  overlay.remove();
  document.removeEventListener('keydown', escClose);
  syncFromServer(); // closing a form always pulls the latest from the database
}
function escClose(e) {
  if (e.key === 'Escape' && !document.querySelector('.choice-overlay')) closeModal();
}

// A small "what would you like to do?" box on top of a form. Resolves with the chosen value (null = cancel).
function choiceDialog(title, text, choices) {
  return new Promise((resolve) => {
    const done = (value) => {
      box.remove();
      document.removeEventListener('keydown', onKey, true);
      resolve(value);
    };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(null); } };
    const box = h('div', { class: 'choice-overlay' },
      h('div', { class: 'modal narrow', role: 'alertdialog' },
        h('div', { class: 'modal-head' }, h('h2', {}, title)),
        h('div', { class: 'modal-body' }, h('p', { style: { margin: 0 } }, text)),
        h('div', { class: 'modal-foot' }, choices.map(([label, value, cls]) =>
          h('button', { class: cls || '', onclick: () => done(value) }, label)))));
    document.body.append(box);
    document.addEventListener('keydown', onKey, true);
    box.querySelector('button.primary, button')?.focus();
  });
}

function modal(title, body, footer, { narrow = false, headExtra, guard = null } = {}) {
  closeModal(true);
  const overlay = h('div', { class: 'overlay', onmousedown: (e) => { if (e.target === overlay) closeModal(); } },
    h('div', { class: 'modal' + (narrow ? ' narrow' : ''), role: 'dialog', 'aria-modal': 'true' },
      h('div', { class: 'modal-head' }, h('h2', {}, title), headExtra, h('button', { class: 'ghost icon', onclick: () => closeModal(), 'aria-label': 'Close' }, '✕')),
      h('div', { class: 'modal-body' }, body),
      footer ? h('div', { class: 'modal-foot' }, footer) : null));
  document.body.append(overlay);
  document.addEventListener('keydown', escClose);
  modalGuard = guard;
  overlay.querySelector('input, select, textarea')?.focus();
  return overlay;
}

function fieldInput(field, value, data) {
  const name = `f_${field.key}`;
  switch (field.type) {
    case 'textarea':
      return h('textarea', { name, value: value ?? '' });
    case 'number':
      return h('input', { name, type: 'number', step: 'any', value: value ?? '' });
    case 'date':
      return h('input', { name, type: 'date', value: value ?? '' });
    case 'email':
      return h('input', { name, type: 'email', value: value ?? '' });
    case 'phone':
      return h('input', { name, type: 'tel', value: value ?? '' });
    case 'select': {
      const opts = [...field.options];
      if (value && !opts.includes(value)) opts.push(value);
      return h('select', { name }, h('option', { value: '' }, '— Select —'),
        opts.map((o) => h('option', { value: o, selected: o === value }, o)));
    }
    case 'checkbox':
      return h('span', { class: 'check-box' }, h('input', { name, type: 'checkbox', checked: !!value }), 'Yes');
    case 'duration':
      return h('div', { class: 'computed', 'data-duration': field.key }, fmtDuration(durationValue(field, data)) || 'Calculated automatically');
    default:
      return h('input', { name, type: 'text', value: value ?? '' });
  }
}

// Unsaved new-enquiry drafts live in this browser until they're added or discarded,
// so closing the form, refreshing or even closing the tab never loses what was typed.
const draftKey = () => `wet_draft_${state.config.me.id}`;
function loadDraft() {
  try { return JSON.parse(localStorage.getItem(draftKey())); } catch { return null; }
}
function storeDraft(body) {
  try { localStorage.setItem(draftKey(), JSON.stringify({ body, savedAt: Date.now() })); } catch {}
}
function clearDraft() {
  try { localStorage.removeItem(draftKey()); } catch {}
}

const requiredMissing = (body) =>
  activeFields().find((f) => f.required && (body.data[f.key] === '' || body.data[f.key] === false || body.data[f.key] == null));

// Only the fields that actually changed, so two people editing different parts of the same enquiry don't overwrite each other.
function diffBody(before, after) {
  const diff = {};
  const data = {};
  for (const [k, v] of Object.entries(after.data)) if (before.data[k] !== v) data[k] = v;
  if (Object.keys(data).length) diff.data = data;
  if (before.stage_id !== after.stage_id) diff.stage_id = after.stage_id;
  if (before.assigned_to !== after.assigned_to) diff.assigned_to = after.assigned_to;
  return Object.keys(diff).length ? diff : null;
}

function openEnquiry(enquiry) {
  const isNew = !enquiry;
  const draft = isNew ? loadDraft() : null;
  const firstDate = activeFields().find((f) => f.type === 'date');
  const today = new Date().toLocaleDateString('en-CA');
  let data;
  if (enquiry) data = { ...enquiry.data };
  else if (draft) data = { ...draft.body.data };
  else data = firstDate ? { [firstDate.key]: today } : {}; // pre-fill "Date of enquiry" with today
  const stageId = enquiry ? enquiry.stage_id : draft?.body.stage_id ?? state.config.stages[0]?.id;
  const assignedTo = enquiry ? enquiry.assigned_to : draft?.body.assigned_to ?? null;

  const sections = [];
  for (const f of activeFields()) {
    let sec = sections.find((s) => s.name === f.section);
    if (!sec) sections.push((sec = { name: f.section, fields: [] }));
    sec.fields.push(f);
  }

  const err = h('div', { class: 'error hidden' });
  const showErr = (msg) => { err.textContent = msg; err.classList.remove('hidden'); };
  const hideErr = () => err.classList.add('hidden');
  const form = h('form', { style: { display: 'flex', flexDirection: 'column', gap: '20px' } },
    h('div', { class: 'form-grid' },
      h('label', { class: 'field' }, 'Stage',
        h('select', { name: 'stage_id' }, state.config.stages.map((s) =>
          h('option', { value: s.id, selected: s.id === stageId }, s.name)))),
      h('label', { class: 'field' }, 'Assigned to',
        h('select', { name: 'assigned_to' }, h('option', { value: '' }, '— Nobody —'),
          state.config.users.filter((u) => u.active || u.id === assignedTo).map((u) =>
            h('option', { value: u.id, selected: assignedTo === u.id }, u.name))))),
    sections.map((sec) => h('div', { class: 'form-section' },
      h('h3', {}, sec.name),
      h('div', { class: 'form-grid' }, sec.fields.map((f) =>
        h('label', { class: 'field' + (f.type === 'textarea' ? ' wide' : '') },
          h('span', {}, f.label, f.required ? h('span', { class: 'req' }, ' *') : null),
          fieldInput(f, data[f.key], data)))))),
    err);

  // Keep calculated durations live as dates change.
  const refreshDurations = () => {
    const current = readForm(form).data;
    for (const el of form.querySelectorAll('[data-duration]')) {
      const f = activeFields().find((x) => x.key === el.dataset.duration);
      el.textContent = fmtDuration(durationValue(f, current)) || 'Calculated automatically';
    }
  };
  // Stage pill and "Move to ▾" in the form header; picking a stage works like choosing it in the form.
  const stageEl = form.elements.stage_id;
  const pillBox = h('span', {}, stagePill(stageById(Number(stageEl.value))));
  stageEl.addEventListener('change', () => pillBox.replaceChildren(stagePill(stageById(Number(stageEl.value)))));
  const headStage = () => [pillBox, moveButton(enquiry, (id) => {
    stageEl.value = String(id);
    stageEl.dispatchEvent(new Event('change', { bubbles: true }));
  }, () => Number(stageEl.value))];
  const status = h('span', { class: 'save-state muted small' });
  let timer = null;

  if (!isNew) {
    // ---- Existing enquiry: every change saves by itself (as you type, and the moment you click away).
    let lastSaved = readForm(form);
    status.textContent = '✓ All changes saved';
    const autosave = () => {
      clearTimeout(timer);
      timer = null;
      const current = readForm(form);
      const diff = diffBody(lastSaved, current);
      if (!diff) return true;
      const missing = requiredMissing(current);
      if (missing) {
        showErr(`"${missing.label}" is required, so this change isn't saved yet.`);
        status.textContent = 'Not saved yet';
        return false;
      }
      hideErr();
      lastSaved = current;
      applyLocal(enquiry, diff);
      status.textContent = 'Saving…';
      queueSave(enquiry, async () => {
        const { enquiry: saved } = await api(`enquiries/${enquiry.id}`, { method: 'PATCH', body: diff });
        settle(enquiry, saved);
      }).then(() => { if (!timer && status.textContent === 'Saving…') status.textContent = '✓ All changes saved'; });
      if (!isInteracting()) refresh(); else needsRender = true;
      return true;
    };
    flushOpenForm = autosave;
    form.addEventListener('input', () => {
      refreshDurations();
      status.textContent = 'Editing…';
      clearTimeout(timer);
      timer = setTimeout(autosave, 800);
    });
    form.addEventListener('change', autosave); // fires when you tick, pick, or click out of a box
    form.addEventListener('submit', (e) => { e.preventDefault(); autosave(); });

    const guard = () => {
      if (autosave()) return true;
      choiceDialog('Some changes aren\u2019t saved', `${err.textContent} Close without saving them?`, [
        ['Keep editing', null, 'primary'],
        ['Close without saving', 'discard', 'danger'],
      ]).then((choice) => { if (choice === 'discard') closeModal(true); });
      return false;
    };
    const footer = [
      isAdmin() ? h('button', { class: 'danger left', onclick: () => deleteEnquiry(enquiry) }, 'Delete') : null,
      h('span', { class: 'muted small left' }, `Added by ${enquiry.created_by_name || 'unknown'} · ${fmtDateTime(enquiry.created_at)}`),
      status,
      h('button', { class: 'primary', onclick: () => closeModal() }, 'Done'),
    ];
    modal(titleOf(enquiry), [form, activityPanel(enquiry)], footer, { headExtra: headStage(), guard });
    return;
  }

  // ---- New enquiry: kept as a draft in this browser until it's added, so nothing typed is ever lost.
  const blank = (() => {
    const body = { data: {}, stage_id: state.config.stages[0]?.id ?? null, assigned_to: null };
    for (const f of activeFields()) {
      if (f.type === 'duration') continue;
      body.data[f.key] = f.type === 'checkbox' ? false : f === firstDate ? today : '';
    }
    return JSON.stringify(body);
  })();
  const isDirty = () => JSON.stringify(readForm(form)) !== blank;
  const saveDraft = () => {
    clearTimeout(timer);
    timer = null;
    if (isDirty()) {
      storeDraft(readForm(form));
      status.textContent = '✓ Draft saved';
    } else clearDraft();
  };
  flushOpenForm = saveDraft;
  form.addEventListener('input', () => {
    refreshDurations();
    clearTimeout(timer);
    timer = setTimeout(saveDraft, 400);
  });
  form.addEventListener('change', saveDraft);

  const create = () => {
    hideErr();
    const body = readForm(form);
    const missing = requiredMissing(body);
    if (missing) {
      showErr(`"${missing.label}" is required.`);
      err.scrollIntoView({ block: 'nearest' });
      return false;
    }
    // Update the screen straight away; the database save happens in the background.
    const created = {
      id: null, stage_id: body.stage_id ?? state.config.stages[0]?.id ?? null, assigned_to: body.assigned_to, data: {},
      stage_history: [], created_by_name: state.config.me.name, created_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
    };
    applyLocal(created, body);
    state.enquiries.unshift(created);
    queueSave(created, async () => {
      const { enquiry: saved } = await api('enquiries', { method: 'POST', body });
      settle(created, saved);
    });
    clearDraft();
    toast('Enquiry added');
    closeModal(true);
    refresh();
    return true;
  };
  form.addEventListener('submit', (e) => { e.preventDefault(); create(); });

  const guard = () => {
    if (!isDirty()) { clearDraft(); return true; }
    saveDraft();
    choiceDialog('Save this enquiry?', 'You\u2019ve started filling this in. What would you like to do?', [
      ['Keep editing', null, 'ghost left'],
      ['Discard', 'discard', 'danger'],
      ['Keep as draft', 'draft'],
      ['Add enquiry', 'add', 'primary'],
    ]).then((choice) => {
      if (choice === 'add') create();
      else if (choice === 'draft') {
        closeModal(true);
        refresh();
        toast('Draft kept. Click “Resume draft enquiry” to carry on.');
      } else if (choice === 'discard') {
        clearDraft();
        closeModal(true);
        refresh();
      }
    });
    return false;
  };

  const restored = draft ? h('div', { class: 'draft-banner' },
    h('span', {}, `Carrying on from your unsaved draft (${new Date(draft.savedAt).toLocaleString('en-AU', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}).`),
    h('button', { type: 'button', class: 'ghost', onclick: () => { clearDraft(); closeModal(true); openEnquiry(null); } }, 'Start a fresh one instead')) : null;
  const footer = [
    status,
    h('button', { onclick: () => closeModal() }, 'Cancel'),
    h('button', { class: 'primary', onclick: create }, 'Add enquiry'),
  ];
  modal('New enquiry', [restored, form], footer, { guard, headExtra: headStage() });
}

function readForm(form) {
  const data = {};
  for (const f of activeFields()) {
    const el = form.elements[`f_${f.key}`];
    if (!el) continue;
    data[f.key] = f.type === 'checkbox' ? el.checked : el.value;
  }
  return {
    data,
    stage_id: Number(form.elements.stage_id.value) || null,
    assigned_to: form.elements.assigned_to.value ? Number(form.elements.assigned_to.value) : null,
  };
}

function activityPanel(enquiry) {
  const list = h('div', { class: 'activity' }, h('span', { class: 'muted' }, 'Loading history…'));
  const draw = (items) => list.replaceChildren(...(items.length ? items.map((a) =>
    h('div', { class: 'activity-item' + (a.kind === 'note' ? ' note' : '') },
      h('div', { class: 'muted small' }, `${a.user_name || 'Someone'} · ${fmtDateTime(a.created_at)}${a.kind === 'note' ? ' · note' : ''}`),
      h('div', { class: 'msg' }, a.message))) : [h('span', { class: 'muted' }, 'No history yet.')]));
  whenSaved(enquiry).then(() => api(`enquiries/${enquiry.id}/activity`)).then((r) => draw(r.activity)).catch(() => {});

  const note = h('textarea', { placeholder: 'Add a note (phone call, follow-up, etc.)…' });
  const addNote = () => {
    const message = note.value.trim();
    if (!message) return;
    note.value = '';
    list.prepend(h('div', { class: 'activity-item note' },
      h('div', { class: 'muted small' }, `${state.config.me.name} · just now · note`), h('div', { class: 'msg' }, message)));
    queueSave(enquiry, async () => {
      const r = await api(`enquiries/${enquiry.id}/notes`, { method: 'POST', body: { message } });
      if (list.isConnected) draw(r.activity);
    });
  };
  return h('div', { class: 'form-section' },
    h('h3', {}, 'Notes & history'),
    h('div', { class: 'note-form' }, note, h('button', { type: 'button', onclick: addNote }, 'Add note')),
    h('div', { style: { height: '12px' } }),
    list);
}

async function deleteEnquiry(enquiry) {
  const ok = await confirmDialog(`Delete “${titleOf(enquiry)}”?`,
    `It moves to Admin settings → Recently deleted, where an admin can bring it back for ${RESTORE_DAYS} days.`,
    'Delete', { danger: true, noLabel: 'Keep it' });
  if (!ok) return;
  state.enquiries = state.enquiries.filter((e) => e !== enquiry);
  closeModal(true);
  refresh();
  toast('Enquiry deleted');
  queueSave(enquiry, () => api(`enquiries/${enquiry.id}`, { method: 'DELETE', body: {} }));
}

const RESTORE_DAYS = 30;

// ---------------------------------------------------------------------------
// CSV export

// Enquiry text often comes from public web forms. Text starting with = + - @ (or a tab / carriage
// return) would run as a formula in Excel, so it gets a leading apostrophe to keep it plain text.
function safeCell(v) {
  if (typeof v !== 'string') return v;
  return /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
}

function exportCsv() {
  const fields = activeFields();
  const esc = (v) => {
    const s = String(v ?? '');
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = ['Stage', 'Assigned to', ...fields.map((f) => f.label), 'Created'];
  const lines = [header.map(esc).join(',')];
  for (const e of filteredEnquiries()) {
    lines.push([
      stageById(e.stage_id)?.name,
      userById(e.assigned_to)?.name,
      ...fields.map((f) => {
        if (f.type === 'checkbox') return e.data[f.key] ? 'Yes' : 'No';
        if (f.type === 'duration') return durationValue(f, e.data) ?? '';
        return e.data[f.key];
      }),
      e.created_at,
    ].map(safeCell).map(esc).join(','));
  }
  api('enquiries/exported', { method: 'POST', body: { count: lines.length - 1 } }).catch(() => {}); // for the activity log
  const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv' });
  const a = h('a', { href: URL.createObjectURL(blob), download: `wedding-enquiries-${new Date().toLocaleDateString('en-CA')}.csv` });
  a.click();
  URL.revokeObjectURL(a.href);
}

// ---------------------------------------------------------------------------
// Password

function openPasswordModal() {
  const err = h('div', { class: 'error hidden' });
  const form = h('form', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
    h('label', { class: 'field' }, 'Current password', h('input', { name: 'current', type: 'password', required: true, autocomplete: 'current-password' })),
    h('label', { class: 'field' }, 'New password', h('input', { name: 'password', type: 'password', required: true, autocomplete: 'new-password' }),
      h('span', { class: 'hint' }, isAdmin() ? `At least 8 characters. ${PASSWORD_HINT}` : PASSWORD_HINT)),
    err);
  const save = async () => {
    try {
      await api('me/password', { method: 'PUT', body: { current: form.current.value, password: form.password.value } });
      closeModal();
      toast('Password changed');
    } catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); }
  };
  form.addEventListener('submit', (e) => { e.preventDefault(); save(); });
  modal('Change password', form, [h('button', { onclick: () => closeModal() }, 'Cancel'), h('button', { class: 'primary', onclick: save }, 'Change password')], { narrow: true });
}

// ---------------------------------------------------------------------------
// Two-step sign-in (optional, admins): a code from an authenticator app as well as the password.

// Draws a QR code as SVG elements (no HTML strings), using the bundled qrcode-generator library.
async function qrSvg(text) {
  const { default: qrcode } = await import('/vendor/qrcode.mjs');
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount(), q = 4;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${n + q * 2} ${n + q * 2}`);
  svg.setAttribute('class', 'qr');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'QR code to scan with your authenticator app');
  const bg = document.createElementNS(ns, 'rect');
  bg.setAttribute('width', '100%'); bg.setAttribute('height', '100%'); bg.setAttribute('fill', '#fff');
  svg.append(bg);
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + q} ${r + q}h1v1h-1z`;
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', d); path.setAttribute('fill', '#000');
  svg.append(path);
  return svg;
}

async function openTwoStep() {
  const me = state.config.me;
  if (me.twoStep) {
    const err = h('div', { class: 'error hidden', role: 'alert' });
    const pw = h('input', { type: 'password', autocomplete: 'current-password' });
    const off = async () => {
      try {
        await api('me/totp/disable', { method: 'POST', body: { password: pw.value } });
        await refreshConfig();
        closeModal(true);
        refresh();
        toast('Two-step sign-in is off');
      } catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); }
    };
    return modal('Two-step sign-in is on', [
      h('p', {}, 'When you sign in, you type your password and then a code from your authenticator app.'),
      h('label', { class: 'field' }, 'To turn it off, type your password', pw), err,
    ], [h('button', { onclick: () => closeModal() }, 'Keep it on'), h('button', { class: 'danger', onclick: off }, 'Turn it off')], { narrow: true });
  }

  // Step 1: explain. Step 2: scan + type a code. Step 3: recovery codes.
  const body = h('div', { class: 'stack' });
  const foot = h('div', { class: 'modal-foot-inner' });
  modal('Turn on two-step sign-in', body, foot, { narrow: true });
  body.replaceChildren(
    h('p', {}, 'Two-step sign-in means that a stolen password isn’t enough to get in. After your password, you also type a 6-number code from an app on your phone.'),
    h('p', {}, 'You need an authenticator app, such as Google Authenticator, Microsoft Authenticator or 1Password. They’re free.'));
  foot.replaceChildren(h('button', { onclick: () => closeModal() }, 'Not now'), h('button', { class: 'primary', onclick: scanStep }, 'Next'));

  async function scanStep() {
    let setup;
    try { setup = await api('me/totp/start', { method: 'POST', body: {} }); }
    catch (ex) { return toast(ex.message, true); }
    const err = h('div', { class: 'error hidden', role: 'alert' });
    const code = h('input', { inputmode: 'numeric', autocomplete: 'one-time-code', placeholder: '6 numbers', maxlength: '7' });
    const confirmCode = async () => {
      try {
        const r = await api('me/totp/confirm', { method: 'POST', body: { code: code.value } });
        await refreshConfig();
        codesStep(r.recoveryCodes);
      } catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); }
    };
    code.addEventListener('keydown', (e) => { if (e.key === 'Enter') confirmCode(); });
    body.replaceChildren(
      h('p', {}, '1. Open your authenticator app and add an account. Point your phone’s camera at this code:'),
      h('div', { class: 'qr-wrap' }, await qrSvg(setup.uri)),
      h('details', {}, h('summary', {}, 'Can’t scan it? Type this key instead'), h('code', { class: 'secret' }, setup.secret.replace(/(.{4})/g, '$1 ').trim())),
      h('label', { class: 'field' }, '2. Type the 6 numbers the app shows', code), err);
    foot.replaceChildren(h('button', { onclick: () => closeModal() }, 'Cancel'), h('button', { class: 'primary', onclick: confirmCode }, 'Turn it on'));
    code.focus();
  }

  function codesStep(codes) {
    const text = `Recovery codes for ${state.config.appName} (${state.config.me.email})\nEach code works once.\n\n${codes.join('\n')}`;
    body.replaceChildren(
      h('p', {}, h('strong', {}, 'Two-step sign-in is on.'), ' Keep these recovery codes somewhere safe, such as printed in the office. If you lose your phone, each code lets you in once.'),
      h('ul', { class: 'codes' }, codes.map((c) => h('li', {}, c))));
    foot.replaceChildren(
      h('button', { onclick: async () => { try { await navigator.clipboard.writeText(text); toast('Codes copied'); } catch { toast('Couldn’t copy. Please write them down.', true); } } }, 'Copy codes'),
      h('button', { onclick: () => print() }, 'Print'),
      h('button', { class: 'primary', onclick: () => { closeModal(true); refresh(); } }, 'I’ve saved them'));
  }
}

// ---------------------------------------------------------------------------
// Admin settings

function renderAdmin() {
  const tabs = [['fields', 'Form fields'], ['stages', 'Workflow stages'], ['users', 'Staff accounts'], ['import', 'Import'],
    ['deleted', 'Recently deleted'], ['audit', 'Activity log'], ['general', 'General & privacy']];
  const panels = { fields: adminFields, stages: adminStages, users: adminUsers, import: adminImport, deleted: adminDeleted, audit: adminAudit, general: adminGeneral };
  const panel = h('div', { class: 'card admin-panel' }, h('span', { class: 'muted' }, 'Loading…'));
  Promise.resolve(panels[state.adminTab]()).then((content) => panel.replaceChildren(...[content].flat(Infinity).filter(Boolean)));
  return h('div', { class: 'admin-layout' },
    h('div', { class: 'admin-nav' }, tabs.map(([k, label]) =>
      h('button', { class: state.adminTab === k ? 'active' : '', onclick: () => { state.adminTab = k; renderApp(); } }, label))),
    panel);
}

async function adminAction(fn, message) {
  try {
    await fn();
    await refreshConfig();
    if (message) toast(message);
    renderApp();
    return true;
  } catch (ex) {
    toast(ex.message, true);
    return false;
  }
}

const TYPE_LABELS = {
  text: 'Short text', textarea: 'Long text / notes', email: 'Email', phone: 'Phone', number: 'Number',
  date: 'Date', select: 'Dropdown', checkbox: 'Tick box', duration: 'Days between two dates (auto)',
};

function moveButtons(list, index, table) {
  const move = (delta) => {
    const ids = list.map((x) => x.id);
    [ids[index], ids[index + delta]] = [ids[index + delta], ids[index]];
    adminAction(() => api(`admin/${table}/order`, { method: 'PUT', body: { ids } }));
  };
  return [
    h('button', { class: 'ghost icon', title: 'Move up', disabled: index === 0, onclick: () => move(-1) }, '↑'),
    h('button', { class: 'ghost icon', title: 'Move down', disabled: index === list.length - 1, onclick: () => move(1) }, '↓'),
  ];
}

function adminFields() {
  const all = state.config.fields;
  const live = all.filter((f) => !f.archived);
  const archived = all.filter((f) => f.archived);
  return [
    h('div', { class: 'head' }, h('h2', {}, 'Form fields'), h('button', { class: 'primary', onclick: () => openFieldModal(null) }, '+ Add field')),
    h('p', { class: 'muted' }, 'These are the questions on the "Add new enquiry" form. Add tick boxes, dropdowns, dates and more. Removing a field hides it but keeps any answers already saved, so you can restore it later.'),
    live.map((f, i) => h('div', { class: 'list-row' },
      moveButtons(live, i, 'fields'),
      h('div', { class: 'grow' }, h('strong', {}, f.label), h('div', { class: 'muted small' }, `${TYPE_LABELS[f.type]} · Section: ${f.section}`)),
      f.required ? h('span', { class: 'tag' }, 'Required') : null,
      f.show_in_list ? h('span', { class: 'tag' }, 'Shown in list') : null,
      h('button', { onclick: () => openFieldModal(f) }, 'Edit'),
      h('button', { class: 'danger', onclick: async () => {
        if (await confirmDialog(`Remove “${f.label}” from the form?`, 'Answers already saved are kept, and you can put the field back later.', 'Remove field', { danger: true })) {
          adminAction(() => api(`admin/fields/${f.id}`, { method: 'DELETE', body: {} }), 'Field removed');
        }
      } }, 'Remove'))),
    archived.length ? [h('h3', { style: { marginTop: '24px' } }, 'Removed fields'),
      archived.map((f) => h('div', { class: 'list-row archived' },
        h('div', { class: 'grow' }, h('strong', {}, f.label), h('div', { class: 'muted small' }, TYPE_LABELS[f.type])),
        h('button', { onclick: () => adminAction(() => api(`admin/fields/${f.id}`, { method: 'PUT', body: { archived: false } }), 'Field restored') }, 'Restore')))] : null,
  ];
}

function openFieldModal(field) {
  const isNew = !field;
  const f = field || { label: '', type: 'checkbox', options: [], config: {}, section: 'Progress', required: false, show_in_list: false };
  const sections = [...new Set(state.config.fields.map((x) => x.section))];
  const dateFields = activeFields().filter((x) => x.type === 'date');

  let options = f.options.length ? [...f.options] : [''];
  const optionsBox = h('div', { class: 'options-editor' });
  const drawOptions = () => optionsBox.replaceChildren(
    ...options.map((o, i) => h('div', { class: 'opt' },
      h('input', { value: o, placeholder: `Option ${i + 1}`, oninput: (e) => (options[i] = e.target.value) }),
      h('button', { type: 'button', class: 'ghost icon', disabled: options.length === 1, onclick: () => { options.splice(i, 1); drawOptions(); } }, '✕'))),
    h('button', { type: 'button', onclick: () => { options.push(''); drawOptions(); optionsBox.querySelectorAll('input')[options.length - 1].focus(); } }, '+ Add option'));
  drawOptions();

  const dateSelect = (name, selected) => h('select', { name },
    h('option', { value: '' }, '— Choose a date field —'),
    dateFields.map((d) => h('option', { value: d.key, selected: d.key === selected }, d.label)));

  const optionsWrap = h('label', { class: 'field wide' }, 'Dropdown options', optionsBox);
  const durationWrap = h('div', { class: 'form-grid wide' },
    h('label', { class: 'field' }, 'From date', dateSelect('from', f.config.from)),
    h('label', { class: 'field' }, 'To date', dateSelect('to', f.config.to)));

  const err = h('div', { class: 'error hidden' });
  const typeSel = h('select', { name: 'type' }, Object.entries(TYPE_LABELS).map(([k, v]) => h('option', { value: k, selected: k === f.type }, v)));
  const form = h('form', { class: 'form-grid' },
    h('label', { class: 'field' }, 'Label', h('input', { name: 'label', value: f.label, required: true, placeholder: 'e.g. Brochure sent' })),
    h('label', { class: 'field' }, 'Type', typeSel),
    h('label', { class: 'field' }, 'Section (groups fields on the form)',
      h('input', { name: 'section', value: f.section, list: 'section-list' }),
      h('datalist', { id: 'section-list' }, sections.map((s) => h('option', { value: s })))),
    h('div', { class: 'field', style: { justifyContent: 'flex-end', gap: '10px' } },
      h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'required', checked: f.required }), 'Required'),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'show_in_list', checked: f.show_in_list }), 'Show as a column in the list')),
    optionsWrap, durationWrap, h('div', { class: 'wide' }, err));

  const syncType = () => {
    optionsWrap.classList.toggle('hidden', typeSel.value !== 'select');
    durationWrap.classList.toggle('hidden', typeSel.value !== 'duration');
  };
  typeSel.addEventListener('change', syncType);
  syncType();

  const save = async () => {
    const body = {
      label: form.label.value,
      type: typeSel.value,
      section: form.section.value,
      required: form.required.checked,
      show_in_list: form.show_in_list.checked,
      options: options.map((o) => o.trim()).filter(Boolean),
      config: { from: form.from.value, to: form.to.value },
    };
    try {
      await api(isNew ? 'admin/fields' : `admin/fields/${f.id}`, { method: isNew ? 'POST' : 'PUT', body });
      closeModal();
      await refreshConfig();
      renderApp();
      toast(isNew ? 'Field added' : 'Field updated');
    } catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); }
  };
  form.addEventListener('submit', (e) => { e.preventDefault(); save(); });
  modal(isNew ? 'Add field' : `Edit “${f.label}”`, form,
    [h('button', { onclick: () => closeModal() }, 'Cancel'), h('button', { class: 'primary', onclick: save }, isNew ? 'Add field' : 'Save')]);
}

function adminStages() {
  const stages = state.config.stages;
  return [
    h('div', { class: 'head' }, h('h2', {}, 'Workflow stages'), h('button', { class: 'primary', onclick: () => openStageModal(null) }, '+ Add stage')),
    h('p', { class: 'muted' }, 'The steps an enquiry moves through. Mark the stage that means "booked" as a win so the summary can work out your conversion rate.'),
    stages.map((s, i) => h('div', { class: 'list-row' },
      moveButtons(stages, i, 'stages'),
      h('span', { class: 'swatch', style: { background: s.color } }),
      h('div', { class: 'grow' }, h('strong', {}, s.name), h('div', { class: 'muted small' },
        `${state.enquiries.filter((e) => e.stage_id === s.id).length} enquiries`)),
      s.is_won ? h('span', { class: 'tag' }, 'Counts as booked') : null,
      s.is_lost ? h('span', { class: 'tag' }, 'Counts as lost') : null,
      h('button', { onclick: () => openStageModal(s) }, 'Edit'),
      h('button', { class: 'danger', disabled: stages.length === 1, onclick: () => deleteStage(s) }, 'Delete'))),
  ];
}

function openStageModal(stage) {
  const isNew = !stage;
  const s = stage || { name: '', color: '#8a9a8b', is_won: false, is_lost: false };
  const err = h('div', { class: 'error hidden' });
  const form = h('form', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
    h('label', { class: 'field' }, 'Name', h('input', { name: 'name', value: s.name, required: true })),
    h('label', { class: 'field' }, 'Colour', h('input', { name: 'color', type: 'color', value: s.color })),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'is_won', checked: s.is_won }), 'This stage means the wedding is booked'),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'is_lost', checked: s.is_lost }), 'This stage means the enquiry was lost'),
    err);
  const save = async () => {
    const body = { name: form.name.value, color: form.color.value, is_won: form.is_won.checked, is_lost: form.is_lost.checked };
    try {
      await api(isNew ? 'admin/stages' : `admin/stages/${s.id}`, { method: isNew ? 'POST' : 'PUT', body });
      closeModal();
      await refreshConfig();
      renderApp();
      toast(isNew ? 'Stage added' : 'Stage updated');
    } catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); }
  };
  form.addEventListener('submit', (e) => { e.preventDefault(); save(); });
  modal(isNew ? 'Add stage' : `Edit “${s.name}”`, form,
    [h('button', { onclick: () => closeModal() }, 'Cancel'), h('button', { class: 'primary', onclick: save }, 'Save')], { narrow: true });
}

function deleteStage(stage) {
  const count = state.enquiries.filter((e) => e.stage_id === stage.id).length;
  const others = state.config.stages.filter((s) => s.id !== stage.id);
  const run = (moveTo) => adminAction(async () => {
    await api(`admin/stages/${stage.id}${moveTo ? `?move_to=${moveTo}` : ''}`, { method: 'DELETE', body: {} });
    closeModal();
    await refreshEnquiries();
  }, 'Stage deleted');

  if (!count) {
    confirmDialog(`Delete the “${stage.name}” stage?`, 'No enquiries are in this stage.', 'Delete stage', { danger: true }).then((ok) => ok && run(null));
    return;
  }
  const sel = h('select', {}, others.map((s) => h('option', { value: s.id }, s.name)));
  modal(`Delete “${stage.name}”`,
    [h('p', {}, `${count} enquir${count === 1 ? 'y is' : 'ies are'} in this stage. Move them to:`), sel],
    [h('button', { onclick: () => closeModal() }, 'Cancel'), h('button', { class: 'danger', onclick: () => run(sel.value) }, 'Move & delete')],
    { narrow: true });
}

async function adminUsers() {
  const { users } = await api('admin/users');
  const me = state.config.me;
  return [
    h('div', { class: 'head' }, h('h2', {}, 'Staff accounts'), h('button', { class: 'primary', onclick: () => openUserModal(null) }, '+ Add account')),
    h('p', { class: 'muted' }, 'Staff can add and update enquiries. Admins can also change the form, workflow and accounts. When you add someone, you get a link to send them so they can choose their own password. Use “Get link” any time someone needs a new password.'),
    users.map((u) => h('div', { class: 'list-row' + (u.active ? '' : ' archived') },
      h('div', { class: 'grow' }, h('strong', {}, u.name, u.id === me.id ? ' (you)' : ''), h('div', { class: 'muted small' }, u.email)),
      h('span', { class: 'tag' }, u.role === 'admin' ? 'Admin' : 'Staff'),
      u.pending ? h('span', { class: 'tag pending' }, 'Hasn’t set password yet') : null,
      u.twoStep ? h('span', { class: 'tag' }, 'Two-step sign-in') : null,
      u.active ? null : h('span', { class: 'tag' }, 'Deactivated'),
      u.active && u.id !== me.id ? h('button', { onclick: () => sendLink(u) }, u.pending ? 'Get invite link' : 'Get password reset link') : null,
      h('button', { onclick: () => openUserModal(u) }, 'Edit'))),
  ];
}

async function sendLink(user) {
  try {
    const { inviteUrl } = await api(`admin/users/${user.id}/invite`, { method: 'POST', body: {} });
    showLinkModal(user, inviteUrl, user.pending);
    if (state.adminTab === 'users') renderApp();
  } catch (ex) { toast(ex.message, true); }
}

function showLinkModal(user, url, isNew) {
  const appName = state.config.appName;
  const subject = isNew ? `Your ${appName} account` : `Reset your ${appName} password`;
  const message = isNew
    ? `Hi ${user.name},\n\nYou've been given an account for ${appName}. Open this link to choose your password:\n\n${url}\n\nThe link works once and expires in 7 days.`
    : `Hi ${user.name},\n\nOpen this link to choose a new password for ${appName}:\n\n${url}\n\nThe link works once and expires in 7 days.`;
  const input = h('input', { value: url, readOnly: true, onfocus: (e) => e.target.select() });
  const copy = async (text, label) => {
    try { await navigator.clipboard.writeText(text); toast(`${label} copied`); }
    catch { input.select(); document.execCommand('copy'); toast(`${label} copied`); }
  };
  modal(isNew ? 'Send this link to ' + user.name : 'Password reset link for ' + user.name, [
    h('p', { style: { margin: 0 } }, isNew
      ? `Send this link to ${user.name} (${user.email}) however you like (email, text or chat). They open it and choose their own password.`
      : `Send this link to ${user.name}. They open it and choose a new password. Their old password stops working once they do.`),
    input,
    h('p', { class: 'muted small', style: { margin: 0 } }, 'The link works once and expires in 7 days. You can always get a fresh one from Staff accounts.'),
  ], [
    h('a', { class: 'btn left', href: `mailto:${encodeURIComponent(user.email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(message)}` }, 'Open in email'),
    h('button', { onclick: () => copy(message, 'Message') }, 'Copy message'),
    h('button', { class: 'primary', onclick: () => copy(url, 'Link') }, 'Copy link'),
  ], { narrow: true });
}

function openUserModal(user) {
  const isNew = !user;
  const u = user || { name: '', email: '', role: 'staff', active: true };
  const isMe = user && user.id === state.config.me.id;
  const err = h('div', { class: 'error hidden' });
  const pwInput = h('input', { name: 'password', type: 'text', autocomplete: 'off' });
  const pwField = h('label', { class: 'field' + (isNew ? ' hidden' : '') }, isNew ? 'Password' : 'Set a new password (leave blank to keep the current one)', pwInput,
    h('span', { class: 'hint' }, `Admins need at least 8 characters. ${PASSWORD_HINT}`));
  const method = isNew ? h('div', { class: 'field' },
    'How will they get their password?',
    h('label', { class: 'check', style: { fontWeight: 400 } },
      h('input', { type: 'radio', name: 'method', value: 'link', checked: true, onchange: () => pwField.classList.add('hidden') }),
      'Send them a link to choose their own (recommended)'),
    h('label', { class: 'check', style: { fontWeight: 400 } },
      h('input', { type: 'radio', name: 'method', value: 'password', onchange: () => { pwField.classList.remove('hidden'); pwInput.focus(); } }),
      'I’ll set a password for them now')) : null;
  const form = h('form', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
    h('label', { class: 'field' }, 'Name', h('input', { name: 'name', value: u.name, required: true })),
    h('label', { class: 'field' }, 'Email (used to sign in)', h('input', { name: 'email', type: 'email', value: u.email, required: true })),
    h('label', { class: 'field' }, 'Role', h('select', { name: 'role', disabled: isMe },
      h('option', { value: 'staff', selected: u.role === 'staff' }, 'Wedding staff: can add and update enquiries'),
      h('option', { value: 'admin', selected: u.role === 'admin' }, 'Admin: can also change settings and accounts'))),
    method,
    pwField,
    isNew || isMe ? null : h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'active', checked: u.active }), 'Account active (untick to block sign-in)'),
    !isNew && !isMe && u.twoStep ? h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'resetTwoStep' }),
      'Turn off their two-step sign-in (if they’ve lost their phone and recovery codes)') : null,
    err);
  const save = async () => {
    err.classList.add('hidden');
    const body = { name: form.name.value, email: form.email.value, role: form.role.value };
    const setPassword = !isNew || form.querySelector('input[name=method]:checked').value === 'password';
    if (setPassword && pwInput.value) body.password = pwInput.value;
    if (isNew && setPassword && !pwInput.value) {
      err.textContent = 'Enter a password, or choose to send them a link instead.';
      return err.classList.remove('hidden');
    }
    if (form.active) body.active = form.active.checked;
    if (form.resetTwoStep?.checked) body.resetTwoStep = true;
    try {
      const result = await api(isNew ? 'admin/users' : `admin/users/${u.id}`, { method: isNew ? 'POST' : 'PUT', body });
      closeModal();
      await refreshConfig();
      renderApp();
      if (result.inviteUrl) showLinkModal({ name: body.name, email: body.email }, result.inviteUrl, true);
      else toast(isNew ? 'Account created' : 'Account updated');
    } catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); }
  };
  form.addEventListener('submit', (e) => { e.preventDefault(); save(); });
  modal(isNew ? 'Add account' : `Edit ${u.name}`, form,
    [h('button', { onclick: () => closeModal() }, 'Cancel'), h('button', { class: 'primary', onclick: save }, isNew ? 'Create account' : 'Save')], { narrow: true });
}

// ---------------------------------------------------------------------------
// Import from a spreadsheet (CSV)

let importState = null; // { fileName, headers, rows, mapping }

// Minimal RFC 4180 CSV parser: handles quotes, commas and line breaks inside quotes.
function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  text = text.replace(/^\ufeff/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((v) => v.trim() !== ''));
}

const squash = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

// Guess which field a spreadsheet column belongs to from its heading.
function guessColumn(header) {
  const h = squash(header);
  if (!h) return '';
  if (h === 'stage' || h === 'status') return '_stage';
  const fields = activeFields().filter((f) => f.type !== 'duration');
  const exact = fields.find((f) => squash(f.label) === h || squash(f.key) === h);
  if (exact) return exact.key;
  const partial = fields.find((f) => {
    const l = squash(f.label);
    return (h.length >= 4 && l.includes(h)) || (l.length >= 4 && h.includes(l));
  });
  return partial ? partial.key : '';
}

function loadImportFile(file) {
  const reader = new FileReader();
  reader.onload = () => {
    const all = parseCsv(String(reader.result));
    // The heading row is the first row with at least 3 filled-in cells (skips titles above the table).
    const headerIndex = all.findIndex((r) => r.filter((v) => v.trim()).length >= 3);
    if (headerIndex < 0) return toast('Couldn’t find a heading row in that file.', true);
    const headers = all[headerIndex].map((v) => v.trim());
    const rows = all.slice(headerIndex + 1);
    const used = new Set();
    const mapping = headers.map((hd) => {
      const key = guessColumn(hd);
      if (!key || used.has(key)) return '';
      used.add(key);
      return key;
    });
    importState = { fileName: file.name, headers, rows, mapping };
    renderApp();
  };
  reader.readAsText(file);
}

// Split import rows into batches of at most 100 rows and about 48 KB each, so every request
// stays small however long the comments are.
const IMPORT_BATCH_ROWS = 100;
const IMPORT_BATCH_BYTES = 48 * 1024;
function importBatches(rows) {
  const batches = [];
  let batch = [], size = 0;
  for (const row of rows) {
    const bytes = new Blob([JSON.stringify(row)]).size + 1;
    if (batch.length && (batch.length >= IMPORT_BATCH_ROWS || size + bytes > IMPORT_BATCH_BYTES)) {
      batches.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(row);
    size += bytes;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

function adminImport() {
  const intro = [
    h('div', { class: 'head' }, h('h2', {}, 'Import enquiries')),
    h('p', { class: 'muted' }, 'Bring in enquiries from a spreadsheet. In Excel or Google Sheets, save the sheet as CSV (File → Save As → CSV), then choose it below. You can check which column goes where before anything is saved.'),
  ];
  const picker = h('input', { type: 'file', accept: '.csv,text/csv', onchange: (e) => e.target.files[0] && loadImportFile(e.target.files[0]) });
  if (!importState) return [...intro, picker];

  const { headers, rows, mapping, fileName } = importState;
  const fields = activeFields().filter((f) => f.type !== 'duration');
  const options = [['', '— Don’t import —'], ['_stage', 'Stage'], ...fields.map((f) => [f.key, f.label])];
  const preview = rows.slice(0, 3);
  const mappedCount = mapping.filter(Boolean).length;
  const status = h('span', { class: 'muted' });

  const runImport = async (btn) => {
    const payload = rows.map((r) => {
      const row = { data: {} };
      mapping.forEach((key, i) => {
        if (!key) return;
        if (key === '_stage') row.stage = r[i] || '';
        else row.data[key] = r[i] ?? '';
      });
      return row;
    });
    btn.disabled = true;
    let done = 0;
    try {
      for (const batch of importBatches(payload)) {
        status.textContent = `Importing… ${done} of ${payload.length}`;
        const r = await api('admin/import', { method: 'POST', body: { rows: batch } });
        done += r.imported;
      }
      importState = null;
      await Promise.all([refreshEnquiries(), refreshConfig()]);
      toast(`Imported ${done} enquiries`);
      state.view = 'list';
      renderApp();
    } catch (ex) {
      btn.disabled = false;
      status.textContent = `Stopped after ${done} of ${payload.length}: ${ex.message}`;
    }
  };

  return [
    ...intro,
    h('div', { class: 'list-row' },
      h('div', { class: 'grow' }, h('strong', {}, fileName), h('div', { class: 'muted small' }, `${rows.length} rows · ${mappedCount} columns will be imported`)),
      h('button', { onclick: () => { importState = null; renderApp(); } }, 'Choose a different file')),
    h('div', { class: 'table-wrap import-map', style: { marginTop: '12px' } },
      h('table', {},
        h('thead', {}, h('tr', {}, h('th', { class: 'nosort' }, 'Spreadsheet column'), h('th', { class: 'nosort' }, 'Goes into'), h('th', { class: 'nosort' }, 'Example values'))),
        h('tbody', {}, headers.map((hd, i) => h('tr', { class: mapping[i] ? '' : 'skipped' },
          h('td', {}, hd || h('span', { class: 'muted' }, `(column ${i + 1}, no heading)`)),
          h('td', {}, h('select', {
            onchange: (e) => { importState.mapping[i] = e.target.value; renderApp(); },
          }, options.map(([k, label]) => h('option', { value: k, selected: mapping[i] === k }, label)))),
          h('td', { class: 'muted small' }, preview.map((r) => r[i]).filter((v) => v && v.trim()).join(' · ').slice(0, 120))))))),
    h('p', { class: 'muted small' }, 'Dates can be written like 26/10/2026 or 2026-10-26. Values that don’t fit their field (for example “50-60” in a number field) are kept in the first long-text field (Comments) so nothing is lost. New dropdown choices are added automatically. Rows without a Stage start in the first stage.'),
    h('div', { style: { display: 'flex', gap: '12px', alignItems: 'center' } },
      h('button', { class: 'primary', disabled: !mappedCount, onclick: (e) => runImport(e.target) }, `Import ${rows.length} enquiries`),
      status),
  ];
}

function adminGeneral() {
  const input = h('input', { value: state.config.appName });
  const months = state.config.settings?.retentionMonths || 0;
  const on = h('input', { type: 'checkbox', checked: months > 0 });
  const monthsInput = h('input', { type: 'number', min: '1', max: '120', value: String(months || 24), class: 'months', 'aria-label': 'Number of months' });
  const saveRetention = async () => {
    const value = on.checked ? Math.max(1, Number(monthsInput.value) || 0) : 0;
    if (value && !(await confirmDialog('Turn on automatic removal?',
      `Lost enquiries that haven’t changed for ${value} months will have their names, emails, phone numbers and notes removed. This can’t be undone. The numbers in Summary stay the same.`,
      'Turn it on', { danger: true }))) return;
    adminAction(() => api('admin/settings', { method: 'PUT', body: { retentionMonths: value } }), value ? 'Automatic removal is on' : 'Automatic removal is off');
  };
  return [
    h('div', { class: 'head' }, h('h2', {}, 'General & privacy')),
    h('label', { class: 'field', style: { maxWidth: '400px' } }, 'App / venue name', input),
    h('div', { style: { marginTop: '14px' } },
      h('button', { class: 'primary', onclick: () => adminAction(() => api('admin/settings', { method: 'PUT', body: { appName: input.value } }), 'Saved') }, 'Save name')),
    h('h3', { style: { marginTop: '32px' } }, 'Remove old contact details'),
    h('p', { class: 'muted' }, 'Privacy law says not to keep personal details longer than you need them. This removes names, emails, phone numbers and notes from lost enquiries after a while. The numbers in Summary stay the same. It’s off unless you turn it on.'),
    h('label', { class: 'check retention' }, on, 'Remove contact details from lost enquiries after', monthsInput, 'months'),
    h('div', { style: { marginTop: '14px' } }, h('button', { class: 'primary', onclick: saveRetention }, 'Save')),
  ];
}

// Deleted enquiries can be brought back for 30 days.
async function adminDeleted() {
  const { enquiries } = await api('admin/deleted');
  const restore = (e) => adminAction(async () => {
    await api(`admin/deleted/${e.id}/restore`, { method: 'POST', body: {} });
    await refreshEnquiries();
  }, `“${titleOf(e)}” is back in the list`);
  const daysLeft = (e) => Math.max(0, RESTORE_DAYS - Math.floor((Date.now() - new Date(e.deleted_at.replace(' ', 'T') + 'Z')) / 86400000));
  return [
    h('div', { class: 'head' }, h('h2', {}, 'Recently deleted')),
    h('p', { class: 'muted' }, `Deleted enquiries stay here for ${RESTORE_DAYS} days in case you need them back. After that they’re removed for good.`),
    enquiries.length ? enquiries.map((e) => h('div', { class: 'list-row' },
      h('div', { class: 'grow' }, h('strong', {}, titleOf(e)),
        h('div', { class: 'muted small' }, `Deleted by ${e.deleted_by_name || 'someone'} on ${fmtDateTime(e.deleted_at)} · ${daysLeft(e)} days left to restore`)),
      h('button', { class: 'primary', onclick: () => restore(e) }, 'Restore'))) : h('div', { class: 'empty' }, 'Nothing has been deleted in the last 30 days.'),
  ];
}

// A read-only record of admin actions: who did what, and when.
async function adminAudit() {
  const list = h('div', {});
  const more = h('button', { class: 'hidden' }, 'Show older');
  let before = '';
  const load = async () => {
    const { entries } = await api(`admin/audit${before ? `?before=${before}` : ''}`);
    list.append(...entries.map((a) => h('div', { class: 'list-row audit-row' },
      h('div', { class: 'grow' }, h('strong', {}, a.action), a.detail ? h('div', {}, a.detail) : null),
      h('div', { class: 'muted small right' }, a.user_name, h('br'), fmtDateTime(a.created_at)))));
    if (!entries.length && !before) list.append(h('div', { class: 'empty' }, 'Nothing recorded yet.'));
    before = entries.length ? entries[entries.length - 1].id : before;
    more.classList.toggle('hidden', entries.length < 100);
  };
  more.addEventListener('click', load);
  await load();
  return [
    h('div', { class: 'head' }, h('h2', {}, 'Activity log')),
    h('p', { class: 'muted' }, 'Changes to accounts, form fields, stages and settings, plus imports, exports and deleted enquiries. This list can’t be edited. Changes to each enquiry are in its own history.'),
    list, more,
  ];
}

// Opening an invite link in a tab that already has the app open only changes the #hash.
window.addEventListener('hashchange', () => {
  if (new URLSearchParams(location.hash.slice(1)).get('invite')) boot();
});

boot();
