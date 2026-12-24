'use strict';
// Admin panel: restore and transfer accounts, review past transfers, convert addon domains, choose
// which accounts are backed up, restore single files from a backup.
(function () {
  const { $, esc, html, rpc } = CP;
  const { panel, onSubmit, onClick, selectTable, accountCols, options, reload } = CP.kit;
  const STATUS = { waiting: ['', 'waiting'], running: ['info', 'running'], done: ['ok', 'done'], partial: ['warn', 'done with problems'], failed: ['err', 'failed'], interrupted: ['err', 'interrupted'] };
  const badge = (s) => { const [c, t] = STATUS[s] || ['', s]; return `<span class="badge ${c}">${esc(t)}</span>`; };

  // Shows the log of a job until it ends.
  async function follow(root, id, title) {
    const box = panel(title); box.body.innerHTML = '<p class="st"></p><div class="log" role="log"></div>'; root.append(box); box.scrollIntoView({ block: 'nearest' });
    for (;;) {
      if (!box.isConnected) return null;
      const j = await rpc('transfers.log', { id }); const log = $('.log', box);
      $('.st', box).innerHTML = badge(j.status); if (log.textContent !== j.log) { log.textContent = j.log; log.scrollTop = log.scrollHeight; }
      if (!['waiting', 'running'].includes(j.status)) return j;
      await new Promise((r) => { setTimeout(r, 1500); });
    }
  }
  const targetFields = (pkgs, resellers) => `<div class="grid2"><label class="f"><span>Package</span><select name="package"><option value="">From the archive, if it exists here</option>${options(pkgs.map((p) => p.name))}</select></label>
    <label class="f"><span>Owner</span><select name="owner"><option value="">From the archive, if it exists here</option>${options(['root', ...resellers.map((r) => r.username)])}</select></label></div>`;
  const chosen = (d) => ({ ...(d.package ? { package: d.package } : {}), ...(d.owner ? { owner: d.owner } : {}) });

  // ---------- Transfer or Restore an Account ----------
  CP.views.restore_account = async (root) => {
    const [files, pkgs, resellers] = await Promise.all([rpc('transfers.files'), rpc('packages.list'), rpc('resellers.list')]);
    root.append(html('<p class="lead">Restore an account from a backup made by this panel, or from a cPanel account archive (<code>cpmove-user.tar.gz</code> or a full backup). Files, databases, mailboxes, domains and DNS records are restored; anything unsafe in the archive is left out and listed in the log.</p>'));
    const up = panel('1. Choose an Archive'); const next = html('<div></div>'); root.append(up, next);
    up.body.append(html(`<div class="grid2"><form class="u"><label class="f"><span>Upload from this computer</span><input type="file" name="file" accept=".gz,.tgz,.tar"></label><div class="progress hidden"><i></i></div><button class="btn primary" type="submit">Upload</button></form>
      <form class="p"><label class="f"><span>File on the server</span><input type="text" name="path" class="mono" placeholder="/root/cpmove-user.tar.gz" spellcheck="false"><span class="f-help">The file and its folders must belong to root.</span></label><button class="btn" type="submit">Open</button></form></div>`));
    const open = async (source, label) => {
      const i = await rpc('transfers.inspect', { source }); next.innerHTML = ''; const box = panel('2. Review and Restore'); const out = html('<div></div>');
      const list = (l) => (l.length ? l.map(esc).join(', ') : 'none');
      const f = html(`<form><dl class="kv"><dt>Archive</dt><dd>${esc(label)} <span class="badge">${i.format === 'cpmove' ? 'cPanel archive' : 'made by this panel'}</span></dd><dt>Account</dt><dd><b>${esc(i.username)}</b> (${esc(i.domain)})</dd>
        <dt>Domains</dt><dd>${list(i.domains.map((x) => x.domain))}</dd><dt>Databases</dt><dd>${list(i.databases.map((x) => x.name))}</dd><dt>Mailboxes</dt><dd>${list(i.mailboxes)}</dd><dt>DNS zones</dt><dd>${list(i.zones)}</dd><dt>Files</dt><dd>${i.homeFiles} (${esc(CP.bytes(i.homeBytes))})</dd></dl>
        ${i.notes.length ? `<div class="alert info"><div>${i.notes.map(esc).join('<br>')}</div></div>` : ''}${i.domainTaken && !i.exists ? `<div class="alert err"><div>${esc(i.domain)} already belongs to another account here.</div></div>` : ''}
        ${i.exists ? `<div class="alert warn"><div><b>${esc(i.username)}</b> already exists here. Its files and databases will be replaced with the copies in the archive.</div></div><label class="check f"><input type="checkbox" name="overwrite"> Overwrite the existing account</label>` : targetFields(pkgs, resellers)}
        <div class="pw"></div><div class="btn-row"><button class="btn primary" type="submit">Restore</button></div></form>`);
      if (!i.exists) $('.pw', f).append(html('<p class="small muted">The old password is kept when the archive has it. To set a new one, enter it here.</p>'), CP.passwordField('password', 'New Password (optional)'));
      onSubmit(f, async (d) => {
        if (!i.exists) CP.checkConfirm(f);
        if (i.exists && !(await CP.confirm('Overwrite account', `Replace the files and databases of <b>${esc(i.username)}</b>? This cannot be undone.`, { label: 'Overwrite', danger: true }))) return;
        const { job } = await rpc('transfers.restore', { source, username: i.username, overwrite: !!d.overwrite, ...(d.password ? { password: d.password } : {}), ...chosen(d) });
        out.innerHTML = ''; await follow(out, job, `Restoring ${i.username}`);
      });
      box.body.append(f); next.append(box, out);
    };
    const uf = $('.u', up);
    onSubmit(uf, async () => {
      const file = $('input', uf).files[0]; if (!file) throw new Error('Choose a file first');
      const bar = $('.progress', uf); bar.classList.remove('hidden');
      try { const r = await CP.upload('transfers.upload', { name: file.name }, file, (p) => CP.setWidth(bar.firstElementChild, p * 100)); await open({ upload: r.upload }, file.name); } finally { bar.classList.add('hidden'); }
    });
    onSubmit($('.p', up), (d) => open({ path: d.path.trim() }, d.path.trim()));
    if (files.length) {
      const old = panel('Archives Already Here', { flush: true });
      old.body.append(CP.table({ rows: files, columns: [{ key: 'name', label: 'File' }, { key: 'size', label: 'Size', render: (x) => CP.bytes(x.size) }, { key: 'time', label: 'Added', render: (x) => esc(CP.date(x.time)) },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (x) => CP.actions([{ label: 'Open', onClick: async (e) => { try { await CP.busy(e.currentTarget, () => open({ upload: x.name }, x.name)); } catch (er) { CP.fail(er); } } },
          { label: 'Delete', cls: 'danger', onClick: async () => { if (await CP.confirm('Delete archive', `Delete <b>${esc(x.name)}</b>?`, { label: 'Delete', danger: true })) { try { await rpc('transfers.deleteFile', { name: x.name }); reload(); } catch (er) { CP.fail(er); } } } }]) }] }));
      up.after(old);
    }
  };

  // ---------- Transfer Tool ----------
  CP.views.transfer_tool = async (root) => {
    const [pkgs, resellers] = await Promise.all([rpc('packages.list'), rpc('resellers.list')]);
    root.append(html('<p class="lead">Copy accounts from another server over SSH. The other server must run this panel or cPanel, and you need root access or a user with passwordless sudo. The login is used for this transfer only and is never saved.</p>'));
    const box = panel('Other Server'); const next = html('<div></div>');
    const f = html(`<form autocomplete="off"><div class="grid2"><label class="f"><span>Host name or IP address</span><input type="text" name="host" required spellcheck="false" autocapitalize="none"></label><label class="f"><span>SSH port</span><input type="number" name="port" min="1" max="65535" value="22"></label>
      <label class="f"><span>User</span><input type="text" name="user" value="root" spellcheck="false" autocapitalize="none"></label><label class="f"><span>Password</span><input type="password" name="password" autocomplete="off"></label></div>
      <label class="f"><span>Or a private key without a passphrase</span><textarea name="privatekey" rows="4" spellcheck="false" autocomplete="off"></textarea></label><div class="btn-row"><button class="btn primary" type="submit">Connect</button></div></form>`);
    box.body.append(f); root.append(box, next);
    onSubmit(f, async (d) => {
      const at = { host: d.host.trim(), port: Number(d.port) || 22 }; const keys = await rpc('transfers.hostKeys', at);
      if (!(await CP.confirm('Check the host key', `${esc(at.host)} identifies itself with these fingerprints. Compare them with the ones shown on that server (<code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code>). Continue only if they match.<br><br>${keys.map((k) => `<code>${esc(k.type)} ${esc(k.fingerprint)}</code>`).join('<br>')}`, { label: 'They Match, Connect' }))) return;
      const conn = { ...at, user: d.user.trim(), fingerprints: keys.map((k) => k.fingerprint), ...(d.privatekey.trim() ? { privatekey: d.privatekey } : { password: d.password }) };
      const r = await rpc('transfers.remote', conn); next.innerHTML = ''; const list = panel(`Accounts on ${at.host} (${r.kind === 'cpanel' ? 'cPanel' : 'this panel'})`, { flush: true }); const out = html('<div></div>');
      const t = selectTable({ rows: r.accounts, empty: 'No accounts there.', columns: [{ key: 'domain', label: 'Domain' }, { key: 'username', label: 'Username' }, { key: 'disk', label: 'Disk', render: (a) => (a.disk === null ? '—' : CP.bytes(a.disk)) },
        { key: 'exists', label: 'Here', render: (a) => (a.exists ? '<span class="badge warn">username exists</span>' : a.domainTaken ? '<span class="badge err">domain exists</span>' : '<span class="muted">new</span>') }] });
      const g = html(`<form class="panel"><div class="pb">${targetFields(pkgs, resellers)}<label class="check f"><input type="checkbox" name="copyOnly"> Only copy the archives here; restore them later</label><br><label class="check f"><input type="checkbox" name="overwrite"> Overwrite accounts that already exist here</label><div class="btn-row"><button class="btn primary" type="submit">Transfer Selected</button></div></div></form>`);
      onSubmit(g, async (v) => {
        const accounts = t.need(); if (v.overwrite && !v.copyOnly && !(await CP.confirm('Overwrite accounts', 'Files and databases of accounts that already exist here are replaced. This cannot be undone.', { label: 'Transfer and Overwrite', danger: true }))) return;
        const { jobs } = await rpc('transfers.pull', { ...conn, accounts, copyOnly: v.copyOnly, overwrite: v.overwrite, ...chosen(v) }); out.innerHTML = '';
        for (const [i, id] of jobs.entries()) await follow(out, id, `Transferring ${accounts[i]}`);
      });
      list.body.append(t); next.append(list, g, out);
    });
  };

  // ---------- Review Transfers and Restores ----------
  const KIND = { restore: 'Restore', transfer: 'Transfer', copy: 'Copy', convert: 'Addon conversion' };
  CP.views.transfer_review = async (root) => {
    const rows = await rpc('transfers.list'); const box = panel('', { flush: true }); const out = html('<div></div>');
    const clear = onClick(html('<button type="button" class="btn sm">Clear Finished</button>'), async () => { if (!(await CP.confirm('Clear the list', 'Remove all finished transfers and their logs from this list?', { label: 'Clear' }))) return; await rpc('transfers.clear'); reload(); });
    const t = CP.table({ rows, search: true, searchKeys: ['username', 'domain', 'source'], tools: clear, empty: 'No transfers or restores yet.', columns: [{ key: 'created', label: 'Started', render: (j) => esc(CP.date(j.started || j.created)) }, { key: 'kind', label: 'Type', render: (j) => esc(KIND[j.kind] || j.kind) },
      { key: 'username', label: 'Account' }, { key: 'domain', label: 'Domain' }, { key: 'source', label: 'Source' }, { key: 'status', label: 'Status', render: (j) => badge(j.status) }, { key: 'time', label: 'Time', sort: false, render: (j) => (j.finished && j.started ? CP.duration((j.finished - j.started) / 1000) : '—') }, { key: 'actor', label: 'By' },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (j) => CP.actions([{ label: 'View Log', onClick: () => { out.innerHTML = ''; follow(out, j.id, `${KIND[j.kind] || j.kind}: ${j.username || j.source}`).catch(CP.fail); } }]) }] });
    box.body.append(t); root.append(box, out);
    CP.every(4000, async () => { if (rows.some((j) => ['waiting', 'running'].includes(j.status))) { const n = await rpc('transfers.list').catch(() => null); if (n) { rows.splice(0, rows.length, ...n); t.update(rows); } } });
  };

  // ---------- Convert Addon Domain to Account ----------
  CP.views.convert_addon = async (root) => {
    const [rows, pkgs] = await Promise.all([rpc('transfers.addons'), rpc('packages.list')]); const box = panel('', { flush: true }); const next = html('<div></div>');
    const start = (a) => {
      next.innerHTML = ''; const p = panel(`Convert ${a.domain}`); const out = html('<div></div>');
      const f = html(`<form autocomplete="off"><p>The website files, subdomains, mailboxes, forwarders, mailing lists, redirects, DNS records and certificate of ${esc(a.domain)} move from ${esc(a.account)} to a new account. The original files stay with ${esc(a.account)} until you delete them. The site may be unavailable for a moment.</p>
        <div class="grid2"><label class="f"><span>New username</span><input type="text" name="username" maxlength="16" spellcheck="false" autocapitalize="none" value="${esc(a.domain.replace(/[^a-z0-9]/g, '').replace(/^[0-9]+/, '').slice(0, 8))}"></label><label class="f"><span>Contact email</span><input type="email" name="email"></label></div><div class="pw"></div>
        <label class="f"><span>Package</span><select name="package">${options(pkgs.map((x) => x.name))}</select></label>
        ${a.databases.length ? `<div class="f"><span class="f-label">Databases to copy</span><div class="priv-grid">${a.databases.map((n) => `<label class="check"><input type="checkbox" data-db="${esc(n)}"> ${esc(n)}</label>`).join('')}</div><span class="f-help">Copies get the new account's prefix. Update the website's settings with the new database name, user and password.</span></div>` : ''}
        <div class="btn-row"><button class="btn primary" type="submit">Convert</button></div></form>`);
      $('.pw', f).append(CP.passwordField());
      onSubmit(f, async (d) => {
        CP.checkConfirm(f); if (!(await CP.confirm('Convert addon domain', `Move <b>${esc(a.domain)}</b> out of ${esc(a.account)} into the new account <b>${esc(d.username)}</b>?`, { label: 'Convert' }))) return;
        const { job } = await rpc('transfers.convert', { domain: a.domain, username: d.username, password: d.password, email: d.email, package: d.package, databases: CP.$$('[data-db]', f).filter((x) => x.checked).map((x) => x.dataset.db) });
        out.innerHTML = ''; const j = await follow(out, job, `Converting ${a.domain}`); if (j && j.status !== 'failed') { p.remove(); t.update(await rpc('transfers.addons')); }
      });
      p.body.append(f); next.append(p, out); p.scrollIntoView({ block: 'nearest' });
    };
    const t = CP.table({ rows, search: true, searchKeys: ['domain', 'account'], empty: 'No addon domains on this server.', columns: [{ key: 'domain', label: 'Addon Domain' }, { key: 'account', label: 'Account' }, { key: 'docroot', label: 'Folder', render: (a) => `<code>${esc(a.docroot)}</code>` }, { key: 'subdomains', label: 'Subdomains', render: (a) => a.subdomains.length }, { key: 'mailboxes', label: 'Mailboxes' },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (a) => CP.actions([{ label: 'Convert…', onClick: () => start(a) }]) }] });
    box.body.append(t); root.append(box, next);
  };

  // ---------- Backup User Selection ----------
  CP.views.backup_users = async (root) => {
    const d = await rpc('backups.users'); const box = panel('', { flush: true });
    if (!d.enabled) root.append(html('<div class="alert info"><div>Scheduled backups are off. Turn them on in <a href="#/backup_config">Backup Configuration</a>.</div></div>'));
    const t = selectTable({ rows: d.accounts, checked: d.accounts.filter((a) => a.backup).map((a) => a.username), empty: 'No accounts yet.', searchKeys: ['domain', 'username', 'owner'],
      tools: onClick(html('<button type="button" class="btn sm primary">Save</button>'), async () => { const on = new Set(t.picked()); await rpc('backups.setUsers', { skip: d.accounts.map((a) => a.username).filter((u) => !on.has(u)) }); CP.toast('Saved'); }),
      columns: [...accountCols, { key: 'diskUsed', label: 'Disk', render: (a) => CP.bytes(a.diskUsed) }, { key: 'last', label: 'Last Backup', render: (a) => esc(a.last || 'none') }] });
    box.body.append(t); root.append(html('<p class="small muted">Selected accounts are included in server backups. New accounts are included automatically.</p>'), box);
  };

  // ---------- File and Directory Restoration ----------
  CP.views.backup_files = async (root) => {
    const list = await rpc('backups.list');
    if (!list.length) { root.append(html('<div class="alert info"><div>There are no server backups yet. Set them up in <a href="#/backup_config">Backup Configuration</a>.</div></div>')); return; }
    const names = [...new Set(list.flatMap((b) => b.accounts.filter((a) => a.exists).map((a) => a.account)))].sort(); const box = panel('Backup'); const body = html('<div></div>');
    if (!names.length) { root.append(html('<div class="alert info"><div>No existing account has a backup.</div></div>')); return; }
    box.body.append(html(`<div class="grid2"><label class="f"><span>Account</span><select class="a">${options(names)}</select></label><label class="f"><span>Backup date</span><select class="d"></select></label></div>`)); root.append(box, body);
    const show = async () => {
      body.innerHTML = ''; const account = $('.a', box).value; const date = $('.d', box).value; const first = await rpc('backups.contents', { date, account });
      const files = panel('Files and Folders'); files.body.append(CP.backupBrowser({ first, list: (path) => rpc('backups.contents', { date, account, path }), restore: (paths) => rpc('backups.restoreFiles', { date, account, paths }) }));
      const one = (title, rows, label, op, key) => { const p = panel(title, { flush: true }); p.body.append(CP.table({ rows: rows.map((name) => ({ name })), empty: 'None in this backup.', columns: [{ key: 'name', label }, { key: 'x', label: '', sort: false, cls: 'actions', render: (r) => CP.actions([{ label: 'Restore', onClick: async (e) => {
        const btn = e.currentTarget; if (!(await CP.confirm(`Restore ${label.toLowerCase()}`, key === 'db' ? `Replace the tables of <b>${esc(r.name)}</b> with the copy from ${esc(date)}?` : `Put the messages from ${esc(date)} back into <b>${esc(r.name)}</b>? Newer messages stay.`, { label: 'Restore', danger: key === 'db' }))) return;
        try { await CP.busy(btn, () => rpc(op, { date, account, [key]: r.name })); CP.toast(`${r.name} restored`); } catch (x) { CP.fail(x); } } }]) }] })); return p; };
      body.append(files, one('Databases', first.databases.map((x) => x.name), 'Database', 'backups.restoreDatabase', 'db'), one('Mailboxes', first.mailboxes, 'Mailbox', 'backups.restoreMailbox', 'address'));
    };
    const safe = () => show().catch((e) => body.append(html(`<div class="alert err">${esc(e.message)}</div>`)));
    const dates = () => { $('.d', box).innerHTML = options(list.filter((b) => b.accounts.some((a) => a.account === $('.a', box).value)).map((b) => b.date)); return safe(); };
    $('.a', box).onchange = dates; $('.d', box).onchange = safe; await dates();
  };
}());
