'use strict';
// Hosting panel: MultiPHP Manager, MultiPHP INI Editor, Site Software and Optimize Website.
(function () {
  const { $, $$, esc, html, rpc } = CP;
  const TYPE = { main: 'Main domain', addon: 'Addon domain', sub: 'Subdomain' };
  const watch = (title, task) => CP.watchJob(title, () => rpc('software.task', { task }));

  CP.views.multiphp_manager = async (root) => {
    const d = await rpc('php.domains');
    if (!d.versions.length) { root.append(html('<div class="alert warn">PHP is not installed on this server.</div>')); return; }
    root.append(html(`<div class="panel"><div class="ph">System PHP Version</div><div class="pb"><p>New domains use <b>PHP ${esc(d.systemDefault)}</b>, the default of this server.</p>
      <p class="small muted">To change values such as memory_limit, use the <a href="#/multiphp_ini">MultiPHP INI Editor</a>.</p></div></div>`));
    const tools = html(`<span class="btn-row wrap"><label>PHP Version <select name="version">${d.versions.map((x) => `<option value="${esc(x)}">PHP ${esc(x)}</option>`).join('')}<option value="inherit">Inherit</option></select></label>
      <button class="btn primary">Apply</button></span>`);
    const picked = new Set();
    const p = html('<div class="panel"><div class="ph">Set PHP Version per Domain</div></div>');
    p.append(CP.table({
      search: true, tools,
      columns: [
        { key: 'x', label: 'Select', sort: false, render: (r) => { const c = html(`<input type="checkbox" aria-label="Select ${esc(r.domain)}" ${picked.has(r.domain) ? 'checked' : ''}>`); c.onchange = () => (c.checked ? picked.add(r.domain) : picked.delete(r.domain)); return c; } },
        { key: 'domain', label: 'Domain' }, { key: 'type', label: 'Type', render: (r) => esc(TYPE[r.type] || r.type) },
        { key: 'version', label: 'PHP Version', render: (r) => `PHP ${esc(r.version)}${r.inherit ? ' <span class="badge">Inherited</span>' : ''}` },
      ], rows: d.domains,
    }));
    $('button', tools).onclick = async (e) => {
      if (!picked.size) { CP.toast('Select at least one domain first.', 'err'); return; }
      try { await CP.busy(e.currentTarget, () => rpc('php.setVersion', { domains: [...picked], version: $('select', tools).value })); CP.toast('PHP version changed'); CP.route(); } catch (er) { CP.fail(er); }
    };
    root.append(p);
  };

  CP.views.multiphp_ini = async (root) => {
    const { domains } = await rpc('php.domains');
    const pick = html(`<label class="f"><span>Location</span><select><option value="">— Select a domain —</option>${domains.map((d) => `<option>${esc(d.domain)}</option>`).join('')}</select></label>`);
    const sel = $('select', pick); const area = html('<div></div>'); let mode = 'basic';
    root.append(pick, area);
    if (domains.length === 1) sel.value = domains[0].domain;
    sel.onchange = () => show();
    async function show() {
      area.innerHTML = '';
      const domain = sel.value; if (!domain) return;
      try {
        CP.tabs(area, [
          { id: 'basic', label: 'Basic Mode', render: async (el) => CP.iniForm(el, await rpc('php.ini', { domain }), (values) => rpc('php.setIni', { domain, values })) },
          { id: 'editor', label: 'Editor Mode', render: async (el) => CP.iniEditor(el, await rpc('php.ini', { domain }), (content) => rpc('php.saveIni', { domain, content }), 'Only settings a website may change are accepted, one per line.') },
        ], { active: mode, onChange: (id) => { mode = id; } });
      } catch (e) { CP.fail(e); }
    }
    await show();
  };

  CP.views.site_software = async (root, _params, _session, acct) => {
    const d = await rpc('site.list');
    const card = html(`<div class="panel"><div class="ph">Available Software</div><div class="pb"><h3>WordPress</h3>
      <p>The website and blog platform. The installer downloads it from wordpress.org, checks the download, and creates the database for you.</p>
      <p class="small muted">${d.wordpress ? `Current version: ${esc(d.wordpress)}` : 'wordpress.org cannot be reached at the moment.'}</p>
      <button class="btn primary" ${d.wordpress ? '' : 'disabled'}>Install WordPress</button></div></div>`);
    $('button', card).onclick = install;
    const list = html('<div class="panel"><div class="ph">Installed Software</div></div>');
    list.append(CP.table({
      empty: 'No software is installed yet.',
      columns: [
        { key: 'url', label: 'Address', render: (r) => `<a href="${esc(r.url)}/" target="_blank" rel="noopener">${esc(r.url)}</a>${r.missing ? ' <span class="badge warn">Files missing</span>' : ''}` },
        { key: 'version', label: 'Version', render: (r) => `WordPress ${esc(r.version)}` },
        { key: 'dir', label: 'Folder', render: (r) => `<span class="mono">~${esc(r.dir)}</span>` }, { key: 'db', label: 'Database', cls: 'mono' },
        { key: 'created', label: 'Installed', render: (r) => esc(CP.date(r.created)) },
        { key: 'a', label: 'Actions', sort: false, render: (r) => CP.actions([
          { label: 'Log In', onClick: () => window.open(`${r.url}/wp-admin/`, '_blank', 'noopener') },
          { label: 'Remove', icon: 'trash', cls: 'danger', onClick: () => remove(r) },
        ]) },
      ], rows: d.installs,
    }));
    root.append(card, list);

    async function install() {
      const body = html(`<form><label class="f"><span>Domain</span><select name="domain">${d.domains.map((x) => `<option>${esc(x.domain)}</option>`).join('')}</select></label>
        <label class="f"><span>Folder (optional)</span><input type="text" name="path" class="mono" placeholder="blog" spellcheck="false"><span class="f-help">Leave empty to install at the top of the domain.</span></label>
        <label class="f"><span>Site Title</span><input type="text" name="title" maxlength="120"></label>
        <label class="f"><span>Administrator Username</span><input type="text" name="admin" autocomplete="off" spellcheck="false"></label><div class="pw"></div>
        <label class="f"><span>Administrator Email</span><input type="email" name="email" value="${esc((acct && acct.email) || '')}"></label>
        <label class="check"><input type="checkbox" name="public" checked> Let search engines list this site</label></form>`);
      $('.pw', body).append(CP.passwordField('password', 'Administrator Password'));
      body.onsubmit = (e) => e.preventDefault();
      let task = null;
      const ok = await CP.modal({ title: 'Install WordPress', body, buttons: [{ label: 'Cancel', value: false }, { label: 'Install', cls: 'primary', action: async (b) => {
        CP.checkConfirm(b); const f = CP.formData(b);
        task = (await rpc('site.install', { domain: f.domain, path: f.path, title: f.title, admin: f.admin, password: f.password, email: f.email, public: f.public })).task;
      } }] });
      if (ok && task) { await watch('Installing WordPress', task); CP.route(); }
    }
    async function remove(r) {
      const ok = await CP.confirm('Remove WordPress', `Remove WordPress from <b>${esc(r.url)}</b>? Its files (including themes, plugins and uploads) and the database <b class="mono">${esc(r.db)}</b> are deleted for good. Other files in the folder stay.`, { label: 'Remove', danger: true });
      if (!ok) return;
      try { await rpc('site.remove', { id: r.id }); CP.toast('WordPress was removed'); CP.route(); } catch (e) { CP.fail(e); }
    }
  };

  CP.views.optimize = async (root) => {
    const d = await rpc('optimize.get');
    const opt = (id, title, help) => `<label><input type="radio" name="mode" value="${id}" ${d.mode === id ? 'checked' : ''}><span><b>${title}</b><br><span class="small muted">${help}</span></span></label>`;
    const f = html(`<form class="panel"><div class="ph">Compress Content</div><div class="pb"><div class="choice">
      ${opt('default', 'Server default', 'Common text files are compressed.')}${opt('off', 'Disabled', 'Nothing is compressed by Apache.')}
      ${opt('all', 'Compress All Content', 'Everything except images, video and archives, which are compressed already.')}${opt('types', 'Compress the specified MIME types', 'Only the types listed below.')}</div>
      <label class="f types"><span>MIME Types</span><textarea name="types" rows="6" spellcheck="false">${esc(d.types.join('\n'))}</textarea></label>
      <div class="btn-row"><button class="btn primary">Update Settings</button></div></div></form>`);
    const sync = () => $('.types', f).classList.toggle('hidden', CP.formData(f).mode !== 'types');
    $$('[name=mode]', f).forEach((x) => { x.onchange = sync; }); sync();
    f.onsubmit = async (e) => {
      e.preventDefault(); const x = CP.formData(f);
      try { await CP.busy($('.btn', f), () => rpc('optimize.set', { mode: x.mode, ...(x.mode === 'types' ? { types: x.types.split(/[\s,]+/).filter(Boolean) } : {}) })); CP.toast('Settings updated'); } catch (er) { CP.showError(f, er); }
    };
    root.append(f);
  };
}());
