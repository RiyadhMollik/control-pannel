'use strict';
// Hosting panel: File and Directory Restoration, Dynamic DNS.
(function () {
  const { $, esc, html, rpc } = CP;

  CP.views.file_restoration = async (root) => {
    const dates = await rpc('frestore.dates');
    if (!dates.length) { root.append(html('<div class="alert info"><div>There is no server backup of your account yet. Your hosting provider sets the backup schedule.</div></div>')); return; }
    const box = html(`<div class="panel"><div class="ph">Backup</div><div class="pb"><label class="f"><span>Backup date</span><select>${dates.map((d) => `<option value="${esc(d.date)}">${esc(CP.date(d.time))} (${esc(CP.bytes(d.size))})</option>`).join('')}</select></label></div></div>`);
    const files = html('<div class="panel"><div class="ph">Files and Folders</div><div class="pb"></div></div>'); root.append(box, files);
    const show = async () => {
      const date = $('select', box).value; const b = $('.pb', files); b.innerHTML = '<div class="loading"><span class="spinner"></span></div>';
      try { const first = await rpc('frestore.list', { date }); b.innerHTML = ''; b.append(CP.backupBrowser({ first, list: (path) => rpc('frestore.list', { date, path }), restore: (paths) => rpc('frestore.restore', { date, paths }) })); } catch (e) { b.innerHTML = `<div class="alert err">${esc(e.message)}</div>`; }
    };
    $('select', box).onchange = show; await show();
  };

  // ---------- Web Disk ----------
  CP.views.web_disk = async (root) => {
    const d = await rpc('webdisk.list'); const host = /^(localhost|127\.)/.test(location.hostname) ? d.host : location.hostname; const url = `https://${host}:${d.port}/`;
    root.append(html('<p class="lead">Open a folder of your account as a network drive in Windows, macOS, Linux or a phone app. Each Web Disk login sees only its own folder.</p>'));
    const add = html(`<form class="panel"><div class="ph">Create a Web Disk Account</div><div class="pb">
      <label class="f"><span>Log In</span><div class="input-group"><input type="text" name="user" autocomplete="off" spellcheck="false"><span class="addon">@</span><select name="domain">${d.domains.map((x) => `<option>${esc(x)}</option>`).join('')}</select></div></label>
      <div class="pw"></div>
      <label class="f"><span>Directory</span><div class="input-group"><span class="addon mono">~</span><input type="text" name="dir" class="mono" value="/public_html"></div><span class="f-help">Use / for your whole home directory, including your email and private files.</span></label>
      <label class="f"><span>Permissions</span><select name="mode"><option value="rw">Read and write</option><option value="ro">Read only</option></select></label>
      <div class="btn-row"><button class="btn primary" type="submit">Create</button></div></div></form>`);
    $('.pw', add).append(CP.passwordField('password', 'Password'));
    add.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(add); const f = CP.formData(add);
      try { CP.checkConfirm(add); const r = await CP.busy($('.btn.primary', add), () => rpc('webdisk.create', { user: f.user, domain: f.domain, password: f.password, dir: f.dir, readonly: f.mode === 'ro' })); CP.toast(`Created ${r.login}`); CP.route(); } catch (er) { CP.showError(add, er); }
    };
    const change = async (r, a, done) => { try { await rpc('webdisk.update', { login: r.login, ...a }); CP.toast(done); CP.route(); } catch (er) { CP.fail(er); } };
    const password = (r) => { const body = html('<div></div>'); body.append(CP.passwordField('password', 'New Password')); CP.modal({ title: `Change Password: ${r.login}`, body, buttons: [{ label: 'Cancel', value: false }, { label: 'Change Password', cls: 'primary', action: async (b) => { CP.checkConfirm(b); await rpc('webdisk.update', { login: r.login, password: CP.formData(b).password }); CP.toast('Password changed'); } }] }); };
    const connect = (r) => CP.modal({ title: 'Connect to Web Disk', wide: true, buttons: [{ label: 'Close', value: true }], body: html(`<div><dl class="kv"><dt>Address</dt><dd class="mono">${esc(url)}</dd><dt>User name</dt><dd class="mono">${esc(r.login)}</dd><dt>Password</dt><dd>The password of this Web Disk account</dd></dl>
      <p><b>Windows:</b> in File Explorer, right-click This PC, choose Map network drive and enter the address.</p><p><b>macOS:</b> in Finder, choose Go, Connect to Server and enter the address.</p><p><b>Linux:</b> in the file manager, choose Other Locations and enter <span class="mono">${esc(url.replace('https', 'davs'))}</span></p><p><b>Phone:</b> use any file app that supports WebDAV.</p>
      <p class="small muted">Windows needs a trusted certificate on this server. Without one it refuses to connect. By default, Windows opens files up to about 50 MB.</p></div>`) });
    const list = html('<div class="panel"><div class="ph">Web Disk Accounts</div><div class="pb"></div></div>');
    $('.pb', list).append(CP.table({ search: true, empty: 'There are no Web Disk accounts yet.', rows: d.accounts, columns: [
      { key: 'login', label: 'Log In', render: (r) => `${esc(r.login)}${r.enabled ? '' : ' <span class="badge">Disabled</span>'}` }, { key: 'dir', label: 'Directory', render: (r) => `<span class="mono">~${esc(r.dir)}</span>` }, { key: 'readonly', label: 'Permissions', render: (r) => (r.readonly ? 'Read only' : 'Read and write') },
      { key: 'a', label: 'Actions', sort: false, render: (r) => CP.actions([{ label: 'Connect', icon: 'info', onClick: () => connect(r) }, { label: 'Change Password', icon: 'key-2fa', onClick: () => password(r) },
        { label: r.readonly ? 'Allow Writing' : 'Make Read Only', onClick: () => change(r, { readonly: !r.readonly }, 'Saved') }, { label: r.enabled ? 'Disable' : 'Enable', onClick: () => change(r, { enabled: !r.enabled }, 'Saved') },
        { label: 'Delete', icon: 'trash', cls: 'danger', onClick: async () => { if (!await CP.confirm('Delete Web Disk Account', `Delete <b>${esc(r.login)}</b>? The files stay.`, { label: 'Delete', danger: true })) return; try { await rpc('webdisk.delete', { login: r.login }); CP.toast('Deleted'); CP.route(); } catch (er) { CP.fail(er); } } }]) }] }));
    root.append(add, list);
  };

  CP.views.dynamic_dns = async (root) => {
    const d = await rpc('ddns.list');
    root.append(html('<p class="lead">Give a computer with a changing IP address a fixed name. The computer opens a secret link now and then, and the name follows its address.</p>'));
    if (!d.zones.length) { root.append(html('<div class="alert info"><div>None of your domains has its DNS on this server, so dynamic names cannot be created.</div></div>')); return; }
    const showLink = (r) => {
      const url = `${location.origin}${r.path}`;
      return CP.modal({ title: `Update link for ${r.host}`, wide: true, body: html(`<div><div class="alert warn"><div>Copy this link now. It is shown only once. Anyone who has it can change the address of ${esc(r.host)}.</div></div><input type="text" readonly class="mono" value="${esc(url)}" aria-label="Update link">
        <p>Opening the link sets the name to the address of the computer that opens it. To set a certain address, add <code>?ip=192.0.2.10</code>. A cron job on the computer could run every 10 minutes:</p><pre class="log">curl -fsS '${esc(url)}'</pre></div>`), buttons: [{ label: 'Done', cls: 'primary', value: true }] });
    };
    const f = html(`<form class="panel"><div class="ph">Create a Dynamic Name</div><div class="pb"><div class="f"><span class="f-label">Name</span><div class="input-group"><input type="text" name="host" placeholder="home" aria-label="Name" spellcheck="false" autocapitalize="none"><span class="addon">.</span><select aria-label="Domain">${d.zones.map((z) => `<option>${esc(z)}</option>`).join('')}</select></div></div>
      <label class="f"><span>Description</span><input type="text" name="description" maxlength="100"></label><div class="btn-row"><button class="btn primary" type="submit">Create</button></div></div></form>`);
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault(); CP.clearErrors(f); const v = CP.formData(f);
      try { const r = await CP.busy($('button', f), () => rpc('ddns.create', { host: `${v.host.trim()}.${$('select', f).value}`, description: v.description })); await showLink(r); CP.route(); } catch (e) { CP.showError(f, e); }
    });
    const act = (title, text, label, danger, fn) => async () => { if (!(await CP.confirm(title, text, { label, danger }))) return; try { await fn(); CP.route(); } catch (e) { CP.fail(e); } };
    const box = html('<div class="panel"><div class="ph">Your Dynamic Names</div><div class="pb flush"></div></div>');
    $('.pb', box).append(CP.table({ rows: d.hosts, empty: 'No dynamic names yet.', columns: [{ key: 'host', label: 'Name', render: (h) => `<b>${esc(h.host)}</b>${h.description ? `<br><span class="small muted">${esc(h.description)}</span>` : ''}` }, { key: 'records', label: 'Address', sort: false, render: (h) => esc(h.records.map((r) => r.value).join(', ') || 'not set yet') },
      { key: 'last_time', label: 'Last Update', render: (h) => esc(h.last_time ? CP.date(h.last_time) : 'never') }, { key: 'updates', label: 'Changes' },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (h) => CP.actions([{ label: 'New Link', onClick: act('Create a new link', `The current update link of <b>${esc(h.host)}</b> stops working. Continue?`, 'Create New Link', false, async () => showLink(await rpc('ddns.renew', { id: h.id }))) },
        { label: 'Delete', cls: 'danger', onClick: act('Delete dynamic name', `Delete <b>${esc(h.host)}</b> and its DNS records?`, 'Delete', true, () => rpc('ddns.delete', { id: h.id })) }]) }] }));
    root.append(f, box);
  };
}());
