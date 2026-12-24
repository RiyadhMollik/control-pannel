'use strict';
// Admin panel: packages, Feature Manager, resellers.
(function () {
  const { $, $$, esc, html, rpc, icon } = CP;
  const LIMITS = [
    ['disk_mb', 'Disk Quota', 'MB'], ['bw_mb', 'Monthly Bandwidth', 'MB'],
    ['addon_domains', 'Max Addon Domains', ''], ['sub_domains', 'Max Subdomains', ''], ['alias_domains', 'Max Aliases', ''],
    ['email_accounts', 'Max Email Accounts', ''], ['email_quota_mb', 'Max Quota per Email Address', 'MB'],
    ['forwarders', 'Max Email Forwarders', ''], ['autoresponders', 'Max Autoresponders', ''],
    ['databases', 'Max SQL Databases', ''], ['ftp_accounts', 'Max FTP Accounts', ''],
    ['max_email_per_hour', 'Max Hourly Email per Domain', ''],
  ];
  const reload = () => window.dispatchEvent(new HashChangeEvent('hashchange'));

  async function packageForm(root, pkg, session) {
    const { lists } = await rpc('features.lists');
    const f = html(`<form>
      <div class="panel"><div class="ph">Package Name</div><div class="pb">
        <label class="f"><span>Package Name</span><input type="text" name="name" maxlength="64" value="${esc(pkg ? pkg.name : '')}"></label></div></div>
      <div class="panel"><div class="ph">Resources</div><div class="pb"><div class="grid2 lims"></div></div></div>
      <div class="panel"><div class="ph">Settings</div><div class="pb">
        <label class="f"><span>Shell Access (Terminal and SSH)</span><select name="shell" ${session.actor.role === 'root' ? '' : 'disabled'}>${[['', 'None'], ['jail', 'Jailed shell (recommended)'], ['normal', 'Normal shell']].map(([k, l]) => `<option value="${k}" ${k === (pkg && pkg.limits.shell ? (pkg.limits.jail ? 'jail' : 'normal') : '') ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <label class="check f"><input type="checkbox" name="cgi" ${!pkg || pkg.limits.cgi ? 'checked' : ''}> CGI Access</label>
        <label class="f"><span>Feature List</span><select name="featureList">${lists.filter((l) => l.name !== 'disabled').map((l) => `<option ${pkg && pkg.featureList === l.name ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select></label>
      </div></div>
      <div class="btn-row"><button class="btn primary" type="submit">${pkg ? 'Save Changes' : 'Add'}</button></div></form>`);
    const lims = $('.lims', f);
    for (const [k, label, unit] of LIMITS) lims.append(CP.limitField(k, label, pkg ? pkg.limits[k] : (k === 'email_quota_mb' ? 1024 : k === 'max_email_per_hour' ? 500 : null), { unit }));
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault(); CP.clearErrors(f);
      try {
        const d = CP.formData(f);
        const limits = { shell: !!d.shell, jail: d.shell !== 'normal', cgi: d.cgi };
        for (const [k] of LIMITS) limits[k] = CP.readLimit(f, k);
        const saved = await CP.busy($('button[type=submit]', f), () => rpc('packages.save', { name: d.name, original: pkg ? pkg.name : undefined, featureList: d.featureList, limits }));
        CP.toast(`Package "${saved.name}" saved`);
        CP.go('edit_package');
      } catch (e) { CP.showError(f, e); }
    });
    root.append(f);
  }

  CP.views.add_package = (root, _p, s) => packageForm(root, null, s);

  CP.views.edit_package = async (root, params, s) => {
    const pkgs = await rpc('packages.list');
    if (params.name) {
      const pkg = pkgs.find((p) => p.name === params.name);
      if (!pkg) throw new Error('No such package');
      return packageForm(root, pkg, s);
    }
    const panel = html('<div class="panel"><div class="pb flush"></div></div>');
    const tools = html(`<a class="btn primary sm" href="#/add_package">${icon('plus')} Add a Package</a>`);
    const t = CP.table({
      columns: [
        { key: 'name', label: 'Package' }, { key: 'owner', label: 'Owner' },
        { key: 'disk', label: 'Disk', render: (p) => esc(CP.mb(p.limits.disk_mb)) },
        { key: 'bw', label: 'Bandwidth', render: (p) => esc(CP.mb(p.limits.bw_mb)) },
        { key: 'db', label: 'Databases', render: (p) => CP.lim(p.limits.databases) },
        { key: 'mail', label: 'Email', render: (p) => CP.lim(p.limits.email_accounts) },
        { key: 'featureList', label: 'Feature List' },
        { key: 'accounts', label: 'Accounts' },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (p) => CP.actions([
          { label: 'Edit', onClick: () => CP.go('edit_package', { name: p.name }) },
          { label: 'Delete', cls: 'link danger-text', onClick: () => CP.go('delete_package', { name: p.name }) },
        ]) },
      ],
      rows: pkgs, search: true, tools,
    });
    panel.querySelector('.pb').append(t); root.append(panel);
    return undefined;
  };

  CP.views.delete_package = async (root, params) => {
    const pkgs = await rpc('packages.list');
    const f = html(`<form class="panel"><div class="ph">Delete a Package</div><div class="pb">
      <label class="f"><span>Package</span><select name="name">${pkgs.map((p) => `<option ${p.name === params.name ? 'selected' : ''} value="${esc(p.name)}">${esc(p.name)} (${p.accounts} accounts)</option>`).join('')}</select></label>
      <div class="btn-row"><button class="btn danger" type="submit">Delete</button></div></div></form>`);
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const { name } = CP.formData(f);
      if (!await CP.confirm('Delete package', `Delete the package "${esc(name)}"?`, { label: 'Delete', danger: true })) return;
      try { await rpc('packages.delete', { name }); CP.toast('Package deleted'); CP.go('edit_package'); } catch (e) { CP.fail(e); }
    });
    root.append(f);
  };

  // ---------- Feature Manager ----------
  CP.views.feature_manager = async (root, params) => {
    const data = await rpc('features.lists');
    const name = params.list || '';
    const top = html(`<div class="panel"><div class="ph">Manage Feature Lists</div><div class="pb">
      <p class="small muted">A feature list decides which hosting panel tools an account sees. Each package uses one list. Tools switched off in the special
      <b>disabled</b> list are off for every account.</p>
      <div class="row"><select name="list">${data.lists.map((l) => `<option ${l.name === name ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select>
      <button class="btn edit">Edit</button><button class="btn link danger-text del">Delete</button>
      <span class="grow"></span><input type="text" name="newname" placeholder="New feature list name" maxlength="64"><button class="btn primary add">Add Feature List</button></div></div></div>`);
    root.append(top);
    $('.edit', top).onclick = () => CP.go('feature_manager', { list: $('[name=list]', top).value });
    $('.add', top).onclick = async () => {
      const n = $('[name=newname]', top).value.trim();
      try { await rpc('features.save', { name: n, disabled: [] }); CP.go('feature_manager', { list: n }); } catch (e) { CP.fail(e); }
    };
    $('.del', top).onclick = async () => {
      const n = $('[name=list]', top).value;
      if (!await CP.confirm('Delete feature list', `Delete "${esc(n)}"?`, { label: 'Delete', danger: true })) return;
      try { await rpc('features.delete', { name: n }); CP.go('feature_manager'); } catch (e) { CP.fail(e); }
    };
    const list = data.lists.find((l) => l.name === name);
    if (!list) return;
    const disabled = new Set(list.disabled);
    const f = html(`<form class="panel"><div class="ph">Edit feature list: ${esc(name)}
      <span class="grow"></span><button type="button" class="btn sm all">Select all</button><button type="button" class="btn sm none">Unselect all</button></div><div class="pb"></div></form>`);
    const pb = $('.pb', f);
    for (const [gid, gname] of data.groups) {
      const items = data.catalog.filter((c) => c.group === gid);
      pb.append(html(`<div><div class="section-title">${esc(gname)}</div><div class="grid3">${items.map((c) => `<label class="check f"><input type="checkbox" name="${c.id}" ${disabled.has(c.id) ? '' : 'checked'}> ${esc(c.title)}</label>`).join('')}</div></div>`));
    }
    pb.append(html(`<div class="btn-row"><button class="btn primary" type="submit">Save</button></div>`));
    if (name === 'disabled') pb.prepend(html('<div class="alert warn">Unchecking a feature here turns it off for <b>every</b> account, regardless of its package.</div>'));
    $('.all', f).onclick = () => $$('input[type=checkbox]', f).forEach((c) => { c.checked = true; });
    $('.none', f).onclick = () => $$('input[type=checkbox]', f).forEach((c) => { c.checked = false; });
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const off = $$('input[type=checkbox]', f).filter((c) => !c.checked).map((c) => c.name);
      try { await CP.busy($('button[type=submit]', f), () => rpc('features.save', { name, disabled: off })); CP.toast('Feature list saved'); } catch (e) { CP.fail(e); }
    });
    root.append(f);
  };

  // ---------- Resellers ----------
  function resellerForm(r) {
    const f = html(`<form><div class="grid2">
      <label class="f"><span>Username</span><input type="text" name="username" maxlength="16" value="${esc(r ? r.username : '')}" ${r ? 'readonly' : ''}></label>
      <label class="f"><span>Email</span><input type="email" name="email" value="${esc(r ? r.email || '' : '')}"></label></div>
      <div class="pw"></div><div class="lims"></div></form>`);
    f.addEventListener('submit', (ev) => ev.preventDefault());
    $('.pw', f).append(CP.passwordField('password', r ? 'New Password (leave empty to keep)' : 'Password'));
    const l = r ? r.limits : {};
    $('.lims', f).append(CP.limitField('max_accounts', 'Maximum Accounts', l.max_accounts), CP.limitField('disk_mb', 'Total Disk', l.disk_mb, { unit: 'MB' }), CP.limitField('bw_mb', 'Total Bandwidth', l.bw_mb, { unit: 'MB' }));
    return f;
  }
  async function saveReseller(f, create) {
    CP.checkConfirm(f);
    const d = CP.formData(f);
    await rpc('resellers.save', { username: d.username, create, password: d.password || undefined, email: d.email,
      limits: { max_accounts: CP.readLimit(f, 'max_accounts'), disk_mb: CP.readLimit(f, 'disk_mb'), bw_mb: CP.readLimit(f, 'bw_mb') } });
  }
  CP.views.add_reseller = async (root) => {
    const f = resellerForm(null);
    const panel = html('<div class="panel"><div class="ph">New reseller</div><div class="pb"></div></div>');
    panel.querySelector('.pb').append(html('<p class="small muted">Resellers log in to the admin panel and can create and manage their own accounts and packages, within the limits set here.</p>'), f);
    const btn = html('<div class="btn-row"><button class="btn primary">Create Reseller</button></div>');
    f.append(btn);
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault(); CP.clearErrors(f);
      try { await CP.busy($('button', btn), () => saveReseller(f, true)); CP.toast('Reseller created'); CP.go('reseller_center'); } catch (e) { CP.showError(f, e); }
    });
    root.append(panel);
  };
  CP.views.reseller_center = async (root) => {
    const rows = await rpc('resellers.list');
    const panel = html('<div class="panel"><div class="pb flush"></div></div>');
    const tools = html(`<a class="btn primary sm" href="#/add_reseller">${icon('plus')} Add Reseller</a>`);
    panel.querySelector('.pb').append(CP.table({
      empty: 'No resellers yet.', tools,
      columns: [
        { key: 'username', label: 'Reseller' }, { key: 'email', label: 'Email' },
        { key: 'accounts', label: 'Accounts', render: (r) => `${r.accounts} / ${CP.lim(r.limits.max_accounts)}` },
        { key: 'diskUsed', label: 'Disk Used', render: (r) => `${CP.bytes(r.diskUsed)} / ${esc(CP.mb(r.limits.disk_mb))}` },
        { key: 'last_login', label: 'Last Login', render: (r) => esc(r.last_login ? CP.date(r.last_login) : 'never') },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (r) => CP.actions([
          { label: 'Edit', onClick: async () => {
            const f = resellerForm(r);
            await CP.modal({ title: `Edit reseller ${r.username}`, body: f, buttons: [{ label: 'Cancel', value: false },
              { label: 'Save', cls: 'primary', action: async () => { await saveReseller(f, false); CP.toast('Reseller saved'); reload(); } }] });
          } },
          { label: 'Delete', cls: 'link danger-text', onClick: async () => {
            if (!await CP.confirm('Delete reseller', `Delete reseller <b>${esc(r.username)}</b>? Their ${r.accounts} account(s) and packages are kept and pass to root.`, { label: 'Delete', danger: true })) return;
            try { await rpc('resellers.delete', { username: r.username }); CP.toast('Reseller deleted'); reload(); } catch (e) { CP.fail(e); }
          } },
        ]) },
      ],
      rows,
    }));
    root.append(panel);
  };
}());
