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
    if (d.running) CP.every(5000, () => CP.route());
  };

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
