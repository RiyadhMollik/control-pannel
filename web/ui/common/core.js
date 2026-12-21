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
    if (!box) { box = CP.html('<div id="toasts"></div>'); document.body.append(box); }
    const t = CP.html(`<div class="toast ${kind}">${CP.esc(msg)}</div>`);
    box.append(t);
    setTimeout(() => t.remove(), kind === 'err' ? 7000 : 3500);
  };
  CP.fail = (e) => CP.toast(e.message || String(e), 'err');

  CP.modal = ({ title, body, wide = false, buttons = [] }) => new Promise((resolve) => {
    const back = CP.html(`<div class="modal-back"><div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">
      <div class="modal-h"><span>${CP.esc(title)}</span><button class="x" aria-label="Close">×</button></div>
      <div class="modal-b"></div><div class="modal-f"></div></div></div>`);
    const b = CP.$('.modal-b', back);
    if (typeof body === 'string') b.innerHTML = body; else if (body) b.append(body);
    const close = (val) => { back.remove(); document.removeEventListener('keydown', onKey); resolve(val); };
    const onKey = (e) => { if (e.key === 'Escape') close(null); };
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
    if (first) first.focus();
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
        const s = CP.html('<input type="search" placeholder="Search">');
        s.addEventListener('input', () => { filter = s.value.toLowerCase(); draw(); });
        bar.append(s);
      }
      if (tools) bar.append(tools);
      wrap.append(bar);
    }
    const table = CP.html('<table class="t"><thead><tr></tr></thead><tbody></tbody></table>');
    wrap.append(table);
    const tr = CP.$('thead tr', table);
    for (const c of columns) {
      const th = CP.html(`<th class="${c.sort === false ? '' : 'sortable'} ${c.thCls || ''}">${CP.esc(c.label)}</th>`);
      if (c.sort !== false) th.onclick = () => { sortDir = sortKey === c.key ? -sortDir : 1; sortKey = c.key; draw(); };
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
  CP.loginScreen = ({ branding, panelLabel, onLogin }) => {
    document.body.innerHTML = '';
    const el = CP.html(`<div class="login-wrap">
      <div class="login-brand"><span class="logo">${CP.esc(branding.short || 'CP')}</span><span>${CP.esc(branding.name)} <b>${CP.esc(panelLabel)}</b></span></div>
      <form class="login-card" autocomplete="on">
        <h2>Log in to your account</h2>
        <div class="alert err hidden" role="alert"></div>
        <div class="cred">
          <label class="f"><span>Username</span><input type="text" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required></label>
          <label class="f"><span>Password</span><input type="password" name="password" autocomplete="current-password" required></label>
        </div>
        <label class="f otp hidden"><span>Security Code</span><input type="text" name="otp" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code">
          <span class="f-help">Enter the 6-digit code from your authenticator app.</span></label>
        <button class="btn primary" type="submit">Log in</button>
      </form>
      <div class="login-foot">${location.protocol === 'https:' ? 'Secure connection' : 'Unencrypted connection (development mode)'} · ${CP.esc(location.host)}</div></div>`);
    document.body.append(el);
    const form = CP.$('form', el); const err = CP.$('.alert', el);
    CP.$('[name=username]', form).focus();
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      err.classList.add('hidden');
      const btn = CP.$('button[type=submit]', form);
      const d = CP.formData(form);
      try {
        const r = await CP.busy(btn, () => request('/api/login', { username: d.username, password: d.password, otp: d.otp || undefined }));
        if (r.needOtp) { CP.$('.otp', form).classList.remove('hidden'); CP.$('.cred', form).classList.add('hidden'); CP.$('[name=otp]', form).focus(); return; }
        CP.csrf = r.csrf;
        onLogin(r);
      } catch (e) { err.textContent = e.message; err.classList.remove('hidden'); }
    });
  };

  CP.applyBranding = (b) => {
    document.title = `${b.name}`;
    const root = document.documentElement.style;
    if (b.accent) root.setProperty('--accent', b.accent);
    if (b.header) root.setProperty('--header', b.header);
  };
  CP.logout = async () => { try { await request('/api/logout', {}); } catch { /* ignore */ } location.hash = ''; location.reload(); };
  CP.coming = (title, phase) => CP.html(`<div class="panel"><div class="pb coming">${CP.icon('clock')}<h3>${CP.esc(title)}</h3>
    <p>This tool is part of build phase ${phase} and is not available yet.</p></div></div>`);
}());
