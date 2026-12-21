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

  function accountTable(rows, { onChange } = {}) {
    return CP.table({
      search: true, searchKeys: ['domain', 'username', 'ip', 'email', 'package', 'owner'], empty: 'No accounts yet.',
      columns: [
        { key: 'domain', label: 'Domain', render: (a) => `<a href="http://${esc(a.domain)}" target="_blank" rel="noopener">${esc(a.domain)}</a>${a.suspended ? ' <span class="badge err">suspended</span>' : ''}` },
        { key: 'ip', label: 'IP Address' },
        { key: 'username', label: 'Username' },
        { key: 'email', label: 'Contact Email' },
        { key: 'created', label: 'Setup Date', render: (a) => `<span class="nowrap">${esc(new Date(a.created).toLocaleDateString())}</span>` },
        { key: 'package', label: 'Package' },
        { key: 'owner', label: 'Owner' },
        { key: 'diskUsed', label: 'Disk Used', render: (a) => `${CP.bytes(a.diskUsed)} / ${a.limits.disk_mb === null ? '∞' : CP.mb(a.limits.disk_mb)}` },
        { key: 'x', label: 'Actions', sort: false, cls: 'actions', render: (a) => CP.actions([
          { label: 'Hosting Panel', icon: 'webmail', onClick: () => openCpanel(a.username) },
          { label: 'Modify', onClick: () => CP.go('modify_account', { user: a.username }) },
          { label: a.suspended ? 'Unsuspend' : 'Suspend', onClick: () => CP.go('suspend_account', { user: a.username }) },
          { label: 'Terminate', cls: 'link danger-text', onClick: () => CP.go('terminate_account', { user: a.username }) },
        ]) },
      ],
      rows, tools: onChange ? undefined : undefined,
    });
  }

  CP.views.list_accounts = async (root) => {
    const rows = await rpc('accounts.list');
    const tools = html(`<a class="btn primary sm" href="#/create_account">${icon('plus')} Create a New Account</a>`);
    const panel = html('<div class="panel"><div class="pb flush"></div></div>');
    const t = accountTable(rows); t.querySelector('.table-tools').append(tools);
    panel.querySelector('.pb').append(t);
    root.append(html(`<p class="lead">${rows.length} account(s) on this server.</p>`), panel);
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
  const reload = () => window.dispatchEvent(new HashChangeEvent('hashchange'));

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
