'use strict';
// Admin panel: database passwords, renaming, the database map, access hosts, server settings and repairs.
(function () {
  const { $, esc, html, rpc, srv } = CP;
  const options = (list, sel) => list.map((x) => `<option ${x === sel ? 'selected' : ''}>${esc(x)}</option>`).join('');
  const ask = (title, body, label, action, danger) => CP.modal({ title, body, buttons: [{ label: 'Cancel', value: false }, { label, cls: danger ? 'danger' : 'primary', action }] });

  CP.views.mysql_root_password = async (root) => {
    const r = await rpc('sqladmin.rootInfo');
    root.append(srv.panel('How root logs in', `<dl class="kv">${r.logins.map((l) => `<dt class="mono">root@${esc(l.host)}</dt><dd>${l.plugin === 'auth_socket' ? 'Without a password, only for the system\'s root user on this server' : 'With a password'}</dd>`).join('')}</dl>
      <p class="small muted">The panel does not need this password. It keeps its own database login that only the system's root user can use.</p>`));
    const f = html('<form autocomplete="off"></form>'); const p = srv.panel('Set a password');
    $('.pb', p).append(CP.passwordField('password', 'New Database Root Password'), html('<div class="btn-row"><button class="btn primary" type="submit">Change Password</button></div>')); f.append(p);
    srv.submit(f, async (d) => { CP.checkConfirm(f); await rpc('sqladmin.setRootPassword', { mode: 'password', password: d.password }); }, () => { CP.toast('Database root password changed'); CP.route(); });
    root.append(f);
    if (r.socket) return;
    const back = srv.panel('Remove the password', '<p>Go back to the system default: root logs in without a password, but only from this server as the system\'s root user.</p>');
    $('.pb', back).append(CP.actions([{ label: 'Use Socket Login', onClick: (e) => srv.act(e, () => rpc('sqladmin.setRootPassword', { mode: 'socket' }), 'Socket login restored').then((x) => x && CP.route()) }])); root.append(back);
  };

  CP.views.mysql_user_password = async (root, params) => {
    const d = await rpc('sqladmin.list');
    if (!d.users.length) { root.append(html('<div class="alert info">There are no database users.</div>')); return; }
    const f = html('<form autocomplete="off"></form>'); const p = srv.panel('Database user', `<label class="f"><span>User</span><select name="name">${options(d.users.map((u) => u.name), params.user)}</select><span class="f-help">Websites that use this login need the new password in their settings.</span></label>`);
    $('.pb', p).append(CP.passwordField('password', 'New Password'), html('<div class="btn-row"><button class="btn primary" type="submit">Change Password</button></div>')); f.append(p);
    srv.submit(f, async (x) => { CP.checkConfirm(f); await rpc('sqladmin.setUserPassword', { name: x.name, password: x.password }); }, 'Password changed');
    root.append(f);
  };

  const rename = (kind, r) => {
    const body = html(`<form><label class="f"><span>New Name</span><input type="text" class="mono" name="newName" value="${esc(r.name)}"><span class="f-help">${r.owner ? `It must start with <b>${esc(r.owner)}_</b>.` : ''} Websites that use the old name stop working until their settings are changed.</span></label></form>`);
    return ask(`Rename ${r.name}`, body, 'Rename', async (b) => { await rpc(kind === 'db' ? 'sqladmin.renameDb' : 'sqladmin.renameUser', { name: r.name, newName: CP.formData(b).newName }); return true; }).then((ok) => { if (ok) { CP.toast('Renamed'); CP.route(); } });
  };
  CP.views.mysql_manage = async (root) => {
    const d = await rpc('sqladmin.list');
    const drop = (r) => ask(`Delete ${r.name}`, `<p>All data in <b>${esc(r.name)}</b> is deleted for good.</p><label class="f"><span>Type the name to confirm</span><input type="text" name="confirm" class="mono" autocomplete="off"></label>`, 'Delete Database', async (b) => { await rpc('sqladmin.dropDb', { name: r.name, confirm: CP.formData(b).confirm }); return true; }, true).then((ok) => { if (ok) { CP.toast('Database deleted'); CP.route(); } });
    root.append(srv.tablePanel('Databases', { search: true, empty: 'There are no databases.', rows: d.databases, columns: [{ key: 'name', label: 'Database', cls: 'mono' }, { key: 'owner', label: 'Account', render: (r) => esc(r.owner || 'None') }, { key: 'tables', label: 'Tables' }, { key: 'size', label: 'Size', render: (r) => esc(CP.bytes(r.size)) },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (r) => CP.actions([{ label: 'Rename', onClick: () => rename('db', r) }, { label: 'Delete', cls: 'danger', onClick: () => drop(r) }]) }] }));
  };
  CP.views.mysql_users = async (root) => {
    const d = await rpc('sqladmin.list');
    root.append(srv.tablePanel('Database users', { search: true, empty: 'There are no database users.', rows: d.users, columns: [{ key: 'name', label: 'User', cls: 'mono' }, { key: 'owner', label: 'Account', render: (r) => esc(r.owner || 'None') }, { key: 'hosts', label: 'May connect from', render: (r) => esc(r.hosts.join(', ')) },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (r) => CP.actions([{ label: 'Change Password', onClick: () => CP.go('mysql_user_password', { user: r.name }) }, !r.main && { label: 'Rename', onClick: () => rename('user', r) }, !r.main && { label: 'Delete', cls: 'danger', onClick: async (e) => {
        const ev = { currentTarget: e.currentTarget };
        if (await CP.confirm('Delete database user', `Delete <b>${esc(r.name)}</b>? Websites that log in with it lose their database.`, { label: 'Delete', danger: true }) && await srv.act(ev, () => rpc('sqladmin.dropUser', { name: r.name }), 'User deleted')) CP.route();
      } }]) }] }));
  };

  CP.views.mysql_map = async (root) => {
    const d = await rpc('sqladmin.list');
    const loose = [...d.databases.filter((x) => !x.owner).map((x) => ({ ...x, kind: 'database' })), ...d.users.filter((x) => !x.owner).map((x) => ({ ...x, kind: 'user' }))];
    root.append(html('<p>A database belongs to an account when its name starts with the account\'s name. This tool gives databases and users that belong to nobody to an account by renaming them. Database users of other accounts lose their access.</p>'));
    const assign = (r) => ask(`Assign ${r.name}`, `<label class="f"><span>Account</span><select name="account">${options(d.accounts)}</select></label><label class="f"><span>Name after the prefix</span><input type="text" class="mono" name="newName" value="${esc(r.name.toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 40))}"></label>`, 'Assign',
      async (b) => { await rpc('sqladmin.assign', { kind: r.kind, name: r.name, ...CP.formData(b) }); return true; }).then((ok) => { if (ok) { CP.toast('Assigned'); CP.route(); } });
    root.append(srv.tablePanel('Without an account', { rows: loose, empty: 'Every database and user belongs to an account.', columns: [{ key: 'name', label: 'Name', cls: 'mono' }, { key: 'kind', label: 'Type' }, { key: 'x', label: '', sort: false, cls: 'actions', render: (r) => (d.accounts.length ? CP.actions([{ label: 'Assign to Account', onClick: () => assign(r) }]) : '') }] }));
    root.append(srv.tablePanel('Current map', { search: true, empty: 'No account has databases yet.', rows: d.accounts.map((a) => ({ a, dbs: d.databases.filter((x) => x.owner === a).map((x) => x.name).join(', '), users: d.users.filter((x) => x.owner === a).map((x) => x.name).join(', ') })), columns: [{ key: 'a', label: 'Account' }, { key: 'dbs', label: 'Databases' }, { key: 'users', label: 'Users' }] }));
  };

  CP.views.mysql_hosts = async (root) => {
    const d = await rpc('sqladmin.hosts');
    if (/^(127\.|localhost)/.test(d.listening || '')) root.append(html('<div class="alert info">MySQL only accepts connections from this server right now. To let other machines connect, change "Accept connections from" in <a href="#/mysql_config">Edit Database Configuration</a> and open port 3306 in the firewall.</div>'));
    const f = html('<form></form>');
    f.append(srv.panel('Add an access host', `<div class="grid2"><label class="f"><span>Host</span><input type="text" class="mono" name="host" placeholder="192.0.2.15 or 192.0.2.%"><span class="f-help">% stands for any characters.</span></label><label class="f"><span>Account</span><select name="account"><option value="">All accounts</option>${options(d.accounts)}</select></label>
      <label class="f"><span>Comment (optional)</span><input type="text" name="comment" maxlength="100"></label></div><div class="btn-row"><button class="btn primary" type="submit">Add Host</button></div>`));
    srv.submit(f, (x) => rpc('sqladmin.addHost', x), (r) => { CP.toast(`Added for ${r.added} account(s)`); CP.route(); });
    root.append(f, srv.tablePanel('Access hosts', { search: true, rows: d.hosts, empty: 'No other machine has access.', columns: [{ key: 'host', label: 'Host', cls: 'mono' }, { key: 'account', label: 'Account' }, { key: 'comment', label: 'Comment' }, { key: 'x', label: '', sort: false, cls: 'actions', render: (r) => CP.actions([{ label: 'Remove', cls: 'danger', onClick: (e) => srv.act(e, () => rpc('sqladmin.removeHost', { account: r.account, host: r.host }), 'Host removed').then((x) => x && CP.route()) }]) }] }));
  };

  CP.views.mysql_config = async (root) => {
    const c = await rpc('sqladmin.config');
    const names = { innodb_flush_log_at_trx_commit: { 1: 'After every change', 2: 'Once a second (operating system cache)', 0: 'Once a second (fastest)' }, bind_address: { '127.0.0.1': 'This server only', '*': 'Any machine' } };
    const fields = c.fields.map((f) => (names[f.id] ? { ...f, options: f.options.map((o) => ({ value: o, label: names[f.id][o] })) } : f));
    root.append(srv.settingsForm('Server settings', fields, (values) => rpc('sqladmin.setConfig', { values }), `<p>MySQL checks the settings and restarts; websites have no database for a few seconds. If it does not start, the old settings come back. This server has ${c.memoryMb} MB of memory.</p>`));
  };

  CP.views.mysql_repair = async (root, params) => {
    const d = await rpc('sqladmin.list');
    if (!d.databases.length) { root.append(html('<div class="alert info">There are no databases.</div>')); return; }
    const f = html('<form></form>'); const out = html('<div></div>');
    f.append(srv.panel('Check or repair a database', `<div class="grid2"><label class="f"><span>Database</span><select name="name">${options(d.databases.map((x) => x.name), params.db)}</select></label><label class="f"><span>Action</span><select name="action"><option value="check">Check for errors</option><option value="repair">Repair</option><option value="optimize">Optimize (reclaim space)</option><option value="analyze">Update index statistics</option></select></label></div><div class="btn-row"><button class="btn primary" type="submit">Run</button></div>`));
    srv.submit(f, (x) => rpc('sqladmin.repair', x), (r) => { out.innerHTML = ''; out.append(srv.tablePanel('Result', { rows: r.tables, empty: 'The database has no tables.', columns: [{ key: 'table', label: 'Table', cls: 'mono' }, { key: 'ok', label: 'Status', render: (t) => `<span class="badge ${t.ok ? 'ok' : 'err'}">${t.ok ? 'OK' : 'Error'}</span>` }, { key: 'message', label: 'Message' }] })); });
    root.append(f, out);
  };
}());
