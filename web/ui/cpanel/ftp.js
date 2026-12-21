'use strict';
// Hosting panel FTP Accounts and FTP Connections.
(function () {
  const { $, esc, html, rpc } = CP;

  CP.views.ftp_accounts = async (root) => {
    const d = await rpc('ftp.list');
    if (!d.installed) root.append(html('<div class="alert warn">The FTP server is not installed on this server. Ask your hosting provider.</div>'));
    const used = d.accounts.length;
    const add = html(`<form class="panel"><div class="ph">Add FTP Account</div><div class="pb">
      <label class="f"><span>Log In</span><div class="input-group"><input type="text" name="user" autocomplete="off" spellcheck="false"><span class="addon">@</span>
        <select name="domain">${d.domains.map((x) => `<option>${esc(x)}</option>`).join('')}</select></div></label>
      <div class="pw"></div>
      <label class="f"><span>Directory</span><div class="input-group"><span class="addon mono">~</span><input type="text" name="dir" class="mono" value="/public_html/"></div>
        <span class="f-help">The account can only see this folder and the folders below it.</span></label>
      <div class="quota"></div>
      <div class="btn-row"><button class="btn primary">Create FTP Account</button></div>
      <p class="small muted">${d.limit === null ? `${used} FTP account(s), no limit.` : `${used} of ${d.limit} FTP accounts used.`}</p></div></form>`);
    $('.pw', add).append(CP.passwordField('password', 'Password'));
    $('.quota', add).append(CP.limitField('quota_mb', 'Quota', null, { unit: 'MB' }));
    const user = $('[name=user]', add); const dir = $('[name=dir]', add);
    let dirTouched = false;
    dir.oninput = () => { dirTouched = true; };
    user.oninput = () => { if (!dirTouched) dir.value = `/public_html/${user.value}`; };
    add.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(add);
      const f = CP.formData(add);
      try {
        CP.checkConfirm(add);
        const r = await CP.busy($('.btn.primary', add), () => rpc('ftp.create', { user: f.user, domain: f.domain, password: f.password, dir: f.dir, quota_mb: CP.readLimit(add, 'quota_mb') }));
        CP.toast(`Created ${r.login}`); CP.route();
      } catch (er) { CP.showError(add, er); }
    };
    root.append(add);

    const rows = [{ login: d.main.login, dir: '/', quota_mb: null, main: true }, ...d.accounts];
    const list = html('<div class="panel"><div class="ph">FTP Accounts</div><div class="pb"></div></div>');
    $('.pb', list).append(CP.table({
      search: true,
      columns: [
        { key: 'login', label: 'Log In', render: (r) => `${esc(r.login)}${r.main ? ' <span class="badge">Main account</span>' : ''}` },
        { key: 'dir', label: 'Path', render: (r) => `<span class="mono">~${esc(r.dir)}</span>` },
        { key: 'quota_mb', label: 'Quota', render: (r) => CP.mb(r.quota_mb) },
        { key: 'a', label: 'Actions', sort: false, render: (r) => (r.main ? '<span class="small muted">Uses your account password</span>' : CP.actions([
          { label: 'Change Password', icon: 'key-2fa', onClick: () => changePw(r) },
          { label: 'Change Quota', icon: 'pie', onClick: () => changeQuota(r) },
          { label: 'Delete', icon: 'trash', cls: 'danger', onClick: () => del(r) },
          { label: 'Configure FTP Client', icon: 'info', onClick: () => client(r) },
        ])) },
      ],
      rows,
    }));
    root.append(list);

    function changePw(r) {
      const body = html('<div></div>'); body.append(CP.passwordField('password', 'New Password'));
      CP.modal({ title: `Change Password: ${r.login}`, body, buttons: [{ label: 'Cancel', value: false }, { label: 'Change Password', cls: 'primary', action: async (b) => { CP.checkConfirm(b); await rpc('ftp.update', { login: r.login, password: CP.formData(b).password }); CP.toast('Password changed'); } }] });
    }
    function changeQuota(r) {
      const body = html('<div></div>'); body.append(CP.limitField('quota_mb', 'Quota', r.quota_mb, { unit: 'MB' }));
      CP.modal({ title: `Change Quota: ${r.login}`, body, buttons: [{ label: 'Cancel', value: false }, { label: 'Change Quota', cls: 'primary', action: async (b) => { await rpc('ftp.update', { login: r.login, quota_mb: CP.readLimit(b, 'quota_mb') || 0 }); CP.route(); } }] });
    }
    async function del(r) {
      const body = html(`<div><p>Delete the FTP account <b>${esc(r.login)}</b>?</p><label class="check"><input type="checkbox" name="files"> Also delete its home directory (~${esc(r.dir)})</label></div>`);
      const ok = await CP.modal({ title: 'Delete FTP Account', body, buttons: [{ label: 'Cancel', value: false }, { label: 'Delete', cls: 'danger', action: (b) => rpc('ftp.delete', { login: r.login, deleteFiles: CP.formData(b).files }) }] });
      if (ok) { CP.toast('Deleted'); CP.route(); }
    }
    function client(r) {
      CP.modal({
        title: 'Configure FTP Client', wide: true, buttons: [{ label: 'Close', value: true }],
        body: html(`<div><dl class="kv"><dt>FTP Username</dt><dd class="mono">${esc(r.login)}</dd><dt>FTP Server</dt><dd class="mono">${esc(location.hostname === 'localhost' || location.hostname === '127.0.0.1' ? d.server : location.hostname)}</dd>
          <dt>FTP &amp; explicit FTPS port</dt><dd class="mono">${d.port}</dd><dt>Passive ports</dt><dd class="mono">30000–30100</dd></dl>
          <p class="small muted">Use "FTP with explicit TLS" in your FTP client so your password is encrypted.</p></div>`),
      });
    }
  };

  CP.views.ftp_connections = async (root) => {
    root.append(html('<p class="lead">People currently connected to your account over FTP. Disconnect a session to end it immediately.</p>'));
    const t = CP.table({
      columns: [
        { key: 'login', label: 'User' }, { key: 'from', label: 'Logged in From' },
        { key: 'time', label: 'Connected', render: (r) => CP.duration(r.time) }, { key: 'state', label: 'Status' },
        { key: 'file', label: 'File', render: (r) => `<span class="mono">${esc(r.file || '')}</span>` },
        { key: 'a', label: 'Actions', sort: false, render: (r) => CP.actions([{ label: 'Disconnect', cls: 'danger', onClick: async () => { try { await rpc('ftp.disconnect', { pid: r.pid }); load(); } catch (e) { CP.fail(e); } } }]) },
      ],
      rows: [], empty: 'No one is connected.',
    });
    root.append(t);
    const load = async () => { try { t.update(await rpc('ftp.sessions')); } catch (e) { CP.fail(e); } };
    await load();
    CP.every(10000, load);
  };
}());
