'use strict';
// Admin panel: SQL Services (MySQL Overview, phpMyAdmin, Show MySQL Processes) and Backup (Configuration, Restoration).
(function () {
  const { $, esc, html, rpc, icon } = CP;

  // ---------------------------------------------------------------- SQL Services
  CP.views.mysql_overview = async (root) => {
    const d = await rpc('mysql.serverOverview');
    const total = d.databases.reduce((s, x) => s + x.size, 0);
    root.append(html(`<div class="stat-cards">
      <div class="stat-card"><div class="l">MySQL version</div><div class="v">${esc(d.version)}</div></div>
      <div class="stat-card"><div class="l">Databases</div><div class="v">${d.databases.length}</div></div>
      <div class="stat-card"><div class="l">Total size</div><div class="v">${CP.bytes(total)}</div></div>
      <div class="stat-card"><div class="l">MySQL users</div><div class="v">${d.users}</div></div></div>`));
    root.append(CP.table({
      search: true,
      columns: [
        { key: 'name', label: 'Database', render: (r) => `<span class="mono">${esc(r.name)}</span>` },
        { key: 'owner', label: 'Owner', render: (r) => (r.owner ? `<a href="#/list_accounts">${esc(r.owner)}</a>` : '<span class="muted">none (server)</span>') },
        { key: 'tables', label: 'Tables' },
        { key: 'size', label: 'Size', render: (r) => CP.bytes(r.size) },
      ],
      rows: d.databases,
    }));
  };

  CP.views.mysql_processes = async (root) => {
    root.append(html('<p class="lead">Queries running on the MySQL server now. Refreshes every 5 seconds.</p>'));
    const t = CP.table({
      search: true,
      columns: [
        { key: 'id', label: 'ID' }, { key: 'user', label: 'User' }, { key: 'host', label: 'Host' }, { key: 'db', label: 'Database' },
        { key: 'command', label: 'Command' }, { key: 'time', label: 'Time (s)' }, { key: 'state', label: 'State' },
        { key: 'info', label: 'Query', render: (r) => `<span class="mono small">${esc(r.info || '')}</span>` },
        { key: 'a', label: '', sort: false, render: (r) => (r.command === 'Daemon' ? '' : CP.actions([{ label: 'Kill', cls: 'danger', onClick: async () => {
          if (!await CP.confirm('Kill Query', `End MySQL connection ${r.id} (${esc(r.user)})?`, { label: 'Kill', danger: true })) return;
          try { await rpc('mysql.kill', { id: r.id }); load(); } catch (e) { CP.fail(e); }
        } }])) },
      ],
      rows: [],
    });
    root.append(t);
    const load = async () => { try { t.update(await rpc('mysql.processes')); } catch (e) { CP.fail(e); } };
    await load();
    CP.every(5000, load);
  };

  CP.views.phpmyadmin_root = async (root) => {
    root.append(html(`<div class="panel"><div class="pb">
      <p>phpMyAdmin opens in a new tab, signed in with full access to every database on the server. The sign-in lasts two hours.</p>
      <div class="btn-row"><a class="btn primary" href="/3rdparty/phpMyAdmin/" target="_blank" rel="noopener">${icon('sql')} Open phpMyAdmin</a></div></div></div>`));
  };

  // ---------------------------------------------------------------- Backup Configuration
  CP.views.backup_config = async (root) => {
    const d = await rpc('backups.config');
    const c = d.config;
    const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const f = html(`<form class="panel"><div class="ph">Global Settings</div><div class="pb">
      <label class="check f"><input type="checkbox" name="enabled" ${c.enabled ? 'checked' : ''}> <b>Enable Backups</b></label>
      <div class="grid3">
        <label class="f"><span>Backup schedule</span><select name="schedule">${['daily', 'weekly', 'monthly'].map((x) => `<option value="${x}" ${c.schedule === x ? 'selected' : ''}>${x[0].toUpperCase() + x.slice(1)}</option>`).join('')}</select></label>
        <label class="f wk"><span>Day of the week</span><select name="weekday">${days.map((x, i) => `<option value="${i}" ${c.weekday === i ? 'selected' : ''}>${x}</option>`).join('')}</select></label>
        <label class="f mo"><span>Day of the month</span><input type="number" name="monthday" min="1" max="28" value="${c.monthday}"></label>
        <label class="f"><span>Start at (server time)</span><select name="hour">${[...Array(24).keys()].map((h) => `<option value="${h}" ${c.hour === h ? 'selected' : ''}>${String(h).padStart(2, '0')}:00</option>`).join('')}</select></label>
        <label class="f"><span>Retention (backups to keep)</span><input type="number" name="retention" min="1" max="365" value="${c.retention}"></label>
      </div>
      <label class="f"><span>Default backup directory</span><input type="text" name="destination" class="mono" value="${esc(c.destination)}"><span class="f-help">A dedicated local folder. Each run creates &lt;date&gt;/accounts/&lt;user&gt;.tar.gz there.</span></label>
      <label class="check f"><input type="checkbox" name="databases" ${c.databases ? 'checked' : ''}> Back up each account's MySQL databases</label>
      <div class="btn-row"><button class="btn primary">Save Configuration</button> <button type="button" class="btn now">${icon('backup')} Back Up Now</button></div></div></form>`);
    const sched = $('[name=schedule]', f);
    const vis = () => { $('.wk', f).classList.toggle('hidden', sched.value !== 'weekly'); $('.mo', f).classList.toggle('hidden', sched.value !== 'monthly'); };
    sched.onchange = vis; vis();
    f.onsubmit = async (e) => {
      e.preventDefault();
      const v = CP.formData(f);
      try {
        await CP.busy($('.btn.primary', f), () => rpc('backups.setConfig', { ...v, weekday: Number(v.weekday), monthday: Number(v.monthday), hour: Number(v.hour), retention: Number(v.retention) }));
        CP.toast('Backup configuration saved');
      } catch (er) { CP.showError(f, er); }
    };
    $('.now', f).onclick = async (e) => {
      try { await CP.busy(e.currentTarget, () => rpc('backups.runNow')); CP.toast('Backup started'); setTimeout(() => CP.route(), 1500); } catch (er) { CP.fail(er); }
    };
    root.append(f);
    const runs = html('<div class="panel"><div class="ph">Recent Backup Runs</div><div class="pb"></div></div>');
    $('.pb', runs).append(CP.table({
      columns: [
        { key: 'started', label: 'Started', render: (r) => esc(CP.date(r.started)) },
        { key: 'finished', label: 'Finished', render: (r) => (r.finished ? esc(CP.date(r.finished)) : '<span class="spinner"></span> running') },
        { key: 'ok', label: 'Result', render: (r) => (r.finished ? (r.ok ? '<span class="badge ok">success</span>' : '<span class="badge err">errors</span>') : '') },
        { key: 'accounts', label: 'Accounts' },
        { key: 'a', label: '', sort: false, render: (r) => CP.actions([{ label: 'View Log', onClick: async () => {
          const run = await rpc('backups.run', { id: r.id });
          const body = html('<pre class="log"></pre>'); body.textContent = run.log;
          CP.modal({ title: `Backup log ${CP.date(run.started)}`, body, wide: true, buttons: [{ label: 'Close', value: true }] });
        } }]) },
      ],
      rows: d.runs, empty: 'No backups have run yet.',
    }));
    root.append(runs);
    const off = html('<div></div>'); f.after(off);
    await offsitePanel(off).catch(CP.fail);
    // Refresh while a backup runs, but never under a form someone is filling in.
    if (d.running) CP.every(5000, () => { if (!$('.offsite-form', off)) CP.route(); });
  };

  // ---------- Additional Destinations ----------
  const TYPES = { s3: 'Amazon S3 or compatible', sftp: 'SFTP (SSH)', ftp: 'FTP over TLS' };
  async function offsitePanel(box) {
    const { installed, destinations } = await rpc('offsite.list');
    box.innerHTML = '';
    const p = html(`<div class="panel"><div class="ph">Additional Destinations</div><div class="pb">
      <p>After every backup, copies go to each enabled destination. Keep at least one outside this server: if its disk fails, local backups are lost too.</p>
      ${installed ? '' : '<div class="alert warn">The package <code>rclone</code> is missing. Run the installer again to add it.</div>'}
      <div class="tbl"></div><div class="btn-row"><button type="button" class="btn primary add">Add Destination</button></div><div class="work"></div></div></div>`);
    const work = $('.work', p); const again = () => offsitePanel(box);
    const act = (fn) => async (e) => { try { await CP.busy(e.currentTarget, fn); } catch (er) { CP.fail(er); } };
    $('.tbl', p).append(CP.table({
      columns: [
        { key: 'name', label: 'Name' }, { key: 'type', label: 'Type', render: (r) => esc(TYPES[r.type]) },
        { key: 'host', label: 'Location', render: (r) => `<span class="mono">${esc(r.type === 's3' ? `${r.bucket}/${r.path}` : `${r.host}:${r.path}`)}</span>` },
        { key: 'encrypted', label: 'Encrypted', render: (r) => (r.encrypted ? '<span class="badge ok">yes</span>' : '<span class="badge warn">no</span>') },
        { key: 'last', label: 'Last copy', render: (r) => (!r.enabled ? '<span class="badge">off</span>' : r.last ? `<span class="badge ${r.last.ok ? 'ok' : 'err'}">${r.last.ok ? 'success' : 'failed'}</span> ${esc(CP.date(r.last.time))}${r.last.error ? `<br><span class="small">${esc(r.last.error)}</span>` : ''}` : '<span class="muted">none yet</span>') },
        { key: 'a', label: '', sort: false, render: (r) => CP.actions([
          { label: 'Browse', onClick: act(async () => browse(work, r)) },
          { label: 'Test', onClick: act(async () => { await rpc('offsite.test', { id: r.id }); CP.toast(`${r.name} works`); }) },
          { label: 'Edit', onClick: () => editDest(work, r, again) },
          { label: 'Remove', cls: 'danger', onClick: async () => {
            if (!await CP.confirm('Remove Destination', `Stop copying backups to <b>${esc(r.name)}</b>? The copies already there are kept.${r.encrypted ? ' You need its encryption password to read them later.' : ''}`, { label: 'Remove', danger: true })) return;
            try { await rpc('offsite.delete', { id: r.id }); again(); } catch (er) { CP.fail(er); }
          } }]) },
      ],
      rows: destinations, empty: 'Backups are kept on this server only.',
    }));
    $('.add', p).onclick = () => editDest(work, null, again);
    box.append(p);
  }
  async function browse(work, d) {
    const files = await rpc('offsite.files', { id: d.id });
    work.innerHTML = '';
    work.append(html(`<h3>Backups in ${esc(d.name)}</h3><p>Fetch copies a backup to the local backup folder. Then restore it in Backup Restoration.</p>`), CP.table({
      search: true, rows: files, empty: 'No backups there yet.',
      columns: [{ key: 'date', label: 'Date' }, { key: 'account', label: 'Account' }, { key: 'size', label: 'Size', render: (r) => CP.bytes(r.size) },
        { key: 'a', label: '', sort: false, render: (r) => CP.actions([{ label: 'Fetch', onClick: async (e) => { try { await CP.busy(e.currentTarget, () => rpc('offsite.fetch', { id: d.id, date: r.date, account: r.account })); CP.toast(`${r.account} is ready in Backup Restoration`); } catch (er) { CP.fail(er); } } }]) }],
    }));
  }
  function editDest(work, d, done) {
    const o = d || { type: 's3', enabled: true, retention: 7, port: 22, path: 'dpanel-backups', encrypted: true, fingerprints: [] };
    const keep = d ? ' placeholder="Leave empty to keep the saved one"' : '';
    const inp = (name, label, value, attrs = '', cls = '') => `<label class="f ${cls}"><span>${label}</span><input type="text" name="${name}" value="${esc(value === undefined || value === null ? '' : value)}" spellcheck="false" autocapitalize="none" ${attrs}></label>`;
    const f = html(`<form class="offsite-form" autocomplete="off"><h3>${d ? `Edit ${esc(d.name)}` : 'New Destination'}</h3><div class="grid2">
      ${inp('name', 'Name', o.name, 'required maxlength="60"')}
      <label class="f"><span>Type</span><select name="type">${Object.entries(TYPES).map(([k, l]) => `<option value="${k}" ${o.type === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      ${inp('bucket', 'Bucket', o.bucket, '', 't-s3')}${inp('region', 'Region', o.region, 'placeholder="us-east-1"', 't-s3')}
      ${inp('endpoint', 'Endpoint (empty for Amazon)', o.endpoint, 'placeholder="https://s3.example.com"', 't-s3')}
      ${inp('host', 'Server', o.host, '', 't-net')}
      <label class="f t-net"><span>Port</span><input type="number" name="port" min="1" max="65535" value="${esc(o.port)}"></label>
      <label class="f"><span class="u-label">User</span><input type="text" name="user" value="${esc(o.user || '')}" required spellcheck="false" autocapitalize="none"></label>
      <label class="f"><span class="p-label">Password</span><input type="password" name="password" autocomplete="new-password"${keep}></label>
      ${inp('path', 'Folder', o.path, 'required')}
      <label class="f"><span>Retention (backups to keep)</span><input type="number" name="retention" min="1" max="365" value="${esc(o.retention)}"></label></div>
      <label class="f t-sftp"><span>Or a private key without a passphrase</span><textarea name="privatekey" rows="4" spellcheck="false"></textarea></label>
      <label class="check f"><input type="checkbox" name="encrypt" ${o.encrypted ? 'checked' : ''}> Encrypt backups before they leave this server (recommended)</label>
      <label class="f enc"><span>Encryption password</span><input type="password" name="encryptSecret" autocomplete="new-password"${d && d.encrypted ? keep : ''}><span class="f-help">Write it down somewhere else. Without it, nobody can read these backups. Backups made with an older password stay readable only with that one.</span></label>
      <label class="check f"><input type="checkbox" name="enabled" ${o.enabled ? 'checked' : ''}> Copy new backups here</label>
      <div class="btn-row"><button class="btn primary">Test and Save</button> <button type="button" class="btn cancel">Cancel</button></div></form>`);
    const type = $('[name=type]', f); const port = $('[name=port]', f);
    const vis = () => {
      const t = type.value; f.querySelectorAll('.t-s3').forEach((x) => x.classList.toggle('hidden', t !== 's3')); f.querySelectorAll('.t-net').forEach((x) => x.classList.toggle('hidden', t === 's3'));
      $('.t-sftp', f).classList.toggle('hidden', t !== 'sftp'); $('.enc', f).classList.toggle('hidden', !$('[name=encrypt]', f).checked);
      $('.u-label', f).textContent = t === 's3' ? 'Access key ID' : 'User'; $('.p-label', f).textContent = t === 's3' ? 'Secret access key' : 'Password';
    };
    type.onchange = () => { port.value = type.value === 'ftp' ? 21 : 22; vis(); }; $('[name=encrypt]', f).onchange = vis; vis();
    $('.cancel', f).onclick = () => { work.innerHTML = ''; };
    f.onsubmit = async (e) => {
      e.preventDefault(); const v = CP.formData(f);
      const args = { ...(d ? { id: d.id } : {}), name: v.name, type: v.type, enabled: v.enabled, retention: Number(v.retention), port: Number(v.port) || 22, user: v.user.trim(), path: v.path.trim(), password: v.password, encrypt: v.encrypt, encryptSecret: v.encryptSecret };
      if (v.type === 's3') Object.assign(args, { bucket: v.bucket.trim(), region: v.region.trim(), endpoint: v.endpoint.trim() }); else args.host = v.host.trim();
      try {
        await CP.busy($('.btn.primary', f), async () => {
          if (v.type === 'sftp') {
            args.privatekey = v.privatekey; const keys = await rpc('transfers.hostKeys', { host: args.host, port: args.port }); const known = keys.map((k) => k.fingerprint);
            const same = d && d.host === args.host && d.port === args.port && known.every((k) => d.fingerprints.includes(k));
            if (!same && !await CP.confirm('Check the host key', `${esc(args.host)} identifies itself with these fingerprints. Continue only if they match the ones shown on that server.<br><br>${keys.map((k) => `<code>${esc(k.type)} ${esc(k.fingerprint)}</code>`).join('<br>')}`, { label: 'They Match' })) return;
            args.fingerprints = known;
          }
          await rpc('offsite.save', args); CP.toast('The destination works and was saved'); done();
        });
      } catch (er) { CP.showError(f, er); }
    };
    work.innerHTML = ''; work.append(f); $('[name=name]', f).focus();
  }

  // ---------------------------------------------------------------- Backup Restoration
  CP.views.backup_restore = async (root) => {
    const list = await rpc('backups.list');
    root.append(html('<p class="lead">Restore an account from a server backup. An account that no longer exists is recreated with its original settings and password.</p>'));
    if (!list.length) { root.append(html('<div class="alert">No backups found. Set up backups in Backup Configuration.</div>')); return; }
    const rows = list.flatMap((d) => d.accounts.map((a) => ({ ...a, date: d.date })));
    root.append(CP.table({
      search: true,
      columns: [
        { key: 'account', label: 'Account', render: (r) => `${esc(r.account)}${r.exists ? '' : ' <span class="badge warn">removed</span>'}` },
        { key: 'date', label: 'Backup Date' },
        { key: 'size', label: 'Size', render: (r) => CP.bytes(r.size) },
        { key: 'a', label: '', sort: false, render: (r) => CP.actions([{ label: 'Restore', icon: 'restart', cls: 'primary', onClick: async (e) => {
          const msg = r.exists ? `Restore <b>${esc(r.account)}</b> from ${esc(r.date)}? Its files and databases are replaced with the copies from the backup.`
            : `Recreate the account <b>${esc(r.account)}</b> from the backup of ${esc(r.date)}?`;
          if (!await CP.confirm('Restore Account', msg, { label: 'Restore', danger: r.exists })) return;
          try {
            const res = await CP.busy(e.currentTarget, () => rpc('backups.restore', { date: r.date, account: r.account }));
            const body = html('<pre class="log"></pre>'); body.textContent = res.log.join('\n');
            await CP.modal({ title: `Restored ${r.account}`, body, wide: true, buttons: [{ label: 'Close', value: true }] });
            CP.route();
          } catch (er) { CP.fail(er); }
        } }]) },
      ],
      rows,
    }));
  };
}());
