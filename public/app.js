'use strict';
/* Core: API client, auth screen, router, modal, toast and formatting helpers. */
const CP = window.CP = { csrf: null, views: {}, current: null, timers: [] };

// ---------- helpers ----------
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function bytes(n) {
  if (n == null || isNaN(n)) return '–';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; n = Number(n);
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n < 10 && i ? 1 : 0)} ${u[i]}`;
}
function duration(sec) {
  sec = Math.floor(sec); const d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60);
  return d ? `${d}d ${h}h ${m}m` : h ? `${h}h ${m}m` : m ? `${m}m ${sec % 60}s` : `${sec}s`;
}
const date = (ms) => new Date(ms).toLocaleString();
function setBar(el, pct) {
  el.classList.toggle('warn', pct >= 70 && pct < 90); el.classList.toggle('crit', pct >= 90);
  el.firstElementChild.style.width = `${Math.min(100, Math.max(0, pct))}%`;
}
Object.assign(CP, { $, $$, esc, bytes, duration, date, setBar });

// ---------- API ----------
async function api(path, body, opts = {}) {
  const init = { method: body === undefined ? 'GET' : 'POST', headers: {}, credentials: 'same-origin' };
  if (body !== undefined) {
    init.headers['X-CSRF-Token'] = CP.csrf || '';
    if (opts.raw) { init.body = body; init.headers['Content-Type'] = 'application/octet-stream'; }
    else { init.body = JSON.stringify(body); init.headers['Content-Type'] = 'application/json'; }
  }
  const res = await fetch(path, init);
  let data = {};
  try { data = await res.json(); } catch { /* non-JSON */ }
  if (res.status === 401 && !path.startsWith('/api/login')) { showAuth(); throw new Error('Session expired, please log in again'); }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}
CP.api = api;

// ---------- toast & modal ----------
function toast(msg, err = false) {
  const t = document.createElement('div');
  t.className = `toast${err ? ' err' : ''}`; t.textContent = msg;
  $('#toasts').appendChild(t);
  setTimeout(() => t.parentNode && t.parentNode.removeChild(t), err ? 6000 : 3000);
}
CP.toast = toast;
CP.fail = (e) => toast(e.message || String(e), true);

const modal = {
  open(title, html, { wide = false } = {}) {
    $('#modal-title').textContent = title;
    $('#modal-body').innerHTML = html;
    $('.modal-card').classList.toggle('wide', wide);
    $('#modal').classList.remove('hidden');
    const f = $('#modal-body input:not([type=hidden]), #modal-body textarea, #modal-body select');
    if (f) setTimeout(() => f.focus(), 30);
    return $('#modal-body');
  },
  close() {
    $('#modal').classList.add('hidden'); $('#modal-body').innerHTML = '';
    if (modal.onclose) { const f = modal.onclose; modal.onclose = null; f(); }
  },
};
CP.modal = modal;
$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal' || e.target.closest('[data-close]')) modal.close(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#modal').classList.contains('hidden')) modal.close(); });

// Promise-based confirm/prompt built on the modal (no browser dialogs).
CP.confirm = (title, message, { danger = true, ok = 'Confirm' } = {}) => new Promise((resolve) => {
  const body = modal.open(title, `<p>${message}</p><div class="modal-foot"><button class="btn" data-close>Cancel</button><button class="btn ${danger ? 'danger' : 'primary'}" id="cp-ok">${esc(ok)}</button></div>`);
  let done = false;
  modal.onclose = () => { if (!done) resolve(false); };
  $('#cp-ok', body).onclick = () => { done = true; modal.close(); resolve(true); };
});
CP.prompt = (title, label, value = '') => new Promise((resolve) => {
  const body = modal.open(title, `<form class="form" id="cp-pf"><label>${esc(label)}<input id="cp-pv" value="${esc(value)}" required></label><div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">OK</button></div></form>`);
  let done = false;
  modal.onclose = () => { if (!done) resolve(null); };
  $('#cp-pf', body).onsubmit = (e) => { e.preventDefault(); done = true; const v = $('#cp-pv', body).value; modal.close(); resolve(v); };
});
// Run fn with the button disabled; errors become toasts.
CP.busy = async (btn, fn) => {
  const label = btn && btn.textContent; if (btn) { btn.disabled = true; btn.textContent = 'Working…'; }
  try { return await fn(); } catch (e) { CP.fail(e); return undefined; } finally { if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = label; } }
};

// Show a background task's log live in the modal (installs, builds).
CP.watchTask = (taskId, title, onDone) => {
  const body = modal.open(title, '<pre class="log" id="task-log">Starting…\n</pre><div class="modal-foot"><span class="muted" id="task-state">Running…</span><button class="btn" data-close>Close</button></div>', { wide: true });
  const pre = $('#task-log', body); let from = 0; pre.textContent = '';
  const tick = async () => {
    if (!pre.isConnected) return;
    try {
      const t = await api(`/api/tasks/get?id=${taskId}&from=${from}`);
      if (t.lines.length) { pre.textContent += t.lines.join('\n') + '\n'; pre.scrollTop = pre.scrollHeight; from = t.total; }
      if (t.done) { $('#task-state', body).textContent = t.ok ? 'Finished' : 'Failed'; if (onDone) onDone(t.ok); return; }
    } catch (e) { pre.textContent += `\n${e.message}`; return; }
    setTimeout(tick, 1000);
  };
  tick();
};

// ---------- auth ----------
let setupMode = false;
function showAuth(session) {
  $('#shell').classList.add('hidden'); $('#auth').classList.remove('hidden');
  setupMode = session ? !session.setup : false;
  $('#auth-msg').textContent = setupMode ? 'First run: create the admin account (password: 8+ characters).' : 'Log in to manage this server.';
  $('#auth-pw2-wrap').classList.toggle('hidden', !setupMode);
  $('#auth-pw').autocomplete = setupMode ? 'new-password' : 'current-password';
  $('#auth-btn').textContent = setupMode ? 'Create password' : 'Log in';
  (setupMode || !$('#auth-user').value ? $('#auth-user') : $('#auth-pw')).focus();
}
$('#auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pw = $('#auth-pw').value; $('#auth-err').textContent = '';
  if (setupMode && pw !== $('#auth-pw2').value) { $('#auth-err').textContent = 'Passwords do not match'; return; }
  try {
    const r = await api(setupMode ? '/api/setup' : '/api/login', { username: $('#auth-user').value.trim().toLowerCase(), password: pw });
    CP.csrf = r.csrf; $('#auth-pw').value = ''; $('#auth-pw2').value = '';
    boot();
  } catch (err) { $('#auth-err').textContent = err.message; }
});
$('#logout-btn').addEventListener('click', async () => { await api('/api/logout', {}).catch(() => {}); CP.csrf = null; CP.me = null; showAuth({ setup: true }); });
$('#menu-btn').addEventListener('click', () => $('.sidebar').classList.toggle('open'));
$('#account-btn').addEventListener('click', () => CP.accountDialog());

// ---------- router ----------
const TITLES = { dashboard: 'Dashboard', files: 'File Manager', databases: 'MySQL Databases', apps: 'Applications', websites: 'Domains, nginx & SSL', cron: 'Cron Jobs', processes: 'Processes', backups: 'Backups', logs: 'Logs', terminal: 'Terminal', users: 'Users & Audit' };
CP.can = (section) => !!CP.me && (section === 'dashboard' || CP.me.sections.includes(section));
CP.every = (ms, fn) => { const t = setInterval(fn, ms); CP.timers.push(t); return t; };
function route() {
  CP.timers.forEach(clearInterval); CP.timers = [];
  const [name, ...rest] = (location.hash.replace(/^#\/?/, '') || 'dashboard').split('/');
  const view = CP.views[name] && CP.can(name) ? name : 'dashboard';
  $$('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.view === view));
  $('#page-title').textContent = TITLES[view];
  $('.sidebar').classList.remove('open');
  // Fresh element each render, so listeners from the previous view never pile up.
  const old = $('#view'); const el = old.cloneNode(false); old.replaceWith(el);
  el.innerHTML = '<p class="muted">Loading…</p>';
  CP.current = view;
  Promise.resolve(CP.views[view](el, decodeURIComponent(rest.join('/')))).catch((e) => { el.innerHTML = `<div class="notice bad">${esc(e.message)}</div>`; });
}
CP.route = route;
window.addEventListener('hashchange', () => { if (CP.csrf) route(); });

async function boot() {
  const s = await api('/api/session').catch(() => ({ setup: true, loggedIn: false }));
  if (!s.loggedIn) return showAuth(s);
  CP.csrf = s.csrf;
  CP.me = s.me;
  $('#whoami').textContent = `${s.user}@${s.hostname}`;
  $('#account-btn').textContent = `👤 ${s.me.username}`;
  // Hide sections this user cannot open (the server enforces the same rules).
  $$('#nav a').forEach((a) => a.classList.toggle('hidden', !CP.can(a.dataset.view)));
  $$('#nav .nav-group').forEach((g) => {
    let n = g.nextElementSibling; let any = false;
    while (n && !n.classList.contains('nav-group')) { if (!n.classList.contains('hidden')) any = true; n = n.nextElementSibling; }
    g.classList.toggle('hidden', !any);
  });
  $('#auth').classList.add('hidden'); $('#shell').classList.remove('hidden');
  route();
}
window.addEventListener('DOMContentLoaded', boot);
