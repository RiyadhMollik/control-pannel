'use strict';
// Admin panel: Terminal and the Software section.
(function () {
  const { $, $$, esc, html, rpc } = CP;

  CP.views.terminal = async (root) => {
    root.append(html('<div class="alert warn"><div>You are <b>root</b> here. Commands take effect at once on the whole server, and the panel cannot undo them.</div></div>'));
    await CP.openTerminal(root);
  };

  // ---------------------------------------------------------------- MultiPHP Manager
  CP.views.multiphp_manager = async (root) => {
    const d = await rpc('php.server');
    if (!d.versions.length) { root.append(html('<div class="alert warn">PHP-FPM is not installed on this server.</div>')); return; }
    const opts = d.versions.map((x) => `<option value="${esc(x.version)}">PHP ${esc(x.version)}</option>`).join('');
    const sys = html(`<form class="panel"><div class="ph">PHP Versions</div><div class="pb"><p>${d.versions.map((x) => `<span class="badge ${x.active === 'active' ? 'ok' : 'err'}">PHP ${esc(x.full)}: ${x.active === 'active' ? 'running' : esc(x.active)}</span>`).join(' ')}</p>
      <label class="f"><span>System Default</span><select name="version">${opts}</select><span class="f-help">Used for accounts created from now on.</span></label><button class="btn primary">Apply</button>
      <p class="small muted">Versions appear here after their <span class="mono">phpX.Y-fpm</span> packages are installed.</p></div></form>`);
    $('select', sys).value = d.default;
    sys.onsubmit = async (e) => { e.preventDefault(); try { await CP.busy($('.btn', sys), () => rpc('php.setDefault', { version: $('select', sys).value })); CP.toast('Default version changed'); } catch (er) { CP.fail(er); } };
    const picked = new Set(); const tools = html(`<span class="btn-row wrap"><label>PHP Version <select>${opts}<option value="inherit">Inherit</option></select></label><button class="btn primary">Apply to Selected</button></span>`);
    const p = html('<div class="panel"><div class="ph">Set PHP Version per Domain</div></div>');
    p.append(CP.table({
      search: true, tools, empty: 'No domains yet.', searchKeys: ['domain', 'account'],
      columns: [{ key: 'x', label: 'Select', sort: false, render: (r) => { const c = html(`<input type="checkbox" aria-label="Select ${esc(r.domain)}" ${picked.has(r.domain) ? 'checked' : ''}>`); c.onchange = () => (c.checked ? picked.add(r.domain) : picked.delete(r.domain)); return c; } },
        { key: 'domain', label: 'Domain' }, { key: 'account', label: 'Account' }, { key: 'version', label: 'PHP Version', render: (r) => `PHP ${esc(r.version)}${r.inherit ? ' <span class="badge">Inherited</span>' : ''}` },
        { key: 'maxChildren', label: 'PHP-FPM Processes', render: (r) => (r.type === 'main' ? CP.actions([{ label: `${r.maxChildren}`, icon: 'edit', onClick: () => pool(r) }]) : `<span class="muted">${r.maxChildren}</span>`) }],
      rows: d.domains,
    }));
    $('button', tools).onclick = async (e) => {
      if (!picked.size) { CP.toast('Select at least one domain first.', 'err'); return; }
      try { await CP.busy(e.currentTarget, () => rpc('php.setDomains', { domains: [...picked], version: $('select', tools).value })); CP.toast('PHP version changed'); CP.route(); } catch (er) { CP.fail(er); }
    };
    async function pool(r) {
      const b = html(`<div><label class="f"><span>Most PHP requests at the same time</span><input type="number" min="1" max="100" name="maxChildren" value="${r.maxChildren}"><span class="f-help">For all domains of ${esc(r.account)}, per PHP version. Each running request can use memory up to its memory_limit.</span></label></div>`);
      if (await CP.modal({ title: `PHP-FPM: ${r.account}`, body: b, buttons: [{ label: 'Cancel', value: false }, { label: 'Save', cls: 'primary', action: async () => { await rpc('php.setPool', { account: r.account, maxChildren: Number(CP.formData(b).maxChildren) }); } }] })) { CP.toast('Saved'); CP.route(); }
    }
    root.append(sys, p);
  };

  CP.views.multiphp_ini = async (root) => {
    const d = await rpc('php.server'); let mode = 'basic';
    if (!d.versions.length) { root.append(html('<div class="alert warn">PHP-FPM is not installed on this server.</div>')); return; }
    const pick = html(`<label class="f"><span>PHP Version</span><select>${d.versions.map((x) => `<option>${esc(x.version)}</option>`).join('')}</select></label>`); const area = html('<div></div>');
    root.append(pick, area);
    const show = () => {
      area.innerHTML = ''; const version = $('select', pick).value;
      CP.tabs(area, [
        { id: 'basic', label: 'Basic Mode', render: async (el) => CP.iniForm(el, await rpc('php.serverIni', { version }), (values) => rpc('php.setServerIni', { version, values })) },
        { id: 'editor', label: 'Editor Mode', render: async (el) => CP.iniEditor(el, await rpc('php.serverIni', { version }), (content) => rpc('php.saveServerIni', { version, content }), 'The file is tested before it is used. Limits that keep accounts apart are set in each account\'s pool and win over this file.') },
      ], { active: mode, onChange: (id) => { mode = id; } });
    };
    $('select', pick).onchange = show; show();
  };

  // ---------------------------------------------------------------- Apache and PHP modules
  CP.views.apache_modules = async (root) => {
    const d = await rpc('modules.list');
    const toggle = (r, op, args, what) => {
      if (r.fixed) return '<span class="badge ok">On</span> <span class="small muted">Needed</span>';
      const b = html(`<label class="check"><input type="checkbox" ${r.enabled ? 'checked' : ''} aria-label="${esc(r.name)}"> <span>${r.enabled ? 'On' : 'Off'}</span></label>`); const c = $('input', b);
      c.onchange = async () => {
        const enabled = c.checked;
        if (!enabled && !await CP.confirm(`Disable ${esc(r.name)}`, `Disable the ${what} <b>${esc(r.name)}</b>? Websites that use it stop working properly; a <span class="mono">.htaccess</span> file that names it without a check gives an error page.`, { label: 'Disable', danger: true })) { c.checked = true; return; }
        c.disabled = true;
        try { await rpc(op, { ...args, name: r.name, enabled }); r.enabled = enabled; $('span', b).textContent = enabled ? 'On' : 'Off'; CP.toast(`${r.name} is ${enabled ? 'on' : 'off'}`); } catch (e) { c.checked = !enabled; CP.fail(e); } finally { c.disabled = false; }
      };
      return b;
    };
    const table = (rows, op, args, what, about) => CP.table({ search: true, columns: [{ key: 'name', label: 'Name', cls: 'mono' }, about && { key: 'about', label: 'What it does' }, { key: 'enabled', label: 'Status', render: (r) => toggle(r, op, args, what) }].filter(Boolean), rows });
    CP.tabs(root, [
      { id: 'apache', label: 'Apache Modules', render: (el) => { el.append(html('<p class="small muted">Modules that could let one account act outside its own user (CGI, server-side includes, Lua and similar) are not offered.</p>'), table(d.apache, 'modules.setApache', {}, 'module', true)); } },
      ...d.php.map((p) => ({ id: `php${p.version}`, label: `PHP ${p.version} Extensions`, render: (el) => { el.append(html('<p class="small muted">More extensions can be added with <a href="#/distro_packages">Install Distro Packages</a>, for example <span class="mono">php-redis</span>.</p>'), table(p.extensions, 'modules.setPhp', { version: p.version }, 'extension', false)); } })),
    ]);
  };

  // ---------------------------------------------------------------- packages and updates
  const follow = async (title) => { await CP.watchJob(title, () => rpc('pkg.job')); CP.route(); };
  async function jobBar(root) {
    const j = await rpc('pkg.job');
    if (j.reboot) root.append(html('<div class="alert warn"><div>The server needs a restart to finish installing updates.</div></div>'));
    const bar = html(`<div class="btn-row wrap"><button class="btn refresh">Refresh Package Lists</button>${j.known ? `<button class="btn last">${j.running ? 'Show Running Job' : 'Show Last Log'}</button>` : ''}<span class="small muted">${j.lists ? `Lists last refreshed: ${esc(CP.date(j.lists))}` : 'The package lists have not been fetched yet.'}</span></div>`);
    $('.refresh', bar).onclick = async () => { try { await rpc('pkg.refresh'); await follow('Refresh Package Lists'); } catch (e) { CP.fail(e); } };
    if (j.known) $('.last', bar).onclick = () => CP.watchJob(j.title, () => rpc('pkg.job'));
    root.append(bar);
  }
  CP.views.distro_packages = async (root) => {
    await jobBar(root);
    const f = html('<form class="panel"><div class="ph">Find Packages</div><div class="pb"><label class="f"><span>Name or keyword</span><input type="search" name="q" spellcheck="false" autocapitalize="none"></label><label class="check"><input type="checkbox" name="installed"> Installed packages only</label> <button class="btn primary">Search</button></div></form>');
    const out = html('<div></div>'); root.append(f, out);
    const search = async () => {
      const q = CP.formData(f); const d = await rpc('pkg.search', q); out.innerHTML = '';
      const p = html(`<div class="panel"><div class="ph">${d.total} package${d.total === 1 ? '' : 's'}${d.total > d.packages.length ? `, first ${d.packages.length} shown` : ''}</div></div>`);
      p.append(CP.table({ empty: 'No packages found.', columns: [{ key: 'name', label: 'Package', cls: 'mono' }, { key: 'about', label: 'Description' }, { key: 'version', label: 'Installed Version', render: (r) => esc(r.version || '') },
        { key: 'a', label: 'Actions', sort: false, render: (r) => (r.installed ? (r.protected ? '<span class="small muted">Needed by the server</span>' : CP.actions([{ label: 'Remove', cls: 'danger', onClick: () => change('remove', r.name) }])) : CP.actions([{ label: 'Install', cls: 'primary', onClick: () => change('install', r.name) }])) }], rows: d.packages }));
      out.append(p);
    };
    f.onsubmit = async (e) => { e.preventDefault(); CP.clearErrors(f); try { await CP.busy($('.btn', f), search); } catch (er) { CP.showError(f, er); } };
    async function change(action, name) {
      try {
        const plan = await rpc('pkg.plan', { action, names: [name] }); const list = (t, a) => (a.length ? `<br><br>${t}: <span class="mono wrap">${a.map(esc).join(', ')}</span>` : '');
        const verb = action === 'install' ? 'Install' : 'Remove';
        if (!await CP.confirm(`${verb} ${name}`, `${verb} <b>${esc(name)}</b>?${list('These are installed or updated', plan.install.map((x) => x.name))}${list('These are removed', plan.remove)}`, { label: verb, danger: action === 'remove' || plan.remove.length > 0 })) return;
        await rpc('pkg.run', { action, names: [name] }); await CP.watchJob(`${verb} ${name}`, () => rpc('pkg.job')); await search();
      } catch (e) { CP.fail(e); }
    }
  };
  CP.views.system_update = async (root) => {
    await jobBar(root);
    const d = await rpc('sysupdate.list'); const sec = d.packages.filter((p) => p.security).length;
    const p = html(`<div class="panel"><div class="ph">Available Updates</div><div class="pb"><p>${d.packages.length ? `<b>${d.packages.length}</b> update${d.packages.length === 1 ? '' : 's'} available, <b>${sec}</b> of them for security.` : 'The operating system is up to date.'}${d.held.length ? ` Held back: <span class="mono">${d.held.map(esc).join(', ')}</span>.` : ''}</p>
      <div class="btn-row"><button class="btn primary sec" ${sec ? '' : 'disabled'}>Install Security Updates</button><button class="btn all" ${d.packages.length ? '' : 'disabled'}>Install All Updates</button></div>
      <p class="small muted">Your changed configuration files are kept. To install updates automatically, see <a href="#/update_preferences">Update Preferences</a>.</p></div></div>`);
    const go = async (scope, what) => {
      if (!await CP.confirm('System Update', `Install ${what} now? Services that are updated restart, so websites can be unavailable for a moment.`, { label: 'Install' })) return;
      try { await rpc('sysupdate.run', { scope }); await follow('System Update'); } catch (e) { CP.fail(e); }
    };
    $('.sec', p).onclick = () => go('security', `${sec} security update${sec === 1 ? '' : 's'}`); $('.all', p).onclick = () => go('all', `all ${d.packages.length} updates`);
    root.append(p);
    if (d.packages.length) { const t = html('<div class="panel"></div>'); t.append(CP.table({ search: true, columns: [{ key: 'name', label: 'Package', cls: 'mono' }, { key: 'from', label: 'Installed' }, { key: 'to', label: 'New Version' }, { key: 'security', label: 'Kind', render: (r) => (r.security ? '<span class="badge warn">Security</span>' : '<span class="badge">Update</span>') }], rows: d.packages })); root.append(t); }
  };

  // ---------------------------------------------------------------- NGINX Manager
  CP.views.nginx_manager = async (root) => {
    const d = await rpc('nginx.status');
    const st = html(`<div class="panel"><div class="ph">Service</div><div class="pb"><dl class="kv"><dt>Version</dt><dd>${esc(d.version)}</dd><dt>Status</dt><dd><span class="badge ${d.active === 'active' ? 'ok' : 'err'}">${d.active === 'active' ? 'Running' : esc(d.active)}</span></dd><dt>Since</dt><dd>${esc(d.since)}</dd></dl>
      <div class="btn-row"><button class="btn rebuild">Rebuild Configuration</button></div></div></div>`);
    $('.rebuild', st).onclick = async (e) => { try { const r = await CP.busy(e.currentTarget, () => rpc('nginx.rebuild')); CP.toast(`Rebuilt the web configuration of ${r.accounts} account(s)`); } catch (er) { CP.fail(er); } };
    const g = html(`<form class="panel"><div class="ph">Page Cache</div><div class="pb"><p>NGINX® can keep finished pages for a short time and answer repeated requests without running PHP. Requests with cookies or a login are never cached, so signed-in visitors always get their own page.</p>
      <label class="check"><input type="checkbox" name="enabled" ${d.global.enabled ? 'checked' : ''}> Cache pages for all accounts by default</label>
      <label class="f"><span>Keep pages for (minutes)</span><input type="number" name="minutes" min="1" max="1440" value="${d.global.minutes}"></label>
      <div class="btn-row"><button class="btn primary">Save</button><button type="button" class="btn clear">Clear Cache of All Accounts</button></div></div></form>`);
    g.onsubmit = async (e) => { e.preventDefault(); const f = CP.formData(g); try { await CP.busy($('.btn.primary', g), () => rpc('nginx.setGlobal', { enabled: f.enabled, minutes: Number(f.minutes) })); CP.toast('Saved'); CP.route(); } catch (er) { CP.showError(g, er); } };
    const clear = async (btn, account) => { try { await CP.busy(btn, () => rpc('nginx.clear', { account })); CP.toast('Cache cleared'); } catch (er) { CP.fail(er); } };
    $('.clear', g).onclick = (e) => clear(e.currentTarget, null);
    const p = html('<div class="panel"><div class="ph">Accounts</div></div>');
    p.append(CP.table({ search: true, empty: 'No accounts yet.', columns: [{ key: 'username', label: 'Account' }, { key: 'domain', label: 'Domain' }, { key: 'mode', label: 'Cache', render: (r) => {
      const s = html(`<select aria-label="Cache of ${esc(r.username)}">${[['default', `Default (${d.global.enabled ? 'on' : 'off'})`], ['on', 'On'], ['off', 'Off']].map(([k, l]) => `<option value="${k}" ${k === r.mode ? 'selected' : ''}>${l}</option>`).join('')}</select>`);
      s.onchange = async () => { s.disabled = true; try { await rpc('nginx.setAccount', { account: r.username, mode: s.value }); r.mode = s.value; CP.toast('Saved'); } catch (e) { s.value = r.mode; CP.fail(e); } finally { s.disabled = false; } };
      return s;
    } }, { key: 'size', label: 'Cache Size', render: (r) => CP.bytes(r.size) }, { key: 'a', label: 'Actions', sort: false, render: (r) => CP.actions([{ label: 'Clear Cache', onClick: (e) => clear(e.currentTarget, r.username) }]) }], rows: d.accounts }));
    root.append(st, g, p);
  };

  // ---------------------------------------------------------------- Web Template Editor
  CP.views.web_templates = async (root) => {
    const d = await rpc('webtpl.get');
    const page = (id, help) => (el) => {
      const f = html(`<form class="panel"><div class="ph">${d[id].edited ? 'Edited version' : 'Original version'}</div><div class="pb"><p>${esc(help)}</p><label class="f"><span>HTML</span><textarea name="content" rows="20" spellcheck="false"></textarea></label>
        <div class="btn-row"><button class="btn primary">Save</button><button type="button" class="btn reset" ${d[id].edited ? '' : 'disabled'}>Restore Original</button></div></div></form>`);
      $('textarea', f).value = d[id].content;
      f.onsubmit = async (e) => { e.preventDefault(); try { await CP.busy($('.btn.primary', f), () => rpc('webtpl.save', { page: id, content: $('textarea', f).value })); CP.toast('Saved'); CP.route(); } catch (er) { CP.showError(f, er); } };
      $('.reset', f).onclick = () => reset(id);
      el.append(f);
    };
    async function reset(id) { if (!await CP.confirm('Restore Original', 'Your changes are lost.', { label: 'Restore', danger: true })) return; try { await rpc('webtpl.reset', { page: id }); CP.route(); } catch (e) { CP.fail(e); } }
    CP.tabs(root, [
      { id: 'default', label: 'Default Page', render: page('default', 'Shown for a domain that points to this server but belongs to no account.') },
      { id: 'suspended', label: 'Suspended Account', render: page('suspended', 'Shown on every site of a suspended account.') },
      { id: 'skel', label: 'New Accounts', render: (el) => {
        const f = html(`<form class="panel"><div class="ph">Starting Files <span class="small muted">${d.skeleton.edited ? 'Edited version' : 'Original version'}</span></div><div class="pb"><p>Copied to <span class="mono">public_html</span> of every new account. Existing accounts are not changed.</p><div class="files"></div>
          <div class="btn-row"><button type="button" class="btn add">Add File</button><button class="btn primary">Save</button><button type="button" class="btn reset" ${d.skeleton.edited ? '' : 'disabled'}>Restore Original</button></div></div></form>`);
        const add = (x) => { const r = html('<div class="kv-row file"><div class="btn-row wrap"><input type="text" class="mono name" aria-label="File name" placeholder="index.html"><button type="button" class="btn sm danger">Remove</button></div><textarea rows="8" spellcheck="false" aria-label="File content"></textarea></div>'); $('.name', r).value = x.name; $('textarea', r).value = x.content; $('button', r).onclick = () => r.remove(); $('.files', f).append(r); };
        d.skeleton.files.forEach(add); $('.add', f).onclick = () => add({ name: '', content: '' }); $('.reset', f).onclick = () => reset('skeleton');
        f.onsubmit = async (e) => { e.preventDefault(); try { await CP.busy($('.btn.primary', f), () => rpc('webtpl.saveSkeleton', { files: $$('.file', f).map((r) => ({ name: $('.name', r).value, content: $('textarea', r).value })) })); CP.toast('Saved'); CP.route(); } catch (er) { CP.fail(er); } };
        el.append(f);
      } },
    ]);
  };
}());
