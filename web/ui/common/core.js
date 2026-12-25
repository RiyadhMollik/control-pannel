'use strict';
// Core browser helpers shared by the admin and hosting panels. No inline scripts or styles (strict CSP).
(function () {
  const CP = window.CP = window.CP || {};
  CP.views = {}; CP.timers = [];

  CP.$ = (sel, root = document) => root.querySelector(sel);
  CP.$$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  CP.esc = (s) => String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  CP.html = (str) => { const t = document.createElement('template'); t.innerHTML = str.trim(); return t.content.firstElementChild; };
  CP.bytes = (n) => {
    if (n === null || n === undefined) return '∞';
    const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; let x = Number(n);
    while (x >= 1024 && i < u.length - 1) { x /= 1024; i++; }
    return `${x < 10 && i ? x.toFixed(2) : x < 100 && i ? x.toFixed(1) : Math.round(x)} ${u[i]}`;
  };
  CP.mb = (n) => (n === null || n === undefined ? 'Unlimited' : n >= 1024 ? `${+(n / 1024).toFixed(2)} GB` : `${n} MB`);
  CP.lim = (n) => (n === null || n === undefined ? '∞' : String(n));
  CP.date = (t) => (t ? new Date(t).toLocaleString() : '—');
  CP.duration = (s) => { s = Math.floor(s); const d = Math.floor(s / 86400); const h = Math.floor(s % 86400 / 3600); const m = Math.floor(s % 3600 / 60); return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`; };
  CP.pct = (used, limit) => (limit ? Math.min(100, used / limit * 100) : 0);
  CP.setWidth = (el, pct) => { el.style.width = `${Math.max(0, Math.min(100, pct))}%`; };
  CP.meter = (used, limit) => {
    const m = CP.html('<div class="meter"><i></i></div>');
    const p = CP.pct(used, limit);
    if (p >= 90) m.classList.add('err'); else if (p >= 75) m.classList.add('warn');
    CP.setWidth(m.firstElementChild, p);
    return m;
  };

  // ---------- server calls ----------
  CP.csrf = null;
  CP.onUnauthorized = () => location.reload();
  async function request(url, body) {
    const opts = { method: body === undefined ? 'GET' : 'POST', headers: {}, credentials: 'same-origin' };
    if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    if (CP.csrf) opts.headers['X-CSRF-Token'] = CP.csrf;
    const r = await fetch(url, opts);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = new Error(data.error || `Request failed (${r.status})`); e.status = r.status; e.field = data.field;
      if (r.status === 401 && !url.endsWith('/api/login')) CP.onUnauthorized();
      throw e;
    }
    return data;
  }
  CP.request = request;
  CP.rpc = (op, args = {}) => request(`/api/rpc/${op}`, args);
  // Streams: arguments travel base64url-encoded in the query string; the body is raw bytes.
  const streamUrl = (op, args) => `/api/stream/${op}?a=${btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(args)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
  CP.download = (op, args) => { const a = document.createElement('a'); a.href = streamUrl(op, args); a.download = ''; document.body.append(a); a.click(); a.remove(); };
  CP.upload = (op, args, blob, onProgress) => new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', streamUrl(op, args));
    x.setRequestHeader('X-CSRF-Token', CP.csrf);
    x.setRequestHeader('Content-Type', 'application/octet-stream');
    if (onProgress) x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    x.onload = () => {
      let d = {}; try { d = JSON.parse(x.responseText); } catch { /* not JSON */ }
      if (x.status >= 200 && x.status < 300) resolve(d);
      else { const e = new Error(d.error || `Upload failed (${x.status})`); e.status = x.status; if (x.status === 401) CP.onUnauthorized(); reject(e); }
    };
    x.onerror = () => reject(new Error('The upload was interrupted'));
    x.send(blob);
  });

  // ---------- toasts & modals ----------
  CP.toast = (msg, kind = 'ok') => {
    let box = CP.$('#toasts');
    if (!box) { box = CP.html('<div id="toasts" role="status" aria-live="polite"></div>'); document.body.append(box); }
    const t = CP.html(`<div class="toast ${kind}">${CP.esc(msg)}</div>`);
    box.append(t);
    setTimeout(() => t.remove(), kind === 'err' ? 7000 : 3500);
  };
  CP.fail = (e) => CP.toast(e.message || String(e), 'err');

  CP.modal = ({ title, body, wide = false, buttons = [] }) => new Promise((resolve) => {
    const back = CP.html(`<div class="modal-back"><div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-label="${CP.esc(title)}">
      <div class="modal-h"><span>${CP.esc(title)}</span><button class="x" aria-label="Close">×</button></div>
      <div class="modal-b"></div><div class="modal-f"></div></div></div>`);
    const b = CP.$('.modal-b', back);
    if (typeof body === 'string') b.innerHTML = body; else if (body) b.append(body);
    const opener = document.activeElement;
    const close = (val) => { back.remove(); document.removeEventListener('keydown', onKey); if (opener && opener.isConnected) opener.focus({ preventScroll: true }); resolve(val); };
    const onKey = (e) => {
      if (back !== CP.$$('.modal-back').pop()) return; // only the topmost dialog reacts
      if (e.key === 'Escape') { close(null); return; }
      if (e.key !== 'Tab') return;
      const f = CP.$$('a[href], button, input, select, textarea, [tabindex="0"]', back).filter((x) => !x.disabled && x.offsetParent);
      if (!f.length) return;
      const edge = e.shiftKey ? f[0] : f[f.length - 1];
      if (document.activeElement === edge || !back.contains(document.activeElement)) { e.preventDefault(); (e.shiftKey ? f[f.length - 1] : f[0]).focus(); }
    };
    document.addEventListener('keydown', onKey);
    CP.$('.x', back).onclick = () => close(null);
    back.addEventListener('mousedown', (e) => { if (e.target === back) close(null); });
    for (const btn of buttons) {
      const el = CP.html(`<button class="btn ${btn.cls || ''}">${CP.esc(btn.label)}</button>`);
      el.onclick = async () => {
        if (!btn.action) return close(btn.value);
        el.disabled = true;
        try { const v = await btn.action(b); if (v !== false) close(v === undefined ? true : v); } catch (e) { CP.showError(b, e); } finally { el.disabled = false; }
        return undefined;
      };
      CP.$('.modal-f', back).append(el);
    }
    document.body.append(back);
    const first = CP.$('input, select, textarea', b);
    // With no field to fill in, a dangerous dialog starts on its first button (Cancel), any other on its main one.
    (first || CP.$(CP.$('.modal-f .danger', back) ? '.modal-f .btn' : '.modal-f .btn:last-child', back) || CP.$('.x', back)).focus();
  });
  CP.confirm = (title, message, { label = 'Confirm', danger = false } = {}) => CP.modal({
    title, body: `<p>${message}</p>`,
    buttons: [{ label: 'Cancel', value: false }, { label, cls: danger ? 'danger' : 'primary', value: true }],
  });

  // ---------- forms ----------
  CP.formData = (root) => {
    const out = {};
    for (const el of CP.$$('[name]', root)) {
      if (el.type === 'checkbox') out[el.name] = el.checked;
      else if (el.type === 'radio') { if (el.checked) out[el.name] = el.value; } else out[el.name] = el.value;
    }
    return out;
  };
  CP.clearErrors = (root) => { CP.$$('.f-error', root).forEach((e) => e.remove()); CP.$$('.invalid', root).forEach((e) => e.classList.remove('invalid')); };
  CP.showError = (root, e) => {
    CP.clearErrors(root);
    const field = e.field && CP.$(`[name="${CSS.escape(e.field.split('.').pop())}"]`, root);
    if (field) {
      field.classList.add('invalid');
      const msg = CP.html(`<span class="f-error">${CP.esc(e.message.replace(/^[\w.[\]]+: /, ''))}</span>`);
      (field.closest('.input-group') || field).after(msg);
      field.focus();
    } else CP.fail(e);
  };
  // Run an async action from a button, disabling it meanwhile.
  CP.busy = async (btn, fn) => {
    const label = btn.innerHTML; btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Working…';
    try { return await fn(); } finally { btn.disabled = false; btn.innerHTML = label; }
  };
  CP.password = (len = 16) => {
    const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnopqrstuvwxyz', '23456789', '!@#%^*-_=+'];
    const all = sets.join(''); const rnd = new Uint32Array(len); crypto.getRandomValues(rnd);
    const chars = [...rnd].map((n, i) => (i < sets.length ? sets[i] : all)[n % (i < sets.length ? sets[i] : all).length]);
    for (let i = chars.length - 1; i > 0; i--) { const j = rnd[i] % (i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
    return chars.join('');
  };
  CP.strength = (pw) => {
    const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(pw)).length;
    return Math.min(100, pw.length * 4 + classes * 10 + (pw.length >= 12 ? 10 : 0));
  };
  // Password field with generator and strength meter.
  CP.passwordField = (name = 'password', label = 'Password', { confirm = true } = {}) => {
    const el = CP.html(`<div>
      <label class="f"><span>${CP.esc(label)}</span>
        <div class="input-group"><input type="password" name="${name}" autocomplete="new-password"><button type="button" class="btn gen">Generate</button></div>
        <div class="meter strength"><i></i></div><span class="f-help">Strength: <b class="sv">0</b>/100</span></label>
      ${confirm ? '<label class="f"><span>Password (Again)</span><input type="password" name="_confirm" autocomplete="new-password"></label>' : ''}
    </div>`);
    const input = CP.$(`[name="${name}"]`, el); const bar = CP.$('.strength', el);
    const update = () => {
      const s = CP.strength(input.value); CP.setWidth(bar.firstElementChild, s); CP.$('.sv', el).textContent = s;
      bar.classList.toggle('err', s < 50); bar.classList.toggle('warn', s >= 50 && s < 75);
    };
    input.addEventListener('input', update);
    CP.$('.gen', el).onclick = async () => {
      const pw = CP.password(16);
      const show = CP.html(`<div><p>A strong password was generated. Copy it somewhere safe; it is not shown again.</p><input type="text" readonly value="${CP.esc(pw)}" class="mono"></div>`);
      const ok = await CP.modal({ title: 'Password Generator', body: show, buttons: [{ label: 'Cancel', value: false }, { label: 'Use Password', cls: 'primary', value: true }] });
      if (ok) { input.value = pw; const c = CP.$('[name="_confirm"]', el); if (c) c.value = pw; update(); }
    };
    return el;
  };
  CP.checkConfirm = (root) => {
    const c = CP.$('[name="_confirm"]', root);
    if (c && c.value !== CP.$('[name="password"]', root).value) { const e = new Error('The passwords do not match.'); e.field = '_confirm'; throw e; }
  };
  // "Unlimited" number input as used on package and quota forms.
  CP.limitField = (name, label, value, { unit = '', help = '' } = {}) => {
    const unl = value === null || value === undefined;
    const el = CP.html(`<div class="f"><span class="f-label">${CP.esc(label)}</span><div class="unlimited">
      <label class="check"><input type="radio" name="_${name}_mode" value="limit" ${unl ? '' : 'checked'}><input type="number" min="0" name="${name}" value="${unl ? '' : value}"> ${CP.esc(unit)}</label>
      <label class="check"><input type="radio" name="_${name}_mode" value="unlimited" ${unl ? 'checked' : ''}> Unlimited</label></div>
      ${help ? `<span class="f-help">${CP.esc(help)}</span>` : ''}</div>`);
    const num = CP.$(`[name="${name}"]`, el);
    num.addEventListener('focus', () => { CP.$('[value="limit"]', el).checked = true; });
    return el;
  };
  CP.readLimit = (root, name) => {
    const mode = CP.$(`[name="_${name}_mode"]:checked`, root);
    if (!mode || mode.value === 'unlimited') return null;
    const n = CP.$(`[name="${name}"]`, root).value;
    if (n === '') { const e = new Error('Enter a number or choose Unlimited'); e.field = name; throw e; }
    return Number(n);
  };

  // ---------- tables ----------
  // CP.table({ columns: [{ key, label, render?, sort?, cls? }], rows, empty, search: true, actions? })
  CP.table = ({ columns, rows, empty = 'Nothing to show.', search = false, searchKeys, tools }) => {
    const wrap = CP.html('<div></div>');
    let sortKey = null; let sortDir = 1; let filter = '';
    if (search || tools) {
      const bar = CP.html('<div class="table-tools"></div>');
      if (search) {
        const s = CP.html('<input type="search" placeholder="Search" aria-label="Search this table">');
        s.addEventListener('input', () => { filter = s.value.toLowerCase(); draw(); });
        bar.append(s);
      }
      if (tools) bar.append(tools);
      wrap.append(bar);
    }
    const table = CP.html('<table class="t"><thead><tr></tr></thead><tbody></tbody></table>');
    const scroll = CP.html('<div class="t-wrap"></div>'); scroll.append(table); wrap.append(scroll);
    const tr = CP.$('thead tr', table);
    for (const c of columns) {
      const th = CP.html(`<th class="${c.sort === false ? '' : 'sortable'} ${c.thCls || ''}">${CP.esc(c.label)}</th>`);
      if (c.sort !== false) {
        th.onclick = () => {
          sortDir = sortKey === c.key ? -sortDir : 1; sortKey = c.key;
          CP.$$('th', tr).forEach((x) => x.removeAttribute('aria-sort')); th.setAttribute('aria-sort', sortDir > 0 ? 'ascending' : 'descending'); draw();
        };
        th.tabIndex = 0; th.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); th.onclick(); } };
      }
      tr.append(th);
    }
    function draw() {
      const tb = CP.$('tbody', table); tb.innerHTML = '';
      let list = rows;
      if (filter) list = list.filter((r) => (searchKeys || columns.map((c) => c.key)).some((k) => String(r[k] === null || r[k] === undefined ? '' : r[k]).toLowerCase().includes(filter)));
      if (sortKey) list = [...list].sort((a, b) => { const x = a[sortKey]; const y = b[sortKey]; return (x > y ? 1 : x < y ? -1 : 0) * sortDir; });
      if (!list.length) { tb.append(CP.html(`<tr><td class="empty" colspan="${columns.length}">${CP.esc(filter ? 'No matches.' : empty)}</td></tr>`)); return; }
      for (const r of list) {
        const row = document.createElement('tr');
        for (const c of columns) {
          const td = document.createElement('td'); if (c.cls) td.className = c.cls;
          const v = c.render ? c.render(r) : CP.esc(r[c.key]);
          if (v instanceof Node) td.append(v); else td.innerHTML = v === undefined ? '' : v;
          row.append(td);
        }
        tb.append(row);
      }
    }
    draw();
    wrap.update = (newRows) => { rows = newRows; draw(); };
    return wrap;
  };
  // A cell with action buttons: [{label, cls, onClick}]
  CP.actions = (items) => {
    const span = document.createElement('span');
    for (const it of items.filter(Boolean)) {
      const b = CP.html(`<button class="btn sm ${it.cls || ''}">${it.icon ? CP.icon(it.icon) : ''}${CP.esc(it.label)}</button>`);
      b.onclick = it.onClick; span.append(b, ' ');
    }
    return span;
  };

  // ---------- routing ----------
  CP.parseHash = () => {
    const h = location.hash.replace(/^#\/?/, '');
    const [id, qs] = h.split('?');
    return { id: id || 'home', params: Object.fromEntries(new URLSearchParams(qs || '')) };
  };
  CP.go = (id, params) => { location.hash = `#/${id}${params ? `?${new URLSearchParams(params)}` : ''}`; };
  CP.clearTimers = () => { CP.timers.forEach((t) => clearInterval(t)); CP.timers = []; };
  CP.every = (ms, fn) => { CP.timers.push(setInterval(fn, ms)); };

  // ---------- login screen ----------
  CP.request = request;
  CP.loginScreen = ({ branding, panelLabel, onLogin, logins = [] }) => {
    document.body.innerHTML = '';
    const el = CP.html(`<div class="login-wrap">
      <div class="login-brand">${CP.wordmark(branding, panelLabel)}</div>
      <form class="login-card" autocomplete="on">
        <h1>Log in</h1>
        ${branding.loginMessage ? `<p class="login-msg">${CP.esc(branding.loginMessage)}</p>` : ''}
        <div class="alert err hidden" role="alert"></div>
        <div class="cred">
          <label class="f"><span>Username</span><input type="text" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required></label>
          <label class="f"><span>Password</span><input type="password" name="password" autocomplete="current-password" required></label>
        </div>
        <label class="f answer hidden"><span class="q"></span><input type="text" name="answer" autocomplete="off" maxlength="200"><span class="f-help">You log in from a new address. Answer your security question.</span></label>
        <label class="f otp hidden"><span>Security Code</span><input type="text" name="otp" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code">
          <span class="f-help">Enter the 6-digit code from your authenticator app.</span></label>
        <button class="btn primary" type="submit">Log in</button>
        ${logins.length ? `<div class="login-ext">${logins.map((p) => `<a class="btn" href="/openid/start?provider=${CP.esc(p.id)}">Log in with ${CP.esc(p.name)}</a>`).join('')}</div>` : ''}
      </form>
      <div class="login-foot">${location.protocol === 'https:' ? 'Secure connection' : 'Unencrypted connection (development mode)'} · ${CP.esc(location.host)}${branding.supportUrl ? ` · <a href="${CP.esc(branding.supportUrl)}" target="_blank" rel="noopener noreferrer">Get help</a>` : ''}</div></div>`);
    document.body.append(el);
    const form = CP.$('form', el); const err = CP.$('.alert', el);
    CP.$('[name=username]', form).focus();
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      err.classList.add('hidden');
      const btn = CP.$('button[type=submit]', form);
      const d = CP.formData(form);
      try {
        const r = await CP.busy(btn, () => request('/api/login', { username: d.username, password: d.password, otp: d.otp || undefined, answer: d.answer || undefined }));
        if (!r.actor) {
          CP.$('.cred', form).classList.add('hidden'); CP.$('.otp', form).classList.toggle('hidden', !r.needOtp); CP.$('.answer', form).classList.toggle('hidden', !r.needAnswer); CP.$('.q', form).textContent = r.needAnswer || '';
          CP.$(r.needAnswer ? '[name=answer]' : '[name=otp]', form).focus(); return;
        }
        CP.csrf = r.csrf;
        onLogin(r);
      } catch (e) { err.textContent = e.message; err.classList.remove('hidden'); }
    });
  };

  // WCAG relative luminance of a #rgb or #rrggbb colour.
  function luminance(hex) {
    const h = hex.replace('#', ''); const full = h.length === 3 ? h.replace(/./g, '$&$&') : h;
    const [r, g, b] = [0, 2, 4].map((i) => { const c = parseInt(full.slice(i, i + 2), 16) / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  CP.applyBranding = (b) => {
    document.title = `${b.name}`;
    const root = document.documentElement;
    if (b.accent) { root.style.setProperty('--accent', b.accent); root.style.setProperty('--accent-ink', luminance(b.accent) > 0.3 ? '#14192b' : '#ffffff'); }
    if (b.header) { root.style.setProperty('--header', b.header); root.classList.toggle('light-header', luminance(b.header) > 0.3); }
  };
  // Announcements from Modify Panel News, at the top of a home page.
  CP.showNews = async (root) => {
    const list = await CP.rpc('settings.news').catch(() => []);
    if (!list.length || !root.isConnected) return;
    const box = CP.html('<section class="panel-news" aria-label="Announcements"></section>');
    for (const n of list) box.append(CP.html(`<div class="alert ${n.kind === 'warn' ? 'warn' : 'info'}"><b>${CP.esc(n.title)}</b>${n.body ? `<div class="news-body">${CP.esc(n.body)}</div>` : ''}</div>`));
    root.prepend(box);
  };
  CP.logout = async () => { try { await request('/api/logout', {}); } catch { /* ignore */ } location.hash = ''; location.reload(); };
  CP.coming = (title, phase) => CP.html(`<div class="panel"><div class="pb coming">${CP.icon('clock')}<h3>${CP.esc(title)}</h3>
    <p>This tool is part of build phase ${phase} and is not available yet.</p></div></div>`);

  // ---------- tabs ----------
  // CP.tabs(root, [{ id, label, render(panel) }], { active, onChange }) appends a tab bar and its panel to root.
  // Each tab is rendered when it is first opened. Returns { select(id), refresh(id?), current() }.
  let tabSeq = 0;
  CP.tabs = (root, tabs, { active, onChange } = {}) => {
    const uid = `tabs${++tabSeq}`; const panels = {}; let cur = null;
    const bar = CP.html('<div class="tabs" role="tablist"></div>');
    const holder = CP.html('<div></div>');
    root.append(bar, holder);
    const draw = async (t) => {
      const p = panels[t.id]; p.innerHTML = '';
      try { await t.render(p); } catch (e) { p.append(CP.html(`<div class="alert err">${CP.esc(e.message)}</div>`)); }
    };
    const select = async (id) => {
      const t = tabs.find((x) => x.id === id) || tabs[0]; cur = t.id;
      for (const b of CP.$$('button', bar)) { const on = b.dataset.id === cur; b.classList.toggle('on', on); b.setAttribute('aria-selected', on); b.tabIndex = on ? 0 : -1; }
      const fresh = !panels[cur];
      if (fresh) { panels[cur] = CP.html(`<div role="tabpanel" id="${uid}-p-${CP.esc(cur)}" aria-labelledby="${uid}-t-${CP.esc(cur)}"></div>`); holder.append(panels[cur]); }
      for (const [k, p] of Object.entries(panels)) p.classList.toggle('hidden', k !== cur);
      if (onChange) onChange(cur);
      if (fresh) await draw(t);
    };
    for (const t of tabs) {
      const b = CP.html(`<button type="button" role="tab" id="${uid}-t-${CP.esc(t.id)}" data-id="${CP.esc(t.id)}">${CP.esc(t.label)}</button>`);
      b.onclick = () => select(t.id); bar.append(b);
    }
    bar.addEventListener('keydown', (e) => {
      const i = tabs.findIndex((t) => t.id === cur); const n = tabs.length;
      const to = { ArrowRight: (i + 1) % n, ArrowLeft: (i + n - 1) % n, Home: 0, End: n - 1 }[e.key];
      if (to === undefined) return;
      e.preventDefault(); select(tabs[to].id); bar.children[to].focus();
    });
    const ready = select(active);
    return { select, current: () => cur, refresh: (id = cur) => (panels[id] ? draw(tabs.find((t) => t.id === id)) : undefined), ready };
  };

  // ---------- charts ----------
  const SVGNS = 'http://www.w3.org/2000/svg';
  const sv = (tag, attrs, text) => { const e = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, v); if (text !== undefined) e.textContent = text; return e; };
  const compact = (n) => (Math.abs(n) >= 10000 ? new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(n) : String(+Number(n).toFixed(2)));
  // Round tick values from 0 (or below, for negative data) up to at least `max`.
  function ticks(min, max, base) {
    if (max <= min) max = min + 1;
    const unit = base === 1024 && max >= 1024 ? 1024 ** Math.floor(Math.log(max) / Math.log(1024)) : 1;
    const raw = (max - min) / unit / 4; const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].find((m) => m * mag >= raw - 1e-9) * mag * unit;
    const out = []; for (let t = Math.floor(min / step) * step; ; t += step) { out.push(+t.toPrecision(12)); if (t >= max - step * 1e-9) break; }
    return out;
  }
  const timeFormat = (span) => (t, full) => new Date(t).toLocaleString(undefined, full ? { month: 'short', day: 'numeric', ...(span <= 40 * 864e5 ? { hour: '2-digit', minute: '2-digit' } : { year: 'numeric' }) }
    : span <= 2 * 864e5 ? { hour: '2-digit', minute: '2-digit' } : { month: 'short', day: 'numeric' });
  // CP.chart(el, { type: 'line' | 'bar', series: [{ label, points: [[x, y], ...] }], xLabel, yLabel, yFormat, xFormat, height, title, max, table })
  // x: numbers, millisecond timestamps, Dates or category names; y: a number, or null for a gap. Up to 8 series.
  // Clears `el`, redraws when it changes width, and returns { update(options) } for live data.
  CP.chart = (el, options) => {
    let o = { type: 'line', height: 240, table: true, ...options }; let hover = null; let lastW = 0;
    const wrap = CP.html('<div class="chart"></div>'); el.innerHTML = ''; el.append(wrap);
    const draw = () => {
      const series = (o.series || []).slice(0, 8).map((s) => ({ label: s.label || '', points: (s.points || []).map(([x, y]) => [x instanceof Date ? x.getTime() : x, y === null || y === undefined || Number.isNaN(Number(y)) ? null : Number(y)]) }));
      const opened = CP.$('details[open]', wrap); const focused = wrap.contains(document.activeElement) && document.activeElement.matches('svg');
      wrap.innerHTML = '';
      const all = series.flatMap((s) => s.points);
      if (!all.some((p) => p[1] !== null)) { wrap.append(CP.html('<div class="chart-empty">No data to show yet.</div>')); return; }
      const yf = o.yFormat || compact;
      const numeric = all.every((p) => typeof p[0] === 'number');
      const bar = o.type === 'bar';
      const xs = [...new Set(all.map((p) => p[0]))]; if (numeric) xs.sort((a, b) => a - b);
      const isTime = numeric && xs[0] > 1e11; const span = numeric ? xs[xs.length - 1] - xs[0] : 0;
      const tf = timeFormat(span);
      const xf = o.xFormat || (isTime ? tf : (x) => String(x)); const xFull = o.xFormat || (isTime ? (x) => tf(x, true) : (x) => String(x));
      const at = series.map((s) => new Map(s.points));
      if (series.length > 1) wrap.append(CP.html(`<div class="chart-legend">${series.map((s, i) => `<span><i class="s${i + 1}"></i>${CP.esc(s.label)}</span>`).join('')}</div>`));

      const W = Math.max(220, wrap.clientWidth || 600); const H = o.height; lastW = wrap.clientWidth;
      const ys = all.map((p) => p[1]).filter((y) => y !== null);
      const t = ticks(Math.min(0, ...ys), o.max !== undefined ? o.max : Math.max(0, ...ys), yf === CP.bytes ? 1024 : 10);
      const lo = t[0]; const hi = t[t.length - 1]; const labels = t.map((v) => String(yf(v)));
      const L = Math.max(28, Math.max(...labels.map((l) => l.length)) * 6.6 + 12); const R = 14; const T = o.yLabel ? 24 : 10; const B = o.xLabel ? 44 : 26;
      const X0 = L; const X1 = W - R; const Y0 = H - B; const Y1 = T;
      const y = (v) => Y0 - (v - lo) / (hi - lo) * (Y0 - Y1);
      const band = (X1 - X0) / xs.length;
      const pos = new Map(xs.map((v, i) => [v, bar ? X0 + band * (i + 0.5) : xs.length === 1 ? (X0 + X1) / 2 : numeric ? X0 + (v - xs[0]) / span * (X1 - X0) : X0 + i / (xs.length - 1) * (X1 - X0)]));
      const svg = sv('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', tabindex: 0, 'aria-label': `${o.title || series.map((s) => s.label).filter(Boolean).join(', ') || 'Chart'}. Use the left and right arrow keys to read values.` });
      t.forEach((v, i) => { svg.append(sv('line', { class: v === 0 ? 'axis' : 'grid', x1: X0, x2: X1, y1: y(v), y2: y(v) }), sv('text', { class: 'tick', x: X0 - 8, y: y(v) + 4, 'text-anchor': 'end' }, labels[i])); });
      // x labels: as many as fit without touching
      const widest = Math.max(...xs.map((v) => String(xf(v)).length)) * 6.4 + 18; const every = Math.max(1, Math.ceil(widest / ((X1 - X0) / Math.max(1, bar ? xs.length : xs.length - 1))));
      let lastX = -1e9;
      xs.forEach((v, i) => {
        if (i % every) return; const px = pos.get(v); if (px - lastX < widest) return; lastX = px;
        const text = String(xf(v)); const half = text.length * 3.2;
        svg.append(sv('text', { class: 'tick', x: Math.min(W - half - 2, Math.max(half + 2, px)), y: Y0 + 17, 'text-anchor': 'middle' }, text));
      });
      if (o.xLabel) svg.append(sv('text', { class: 'tick', x: (X0 + X1) / 2, y: H - 6, 'text-anchor': 'middle' }, o.xLabel));
      if (o.yLabel) svg.append(sv('text', { class: 'tick', x: 2, y: 12 }, o.yLabel));

      const cursor = sv('line', { class: 'cursor hidden', y1: Y1, y2: Y0 });
      if (bar) {
        const group = Math.min(band * 0.72, 40 * series.length); const w = Math.max(1, (group - 2 * (series.length - 1)) / series.length);
        xs.forEach((v) => series.forEach((s, i) => {
          const val = at[i].get(v); if (!val) return;
          const x0 = pos.get(v) - group / 2 + i * (w + 2); const h = Math.abs(y(val) - y(0)); const r = Math.min(4, w / 2, h); const d = val > 0 ? -1 : 1; const b = y(0);
          svg.append(sv('path', { class: `bar s${i + 1}`, d: `M${x0} ${b}v${d * (h - r)}q0 ${d * r} ${r} ${d * r}h${w - 2 * r}q${r} 0 ${r} ${-d * r}v${-d * (h - r)}z` }));
        }));
      } else {
        svg.append(cursor);
        series.forEach((s, i) => {
          let d = ''; let pen = false; const pts = numeric ? [...s.points].sort((a, b) => a[0] - b[0]) : s.points;
          for (const [px, v] of pts) { if (v === null) { pen = false; continue; } d += `${pen ? 'L' : 'M'}${pos.get(px).toFixed(1)} ${y(v).toFixed(1)}`; pen = true; }
          const real = pts.filter((p) => p[1] !== null);
          if (series.length === 1 && real.length > 1 && real.length === pts.length) svg.append(sv('path', { class: `area s${i + 1}`, d: `${d}L${pos.get(real[real.length - 1][0])} ${y(0)}L${pos.get(real[0][0])} ${y(0)}z` }));
          svg.append(sv('path', { class: `line s${i + 1}`, d }));
          if (real.length === 1) svg.append(sv('circle', { class: `dot s${i + 1}`, cx: pos.get(real[0][0]), cy: y(real[0][1]), r: 4 }));
        });
      }
      const dots = sv('g'); svg.append(dots);
      const tip = CP.html('<div class="chart-tip hidden" role="status"></div>');
      const plot = CP.html('<div class="chart-plot"></div>'); plot.append(svg, tip); wrap.append(plot);
      const show = (i) => {
        hover = i; dots.innerHTML = '';
        cursor.classList.toggle('hidden', i === null); tip.classList.toggle('hidden', i === null);
        if (i === null) return;
        const v = xs[i]; const px = pos.get(v); cursor.setAttribute('x1', px); cursor.setAttribute('x2', px);
        if (!bar) series.forEach((s, k) => { const val = at[k].get(v); if (val !== null && val !== undefined) dots.append(sv('circle', { class: `dot s${k + 1}`, cx: px, cy: y(val), r: 4 })); });
        tip.innerHTML = `<b>${CP.esc(xFull(v))}</b>${series.map((s, k) => { const val = at[k].get(v); return val === null || val === undefined ? '' : `<span><i class="s${k + 1}"></i>${CP.esc(s.label)}<em>${CP.esc(yf(val))}</em></span>`; }).join('')}`;
        const tw = tip.offsetWidth; tip.style.left = `${px + 14 + tw > W ? Math.max(0, px - 14 - tw) : px + 14}px`; tip.style.top = `${Y1}px`;
      };
      svg.addEventListener('pointermove', (e) => {
        const px = e.clientX - svg.getBoundingClientRect().left; let best = 0;
        xs.forEach((v, i) => { if (Math.abs(pos.get(v) - px) < Math.abs(pos.get(xs[best]) - px)) best = i; });
        if (best !== hover) show(best);
      });
      svg.addEventListener('pointerleave', () => show(null));
      svg.addEventListener('blur', () => show(null));
      svg.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { show(null); return; }
        const d = { ArrowRight: 1, ArrowLeft: -1 }[e.key]; if (!d) return;
        e.preventDefault(); show(hover === null ? (d > 0 ? 0 : xs.length - 1) : Math.max(0, Math.min(xs.length - 1, hover + d)));
      });
      if ((o.series || []).length > 8) wrap.append(CP.html(`<p class="small muted">Showing the first 8 of ${o.series.length} series.</p>`));
      if (o.table) {
        const det = CP.html(`<details class="chart-table" ${opened ? 'open' : ''}><summary>View as table</summary><div class="t-wrap"></div></details>`);
        const fill = () => {
          if (!det.open || CP.$('table', det)) return;
          CP.$('.t-wrap', det).append(CP.html(`<table class="t"><thead><tr><th>${CP.esc(o.xLabel || (isTime ? 'Time' : ''))}</th>${series.map((s) => `<th>${CP.esc(s.label || o.yLabel || 'Value')}</th>`).join('')}</tr></thead><tbody>${xs.map((v) => `<tr><td>${CP.esc(xFull(v))}</td>${at.map((m) => { const val = m.get(v); return `<td>${val === null || val === undefined ? '' : CP.esc(yf(val))}</td>`; }).join('')}</tr>`).join('')}</tbody></table>`));
        };
        det.addEventListener('toggle', fill); fill(); wrap.append(det);
      }
      if (focused) svg.focus({ preventScroll: true });
      if (hover !== null) show(hover < xs.length ? hover : null);
    };
    draw();
    if (window.ResizeObserver) new ResizeObserver(() => { if (wrap.clientWidth && Math.abs(wrap.clientWidth - lastW) > 1) draw(); }).observe(wrap);
    return { update: (more) => { o = { ...o, ...more }; draw(); }, el: wrap };
  };

  // ---------- panel frame (both shells) ----------
  // Small per-browser preferences; storage may be blocked or hold junk.
  CP.pref = (key, fallback) => { try { const v = JSON.parse(localStorage.getItem(key)); return v === null ? fallback : v; } catch { return fallback; } };
  CP.setPref = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage is off */ } };

  // The product's own wordmark: badge letters, name, and which panel this is.
  CP.wordmark = (branding, label, cls = '') => `<span class="wordmark ${cls}">${branding.logo ? `<img class="logo-img" alt="" src="${CP.esc(branding.logo)}">` : `<span class="logo sm">${CP.esc(branding.short || 'CP')}</span>`}<span class="wm-name">${CP.esc(branding.name)} <i>${CP.esc(label)}</i></span></span>`;

  // A button that opens a small panel under it. Closes on Escape, on an outside click, and after choosing a link.
  CP.popover = (btn, pop) => {
    btn.setAttribute('aria-expanded', 'false'); btn.setAttribute('aria-haspopup', 'true'); pop.hidden = true;
    const set = (open) => { pop.hidden = !open; btn.setAttribute('aria-expanded', open); };
    btn.addEventListener('click', () => { set(pop.hidden); if (!pop.hidden) { const f = CP.$('a, button', pop); if (f) f.focus(); } });
    document.addEventListener('click', (e) => { if (!pop.hidden && !btn.contains(e.target) && (!pop.contains(e.target) || e.target.closest('a'))) set(false); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !pop.hidden) { set(false); btn.focus(); } });
    return set;
  };

  // Search box with a results dropdown. find(q) resolves to [{ group, title, sub, icon, href }].
  let omniSeq = 0;
  CP.omnibox = (box, find) => {
    const input = CP.$('input', box); const id = `omni${++omniSeq}`; let sel = -1; let turn = 0; let timer = null;
    const list = CP.html(`<div class="omni-list" id="${id}" role="listbox" hidden></div>`); box.append(list);
    for (const [k, v] of Object.entries({ role: 'combobox', 'aria-expanded': 'false', 'aria-controls': id, 'aria-autocomplete': 'list', autocomplete: 'off' })) input.setAttribute(k, v);
    const close = () => { turn++; clearTimeout(timer); list.hidden = true; sel = -1; input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); };
    const mark = (i) => {
      const opts = CP.$$('a', list); if (!opts.length) return;
      sel = (i + opts.length) % opts.length;
      opts.forEach((a, k) => { a.classList.toggle('sel', k === sel); a.setAttribute('aria-selected', k === sel); });
      opts[sel].scrollIntoView({ block: 'nearest' }); input.setAttribute('aria-activedescendant', opts[sel].id);
    };
    const run = async () => {
      const q = input.value.trim(); if (!q) { close(); return; }
      const mine = ++turn; const found = await find(q); if (mine !== turn) return;
      let group = null;
      list.innerHTML = found.length ? found.map((r, i) => `${r.group !== group ? `<div class="omni-g" role="presentation">${CP.esc(group = r.group)}</div>` : ''}<a role="option" tabindex="-1" id="${id}-${i}" href="${CP.esc(r.href)}">${CP.duo(r.icon)}<span>${CP.esc(r.title)}${r.sub ? `<small>${CP.esc(r.sub)}</small>` : ''}</span></a>`).join('') : '<div class="omni-none">Nothing matches your search.</div>';
      list.hidden = false; input.setAttribute('aria-expanded', 'true'); sel = -1; if (found.length) mark(0);
    };
    input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => run().catch(CP.fail), 120); });
    input.addEventListener('focus', () => { if (input.value.trim()) run().catch(CP.fail); });
    input.addEventListener('keydown', async (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); mark(sel + (e.key === 'ArrowDown' ? 1 : -1)); }
      else if (e.key === 'Escape') { input.value = ''; close(); }
      else if (e.key === 'Enter') { e.preventDefault(); if (list.hidden) await run(); const a = CP.$('a.sel', list); if (a) a.click(); }
    });
    list.addEventListener('mousedown', (e) => e.preventDefault()); // keep the focus in the box until the click lands
    list.addEventListener('click', (e) => { if (e.target.closest('a')) { input.value = ''; close(); input.blur(); } });
    box.addEventListener('focusout', (e) => { if (!box.contains(e.relatedTarget)) close(); });
    return { focus: () => { input.focus(); input.select(); } };
  };
  // Tools whose title, keywords or description hold every typed word; title matches come first.
  CP.matchTools = (tools, q) => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return tools.map((t) => {
      const title = t.title.toLowerCase(); const hay = `${title} ${t.keywords || ''} ${t.sub || ''}`.toLowerCase();
      if (!words.every((w) => hay.includes(w))) return null;
      return { t, s: title.startsWith(words[0]) ? 0 : words.every((w) => title.includes(w)) ? 1 : 2 };
    }).filter(Boolean).sort((a, b) => a.s - b.s).map((x) => x.t);
  };

  // Notices for the bell. A view file may add a source: CP.noticeSources.push(async (session, acct) => [{ kind: 'warn' | 'err' | 'info', title, text, href }])
  CP.noticeSources = [];

  // Runs fn every `ms` for the life of the page, but only while the tab is visible and in use: polling
  // forever would keep an unattended session from ever reaching its idle timeout.
  let lastInput = Date.now();
  for (const ev of ['pointerdown', 'pointermove', 'keydown', 'wheel']) document.addEventListener(ev, () => { lastInput = Date.now(); }, { passive: true, capture: true });
  CP.everyWhileActive = (ms, fn) => setInterval(() => { if (!document.hidden && Date.now() - lastInput < 10 * 60000) fn(); }, ms);

  // Builds sidebar + top bar + main area. `side` and `strip` are elements; menu is [{ label, icon, href | onClick }].
  CP.frame = ({ cls, branding, label, side, strip, search, userName, tag, menu, notices }) => {
    document.body.innerHTML = '';
    const app = CP.html(`<div class="app ${cls}">
      <button type="button" class="skip">Skip to content</button>
      <aside class="side" id="side" aria-label="Main menu"><a class="side-brand" href="#/home" aria-label="${CP.esc(`${branding.name} ${label} home`)}">${CP.wordmark(branding, label)}</a></aside>
      <div class="side-back"></div>
      <div class="app-col"><header class="topbar">
        <button type="button" class="bar-btn menu-btn" aria-label="Menu" aria-controls="side" aria-expanded="false">${CP.icon('menu')}</button>
        <div class="omni">${CP.icon('search')}<input type="search" placeholder="${CP.esc(search.placeholder)}" aria-label="${CP.esc(search.placeholder)}"></div>
        <div class="pop-wrap"><button type="button" class="bar-btn bell" aria-label="Notifications">${CP.icon('bell')}<span class="dot-n" hidden></span></button><div class="pop notices"><div class="pop-h">Notifications</div><div class="pop-b"></div></div></div>
        <div class="pop-wrap"><button type="button" class="bar-btn user-btn" aria-label="Account menu for ${CP.esc(userName)}">${CP.icon('user')}<span class="un">${CP.esc(userName)}</span>${CP.icon('chev-down', 'sm')}</button><div class="pop user-pop"><div class="pop-h">${CP.esc(userName)}${tag ? ` <span class="badge">${CP.esc(tag)}</span>` : ''}</div></div></div>
      </header><main class="content" id="main" tabindex="-1"></main></div></div>`);
    document.body.append(app);
    CP.$('.side', app).append(side);
    if (strip) CP.$('.topbar', app).before(strip);
    CP.$('.skip', app).onclick = () => CP.$('#main').focus();

    const pop = CP.$('.user-pop', app);
    for (const m of menu) {
      const a = CP.html(m.href ? `<a href="${CP.esc(m.href)}">${CP.icon(m.icon)}${CP.esc(m.label)}</a>` : `<button type="button">${CP.icon(m.icon)}${CP.esc(m.label)}</button>`);
      if (m.onClick) a.onclick = m.onClick;
      pop.append(a);
    }
    CP.popover(CP.$('.user-btn', app), pop); CP.popover(CP.$('.bell', app), CP.$('.notices', app));

    const mb = CP.$('.menu-btn', app);
    const drawer = (open) => { app.classList.toggle('side-open', open); mb.setAttribute('aria-expanded', open); };
    mb.onclick = () => { drawer(!app.classList.contains('side-open')); const f = CP.$('.side a, .side input', app); if (f) f.focus(); };
    CP.$('.side-back', app).onclick = () => drawer(false);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && app.classList.contains('side-open')) { drawer(false); mb.focus(); } });

    const omni = CP.omnibox(CP.$('.omni', app), search.find);
    document.addEventListener('keydown', (e) => {
      const free = document.activeElement === document.body || document.activeElement.matches('a, button, main, summary');
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.defaultPrevented && free && !CP.$('.modal-back')) { e.preventDefault(); omni.focus(); }
    });

    const refreshNotices = async () => {
      const got = (await Promise.all([notices, ...CP.noticeSources.map((f) => () => f(...(CP.noticeArgs || [])))].map((f) => Promise.resolve().then(f).catch(() => [])))).flat().filter(Boolean);
      const n = CP.$('.dot-n', app); n.hidden = !got.length; n.textContent = got.length > 9 ? '9+' : got.length;
      CP.$('.bell', app).setAttribute('aria-label', got.length ? `Notifications: ${got.length}` : 'Notifications: none');
      CP.$('.notices .pop-b', app).innerHTML = got.length ? got.map((x) => `<a class="notice ${CP.esc(x.kind || 'info')}" href="${CP.esc(x.href || '#/home')}">${CP.icon(x.kind === 'info' ? 'info' : 'error')}<span><b>${CP.esc(x.title)}</b>${CP.esc(x.text || '')}</span></a>`).join('') : '<p class="muted">You have no notifications.</p>';
    };
    refreshNotices();
    CP.everyWhileActive(120000, refreshNotices);
    return { app, drawer, refreshNotices };
  };

  // Clears the page area for a new route and returns it. Focus follows, so the keyboard and screen readers start at the new page.
  let routed = false;
  CP.newPage = (title, brandName) => {
    const main = CP.$('#main').cloneNode(false); CP.$('#main').replaceWith(main);
    document.title = title ? `${title} - ${brandName}` : brandName;
    if (routed) { window.scrollTo(0, 0); if (!document.activeElement.matches('input')) main.focus({ preventScroll: true }); }
    routed = true;
    return main;
  };
  // Runs a view under its one-line description, which is dropped when the view brings its own `.lead`.
  CP.runView = async (view, body, desc, ...args) => {
    if (desc) {
      const p = CP.html(`<p class="lead shell-lead">${CP.esc(desc)}</p>`); body.before(p);
      const drop = () => { if (body.firstElementChild && body.firstElementChild.matches('.lead')) { p.remove(); mo.disconnect(); } };
      const mo = new MutationObserver(drop); mo.observe(body, { childList: true });
    }
    try { await view(body, ...args); } catch (e) { body.append(CP.html(`<div class="alert err">${CP.esc(e.message)}</div>`)); }
  };
}());
