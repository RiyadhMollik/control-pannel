'use strict';
(() => {
  const { esc, bytes, api, $, modal, toast, fail, busy } = CP;
  const genPw = () => { const a = new Uint8Array(15); crypto.getRandomValues(a); return btoa(String.fromCharCode(...a)).replace(/[+/=]/g, (c) => ({ '+': 'x', '/': 'y', '=': 'z' }[c])); };

  function settingsForm(st) {
    return `<form class="form" id="db-settings">
      <div class="cols">
        <label>Host <input name="host" value="${esc(st.host || '127.0.0.1')}"></label>
        <label>Port <input name="port" type="number" value="${esc(st.port || 3306)}"></label>
      </div>
      <div class="cols">
        <label>Admin user <small>needs CREATE / GRANT rights</small><input name="user" value="${esc(st.user || '')}" autocomplete="off"></label>
        <label>Password <input name="password" type="password" placeholder="${st.user ? '(unchanged)' : ''}" autocomplete="new-password"></label>
      </div>
      <label>Unix socket <small>optional, e.g. /var/run/mysqld/mysqld.sock</small><input name="socket"></label>
      <div class="row"><button class="btn primary">Save &amp; test connection</button></div>
    </form>`;
  }

  CP.views.databases = async (el) => {
    const st = await api('/api/db/status');
    if (!st.connected) {
      el.innerHTML = `<div class="notice bad"><b>Cannot connect to MySQL.</b><br><span class="mono">${esc(st.error)}</span></div>
        <div class="card"><h2>MySQL connection</h2>
        <p class="muted">Enter an admin account the panel can use. On Ubuntu, create one with:<br>
        <code>sudo mysql -e "CREATE USER 'cpanel'@'localhost' IDENTIFIED BY 'a-strong-password'; GRANT ALL ON *.* TO 'cpanel'@'localhost' WITH GRANT OPTION;"</code></p>
        ${settingsForm(st)}</div>`;
      bindSettings(el);
      return;
    }
    const o = await api('/api/db/overview');
    const userDbs = o.databases.filter((d) => !d.system);
    const userUsers = o.users.filter((u) => !u.system);
    const grantsFor = (u) => o.grants.filter((g) => g.grantee === `${u.user}@${u.host}`).map((g) => g.db);

    el.innerHTML = `
      <div class="notice info">Connected to <b>MySQL ${esc(st.version)}</b> at ${esc(st.host)}:${esc(st.port)} as <b>${esc(st.user || '(default)')}</b>. <a href="#" id="db-edit-conn">Change connection</a></div>
      <div class="grid">
        <div class="card"><h2>Create database</h2>
          <form class="form" id="db-new"><label>Database name <input name="name" pattern="[A-Za-z0-9_]{1,64}" required placeholder="myapp_db"></label><div><button class="btn primary">Create database</button></div></form>
        </div>
        <div class="card"><h2>Create user</h2>
          <form class="form" id="db-newuser">
            <label>Username <input name="user" pattern="[A-Za-z0-9_]{1,32}" required></label>
            <label>Password <div class="row"><input name="password" required minlength="8"><button type="button" class="btn" id="db-gen">Generate</button></div></label>
            <div><button class="btn primary">Create user</button></div>
          </form>
        </div>
        <div class="card"><h2>Add user to database</h2>
          <form class="form" id="db-grant">
            <label>User <select name="user">${userUsers.map((u) => `<option value="${esc(u.user)}|${esc(u.host)}">${esc(u.user)}@${esc(u.host)}</option>`).join('')}</select></label>
            <label>Database <select name="db">${userDbs.map((d) => `<option>${esc(d.name)}</option>`).join('')}</select></label>
            <div><button class="btn primary" ${userUsers.length && userDbs.length ? '' : 'disabled'}>Grant ALL privileges</button></div>
          </form>
        </div>
      </div>
      <div class="card"><h2>Databases <span class="badge">${userDbs.length}</span></h2><div class="table-wrap"><table>
        <thead><tr><th>Name</th><th class="num">Tables</th><th class="num">Size</th><th>Users with access</th><th></th></tr></thead>
        <tbody>${o.databases.map((d) => `<tr><td class="mono">${esc(d.name)} ${d.system ? '<span class="badge">system</span>' : ''}</td><td class="num">${d.tables}</td><td class="num">${bytes(d.size)}</td>
          <td>${o.grants.filter((g) => g.db === d.name).map((g) => `<span class="badge blue">${esc(g.grantee)}</span>`).join(' ')}</td>
          <td class="actions">${d.system ? '' : `<button class="btn sm danger" data-dropdb="${esc(d.name)}">Delete</button>`}</td></tr>`).join('')}</tbody></table></div></div>
      <div class="card"><h2>Users <span class="badge">${userUsers.length}</span></h2><div class="table-wrap"><table>
        <thead><tr><th>User</th><th>Host</th><th>Databases</th><th></th></tr></thead>
        <tbody>${o.users.map((u) => `<tr><td class="mono">${esc(u.user)} ${u.system ? '<span class="badge">system</span>' : ''}</td><td class="mono">${esc(u.host)}</td>
          <td>${grantsFor(u).map((db) => `<span class="badge blue">${esc(db)} <a href="#" data-revoke="${esc(db)}" data-u="${esc(u.user)}" data-h="${esc(u.host)}" title="Revoke">✕</a></span>`).join(' ')}</td>
          <td class="actions">${u.system ? '' : `<button class="btn sm" data-pw="${esc(u.user)}" data-h="${esc(u.host)}">Password</button> <button class="btn sm danger" data-dropuser="${esc(u.user)}" data-h="${esc(u.host)}">Delete</button>`}</td></tr>`).join('')}</tbody></table></div></div>`;

    const reload = () => CP.route();
    $('#db-gen').onclick = () => { $('#db-newuser [name=password]').value = genPw(); };
    $('#db-edit-conn').onclick = (e) => { e.preventDefault(); modal.open('MySQL connection', settingsForm(st)); bindSettings($('#modal-body'), () => { modal.close(); reload(); }); };
    $('#db-new').onsubmit = (e) => { e.preventDefault(); busy(e.submitter, async () => { await api('/api/db/create', { name: e.target.name.value }); toast('Database created'); reload(); }); };
    $('#db-newuser').onsubmit = (e) => {
      e.preventDefault(); const f = e.target;
      busy(e.submitter, async () => { await api('/api/db/user/create', { user: f.user.value, password: f.password.value }); toast(`User created. Password: ${f.password.value}`); reload(); });
    };
    $('#db-grant').onsubmit = (e) => {
      e.preventDefault(); const [user, host] = e.target.user.value.split('|');
      busy(e.submitter, async () => { await api('/api/db/grant', { user, host, db: e.target.db.value }); toast('Privileges granted'); reload(); });
    };
    el.addEventListener('click', async (e) => {
      const t = e.target.closest('[data-dropdb],[data-dropuser],[data-revoke],[data-pw]'); if (!t) return;
      e.preventDefault(); const d = t.dataset;
      try {
        if (d.dropdb && await CP.confirm('Delete database', `Permanently delete database <b>${esc(d.dropdb)}</b> and all its data?`, { ok: 'Delete' })) { await api('/api/db/drop', { name: d.dropdb }); toast('Database deleted'); reload(); }
        if (d.dropuser && await CP.confirm('Delete user', `Delete MySQL user <b>${esc(d.dropuser)}@${esc(d.h)}</b>?`, { ok: 'Delete' })) { await api('/api/db/user/drop', { user: d.dropuser, host: d.h }); toast('User deleted'); reload(); }
        if (d.revoke && await CP.confirm('Revoke', `Remove ${esc(d.u)}'s access to ${esc(d.revoke)}?`, { ok: 'Revoke' })) { await api('/api/db/revoke', { user: d.u, host: d.h, db: d.revoke }); reload(); }
        if (d.pw) { const p = await CP.prompt(`New password for ${d.pw}`, 'Password (8+ characters)', genPw()); if (p) { await api('/api/db/user/password', { user: d.pw, host: d.h, password: p }); toast('Password changed'); } }
      } catch (err) { fail(err); }
    });
  };

  function bindSettings(root, after) {
    $('#db-settings', root).onsubmit = (e) => {
      e.preventDefault(); const f = e.target;
      busy(e.submitter, async () => {
        const body = { host: f.host.value, port: f.port.value, user: f.user.value, socket: f.socket.value };
        if (f.password.value) body.password = f.password.value;
        const r = await api('/api/db/settings', body);
        if (r.connected) { toast('Connected to MySQL'); if (after) after(); else CP.route(); } else fail(new Error(r.error));
      });
    };
  }
})();
