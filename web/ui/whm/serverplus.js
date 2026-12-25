'use strict';
// Admin panel: forceful reboot, monitoring charts, IP Migration Wizard and accounts on other disks.
(function () {
  const { $, $$, esc, html, rpc } = CP; const srv = CP.srv;

  CP.views.force_reboot = async (root) => {
    const i = await rpc('server.rebootInfo'); const f = html('<form></form>');
    f.append(srv.panel('Restart the server by force', `<div class="alert warn">Services are killed instead of stopped. Databases repair themselves at the next start, but the last changes can be lost. Use it only when the <a href="#/system_reboot">graceful restart</a> does not work.</div>
      <label class="f"><span>Type the hostname to confirm</span><input type="text" name="confirm" autocomplete="off" spellcheck="false"><span class="f-help mono">${esc(i.hostname)}</span></label><div class="btn-row"><button class="btn danger" type="submit">Restart by Force</button></div>`));
    srv.submit(f, (d) => rpc('server.forceReboot', d), () => { root.innerHTML = ''; root.append(html('<div class="alert info">The server is restarting. Reload this page in a few minutes.</div>')); });
    root.append(f);
  };

  CP.views.server_monitor = async (root, params) => {
    const RANGES = [[1, 'Hour'], [24, 'Day'], [168, 'Week'], [744, 'Month']]; let hours = 24;
    const bar = html('<div class="btn-row" role="group" aria-label="Period"></div>'); const grid = html('<div></div>'); root.append(bar, grid);
    const pct = (x) => `${Math.round(x)}%`; const bps = (x) => `${CP.bytes(x)}/s`;
    const CHARTS = [
      ['Processor', [['In use', 'cpu'], ['Waiting for disks', 'iowait']], pct, 100], ['Memory', [['Memory', 'mem'], ['Swap', 'swap']], pct, 100],
      ['Load average', [['Load', 'load']], (x) => String(Math.round(x * 100) / 100)], ['Disk space of the accounts', [['Used', 'disk']], pct, 100],
      ['Network', [['Received', 'rx'], ['Sent', 'tx']], bps], ['Disk activity', [['Read', 'dread'], ['Written', 'dwrite']], bps],
    ];
    const boxes = CHARTS.map(([title]) => { const p = srv.panel(title, '<div class="c"></div>'); grid.append(p); return $('.c', p); });
    const draw = async () => {
      const d = await rpc('monitor.history', { hours });
      CHARTS.forEach(([title, series, yFormat, max], i) => CP.chart(boxes[i], { type: 'line', title, height: 200, max, yFormat, xFormat: (t) => (hours > 24 ? new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric' }) : new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })),
        series: series.map(([label, k]) => ({ label, points: d.points.map((p) => [p.t, p[k]]) })) }));
    };
    for (const [h, label] of RANGES) { const b = html(`<button type="button" class="btn" aria-pressed="${h === hours}">${label}</button>`); b.classList.toggle('primary', h === hours); b.onclick = () => { hours = h; for (const x of $$('button', bar)) { x.classList.toggle('primary', x === b); x.setAttribute('aria-pressed', x === b); } draw().catch(CP.fail); }; bar.append(b); }
    await draw(); CP.every(60000, () => draw().catch(() => {}));
  };

  CP.views.ip_migration = async (root) => {
    const { addresses } = await rpc('ip.list'); const v4 = addresses.filter((a) => a.family === 4); const out = html('<div class="gap"></div>');
    const f = html('<form></form>');
    f.append(srv.panel('Addresses', `<p>Moves every website, DNS record and SPF entry from old addresses to new ones. Files are not touched.</p>
      <label class="f"><span>Old and new address</span><textarea name="pairs" rows="4" class="mono" placeholder="203.0.113.10 198.51.100.10"></textarea><span class="f-help">One pair per line: the old address, a space, the new address. This server has: ${esc(v4.map((a) => a.ip).join(', '))}.</span></label>
      <div class="btn-row"><button class="btn primary" type="submit">Preview</button></div>`));
    const read = (t) => t.split('\n').map((l) => l.trim().split(/[\s,>]+/).filter(Boolean)).filter((l) => l.length).map(([from, to]) => ({ from: from || '', to: to || '' }));
    srv.submit(f, async (d) => { const pairs = read(d.pairs); return { pairs, p: await rpc('ipmigrate.preview', { pairs }) }; }, ({ pairs, p }) => {
      out.innerHTML = '';
      for (const w of p.warnings) out.append(html(`<div class="alert warn">${esc(w)}</div>`));
      if (p.shared) out.append(html(`<div class="alert info">The shared address of the server changes from ${esc(p.shared.from)} to ${esc(p.shared.to)}.</div>`));
      if (!p.accounts.length && !p.records.length && !p.shared) { out.append(html('<div class="alert info">Nothing uses the old addresses.</div>')); return; }
      out.append(srv.tablePanel(`Accounts (${p.accounts.length})`, { rows: p.accounts, search: true, columns: [{ key: 'domain', label: 'Domain' }, { key: 'username', label: 'User' }, { key: 'from', label: 'Old', cls: 'mono' }, { key: 'to', label: 'New', cls: 'mono' }] }),
        srv.tablePanel(`DNS records (${p.records.length})`, { rows: p.records, search: true, columns: [{ key: 'zone', label: 'Zone' }, { key: 'name', label: 'Name', cls: 'mono' }, { key: 'type', label: 'Type' }, { key: 'to', label: 'New value', cls: 'mono' }] }),
        CP.actions([{ label: 'Move Now', cls: 'primary', onClick: async (e) => {
          const btn = e.currentTarget;
          if (!await CP.confirm('Move to the new addresses', `${p.accounts.length} account(s) and ${p.records.length} DNS record(s) change. Nameserver addresses at your domain registrar must be changed there by you.`, { label: 'Move Now' })) return;
          const r = await srv.act({ currentTarget: btn }, () => rpc('ipmigrate.run', { pairs, force: p.warnings.length > 0 })); if (r) { out.innerHTML = ''; out.append(html(`<div class="alert ok">Moved ${r.accounts} account(s) and ${r.records} DNS record(s) in ${r.zones} zone(s).</div>`)); }
        } }]));
    });
    root.append(f, out);
  };

  CP.views.account_disks = async (root) => {
    const d = await rpc('homes.list'); const name = (id) => (id === 'home' ? 'Home disk' : id);
    const on = (a) => { const x = d.disks.find((t) => t.id !== 'home' && a.place && a.place.startsWith(`${t.at}/cp-home/`)); return x ? x.id : a.place ? a.place : 'home'; };
    root.append(srv.tablePanel('Disks', { rows: d.disks, columns: [{ key: 'id', label: 'Disk', render: (t) => esc(name(t.id)) }, { key: 'source', label: 'Device', cls: 'mono' }, { key: 'avail', label: 'Free', render: (t) => esc(CP.bytes(t.avail)) }, { key: 'size', label: 'Size', render: (t) => esc(CP.bytes(t.size)) }] }));
    if (d.disks.length < 2) root.append(html('<div class="alert info">There is no other disk. Format a disk with ext4 or xfs and mount it, for example on /home2, and it appears here.</div>'));
    const move = async (a) => {
      const list = d.disks.filter((t) => t.id !== on(a));
      const body = html(`<form><p>The website and email of <b>${esc(a.username)}</b> keep working while files are copied. For the last moments the account is read-only.</p><label class="f"><span>Move to</span><select name="disk">${list.map((t) => `<option value="${esc(t.id)}">${esc(name(t.id))} (${esc(CP.bytes(t.avail))} free)</option>`).join('')}</select></label></form>`);
      if (await CP.modal({ title: 'Move account', body, buttons: [{ label: 'Cancel', value: false }, { label: 'Move', cls: 'primary', action: (b) => rpc('homes.move', { username: a.username, ...CP.formData(b) }).then(() => true) }] })) CP.route();
    };
    root.append(srv.tablePanel('Accounts', { search: true, rows: d.accounts, columns: [{ key: 'username', label: 'User' }, { key: 'domain', label: 'Domain' }, { key: 'disk_used', label: 'Used', render: (a) => esc(CP.bytes(a.disk_used)) },
      { key: 'place', label: 'Disk', render: (a) => `${esc(name(on(a)))}${a.offline ? ' <span class="badge err">Not mounted</span>' : ''}` },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (a) => (a.moving ? '<span class="badge info">Moving</span>' : d.disks.length > 1 ? CP.actions([{ label: 'Move', onClick: () => move(a) }]) : '') }] }),
    srv.tablePanel('Moves', { empty: 'No account has been moved.', rows: d.moves, columns: [{ key: 'started', label: 'Started', render: (m) => esc(CP.date(m.started)) }, { key: 'account', label: 'User' }, { key: 'disk', label: 'To', render: (m) => esc(name(m.disk)) },
      { key: 'ok', label: 'Result', render: (m) => (m.finished ? `<span class="badge ${m.ok ? 'ok' : 'err'}">${m.ok ? 'Done' : 'Failed'}</span>` : '<span class="badge info">Running</span>') }, { key: 'x', label: '', sort: false, cls: 'actions', render: (m) => CP.actions([{ label: 'Log', onClick: () => srv.showLog('Log', m.log.trim().split('\n')) }]) }] }));
    if (d.accounts.some((a) => a.moving)) setTimeout(() => { if (location.hash.includes('account_disks')) CP.route(); }, 4000);
  };
}());
