'use strict';
// Admin panel: View Bandwidth Usage, Apache Status, Daily Process Log, Task Queue Monitor, Background Process
// Killer, Show Current Disk Usage, Raw Log Download, Log Rotation Configuration.
(function () {
  const { $, esc, html, rpc } = CP;
  const num = (n) => Number(n).toLocaleString();
  const panel = (title, flush = false) => { const p = html(`<div class="panel">${title ? `<div class="ph">${esc(title)}</div>` : ''}<div class="pb ${flush ? 'flush' : ''}"></div></div>`); return { el: p, body: $('.pb', p) }; };
  const cut = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
  const monthName = (m) => new Date(Number(m.slice(0, 4)), Number(m.slice(5)) - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  const cards = (list) => html(`<div class="stat-cards">${list.map(([l, x]) => `<div class="stat-card"><div class="l">${esc(l)}</div><div class="v">${esc(x)}</div></div>`).join('')}</div>`);
  const meterCell = (used, size) => { const d = html('<div></div>'); if (size) d.append(CP.meter(used, size), html(`<span class="small muted">${Math.round(used / size * 100)}%</span>`)); return d; };

  CP.views.bandwidth_usage = async (root, params) => {
    const r = await rpc('metrics.bwUsage', { month: params.month || undefined });
    root.append(html('<p class="lead">Web traffic of each account by month. Totals are updated every minute.</p>'));
    const months = [...new Set([r.current, r.month, ...r.months])].sort().reverse();
    const pick = html(`<label class="f"><span>Month</span><select>${months.map((m) => `<option value="${m}" ${m === r.month ? 'selected' : ''}>${esc(monthName(m))}</option>`).join('')}</select></label>`);
    $('select', pick).onchange = (e) => CP.go('bandwidth_usage', { month: e.target.value });
    root.append(pick, cards([['Total traffic', CP.bytes(r.accounts.reduce((n, a) => n + a.bytes, 0))], ['Requests', num(r.accounts.reduce((n, a) => n + a.hits, 0))], ['Accounts over their limit', r.accounts.filter((a) => a.blocked).length]]));
    const day = panel('Traffic per Day'); root.append(day.el); const c = html('<div></div>'); day.body.append(c);
    const by = new Map(r.days.map((d) => [Number(d.day.slice(8)), d.bytes])); const last = new Date(Number(r.month.slice(0, 4)), Number(r.month.slice(5)), 0).getDate();
    CP.chart(c, { type: 'bar', height: 200, xLabel: 'Day of the month', yFormat: CP.bytes, series: [{ label: 'Traffic', points: Array.from({ length: last }, (_, i) => [i + 1, by.get(i + 1) || 0]) }] });
    const p = panel('Accounts', true); root.append(p.el);
    p.body.append(CP.table({
      search: true, searchKeys: ['username', 'domain', 'owner'], rows: r.accounts, empty: 'There are no accounts yet.',
      columns: [
        { key: 'domain', label: 'Domain' }, { key: 'username', label: 'Username' }, { key: 'owner', label: 'Owner' }, { key: 'hits', label: 'Requests', render: (a) => num(a.hits) }, { key: 'bytes', label: 'Traffic', render: (a) => CP.bytes(a.bytes) },
        { key: 'limit', label: 'Limit', render: (a) => (a.limit === null ? 'Unlimited' : CP.bytes(a.limit)) }, { key: 'pct', label: 'Used', sort: false, render: (a) => meterCell(a.bytes, a.limit) },
        { key: 'blocked', label: 'Status', render: (a) => (a.blocked ? '<span class="badge err">limit exceeded</span>' : a.extraUntil > Date.now() ? `<span class="badge warn" title="Not limited until ${esc(CP.date(a.extraUntil))}">limit lifted</span>` : '<span class="badge ok">ok</span>') },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (a) => CP.actions([{ label: 'Domains', onClick: () => CP.modal({ title: `Traffic of ${a.username}, ${monthName(r.month)}`, wide: true, buttons: [{ label: 'Close' }],
          body: CP.table({ rows: a.domains, empty: 'No traffic in this month.', columns: [{ key: 'domain', label: 'Domain' }, { key: 'bytes', label: 'Traffic', render: (d) => CP.bytes(d.bytes) }, { key: 'hits', label: 'Requests', render: (d) => num(d.hits) }] }) }) }]) },
      ],
    }));
  };

  const WORKER = { _: 'Waiting for a connection', S: 'Starting up', R: 'Reading a request', W: 'Sending a reply', K: 'Keep-alive', D: 'DNS lookup', C: 'Closing', L: 'Logging', G: 'Finishing', I: 'Idle clean-up', '.': 'Free slot' };
  CP.views.apache_status = async (root) => {
    root.append(html('<p class="lead">What the Apache back end is doing now. The status page listens on this server only.</p>'));
    const out = html('<div></div>'); root.append(out);
    const draw = async () => {
      const s = await rpc('metrics.apacheStatus'); out.innerHTML = '';
      out.append(cards([['Busy workers', s.busy], ['Idle workers', s.idle], ['Processes', s.processes], ['Connections', s.connections], ['Running for', CP.duration(s.uptime)]]));
      const n = {}; for (const c of s.scoreboard) n[c] = (n[c] || 0) + 1;
      const w = panel('Workers', true); w.body.append(CP.table({ rows: Object.entries(WORKER).filter(([k]) => n[k]).map(([k, label]) => ({ k, label, n: n[k] })), columns: [{ key: 'label', label: 'State' }, { key: 'n', label: 'Workers' }] }));
      const b = panel('Scoreboard'); b.body.append(html(`<pre class="log">${esc(s.scoreboard)}</pre>`), html(`<p class="small muted">${Object.entries(WORKER).map(([k, l]) => `<code>${esc(k)}</code> ${esc(l)}`).join(' · ')}</p>`));
      const i = panel('Server'); i.body.append(html(`<dl class="kv"><dt>Version</dt><dd>${esc(s.version)}</dd><dt>Process model</dt><dd>${esc(s.mpm)}</dd><dt>Built</dt><dd>${esc(s.built)}</dd><dt>Load average</dt><dd>${esc(s.load.join(', '))}</dd></dl>`));
      out.append(w.el, b.el, i.el);
    };
    await draw(); CP.every(10000, () => draw().catch(() => {}));
  };

  CP.views.daily_process_log = async (root, params) => {
    const r = await rpc('metrics.processLog', { day: params.day || undefined });
    root.append(html(`<p class="lead">Processor and memory use of each user for one day, measured every 10 seconds. CPU % is the share of all ${r.cpus} cores while the panel was measuring (${esc(CP.duration(r.measured / 1000))} on this day).</p>`));
    const days = [...new Set([r.day, ...r.days])].sort().reverse(); const at = days.indexOf(r.day);
    const bar = html(`<div class="btn-row wrap"><button class="btn sm older">← Previous day</button><select aria-label="Day">${days.map((d) => `<option ${d === r.day ? 'selected' : ''}>${esc(d)}</option>`).join('')}</select><button class="btn sm newer">Next day →</button></div>`);
    const go = (d) => CP.go('daily_process_log', { day: d });
    $('select', bar).onchange = (e) => go(e.target.value);
    $('.older', bar).disabled = at >= days.length - 1; $('.newer', bar).disabled = at <= 0;
    $('.older', bar).onclick = () => go(days[at + 1]); $('.newer', bar).onclick = () => go(days[at - 1]);
    const p = panel('', true); root.append(bar, p.el);
    p.body.append(CP.table({
      search: true, searchKeys: ['user', 'domain'], rows: r.users, empty: 'Nothing was measured on this day.',
      columns: [
        { key: 'user', label: 'User' }, { key: 'domain', label: 'Domain', render: (u) => esc(u.domain) || '<span class="muted">system</span>' }, { key: 'cpu', label: 'CPU %' }, { key: 'cpuSeconds', label: 'CPU Time (s)' }, { key: 'mem', label: 'Memory %' }, { key: 'procs', label: 'Most Processes' },
        { key: 'top', label: 'Top Processes', sort: false, render: (u) => u.top.map((t) => `<code>${esc(t.command)}</code> ${t.seconds} s`).join('<br>') },
      ],
    }));
  };

  CP.views.task_queue = async (root) => {
    root.append(html('<p class="lead">Background work of the panel, such as backups and AutoSSL checks: what is running now and what has finished.</p>'));
    const p = panel('Tasks', true); root.append(p.el);
    const badge = { running: 'warn', finished: 'ok', failed: 'err', interrupted: 'err' };
    const table = CP.table({
      search: true, searchKeys: ['label', 'account', 'state'], rows: [], empty: 'No background tasks have run yet.',
      columns: [
        { key: 'label', label: 'Task' }, { key: 'account', label: 'Account' }, { key: 'started', label: 'Started', render: (t) => esc(CP.date(t.started)) },
        { key: 'finished', label: 'Duration', render: (t) => (t.finished ? `${Math.max(0, Math.round((t.finished - t.started) / 1000))} s` : '') },
        { key: 'state', label: 'Status', render: (t) => `<span class="badge ${badge[t.state]}">${esc(t.state)}</span>` },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (t) => (t.log ? CP.actions([{ label: 'View Log', onClick: async () => {
          try { const { log } = await rpc('metrics.taskLog', { kind: t.kind, id: t.id }); CP.modal({ title: `${t.label} ${t.id}`, wide: true, body: `<pre class="log">${esc(log || 'The log is empty.')}</pre>`, buttons: [{ label: 'Close' }] }); } catch (e) { CP.fail(e); }
        } }]) : '') },
      ],
    });
    p.body.append(table);
    const draw = async () => table.update(await rpc('metrics.tasks'));
    await draw(); CP.every(5000, () => draw().catch(() => {}));
  };

  CP.views.process_killer = async (root) => {
    const r = await rpc('metrics.killer'); const c = r.config;
    root.append(html('<p class="lead">Checks the processes of hosting accounts every minute and stops the ones that match a rule. System users are never affected.</p>'));
    const own = c.names.filter((n) => !r.known[n]);
    const p = panel('Rules'); root.append(p.el);
    const f = html(`<form><label class="check"><input type="checkbox" name="enabled" ${c.enabled ? 'checked' : ''}> Stop matching processes automatically</label>
      <h3 class="section-title">Programs to stop</h3>
      <div class="grid3">${Object.entries(r.known).map(([n, why]) => `<label class="check"><input type="checkbox" data-known="${esc(n)}" ${c.names.includes(n) ? 'checked' : ''}> <span><b>${esc(n)}</b> <span class="muted small">${esc(why)}</span></span></label>`).join('')}</div>
      <label class="f"><span>Other program names</span><textarea name="names" rows="3" placeholder="One per line">${esc(own.join('\n'))}</textarea></label>
      <label class="f"><span>Stop processes that run longer than (hours)</span><input type="number" name="maxHours" min="1" max="8760" value="${c.maxHours || ''}" placeholder="No limit">
        <span class="f-help">PHP workers, mail sessions and applications started from the panel are not counted.</span></label>
      <label class="f"><span>Trusted accounts</span><textarea name="trusted" rows="2" placeholder="One username per line">${esc(c.trusted.join('\n'))}</textarea><span class="f-help">Processes of these accounts are never stopped.</span></label>
      <div class="btn-row"><button class="btn primary" type="submit">Save</button><button class="btn test" type="button">Show What Matches Now</button></div></form>`);
    p.body.append(f);
    const lines = (s) => s.split(/[\s,]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
    const read = () => { const d = CP.formData(f); return { names: [...CP.$$('[data-known]:checked', f).map((x) => x.dataset.known), ...lines(d.names)], maxHours: d.maxHours || undefined, trusted: lines(d.trusted) }; };
    const cols = [{ key: 'user', label: 'Account' }, { key: 'pid', label: 'PID' }, { key: 'command', label: 'Command', render: (k) => `<code>${esc(cut(k.command, 100))}</code>` }, { key: 'reason', label: 'Rule' }];
    f.onsubmit = async (e) => {
      e.preventDefault();
      const cfg = { ...read(), enabled: $('[name=enabled]', f).checked };
      if (cfg.enabled && !c.enabled && !await CP.confirm('Stop processes automatically?', 'Matching processes of hosting accounts will be stopped every minute without asking. Use "Show What Matches Now" first to check the rules.', { label: 'Turn On', danger: true })) return;
      try { await CP.busy($('[type=submit]', f), () => rpc('metrics.killerSave', cfg)); c.enabled = cfg.enabled; CP.clearErrors(f); CP.toast('Rules saved'); } catch (err) { CP.showError(f, err); }
    };
    $('.test', f).onclick = async () => {
      try { const list = await rpc('metrics.killerTest', read()); CP.modal({ title: 'Processes that match', wide: true, buttons: [{ label: 'Close' }], body: CP.table({ rows: list, empty: 'No process matches these rules.', columns: [...cols, { key: 'age', label: 'Running', render: (k) => CP.duration(k.age) }] }) }); } catch (e) { CP.showError(f, e); }
    };
    const k = panel('Stopped Processes', true); root.append(k.el);
    k.body.append(CP.table({ rows: r.kills, empty: 'No processes have been stopped.', columns: [{ key: 'time', label: 'Time', render: (x) => esc(CP.date(x.time)) }, ...cols] }));
  };

  CP.views.disk_health = async (root) => {
    root.append(html('<p class="lead">Space, inodes and activity of the disks of this server.</p>'));
    const a = panel('Partitions', true); const b = panel('Device Activity', true); root.append(a.el, b.el);
    const draw = async () => {
      const r = await rpc('metrics.disks'); a.body.innerHTML = ''; b.body.innerHTML = '';
      a.body.append(CP.table({ rows: r.partitions, columns: [
        { key: 'mount', label: 'Mount' }, { key: 'device', label: 'Device' }, { key: 'size', label: 'Size', render: (d) => CP.bytes(d.size) }, { key: 'used', label: 'Used', render: (d) => CP.bytes(d.used) }, { key: 'avail', label: 'Available', render: (d) => CP.bytes(d.avail) },
        { key: 'p', label: 'Space Used', sort: false, render: (d) => meterCell(d.used, d.used + d.avail) }, { key: 'i', label: 'Inodes Used', sort: false, render: (d) => meterCell(d.inodes.used, d.inodes.total) }] }));
      b.body.append(CP.table({ rows: r.io, empty: 'The kernel reports no device activity here.', columns: [
        { key: 'device', label: 'Device' }, { key: 'ops', label: 'Transfers/s' }, { key: 'readRate', label: 'Read/s', render: (d) => CP.bytes(d.readRate) }, { key: 'writeRate', label: 'Written/s', render: (d) => CP.bytes(d.writeRate) }, { key: 'busy', label: 'Busy %' },
        { key: 'readTotal', label: 'Read Since Boot', render: (d) => CP.bytes(d.readTotal) }, { key: 'writeTotal', label: 'Written Since Boot', render: (d) => CP.bytes(d.writeTotal) }] }));
    };
    await draw(); CP.every(10000, () => draw().catch(() => {}));
  };

  const KIND = { access: 'Access log (HTTP)', ssl: 'Access log (HTTPS)', error: 'Error log (nginx)', apache: 'Error log (Apache)' };
  CP.views.log_download = async (root, params) => {
    if (!params.domain) {
      root.append(html('<p class="lead">Select a domain to download its web server logs.</p>'));
      const p = panel('Domains', true); root.append(p.el);
      p.body.append(CP.table({
        search: true, searchKeys: ['domain', 'account', 'owner'], rows: await rpc('metrics.logDomains'), empty: 'There are no domains yet.',
        columns: [{ key: 'domain', label: 'Domain', render: (d) => `<a href="#/log_download?domain=${encodeURIComponent(d.domain)}">${esc(d.domain)}</a>` }, { key: 'account', label: 'Account' }, { key: 'owner', label: 'Owner' }, { key: 'files', label: 'Log Files' }, { key: 'size', label: 'Size', render: (d) => CP.bytes(d.size) }],
      }));
      return;
    }
    root.append(html('<p><a href="#/log_download">← All domains</a></p>'));
    const p = panel(params.domain, true); root.append(p.el);
    p.body.append(CP.table({
      rows: (await rpc('metrics.logFiles', { domain: params.domain })).map((f) => ({ ...f, type: KIND[f.kind] })), empty: 'This domain has no logs yet.',
      columns: [{ key: 'name', label: 'File', render: (f) => `<code>${esc(f.name)}</code>` }, { key: 'type', label: 'Log' }, { key: 'mtime', label: 'Last Update', render: (f) => esc(CP.date(f.mtime)) }, { key: 'size', label: 'Size', render: (f) => CP.bytes(f.size) },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (f) => CP.actions([{ label: 'Download', icon: 'download', onClick: () => CP.download('metrics.logDownload', { domain: params.domain, file: f.name }) }]) }],
    }));
  };

  CP.views.log_rotation = async (root) => {
    const r = await rpc('metrics.rotation'); const c = r.config;
    root.append(html('<p class="lead">How long the server keeps web logs and panel logs. Old logs are compressed. Bandwidth is counted before a log is rotated, so no traffic is lost.</p>'));
    if (!r.installed) { root.append(html('<div class="alert err">logrotate is not installed on this server, so logs are not rotated.</div>')); return; }
    if (!r.schedule.active) {
      const w = html('<div class="alert warn">The daily logrotate timer of this server is not running. <button class="btn sm">Start It</button></div>');
      $('button', w).onclick = async (e) => { try { await CP.busy(e.currentTarget, () => rpc('metrics.rotationTimer')); CP.toast('Timer started'); CP.route(); } catch (x) { CP.fail(x); } };
      root.append(w);
    }
    const p = panel('Settings'); root.append(p.el);
    const f = html(`<form><label class="f"><span>Rotate logs</span><select name="frequency">${[['daily', 'Every day'], ['weekly', 'Every week'], ['monthly', 'Every month']].map(([k, l]) => `<option value="${k}" ${k === c.frequency ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="f"><span>Old web logs to keep per domain</span><input type="number" name="keep" min="1" max="3650" value="${c.keep}" required><span class="f-help">Raw Access, Visitors and Visitor Statistics can only use logs that are kept.</span></label>
      <label class="f"><span>Old panel logs to keep</span><input type="number" name="panelKeep" min="1" max="3650" value="${c.panelKeep}" required></label>
      <label class="f"><span>Rotate earlier when a log is larger than (MB)</span><input type="number" name="maxSizeMb" min="1" max="100000" value="${c.maxSizeMb || ''}" placeholder="No size limit"><span class="f-help">Sizes are checked when logrotate runs, once a day.</span></label>
      <div class="btn-row"><button class="btn primary" type="submit">Save</button><button class="btn now" type="button">Rotate Now</button></div></form>`);
    p.body.append(f);
    f.onsubmit = async (e) => { e.preventDefault(); try { await CP.busy($('[type=submit]', f), () => rpc('metrics.rotationSave', CP.formData(f))); CP.toast('Log rotation saved'); CP.route(); } catch (x) { CP.showError(f, x); } };
    $('.now', f).onclick = async (e) => {
      const b = e.currentTarget;
      if (!await CP.confirm('Rotate all logs now?', 'Every domain and panel log starts a new file, and logs over the number to keep are deleted.', { label: 'Rotate Now' })) return;
      try { await CP.busy(b, () => rpc('metrics.rotateNow')); CP.toast('Logs rotated'); CP.route(); } catch (x) { CP.fail(x); }
    };
    const i = panel('Status'); root.append(i.el);
    i.body.append(html(`<dl class="kv"><dt>Configuration file</dt><dd>${r.written ? '<span class="badge ok">in place</span>' : '<span class="badge warn">not written yet</span>'}</dd><dt>Last rotation check</dt><dd>${esc(r.last ? CP.date(r.last) : 'Never')}</dd><dt>Next run</dt><dd>${esc(r.schedule.next || '—')}</dd><dt>Files followed</dt><dd>${r.files}</dd></dl>`),
      html(`<details><summary>Show the logrotate configuration</summary><pre class="log">${esc(r.text)}</pre></details>`));
  };
}());
