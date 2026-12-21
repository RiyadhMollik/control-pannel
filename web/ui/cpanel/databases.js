'use strict';
// Hosting panel Databases: MySQL Databases, MySQL Database Wizard, Remote MySQL, phpMyAdmin.
(function () {
  const { $, $$, esc, html, rpc, icon } = CP;

  // The privilege checkboxes, as on cPanel's "Manage User Privileges" page.
  function privilegeForm(list, current = []) {
    const all = current.includes('ALL PRIVILEGES');
    const el = html(`<div><label class="check f"><input type="checkbox" class="all" ${all ? 'checked' : ''}> <b>ALL PRIVILEGES</b></label>
      <div class="priv-grid">${list.map((p) => `<label class="check"><input type="checkbox" value="${esc(p)}" ${all || current.includes(p) ? 'checked' : ''}> ${esc(p)}</label>`).join('')}</div></div>`);
    const boxes = $$('.priv-grid input', el); const allBox = $('.all', el);
    allBox.onchange = () => boxes.forEach((b) => { b.checked = allBox.checked; });
    boxes.forEach((b) => { b.onchange = () => { allBox.checked = boxes.every((x) => x.checked); }; });
    el.value = () => (allBox.checked ? ['ALL PRIVILEGES'] : boxes.filter((b) => b.checked).map((b) => b.value));
    return el;
  }
  // "<prefix>_" + suffix input.
  const prefixed = (name, label, prefix, help = '') => html(`<label class="f"><span>${esc(label)}</span>
    <div class="input-group"><span class="addon mono">${esc(prefix)}</span><input type="text" name="${name}" autocomplete="off" spellcheck="false"></div>
    ${help ? `<span class="f-help">${esc(help)}</span>` : ''}</label>`);

  // ---------------------------------------------------------------- MySQL Databases
  CP.views.mysql_databases = async (root, params) => {
    const d = await rpc('mysql.overview');
    if (params.user && params.db) return privilegesPage(root, d, params.user, params.db);

    // Create New Database
    const cdb = html('<form class="panel"><div class="ph">Create New Database</div><div class="pb"></div></form>');
    $('.pb', cdb).append(prefixed('name', 'New Database', d.prefix), html(`<div class="btn-row"><button class="btn primary">Create Database</button></div>
      <p class="small muted">${d.limit === null ? `${d.databases.length} database(s), no limit.` : `${d.databases.length} of ${d.limit} databases used.`}</p>`));
    cdb.onsubmit = async (e) => { e.preventDefault(); try { const r = await CP.busy($('button', cdb), () => rpc('mysql.createDb', CP.formData(cdb))); CP.toast(`Added the database ${r.name}`); CP.route(); } catch (er) { CP.showError(cdb, er); } };
    root.append(cdb);

    // Current Databases
    const cur = html('<div class="panel"><div class="ph">Current Databases</div><div class="pb"></div></div>');
    $('.pb', cur).append(CP.table({
      search: true,
      columns: [
        { key: 'name', label: 'Database' },
        { key: 'size', label: 'Size', render: (r) => CP.bytes(r.size) },
        { key: 'u', label: 'Privileged Users', sort: false, render: (r) => {
          const span = document.createElement('span');
          for (const u of r.users) {
            const a = html(`<span class="nowrap"><a href="#/mysql_databases?${new URLSearchParams({ user: u.user, db: r.name })}">${esc(u.user)}</a> <button class="btn sm" title="Revoke all privileges">${icon('x')}</button></span>`);
            $('button', a).onclick = async () => {
              if (!await CP.confirm('Revoke Privileges', `Revoke all of <b>${esc(u.user)}</b>'s privileges on <b>${esc(r.name)}</b>?`, { label: 'Revoke', danger: true })) return;
              try { await rpc('mysql.revoke', { user: u.user, db: r.name }); CP.route(); } catch (er) { CP.fail(er); }
            };
            span.append(a, html('<br>'));
          }
          return span;
        } },
        { key: 'a', label: 'Actions', sort: false, render: (r) => CP.actions([{ label: 'Delete', icon: 'trash', cls: 'danger', onClick: async () => {
          if (!await CP.confirm('Delete Database', `Permanently delete the database <b>${esc(r.name)}</b> and all of its tables? This cannot be undone.`, { label: 'Delete Database', danger: true })) return;
          try { await rpc('mysql.deleteDb', { name: r.name }); CP.toast('Database deleted'); CP.route(); } catch (er) { CP.fail(er); }
        } }]) },
      ],
      rows: d.databases, empty: 'No databases yet.',
    }));
    root.append(cur);

    // Add New User
    root.append(html('<h3 class="section-title">MySQL Users</h3>'));
    const cu = html('<form class="panel"><div class="ph">Add New User</div><div class="pb"></div></form>');
    $('.pb', cu).append(prefixed('name', 'Username', d.prefix, `Up to ${Math.min(16, 32 - d.prefix.length)} characters: lowercase letters, numbers and _.`), CP.passwordField('password', 'Password'),
      html('<div class="btn-row"><button class="btn primary">Create User</button></div>'));
    cu.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(cu);
      try { CP.checkConfirm(cu); const f = CP.formData(cu); const r = await CP.busy($('.btn.primary', cu), () => rpc('mysql.createUser', { name: f.name, password: f.password })); CP.toast(`Added the user ${r.name}`); CP.route(); } catch (er) { CP.showError(cu, er); }
    };
    root.append(cu);

    // Add User To Database
    const ad = html(`<form class="panel"><div class="ph">Add User To Database</div><div class="pb">
      <label class="f"><span>User</span><select name="user">${d.users.map((u) => `<option>${esc(u.name)}</option>`).join('')}</select></label>
      <label class="f"><span>Database</span><select name="db">${d.databases.map((x) => `<option>${esc(x.name)}</option>`).join('')}</select></label>
      <div class="btn-row"><button class="btn primary" ${d.users.length && d.databases.length ? '' : 'disabled'}>Add</button></div></div></form>`);
    ad.onsubmit = (e) => { e.preventDefault(); CP.go('mysql_databases', CP.formData(ad)); };
    root.append(ad);

    // Current Users
    const users = html('<div class="panel"><div class="ph">Current Users</div><div class="pb"></div></div>');
    $('.pb', users).append(CP.table({
      columns: [
        { key: 'name', label: 'Users' },
        { key: 'hosts', label: 'Hosts', render: (r) => esc(r.hosts.join(', ')) },
        { key: 'a', label: 'Actions', sort: false, render: (r) => CP.actions([
          { label: 'Change Password', icon: 'key-2fa', onClick: () => {
            const body = html('<div></div>'); body.append(CP.passwordField('password', 'New Password'));
            CP.modal({ title: `Change Password: ${r.name}`, body, buttons: [{ label: 'Cancel', value: false }, { label: 'Change Password', cls: 'primary', action: async (b) => { CP.checkConfirm(b); await rpc('mysql.setPassword', { name: r.name, password: CP.formData(b).password }); CP.toast('Password changed'); } }] });
          } },
          { label: 'Delete', icon: 'trash', cls: 'danger', onClick: async () => {
            if (!await CP.confirm('Delete User', `Permanently delete the MySQL user <b>${esc(r.name)}</b>?`, { label: 'Delete User', danger: true })) return;
            try { await rpc('mysql.deleteUser', { name: r.name }); CP.toast('User deleted'); CP.route(); } catch (er) { CP.fail(er); }
          } },
        ]) },
      ],
      rows: d.users, empty: 'No database users yet.',
    }));
    root.append(users);
    return undefined;
  };

  function privilegesPage(root, d, user, db) {
    const cur = (d.databases.find((x) => x.name === db) || { users: [] }).users.find((u) => u.user === user);
    const f = html(`<div class="panel"><div class="ph">Manage User Privileges</div><div class="pb">
      <dl class="kv"><dt>User</dt><dd class="mono">${esc(user)}</dd><dt>Database</dt><dd class="mono">${esc(db)}</dd></dl><br>
      <div class="privs"></div><div class="btn-row"><button class="btn primary">Make Changes</button> <a class="btn" href="#/mysql_databases">Go Back</a></div></div></div>`);
    const pf = privilegeForm(d.privilegeList, cur ? cur.privileges : []);
    $('.privs', f).append(pf);
    $('button.primary', f).onclick = async (e) => {
      try { await CP.busy(e.currentTarget, () => rpc('mysql.grant', { user, db, privileges: pf.value() })); CP.toast(`Privileges for ${user} on ${db} saved`); CP.go('mysql_databases'); } catch (er) { CP.fail(er); }
    };
    root.append(f);
  }

  // ---------------------------------------------------------------- MySQL Database Wizard
  CP.views.mysql_wizard = async (root) => {
    const d = await rpc('mysql.overview');
    const st = { step: 1, db: null, user: null };
    const steps = html(`<div class="wizard-steps"><div>Step 1: Create A Database</div><div>Step 2: Create Database Users</div><div>Step 3: Add User to the Database</div><div>Step 4: Complete the task</div></div>`);
    const body = html('<div class="panel"><div class="pb"></div></div>');
    root.append(steps, body);
    const pb = $('.pb', body);
    const draw = () => {
      [...steps.children].forEach((s, i) => { s.classList.toggle('on', i + 1 === st.step); s.classList.toggle('done', i + 1 < st.step); });
      pb.innerHTML = '';
      if (st.step === 1) {
        const f = html('<form></form>');
        f.append(prefixed('name', 'New Database', d.prefix), html('<div class="btn-row"><button class="btn primary">Next Step</button></div>'));
        f.onsubmit = async (e) => { e.preventDefault(); try { const r = await CP.busy($('button', f), () => rpc('mysql.createDb', CP.formData(f))); st.db = r.name; st.step = 2; draw(); } catch (er) { CP.showError(f, er); } };
        pb.append(f);
      } else if (st.step === 2) {
        const f = html(`<form><p>Added the database <b class="mono">${esc(st.db)}</b>.</p></form>`);
        f.append(prefixed('name', 'Username', d.prefix), CP.passwordField('password', 'Password'), html('<div class="btn-row"><button class="btn primary">Create User</button></div>'));
        f.onsubmit = async (e) => {
          e.preventDefault(); CP.clearErrors(f);
          try { CP.checkConfirm(f); const v = CP.formData(f); const r = await CP.busy($('.btn.primary', f), () => rpc('mysql.createUser', { name: v.name, password: v.password })); st.user = r.name; st.step = 3; draw(); } catch (er) { CP.showError(f, er); }
        };
        pb.append(f);
      } else if (st.step === 3) {
        const f = html(`<div><dl class="kv"><dt>User</dt><dd class="mono">${esc(st.user)}</dd><dt>Database</dt><dd class="mono">${esc(st.db)}</dd></dl><br><div class="privs"></div>
          <div class="btn-row"><button class="btn primary">Next Step</button></div></div>`);
        const pf = privilegeForm(d.privilegeList, ['ALL PRIVILEGES']); $('.privs', f).append(pf);
        $('button', f).onclick = async (e) => { try { await CP.busy(e.currentTarget, () => rpc('mysql.grant', { user: st.user, db: st.db, privileges: pf.value() })); st.step = 4; draw(); } catch (er) { CP.fail(er); } };
        pb.append(f);
      } else {
        pb.append(html(`<div><div class="alert ok">User <b>${esc(st.user)}</b> was added to the database <b>${esc(st.db)}</b>.</div>
          <p><a href="#/mysql_wizard" class="wiz-again">Add another database</a> · <a href="#/mysql_databases">Return to MySQL Databases</a> · <a href="#/home">Return Home</a></p>
          <p class="small muted">Connect from your scripts with host <span class="mono">localhost</span>, database <span class="mono">${esc(st.db)}</span> and user <span class="mono">${esc(st.user)}</span>.</p></div>`));
        $('.wiz-again', pb).onclick = (e) => { e.preventDefault(); CP.route(); };
      }
    };
    draw();
  };

  // ---------------------------------------------------------------- Remote MySQL
  CP.views.remote_mysql = async (root) => {
    const d = await rpc('mysql.remoteList');
    root.append(html(`<p class="lead">Let other computers connect to your databases. Add the address of each computer (wildcards: % — for example 192.168.0.%).</p>`));
    if (d.listening && /^(127\.0\.0\.1|localhost|::1)$/.test(d.listening)) root.append(html('<div class="alert warn">The MySQL server on this machine only accepts local connections, so remote hosts cannot connect yet. Ask your hosting provider to allow remote connections.</div>'));
    const f = html(`<form class="panel"><div class="ph">Add Access Host</div><div class="pb">
      <label class="f"><span>Host (% wildcard is allowed)</span><input type="text" name="host" spellcheck="false" placeholder="203.0.113.10"></label>
      <label class="f"><span>Comment</span><input type="text" name="comment" maxlength="100"></label>
      <div class="btn-row"><button class="btn primary">Add Host</button></div></div></form>`);
    f.onsubmit = async (e) => { e.preventDefault(); try { await CP.busy($('button', f), () => rpc('mysql.remoteAdd', CP.formData(f))); CP.toast('Host added'); CP.route(); } catch (er) { CP.showError(f, er); } };
    root.append(f);
    const p = html('<div class="panel"><div class="ph">Manage Access Hosts</div><div class="pb"></div></div>');
    $('.pb', p).append(CP.table({
      columns: [{ key: 'host', label: 'Access Hosts', render: (r) => `<span class="mono">${esc(r.host)}</span>` }, { key: 'comment', label: 'Comment' },
        { key: 'a', label: 'Actions', sort: false, render: (r) => CP.actions([{ label: 'Delete', icon: 'trash', cls: 'danger', onClick: async () => {
          if (!await CP.confirm('Remove Access Host', `Remove <b>${esc(r.host)}</b>? Connections from it will stop working.`, { label: 'Remove', danger: true })) return;
          try { await rpc('mysql.remoteRemove', { host: r.host }); CP.route(); } catch (er) { CP.fail(er); }
        } }]) }],
      rows: d.hosts, empty: 'No remote hosts. Only this server can connect to your databases.',
    }));
    root.append(p);
  };

  // ---------------------------------------------------------------- phpMyAdmin
  CP.views.phpmyadmin = async (root) => {
    root.append(html(`<div class="panel"><div class="pb">
      <p>phpMyAdmin opens in a new tab and signs you in automatically. It shows only your account's databases.</p>
      <div class="btn-row"><a class="btn primary" href="/3rdparty/phpMyAdmin/" target="_blank" rel="noopener">${icon('db-admin')} Open phpMyAdmin</a></div></div></div>`));
  };
}());
