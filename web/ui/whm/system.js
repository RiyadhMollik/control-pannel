'use strict';
// Admin panel: server settings, time, scheduled jobs, quotas, updates, hostname, resolvers, reboot and contacts.
(function () {
  const { $, $$, esc, html, rpc } = CP;

  // ---------- helpers shared by the server administration views ----------
  const srv = CP.srv = {};
  srv.panel = (title, body = '') => { const p = html(`<section class="panel"><div class="ph">${esc(title)}</div><div class="pb"></div></section>`); if (typeof body === 'string') $('.pb', p).innerHTML = body; else $('.pb', p).append(body); return p; };
  srv.tablePanel = (title, opts) => { const p = srv.panel(title, CP.table(opts)); $('.pb', p).classList.add('flush'); return p; };
  // A form whose errors land next to the right field and whose button is busy meanwhile.
  srv.submit = (form, fn, done) => form.addEventListener('submit', async (ev) => {
    ev.preventDefault(); CP.clearErrors(form);
    try { const r = await CP.busy($('button[type=submit]', form), () => fn(CP.formData(form), form)); if (r === false) return; if (typeof done === 'function') done(r); else if (done) CP.toast(done); } catch (e) { CP.showError(form, e); }
  });
  srv.act = async (ev, fn, msg) => { const b = ev.currentTarget; try { const r = await CP.busy(b, fn); if (msg) CP.toast(msg); return r === undefined ? true : r; } catch (e) { CP.fail(e); return null; } };
  srv.showLog = (title, lines) => CP.modal({ title, wide: true, body: `<pre class="log">${esc(lines.join('\n'))}</pre>`, buttons: [{ label: 'Close', cls: 'primary', value: true }] });
  srv.lines = (s) => String(s || '').split(/[\s,]+/).filter(Boolean);
  // One input for a setting described by the server: { id, title, help, type, value, dflt|default, min, max, unit, options }.
  srv.field = (f) => {
    const d = f.dflt !== undefined ? f.dflt : f.default;
    const opts = (f.options || []).map((o) => (typeof o === 'object' ? o : { value: o, label: o }));
    const name = (x) => (typeof x === 'boolean' ? (x ? 'on' : 'off') : (opts.find((o) => o.value === x) || { label: x }).label);
    const help = `<span class="f-help">${esc(f.help || '')}${d !== undefined && d !== '' ? ` Default: ${esc(name(d))}${f.unit ? ` ${esc(f.unit)}` : ''}.` : ''}</span>`;
    if (f.type === 'bool') return `<div class="f"><label class="check"><input type="checkbox" name="${esc(f.id)}" ${f.value ? 'checked' : ''}> <b>${esc(f.title)}</b></label>${help}</div>`;
    const input = f.type === 'select' ? `<select name="${esc(f.id)}">${opts.map((o) => `<option value="${esc(o.value)}" ${String(o.value) === String(f.value) ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`
      : f.type === 'int' ? `${f.unit ? '<div class="input-group">' : ''}<input type="number" name="${esc(f.id)}" min="${f.min}" max="${f.max}" value="${esc(f.value)}">${f.unit ? `<span class="addon">${esc(f.unit)}</span></div>` : ''}`
        : `<input type="text" name="${esc(f.id)}" maxlength="${f.max || 255}" value="${esc(f.value)}">`;
    return `<label class="f"><span>${esc(f.title)}</span>${input}${help}</label>`;
  };
  // The values the user changed, with the types the server expects.
  srv.changed = (fields, data) => Object.fromEntries(fields.map((f) => [f.id, f.type === 'int' ? Number(data[f.id]) : data[f.id]]).filter(([k, x]) => x !== undefined && String(x) !== String(fields.find((f) => f.id === k).value)));
  srv.settingsForm = (title, fields, save, note = '') => {
    const f = html(`<form>${note}</form>`);
    f.append(srv.panel(title, `<div class="grid2">${fields.map(srv.field).join('')}</div><div class="btn-row"><button class="btn primary" type="submit">Save</button></div>`));
    srv.submit(f, async (d) => { const v = srv.changed(fields, d); if (!Object.keys(v).length) { CP.toast('Nothing to change', 'info'); return false; } await save(v); return true; }, () => { CP.toast('Saved and applied'); CP.route(); });
    return f;
  };

  // ---------- Tweak Settings ----------
  CP.views.tweak_settings = async (root) => {
    const { settings } = await rpc('tweaks.get');
    const groups = [...new Set(settings.map((s) => s.group))];
    const f = html(`<form><div class="btn-row srv-find"><input type="search" placeholder="Find a setting" aria-label="Find a setting"><button class="btn primary" type="submit">Save</button></div><p class="muted none" hidden>No settings match.</p></form>`);
    for (const g of groups) { const p = srv.panel(g, `<div class="grid2">${settings.filter((s) => s.group === g).map((s) => `<div data-k="${esc(`${g} ${s.title} ${s.help}`.toLowerCase())}">${srv.field(s)}</div>`).join('')}</div>`); f.append(p); }
    $('input[type=search]', f).addEventListener('input', (e) => {
      const q = e.target.value.trim().toLowerCase(); let n = 0;
      for (const p of $$('.panel', f)) { let hits = 0; for (const x of $$('[data-k]', p)) { x.hidden = !x.dataset.k.includes(q); if (!x.hidden) hits++; } p.hidden = !hits; n += hits; }
      $('.none', f).hidden = n > 0;
    });
    srv.submit(f, async (d) => { const v = srv.changed(settings, d); if (!Object.keys(v).length) { CP.toast('Nothing to change', 'info'); return false; } await rpc('tweaks.set', { values: Object.entries(v).map(([id, value]) => ({ id, value })) }); return true; }, () => { CP.toast('Saved and applied'); CP.route(); });
    root.append(f);
  };

  // ---------- Server Time ----------
  CP.views.server_time = async (root) => {
    const t = await rpc('server.time');
    const cards = html(`<div class="stat-cards"><div class="stat-card"><div class="l">Server time</div><div class="v now"></div></div><div class="stat-card"><div class="l">Time zone</div><div class="v">${esc(t.zone)}</div></div>
      <div class="stat-card"><div class="l">Synchronization</div><div class="v">${!t.ntp.supported ? '<span class="badge">Not available</span>' : t.ntp.synchronized ? '<span class="badge ok">Synchronized</span>' : t.ntp.enabled ? '<span class="badge warn">Waiting</span>' : '<span class="badge err">Off</span>'}</div></div></div>`);
    const skew = t.now - Date.now(); const draw = () => { $('.now', cards).textContent = new Date(Date.now() + skew).toLocaleTimeString([], { timeZone: t.zone }); };
    draw(); CP.every(1000, draw);
    const f = html(`<form>${''}</form>`);
    f.append(srv.panel('Time zone', `<label class="f"><span>Time Zone</span><select name="zone">${t.zones.map((z) => `<option ${z === t.zone ? 'selected' : ''}>${esc(z)}</option>`).join('')}</select><span class="f-help">Cron jobs and logs use it from now on. Running services keep the old zone until they restart.</span></label><div class="btn-row"><button class="btn primary" type="submit">Change Time Zone</button></div>`));
    srv.submit(f, (d) => rpc('server.setTimezone', d), () => { CP.toast('Time zone changed'); CP.route(); });
    const n = srv.panel('Automatic time synchronization', t.ntp.supported ? `<p>The clock is set from time servers on the internet.</p>` : '<div class="alert info">This server has no time synchronization service. Containers use the clock of the machine they run on.</div>');
    if (t.ntp.supported) $('.pb', n).append(CP.actions([{ label: t.ntp.enabled ? 'Turn Off' : 'Turn On', onClick: (e) => srv.act(e, () => rpc('server.setNtp', { enabled: !t.ntp.enabled })).then((r) => r && CP.route()) },
      t.ntp.enabled && { label: 'Synchronize Now', onClick: (e) => srv.act(e, () => rpc('server.syncTime'), 'Synchronization started') }]));
    root.append(cards, f, n);
  };

  // ---------- Change Root Password ----------
  CP.views.root_password = async (root, _p, s) => {
    const f = html('<form autocomplete="off"></form>');
    const p = srv.panel(`Password of ${s.actor.name}`, '<p>This is the password for logging in to this admin panel. The password of the system\'s root user (SSH) is not changed.</p><label class="f"><span>Current Password</span><input type="password" name="current" autocomplete="current-password" required></label>');
    $('.pb', p).append(CP.passwordField('password', 'New Password'), html('<div class="btn-row"><button class="btn primary" type="submit">Change Password</button></div>'));
    f.append(p);
    srv.submit(f, async (d) => { CP.checkConfirm(f); await rpc('auth.changePassword', { current: d.current, password: d.password }); }, () => { f.reset(); CP.toast('Password changed'); });
    root.append(f);
  };

  // ---------- Configure Cron Jobs ----------
  CP.views.server_cron = async (root) => {
    const { jobs, zone } = await rpc('server.jobs');
    const edit = async (j) => {
      const body = html(`<form><p>${esc(j.help || j.title)}</p><label class="f"><span>Schedule</span><input type="text" class="mono" name="schedule" value="${esc(j.schedule)}"><span class="f-help">Minute, hour, day of month, month, day of week (time zone ${esc(zone)}). Default: ${esc(j.defaultSchedule)}</span></label><label class="check"><input type="checkbox" name="enabled" ${j.enabled ? 'checked' : ''}> Run this job on schedule</label></form>`);
      if (await CP.modal({ title: j.title, body, buttons: [{ label: 'Cancel', value: false }, { label: 'Save', cls: 'primary', action: (b) => rpc('server.setJob', { id: j.id, ...CP.formData(b) }).then(() => true) }] })) { CP.toast('Schedule saved'); CP.route(); }
    };
    root.append(srv.tablePanel('Jobs of the panel', { search: true, rows: jobs, columns: [
      { key: 'title', label: 'Job', render: (j) => `<b>${esc(j.title)}</b>${j.help ? `<br><span class="small muted">${esc(j.help)}</span>` : ''}` },
      { key: 'schedule', label: 'Schedule', cls: 'mono' },
      { key: 'lastStart', label: 'Last run', render: (j) => (j.running ? '<span class="badge info">Running</span>' : j.lastStart ? `<span class="badge ${j.lastOk ? 'ok' : 'err'}">${j.lastOk ? 'OK' : 'Failed'}</span> ${esc(CP.date(j.lastStart))}<br><span class="small muted">${esc(j.lastMessage)}</span>` : 'Not yet') },
      { key: 'next', label: 'Next run', render: (j) => (j.enabled ? esc(CP.date(j.next)) : '<span class="badge">Off</span>') },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (j) => CP.actions([{ label: 'Edit', onClick: () => edit(j) }, { label: 'Run Now', onClick: (e) => srv.act(e, () => rpc('server.runJob', { id: j.id }), 'Job started').then((r) => r && setTimeout(CP.route, 1200)) }]) },
    ] }), html('<p class="small muted">Backups have their own schedule in Backup Configuration. Cron jobs of an account are managed in its hosting panel.</p>'));
  };

  // ---------- Initial Quota Setup ----------
  CP.views.quota_setup = async (root) => {
    const q = await rpc('server.quota');
    root.append(html(`<div class="alert ${q.active ? 'ok' : q.canEnable ? 'info' : 'warn'}">${esc(q.reason)}</div>`), srv.panel('Filesystem of the accounts', `<dl class="kv"><dt>Mount point</dt><dd class="mono">${esc(q.mount)}</dd><dt>Device</dt><dd class="mono">${esc(q.device)}</dd><dt>Type</dt><dd>${esc(q.fstype)}</dd><dt>Accounts</dt><dd>${q.accounts}</dd>
      <dt>How limits work now</dt><dd>${q.active ? 'The kernel refuses to store more than the limit.' : 'The panel measures each account every 30 minutes and warns, but cannot stop files from being written.'}</dd></dl>`));
    if (!q.canEnable) return;
    const b = html('<button class="btn primary">Enable Quotas</button>');
    b.onclick = async (e) => {
      const btn = e.currentTarget;
      if (!await CP.confirm('Enable quotas', `This adds quota options to <code>${esc(q.mount)}</code> in <code>/etc/fstab</code>, remounts it and measures every file. It can take several minutes on a full disk.`, { label: 'Enable Quotas' })) return;
      const r = await srv.act({ currentTarget: btn }, () => rpc('server.enableQuota')); if (r) { await srv.showLog('Quotas', r.log); CP.route(); }
    };
    root.append(b);
  };

  // ---------- Update Preferences ----------
  CP.views.update_preferences = async (root) => {
    const u = await rpc('updates.prefs');
    const modes = [['never', 'Do nothing', 'Updates are only installed by hand.'], ['notify', 'Only tell me', 'Sends a notification when updates are available.'], ['security', 'Install security updates', 'Installs security fixes and tells you about the rest.'], ['all', 'Install all updates', 'Installs every update of the installed packages.']];
    const f = html('<form></form>');
    f.append(srv.panel('Automatic system updates', `<div class="choice">${modes.map(([id, t, h]) => `<label><input type="radio" name="mode" value="${id}" ${u.mode === id ? 'checked' : ''}><span><b>${t}</b><small>${h}</small></span></label>`).join('')}</div>
      <label class="f"><span>Schedule</span><input type="text" class="mono" name="schedule" value="${esc(u.job.schedule)}"><span class="f-help">Minute, hour, day of month, month, day of week. ${u.job.lastStart ? `Last run: ${esc(CP.date(u.job.lastStart))}. ${esc(u.job.lastMessage)}` : 'Has not run yet.'}</span></label>
      <label class="f"><span>Never update these packages</span><input type="text" class="mono" name="exclude" value="${esc(u.exclude.join(' '))}" placeholder="mysql-server php8.3-fpm"><span class="f-help">Package names, separated by spaces.</span></label>
      <div class="btn-row"><button class="btn primary" type="submit">Save</button></div>`));
    srv.submit(f, (d) => rpc('updates.setPrefs', { mode: d.mode, schedule: d.schedule, exclude: srv.lines(d.exclude) }), 'Update preferences saved');
    root.append(f, srv.tablePanel(`Available updates${u.pending ? ` (${u.pending.length})` : ''}`, { search: true, empty: u.pending ? 'The system is up to date.' : 'The package manager did not answer.', rows: u.pending || [], columns: [{ key: 'name', label: 'Package', cls: 'mono' }, { key: 'from', label: 'Installed' }, { key: 'to', label: 'Available' }, { key: 'security', label: 'Type', render: (r) => (r.security ? '<span class="badge warn">Security</span>' : 'Update') }] }));
  };

  // ---------- Upgrade to Latest Version ----------
  CP.views.panel_upgrade = async (root) => {
    const s = await rpc('panelupdate.status'); const short = (c) => (c ? c.slice(0, 10) : 'unknown');
    const RESULT = { done: ['ok', 'The last upgrade was installed.'], rolled_back: ['warn', 'The last upgrade did not work, so the old version was put back.'], refused: ['warn', 'The last upgrade was not installed. Nothing was changed.'], failed: ['err', 'The last upgrade failed. See the log.'] };
    root.append(srv.panel('Installed version', `<dl class="kv"><dt>Version</dt><dd>${esc(s.version)}</dd><dt>Build</dt><dd class="mono">${esc(short(s.commit))}</dd><dt>Follows</dt><dd class="mono">${esc(s.branch)}</dd></dl>`));
    const out = html('<div class="gap"></div>');
    const log = (text) => { const p = srv.panel('Log', '<pre class="log"></pre>'); $('pre', p).textContent = text; return p; };
    const watch = () => {
      out.innerHTML = ''; const box = html('<div class="alert info"><span class="spinner"></span> Upgrading. Websites and email keep running, with a short pause while services restart. This page continues by itself.</div>'); const l = log(''); out.append(box, l);
      CP.every(3000, async () => {
        let x; try { x = await rpc('panelupdate.status'); } catch { return; } // the panel restarts in between
        $('pre', l).textContent = x.log; if (!x.running) location.reload();
      });
    };
    if (s.running) { root.append(out); watch(); return; }
    if (s.last && RESULT[s.last.state]) out.append(html(`<div class="alert ${RESULT[s.last.state][0]}">${esc(CP.date(s.last.time))}: ${RESULT[s.last.state][1]}</div>`));
    const check = CP.actions([{ label: 'Check for Updates', cls: 'primary', onClick: (e) => srv.act(e, () => rpc('panelupdate.check')).then((r) => {
      if (!r) return; out.innerHTML = '';
      const say = { current: ['ok', 'You have the latest version.'], older: ['warn', `The installed version is newer than the one in ${esc(r.branch)}, or not part of it. It cannot be installed over this one.`], new: ['info', 'A new version is available.'], unknown: ['warn', 'It is not known which build is installed, so the differences cannot be shown. The latest changes are listed below.'] }[r.state];
      out.append(html(`<div class="alert ${say[0]}">${say[1]}</div>`));
      if (r.state !== 'new' && r.state !== 'unknown') return;
      out.append(srv.tablePanel(`Changes up to ${short(r.latest)}`, { rows: r.changes, columns: [{ key: 'time', label: 'Date', render: (c) => esc(CP.date(c.time)) }, { key: 'subject', label: 'Change' }, { key: 'id', label: 'Build', cls: 'mono', render: (c) => esc(short(c.id)) }] }),
        CP.actions([{ label: 'Upgrade Now', cls: 'primary', onClick: async () => {
          if (!await CP.confirm('Upgrade the panel', `Install build <b>${esc(short(r.latest))}</b>? The installed version and the panel's database are saved first and put back if the new version does not start.${r.state === 'unknown' ? ' <b>It is not known whether this is newer than what is installed.</b>' : ''}`, { label: 'Upgrade' })) return;
          try { await rpc('panelupdate.run', { commit: r.latest, force: r.state === 'unknown' }); watch(); } catch (er) { CP.fail(er); }
        } }]));
    }) }]);
    root.append(check, out);
    const f = html('<form></form>'); f.append(srv.panel('Source', `<label class="f"><span>Branch to follow</span><input type="text" class="mono" name="branch" value="${esc(s.branch)}" spellcheck="false"><span class="f-help">Upgrades come from the panel's own GitHub repository. "main" holds the released version.</span></label><div class="btn-row"><button class="btn" type="submit">Save</button></div>`));
    srv.submit(f, (d) => rpc('panelupdate.setBranch', { branch: d.branch.trim() }), 'Saved'); root.append(f);
    if (s.log) root.append(log(s.log));
  };

  // ---------- Graceful Server Reboot ----------
  CP.views.system_reboot = async (root) => {
    const i = await rpc('server.rebootInfo');
    if (i.required) root.append(html('<div class="alert warn">Installed updates need a restart to take effect.</div>'));
    if (i.busy.length) root.append(html(`<div class="alert warn">Running right now: ${esc(i.busy.join(', '))}. Wait for it to finish.</div>`));
    const f = html('<form></form>');
    f.append(srv.panel('Restart the server', `<p>All websites, email and databases are offline until the server is back, usually one to three minutes. Services are stopped in order, so no data is lost.</p>
      <dl class="kv"><dt>Hostname</dt><dd class="mono">${esc(i.hostname)}</dd><dt>Running for</dt><dd>${esc(CP.duration(i.uptime))}</dd><dt>System logins</dt><dd>${i.users.length ? esc(i.users.join('; ')) : 'None'}</dd></dl>
      <label class="f"><span>Type the hostname to confirm</span><input type="text" name="confirm" autocomplete="off" spellcheck="false"></label><div class="btn-row"><button class="btn danger" type="submit">Restart Server</button></div>`));
    srv.submit(f, (d) => rpc('server.reboot', d), () => { root.innerHTML = ''; root.append(html('<div class="alert info">The server is restarting. This page will not answer until it is back; reload it in a few minutes and log in again.</div>')); });
    root.append(f);
  };

  // ---------- Contact Manager ----------
  CP.views.contact_manager = async (root) => {
    const c = await rpc('contacts.get');
    const f = html('<form></form>');
    f.append(srv.panel('Who is notified', `<div class="grid2"><label class="f"><span>Server Contact Email</span><input type="email" name="contactEmail" value="${esc(c.contactEmail)}"></label>
      <label class="f"><span>More email addresses</span><textarea name="emails" rows="3">${esc(c.emails.join('\n'))}</textarea><span class="f-help">One per line.</span></label></div>
      <label class="f"><span>Webhooks</span><textarea name="secretUrls" rows="3" class="mono">${esc(c.urls.join('\n'))}</textarea><span class="f-help">One address per line. Each event is sent as a JSON POST that Slack, Discord and most chat tools understand. Private and local addresses are refused.</span></label>`));
    f.append(srv.panel('Events', `<div class="t-wrap"><table class="t"><thead><tr><th>Event</th><th>Email</th><th>Webhook</th></tr></thead><tbody>${c.events.map((e) => `<tr data-id="${esc(e.id)}"><td>${esc(e.title)}</td><td><input type="checkbox" data-k="email" aria-label="Email: ${esc(e.title)}" ${e.email ? 'checked' : ''}></td><td><input type="checkbox" data-k="webhook" aria-label="Webhook: ${esc(e.title)}" ${e.webhook ? 'checked' : ''}></td></tr>`).join('')}</tbody></table></div>
      <div class="btn-row"><button class="btn primary" type="submit">Save</button><button class="btn test" type="button">Send a Test</button></div>`));
    srv.submit(f, (d) => rpc('contacts.set', { contactEmail: d.contactEmail, emails: srv.lines(d.emails), secretUrls: srv.lines(d.secretUrls), events: $$('tr[data-id]', f).map((r) => ({ id: r.dataset.id, email: $('[data-k=email]', r).checked, webhook: $('[data-k=webhook]', r).checked })) }), 'Contacts saved');
    $('.test', f).onclick = async (e) => {
      const r = await srv.act(e, () => rpc('contacts.test')); if (!r) return;
      await srv.showLog('Test notification', r.results.length ? r.results.map((x) => `${x.ok ? 'OK    ' : 'FAILED'}  ${x.to}: ${x.message}`) : ['Nobody is set up to receive notifications. Add an address, save, and try again.']);
    };
    const badge = (x) => (!x ? '—' : `<span class="badge ${/^(sent|ok)/.test(x) ? 'ok' : /^(off|no )/.test(x) ? '' : 'err'}">${esc(x)}</span>`);
    root.append(f, srv.tablePanel('Recent notifications', { search: true, empty: 'Nothing has been sent yet.', rows: c.log, columns: [{ key: 'time', label: 'Time', render: (r) => esc(CP.date(r.time)) }, { key: 'subject', label: 'Subject' }, { key: 'email', label: 'Email', render: (r) => badge(r.email) }, { key: 'webhook', label: 'Webhook', render: (r) => badge(r.webhook) }] }));
  };

  // ---------- Edit System Mail Preferences ----------
  CP.views.system_mail_prefs = async (root) => {
    const s = await rpc('contacts.systemMail');
    const what = { root: 'Output of system cron jobs and warnings from services.', postmaster: 'Reports about mail problems from other servers.', nobody: 'Mail sent to or bounced to the user nobody.', 'www-data': 'Bounces of mail sent by the web server.' };
    const f = html('<form></form>');
    f.append(srv.panel('Where system mail goes', `<p>Mail for these users of <span class="mono">${esc(s.hostname)}</span> is forwarded. Leave a field empty to keep the default, or enter <code>discard</code> to delete the mail.</p><div class="grid2">${s.users.map((u) => `<label class="f"><span>${esc(u)}</span><input type="text" name="${esc(u)}" value="${esc(s.prefs[u])}" placeholder="you@example.com"><span class="f-help">${esc(what[u] || '')}</span></label>`).join('')}</div><div class="btn-row"><button class="btn primary" type="submit">Save</button></div>`));
    srv.submit(f, (d) => rpc('contacts.setSystemMail', d), 'System mail preferences saved');
    root.append(f);
  };
}());
