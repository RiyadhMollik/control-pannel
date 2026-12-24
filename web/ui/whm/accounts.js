'use strict';
// Admin panel: account information and account functions.
(function () {
  const { $, esc, html, rpc, icon } = CP;

  // Opens the account's hosting panel in a new tab through a one-time login link.
  async function openCpanel(username) {
    const win = window.open('about:blank', '_blank');
    try {
      const { token } = await rpc('auth.sso.create', { account: username });
      const url = `${location.protocol}//${location.hostname}:${CP.cpanelPort || 2083}/sso?token=${token}`;
      if (win) { win.opener = null; win.location = url; } else location.href = url;
    } catch (e) { if (win) win.close(); CP.fail(e); }
  }
  CP.openCpanel = openCpanel;

  // ---------- pieces shared by the account, reseller, transfer and email views ----------
  const reload = () => CP.route();
  const panel = (title, { flush = false, cls = '' } = {}) => {
    const el = html(`<div class="panel ${cls}">${title ? `<div class="ph">${esc(title)}</div>` : ''}<div class="pb ${flush ? 'flush' : ''}"></div></div>`);
    el.body = $('.pb', el); return el;
  };
  // Runs `fn(values, button)` when a form is submitted; errors appear next to their field.
  const onSubmit = (form, fn) => form.addEventListener('submit', async (ev) => {
    ev.preventDefault(); CP.clearErrors(form);
    const btn = ev.submitter || $('button[type=submit]', form);
    try { await CP.busy(btn, () => fn(CP.formData(form), btn)); } catch (e) { CP.showError(form, e); }
  });
  // Runs `fn` from a button outside a form; errors become a toast.
  const onClick = (btn, fn) => { btn.onclick = async () => { try { await CP.busy(btn, fn); } catch (e) { CP.fail(e); } }; return btn; };
  // A table with a check box on every row. `picked()` gives the chosen keys.
  function selectTable({ rows, key = 'username', columns, empty, searchKeys, tools, checked = [], label = (r) => r[key] }) {
    const set = new Set(checked);
    const count = html('<span class="small muted nowrap" role="status"></span>'); const show = () => { count.textContent = `${set.size} selected`; };
    const bar = html('<div class="row"><button type="button" class="btn sm all">Select All</button><button type="button" class="btn sm none">Select None</button></div>'); bar.append(count);
    if (tools) bar.append(...[].concat(tools));
    const t = CP.table({
      search: true, searchKeys, empty, rows, tools: bar,
      columns: [{ key: '_pick', label: '', sort: false, render: (r) => {
        const c = html(`<input type="checkbox" aria-label="Select ${esc(label(r))}">`); c.checked = set.has(r[key]);
        c.onchange = () => { if (c.checked) set.add(r[key]); else set.delete(r[key]); show(); }; return c;
      } }, ...columns],
    });
    const all = (on) => { set.clear(); if (on) rows.forEach((r) => set.add(r[key])); t.update(rows); show(); };
    $('.all', bar).onclick = () => all(true); $('.none', bar).onclick = () => all(false); show();
    const update = t.update; t.update = (list) => { rows = list; update(list); };
    t.picked = () => rows.filter((r) => set.has(r[key])).map((r) => r[key]);
    t.need = () => { const p = t.picked(); if (!p.length) throw new Error('Select at least one row first.'); return p; };
    return t;
  }
  const accountCols = [
    { key: 'domain', label: 'Domain' }, { key: 'username', label: 'Username' }, { key: 'owner', label: 'Owner' },
  ];
  const statusBadge = (on, yes, no, cls = 'ok') => `<span class="badge ${on ? cls : ''}">${esc(on ? yes : no)}</span>`;
  const options = (list, cur) => list.map((x) => `<option value="${esc(x)}" ${x === cur ? 'selected' : ''}>${esc(x)}</option>`).join('');
  CP.kit = { panel, onSubmit, onClick, selectTable, accountCols, statusBadge, options, reload };

  // ---------- List Accounts ----------
  const FIELDS = [['all', 'All fields'], ['domain', 'Domain'], ['username', 'Username'], ['owner', 'Owner'], ['package', 'Package'], ['ip', 'IP address']];
  function accountDetail(a, pkgs, done) {
    const el = html(`<div class="acct-detail">
      <form class="pwf"><h3>Change Password</h3><div class="pw"></div><button class="btn sm primary" type="submit">Change Password</button></form>
      <form class="qf"><h3>Limits</h3><div class="lims"></div><button class="btn sm primary" type="submit">Save Limits</button></form>
      <div><form class="pf"><h3>Package</h3><div class="input-group"><select name="package" aria-label="Package">${options(pkgs.map((p) => p.name), a.package)}</select><button class="btn" type="submit">Change</button></div></form>
        <form class="sf"><h3>${a.suspended ? 'Suspended' : 'Suspension'}</h3>${a.suspended ? `<p class="small">Reason: ${esc(a.suspendReason || '(none given)')}</p><button class="btn sm ok" type="submit">Unsuspend</button>`
    : '<label class="f"><span>Reason</span><input type="text" name="reason" maxlength="200"></label><button class="btn sm danger" type="submit">Suspend</button>'}</form></div>
      <div><h3>Details</h3><dl class="kv small"><dt>Contact email</dt><dd>${esc(a.email || 'none')}</dd><dt>Home</dt><dd>${esc(a.home)}</dd><dt>PHP</dt><dd>${esc(a.php || '—')}</dd><dt>Shell</dt><dd>${a.shell ? (a.jailed ? 'jailed' : 'normal') : 'off'}</dd>
        <dt>Last login</dt><dd>${esc(a.lastLogin ? CP.date(a.lastLogin) : 'never')}</dd></dl>
        <div class="btn-row"><a class="btn sm" href="#/modify_account?user=${esc(a.username)}">Modify Account</a><a class="btn sm" href="#/terminate_account?user=${esc(a.username)}">Terminate…</a></div></div></div>`);
    $('.pw', el).append(CP.passwordField('password', 'New Password'));
    $('.lims', el).append(CP.limitField('disk_mb', 'Disk Quota', a.limits.disk_mb, { unit: 'MB' }), CP.limitField('bw_mb', 'Monthly Bandwidth', a.limits.bw_mb, { unit: 'MB' }));
    onSubmit($('.pwf', el), async (d) => { CP.checkConfirm($('.pwf', el)); await rpc('accounts.setPassword', { username: a.username, password: d.password }); $('.pwf', el).reset(); CP.toast(`Password of ${a.username} changed`); });
    onSubmit($('.qf', el), async () => { await rpc('accounts.setLimits', { username: a.username, disk_mb: CP.readLimit(el, 'disk_mb'), bw_mb: CP.readLimit(el, 'bw_mb') }); CP.toast('Limits saved'); await done(); });
    onSubmit($('.pf', el), async (d) => { await rpc('accounts.modify', { username: a.username, email: a.email || '', package: d.package }); CP.toast('Package changed'); await done(); });
    onSubmit($('.sf', el), async (d) => {
      if (a.suspended) await rpc('accounts.unsuspend', { username: a.username });
      else {
        if (!(await CP.confirm('Suspend account', `Suspend <b>${esc(a.username)}</b>? Its website shows a suspension page and all logins stop working.`, { label: 'Suspend', danger: true }))) return;
        await rpc('accounts.suspend', { username: a.username, reason: d.reason || '' });
      }
      CP.toast(a.suspended ? 'Account unsuspended' : 'Account suspended'); await done();
    });
    return el;
  }
  CP.views.list_accounts = async (root, params) => {
    let [rows, pkgs] = await Promise.all([rpc('accounts.list'), rpc('packages.list')]);
    const st = { q: params.q || '', field: 'all', per: CP.pref('cp.accounts.per', 25), page: 0, sort: 'domain', dir: 1, open: null };
    const box = panel('', { flush: true });
    const tools = html(`<div class="table-tools"><input type="search" placeholder="Search accounts" aria-label="Search accounts" value="${esc(st.q)}"><select data-w="s" aria-label="Search in">${FIELDS.map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select>
      <span class="small muted count" role="status"></span><span class="spacer"></span><label class="check small">Per page&nbsp;<select data-w="xs" class="per">${[10, 25, 50, 100, 500].map((n) => `<option ${n === st.per ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
      <a class="btn primary sm" href="#/create_account">${icon('plus')} Create a New Account</a></div>`);
    const cols = [['domain', 'Domain'], ['ip', 'IP Address'], ['username', 'Username'], ['email', 'Contact Email'], ['created', 'Setup Date'], ['disk', 'Disk Used / Quota'], ['bw', 'Bandwidth / Limit'], ['package', 'Package'], ['owner', 'Owner']];
    const table = html(`<table class="t dense"><thead><tr><th><span class="sr-only">Details</span></th>${cols.map(([k, l]) => `<th class="sortable" tabindex="0" data-k="${k}">${l}</th>`).join('')}<th><span class="sr-only">Hosting panel</span></th></tr></thead><tbody></tbody></table>`);
    const wrap = html('<div class="t-wrap"></div>'); wrap.append(table);
    const pager = html('<div class="table-tools pager"><button class="btn sm prev">Previous</button><span class="small at"></span><button class="btn sm next">Next</button><span class="spacer"></span><span class="small muted"><i class="key-susp"></i> Suspended account</span></div>');
    box.body.append(tools, wrap, pager); root.append(box);
    const val = (a, k) => (k === 'disk' ? a.diskUsed : k === 'bw' ? a.bwUsed : a[k] || '');
    const refresh = async () => { rows = await rpc('accounts.list'); draw(); };
    function draw() {
      const q = st.q.trim().toLowerCase(); const keys = st.field === 'all' ? ['domain', 'username', 'owner', 'package', 'ip', 'email'] : [st.field];
      const list = rows.filter((a) => !q || keys.some((k) => String(a[k] || '').toLowerCase().includes(q))).sort((a, b) => { const x = val(a, st.sort); const y = val(b, st.sort); return (x > y ? 1 : x < y ? -1 : 0) * st.dir; });
      const pages = Math.max(1, Math.ceil(list.length / st.per)); st.page = Math.min(st.page, pages - 1); const from = st.page * st.per;
      $('.count', tools).textContent = q ? `${list.length} of ${rows.length} accounts` : `${rows.length} account(s)`;
      $('.at', pager).textContent = list.length ? `${from + 1}–${Math.min(from + st.per, list.length)} of ${list.length} (page ${st.page + 1} of ${pages})` : '';
      $('.prev', pager).disabled = st.page === 0; $('.next', pager).disabled = st.page >= pages - 1;
      for (const th of CP.$$('th[data-k]', table)) { if (th.dataset.k === st.sort) th.setAttribute('aria-sort', st.dir > 0 ? 'ascending' : 'descending'); else th.removeAttribute('aria-sort'); }
      const tb = $('tbody', table); tb.innerHTML = '';
      if (!list.length) { tb.append(html(`<tr><td class="empty" colspan="${cols.length + 2}">${rows.length ? 'No matches.' : 'No accounts yet.'}</td></tr>`)); return; }
      for (const a of list.slice(from, from + st.per)) {
        const over = (used, mb) => (mb !== null && used > mb * 1048576 ? ' class="over"' : '');
        const tr = html(`<table><tbody><tr class="${a.suspended ? 'suspended' : ''}"><td><button class="btn link expand" aria-expanded="false" aria-label="Actions for ${esc(a.username)}">+</button></td>
          <td><a href="http://${esc(a.domain)}" target="_blank" rel="noopener">${esc(a.domain)}</a>${a.suspended ? ' <span class="badge err">suspended</span>' : ''}</td><td>${esc(a.ip)}</td><td>${esc(a.username)}</td><td>${esc(a.email || '')}</td>
          <td class="nowrap">${esc(new Date(a.created).toLocaleDateString())}</td><td class="nowrap"><span${over(a.diskUsed, a.limits.disk_mb)}>${esc(CP.bytes(a.diskUsed))}</span> / ${esc(CP.mb(a.limits.disk_mb))}</td><td class="nowrap"><span${over(a.bwUsed, a.limits.bw_mb)}>${esc(CP.bytes(a.bwUsed))}</span> / ${esc(CP.mb(a.limits.bw_mb))}</td>
          <td>${esc(a.package)}</td><td>${esc(a.owner)}</td><td class="actions"><button class="btn sm cp" title="Open the hosting panel of ${esc(a.username)}" aria-label="Open the hosting panel of ${esc(a.username)}">${icon('webmail')} Panel</button></td></tr></tbody></table>`).querySelector('tr');
        $('.cp', tr).onclick = () => openCpanel(a.username); tb.append(tr);
        const x = $('.expand', tr); let more = null;
        const toggle = (on) => {
          if (more) { more.remove(); more = null; }
          if (on) { more = document.createElement('tr'); more.className = 'detail'; const td = document.createElement('td'); td.colSpan = cols.length + 2; td.append(accountDetail(a, pkgs, refresh)); more.append(td); tr.after(more); }
          x.textContent = on ? '−' : '+'; x.setAttribute('aria-expanded', on); st.open = on ? a.username : st.open === a.username ? null : st.open;
        };
        x.onclick = () => toggle(!more); if (st.open === a.username) toggle(true);
      }
    }
    $('input', tools).oninput = (e) => { st.q = e.target.value; st.page = 0; draw(); };
    $('select', tools).onchange = (e) => { st.field = e.target.value; st.page = 0; draw(); };
    $('.per', tools).onchange = (e) => { st.per = Number(e.target.value); st.page = 0; CP.setPref('cp.accounts.per', st.per); draw(); };
    $('.prev', pager).onclick = () => { st.page--; draw(); }; $('.next', pager).onclick = () => { st.page++; draw(); };
    for (const th of CP.$$('th[data-k]', table)) {
      th.onclick = () => { st.dir = st.sort === th.dataset.k ? -st.dir : 1; st.sort = th.dataset.k; draw(); };
      th.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); th.onclick(); } };
    }
    draw();
  };
  CP.views.list_suspended = async (root) => {
    const rows = await rpc('accounts.list', { suspended: true });
    const panel = html('<div class="panel"><div class="pb flush"></div></div>');
    panel.querySelector('.pb').append(CP.table({
      empty: 'No suspended accounts.',
      columns: [
        { key: 'domain', label: 'Domain' }, { key: 'username', label: 'Username' }, { key: 'owner', label: 'Owner' },
        { key: 'suspendReason', label: 'Reason' },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (a) => CP.actions([{ label: 'Unsuspend', onClick: () => CP.go('suspend_account', { user: a.username }) }]) },
      ],
      rows,
    }));
    root.append(panel);
  };
  CP.views.quota_usage = async (root) => {
    const rows = await rpc('accounts.list');
    const panel = html('<div class="panel"><div class="pb flush"></div></div>');
    panel.querySelector('.pb').append(CP.table({
      search: true, empty: 'No accounts yet.',
      columns: [
        { key: 'username', label: 'Username' }, { key: 'domain', label: 'Domain' },
        { key: 'diskUsed', label: 'Used', render: (a) => CP.bytes(a.diskUsed) },
        { key: 'limit', label: 'Limit', render: (a) => CP.mb(a.limits.disk_mb) },
        { key: 'pct', label: 'Usage', sort: false, render: (a) => { const d = html('<div></div>'); d.append(CP.meter(a.diskUsed, a.limits.disk_mb === null ? 0 : a.limits.disk_mb * 1048576)); return d; } },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (a) => CP.actions([{ label: 'Modify Quota', onClick: () => CP.go('quota_modification', { user: a.username }) }]) },
      ],
      rows,
    }));
    root.append(html('<p class="lead">Disk usage is measured every 30 minutes.</p>'), panel);
  };

  // ---------- Create a New Account ----------
  CP.views.create_account = async (root, _p, session) => {
    const [pkgs, resellers] = await Promise.all([rpc('packages.list'), session.actor.role === 'root' ? rpc('resellers.list') : []]);
    const form = html(`<form autocomplete="off">
      <div class="panel"><div class="ph">Domain Information</div><div class="pb">
        <div class="grid2">
          <label class="f"><span>Domain</span><input type="text" name="domain" placeholder="example.com" spellcheck="false" autocapitalize="none">
            <span class="f-help">The account's main domain, without "www."</span></label>
          <label class="f"><span>Username</span><input type="text" name="username" maxlength="16" spellcheck="false" autocapitalize="none">
            <span class="f-help">Lowercase letters and digits, starting with a letter, up to 16 characters.</span></label>
        </div>
        <div class="grid2"><div class="pw"></div>
          <label class="f"><span>Email</span><input type="email" name="email" placeholder="owner@example.com">
            <span class="f-help">Where notices about this account are sent.</span></label></div>
      </div></div>
      <div class="panel"><div class="ph">Package</div><div class="pb">
        <label class="f"><span>Choose a Package</span><select name="package">${pkgs.map((p) => `<option>${esc(p.name)}</option>`).join('')}</select></label>
        <div class="pkg-info small muted"></div>
        ${session.actor.role === 'root' ? `<label class="f"><span>Owner</span><select name="owner"><option value="root">root</option>${resellers.map((r) => `<option>${esc(r.username)}</option>`).join('')}</select></label>` : ''}
      </div></div>
      <div class="btn-row"><button class="btn accent" type="submit">${icon('plus')} Create</button></div>
      <div class="result"></div></form>`);
    $('.pw', form).append(CP.passwordField('password', 'Password'));
    const dom = $('[name=domain]', form); const user = $('[name=username]', form);
    let touched = false;
    user.addEventListener('input', () => { touched = true; });
    dom.addEventListener('input', () => {
      if (!touched) user.value = dom.value.toLowerCase().replace(/^www\./, '').replace(/[^a-z0-9]/g, '').replace(/^[0-9]+/, '').slice(0, 8);
    });
    const info = () => {
      const p = pkgs.find((x) => x.name === $('[name=package]', form).value);
      $('.pkg-info', form).textContent = p ? `Disk ${CP.mb(p.limits.disk_mb)} · Bandwidth ${CP.mb(p.limits.bw_mb)} · Addon domains ${CP.lim(p.limits.addon_domains)} · Databases ${CP.lim(p.limits.databases)} · Email accounts ${CP.lim(p.limits.email_accounts)} · Shell ${p.limits.shell ? 'yes' : 'no'}` : '';
    };
    $('[name=package]', form).onchange = info; info();
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault(); CP.clearErrors(form);
      const d = CP.formData(form);
      try {
        CP.checkConfirm(form);
        const r = await CP.busy($('button[type=submit]', form), () => rpc('accounts.create', {
          domain: d.domain, username: d.username, password: d.password, email: d.email, package: d.package, owner: d.owner || undefined,
        }));
        $('.result', form).innerHTML = '';
        $('.result', form).append(html(`<div class="panel"><div class="ph">${icon('check')} Account created</div><div class="pb">
          <div class="log">${r.log.map(esc).join('\n')}</div>
          <dl class="kv"><dt>Domain</dt><dd>${esc(r.account.domain)}</dd><dt>Username</dt><dd>${esc(r.account.username)}</dd>
          <dt>IP</dt><dd>${esc(r.account.ip)}</dd><dt>Home</dt><dd>${esc(r.account.home)}</dd><dt>Package</dt><dd>${esc(r.account.package)}</dd></dl>
          <div class="btn-row"><button type="button" class="btn primary go-cp">Open Hosting Panel</button><a class="btn" href="#/list_accounts">List Accounts</a></div></div></div>`));
        $('.go-cp', form).onclick = () => openCpanel(r.account.username);
        CP.toast(`Account ${r.account.username} created`);
        form.querySelectorAll('input').forEach((i) => { i.value = ''; }); touched = false;
      } catch (e) { CP.showError(form, e); }
    });
    root.append(form);
  };

  // ---------- account picker shared by the functions below ----------
  async function pick(root, params, title, render) {
    const rows = await rpc('accounts.list');
    if (!rows.length) { root.append(html('<div class="alert info">There are no accounts yet. <a href="#/create_account">Create one</a>.</div>')); return; }
    const bar = html(`<div class="panel"><div class="ph">${esc(title)}</div><div class="pb"><label class="f"><span>Account</span>
      <select name="acct"><option value="">Choose an account…</option>${rows.map((a) => `<option value="${esc(a.username)}" ${a.username === params.user ? 'selected' : ''}>${esc(a.domain)} (${esc(a.username)})${a.suspended ? ' — suspended' : ''}</option>`).join('')}</select></label></div></div>`);
    const body = html('<div></div>');
    root.append(bar, body);
    const sel = $('select', bar);
    const show = async () => {
      body.innerHTML = '';
      if (!sel.value) return;
      try { await render(body, await rpc('accounts.get', { username: sel.value })); } catch (e) { body.append(html(`<div class="alert err">${esc(e.message)}</div>`)); }
    };
    sel.onchange = () => { history.replaceState(null, '', `#/${CP.parseHash().id}?user=${encodeURIComponent(sel.value)}`); show(); };
    await show();
  }

  CP.views.modify_account = (root, params, session) => pick(root, params, 'Modify an Account', async (body, a) => {
    const [pkgs, resellers] = await Promise.all([rpc('packages.list'), session.actor.role === 'root' ? rpc('resellers.list') : []]);
    const f = html(`<form class="panel"><div class="ph">${esc(a.domain)}</div><div class="pb">
      <div class="grid2">
        <label class="f"><span>Primary Domain</span><input type="text" name="domain" value="${esc(a.domain)}"></label>
        <label class="f"><span>Contact Email</span><input type="email" name="email" value="${esc(a.email || '')}"></label>
        <label class="f"><span>Package</span><select name="package">${pkgs.map((p) => `<option ${p.name === a.package ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
        ${session.actor.role === 'root' ? `<label class="f"><span>Owner</span><select name="owner"><option value="root">root</option>${resellers.map((r) => `<option ${r.username === a.owner ? 'selected' : ''}>${esc(r.username)}</option>`).join('')}</select></label>` : ''}
      </div>
      <dl class="kv small"><dt>Username</dt><dd>${esc(a.username)}</dd><dt>Home</dt><dd>${esc(a.home)}</dd><dt>PHP</dt><dd>${esc(a.php || 'not installed')}</dd>
        <dt>Created</dt><dd>${esc(CP.date(a.created))}</dd><dt>Last login</dt><dd>${esc(a.lastLogin ? `${CP.date(a.lastLogin)} from ${a.lastIp}` : 'never')}</dd></dl>
      <div class="btn-row"><button class="btn primary" type="submit">Save</button></div></div></form>`);
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault(); CP.clearErrors(f);
      const d = CP.formData(f);
      try {
        const r = await CP.busy($('button', f), () => rpc('accounts.modify', { username: a.username, domain: d.domain, email: d.email, package: d.package, owner: d.owner || undefined }));
        CP.toast(r.changes.length ? `Saved: ${r.changes.join(', ')}` : 'No changes');
        reload();
      } catch (e) { CP.showError(f, e); }
    });
    body.append(f);
  });

  CP.views.change_package = (root, params) => pick(root, params, 'Upgrade/Downgrade an Account', async (body, a) => {
    const pkgs = await rpc('packages.list');
    const f = html(`<form class="panel"><div class="ph">Current package: ${esc(a.package)}</div><div class="pb">
      ${pkgs.map((p) => `<label class="check f"><input type="radio" name="package" value="${esc(p.name)}" ${p.name === a.package ? 'checked' : ''}>
        <b>${esc(p.name)}</b>&nbsp;<span class="muted small">disk ${esc(CP.mb(p.limits.disk_mb))}, bandwidth ${esc(CP.mb(p.limits.bw_mb))}, databases ${esc(CP.lim(p.limits.databases))}</span></label>`).join('')}
      <div class="btn-row"><button class="btn primary" type="submit">Upgrade/Downgrade</button></div></div></form>`);
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try { await CP.busy($('button', f), () => rpc('accounts.modify', { username: a.username, email: a.email || '', package: CP.formData(f).package })); CP.toast('Package changed'); reload(); } catch (e) { CP.fail(e); }
    });
    body.append(f);
  });

  CP.views.password_modification = (root, params) => pick(root, params, 'Password Modification', async (body, a) => {
    const f = html(`<form class="panel"><div class="ph">New password for ${esc(a.username)}</div><div class="pb"><div class="pw"></div>
      <p class="small muted">This changes the hosting panel, system (FTP/SSH) and MySQL master user password.</p>
      <div class="btn-row"><button class="btn primary" type="submit">Change Password</button></div></div></form>`);
    $('.pw', f).append(CP.passwordField());
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault(); CP.clearErrors(f);
      try { CP.checkConfirm(f); await CP.busy($('button[type=submit]', f), () => rpc('accounts.setPassword', { username: a.username, password: CP.formData(f).password })); CP.toast('Password changed'); f.reset(); } catch (e) { CP.showError(f, e); }
    });
    body.append(f);
  });

  CP.views.quota_modification = (root, params) => pick(root, params, 'Quota Modification', async (body, a) => {
    const f = html(`<form class="panel"><div class="ph">Limits for ${esc(a.username)}</div><div class="pb">
      <p class="small muted">Overrides the package (${esc(a.package)}) for this account only. Currently using ${esc(CP.bytes(a.diskUsed))}.</p>
      <div class="lims"></div><div class="btn-row"><button class="btn primary" type="submit">Save</button></div></div></form>`);
    $('.lims', f).append(CP.limitField('disk_mb', 'Disk Quota', a.limits.disk_mb, { unit: 'MB' }), CP.limitField('bw_mb', 'Monthly Bandwidth', a.limits.bw_mb, { unit: 'MB' }));
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault(); CP.clearErrors(f);
      try {
        const r = await CP.busy($('button', f), () => rpc('accounts.setLimits', { username: a.username, disk_mb: CP.readLimit(f, 'disk_mb'), bw_mb: CP.readLimit(f, 'bw_mb') }));
        CP.toast(r.mode === 'hard' ? 'Quota saved' : 'Saved (enforced by the panel: filesystem quotas are not enabled)');
      } catch (e) { CP.showError(f, e); }
    });
    body.append(f);
  });

  CP.views.suspend_account = (root, params) => pick(root, params, 'Manage Account Suspension', async (body, a) => {
    const f = a.suspended
      ? html(`<form class="panel"><div class="ph">${esc(a.username)} is suspended</div><div class="pb">
          <p>Reason: ${esc(a.suspendReason || '(none given)')}</p>
          <div class="btn-row"><button class="btn ok" type="submit">Unsuspend</button></div></div></form>`)
      : html(`<form class="panel"><div class="ph">Suspend ${esc(a.username)}</div><div class="pb">
          <p class="small muted">The website shows a suspension page, and logins to the hosting panel, FTP, SSH and MySQL stop working. Files and data are kept.</p>
          <label class="f"><span>Reason</span><input type="text" name="reason" maxlength="200"></label>
          <div class="btn-row"><button class="btn danger" type="submit">Suspend</button></div></div></form>`);
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        if (a.suspended) await CP.busy($('button', f), () => rpc('accounts.unsuspend', { username: a.username }));
        else await CP.busy($('button', f), () => rpc('accounts.suspend', { username: a.username, reason: CP.formData(f).reason }));
        CP.toast(a.suspended ? 'Account unsuspended' : 'Account suspended'); reload();
      } catch (e) { CP.fail(e); }
    });
    body.append(f);
  });

  CP.views.terminate_account = (root, params) => pick(root, params, 'Terminate an Account', async (body, a) => {
    const f = html(`<form class="panel"><div class="ph">Terminate ${esc(a.username)} (${esc(a.domain)})</div><div class="pb">
      <div class="alert err">${icon('error')}<div>This permanently deletes the account's home directory, websites, databases and configuration. It cannot be undone.</div></div>
      <label class="f"><span>Type the username <code>${esc(a.username)}</code> to confirm</span><input type="text" name="confirm" autocomplete="off"></label>
      <div class="btn-row"><button class="btn danger" type="submit">Terminate</button></div><div class="out"></div></div></form>`);
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault(); CP.clearErrors(f);
      try {
        const r = await CP.busy($('button', f), () => rpc('accounts.terminate', { username: a.username, confirm: CP.formData(f).confirm }));
        body.innerHTML = '';
        body.append(html(`<div class="panel"><div class="ph">${icon('check')} ${esc(a.username)} was terminated</div><div class="pb"><div class="log">${r.log.map(esc).join('\n')}</div>
          <div class="btn-row"><a class="btn" href="#/list_accounts">List Accounts</a></div></div></div>`));
      } catch (e) { CP.showError(f, e); }
    });
    body.append(f);
  });
}());
