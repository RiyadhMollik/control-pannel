'use strict';
// Hosting panel: Terminal, Cron Jobs, Track DNS, Apache Handlers and User Manager.
(function () {
  const { $, esc, html, rpc } = CP;

  CP.views.terminal = (root) => CP.openTerminal(root);

  // ---------------------------------------------------------------- Cron Jobs
  const PRESETS = [['', '— Common Settings —'], ['* * * * *', 'Once per minute'], ['*/5 * * * *', 'Every five minutes'], ['*/15 * * * *', 'Every 15 minutes'], ['0,30 * * * *', 'Twice per hour'], ['0 * * * *', 'Once per hour'], ['0 0,12 * * *', 'Twice per day'],
    ['0 0 * * *', 'Once per day'], ['0 0 * * 0', 'Once per week'], ['0 0 1,15 * *', 'On the 1st and 15th of the month'], ['0 0 1 * *', 'Once per month'], ['0 0 1 1 *', 'Once per year'], ['@reboot', 'When the server starts']];
  const FIELDS = [['minute', 'Minute', '0–59'], ['hour', 'Hour', '0–23'], ['day', 'Day', '1–31'], ['month', 'Month', '1–12'], ['weekday', 'Weekday', '0–6, 0 is Sunday']];
  function cronForm(j, home) {
    const f = html(`<div><label class="f"><span>Common Settings</span><select class="preset">${PRESETS.map(([x, l]) => `<option value="${esc(x)}">${esc(l)}${x ? ` (${esc(x)})` : ''}</option>`).join('')}</select></label>
      <div class="grid2 fields">${FIELDS.map(([n, l, h]) => `<label class="f"><span>${l}</span><input type="text" class="mono" name="${n}" value="${esc(j ? j[n] || '' : '')}" spellcheck="false"><span class="f-help">${h}, * for every</span></label>`).join('')}</div>
      <label class="f"><span>Command</span><input type="text" class="mono" name="command" value="${esc(j ? j.command : '')}" spellcheck="false"><span class="f-help">Example: <span class="mono">/usr/bin/php ${esc(home)}/public_html/cron.php</span></span></label></div>`);
    const p = $('.preset', f); const fields = $('.fields', f);
    if (j && j.special) { if (![...p.options].some((o) => o.value === j.special)) p.append(html(`<option value="${esc(j.special)}">${esc(j.special)}</option>`)); p.value = j.special; }
    const sync = () => {
      const at = p.value.startsWith('@'); fields.classList.toggle('hidden', at);
      if (p.value && !at) p.value.split(' ').forEach((x, i) => { $(`[name=${FIELDS[i][0]}]`, f).value = x; });
    };
    p.onchange = sync; if (j && j.special) sync();
    f.read = () => { const d = CP.formData(f); return p.value.startsWith('@') ? { special: p.value, command: d.command } : d; };
    return f;
  }
  CP.views.cron_jobs = async (root) => {
    const d = await rpc('cron.list');
    root.append(html(`<div class="alert info"><div>Server time: <b>${esc(d.time.replace(/\s*\(.*$/, ''))}</b>. A job that runs every few minutes can slow your site down, so choose the longest interval that works.</div></div>`));
    const mail = html(`<form class="panel"><div class="ph">Cron Email</div><div class="pb"><p>${d.mailto === '' ? 'The output of your jobs is not mailed.' : d.mailto ? `The output of your jobs is sent to <b>${esc(d.mailto)}</b>.` : 'The output of your jobs is sent to your account\'s own mailbox on the server.'}</p>
      <label class="f"><span>Email</span><input type="email" name="email" value="${esc(d.mailto || d.contact)}"><span class="f-help">Leave empty to send nothing. To silence a single job, add <span class="mono">&gt;/dev/null 2&gt;&amp;1</span> to its command.</span></label>
      <button class="btn primary">Update Email</button></div></form>`);
    mail.onsubmit = async (e) => { e.preventDefault(); try { await CP.busy($('.btn', mail), () => rpc('cron.setEmail', { email: CP.formData(mail).email })); CP.toast('Email updated'); CP.route(); } catch (er) { CP.showError(mail, er); } };
    const add = html('<form class="panel"><div class="ph">Add New Cron Job</div><div class="pb"></div></form>'); const form = cronForm(null, d.home);
    $('.pb', add).append(form, html('<button class="btn primary">Add New Cron Job</button>'));
    add.onsubmit = async (e) => { e.preventDefault(); try { await CP.busy($('.btn.primary', add), () => rpc('cron.add', form.read())); CP.toast('Cron job added'); CP.route(); } catch (er) { CP.showError(add, er); } };
    const list = html('<div class="panel"><div class="ph">Current Cron Jobs</div></div>');
    list.append(CP.table({
      empty: 'No cron jobs.',
      columns: [...FIELDS.map(([n, l]) => ({ key: n, label: l, cls: 'mono', render: (r) => esc(r.special ? (n === 'minute' ? r.special : '') : r[n]) })), { key: 'command', label: 'Command', render: (r) => `<span class="mono wrap">${esc(r.command)}</span>` },
        { key: 'a', label: 'Actions', sort: false, render: (r) => CP.actions([{ label: 'Edit', icon: 'edit', onClick: () => edit(r) }, { label: 'Delete', icon: 'trash', cls: 'danger', onClick: () => del(r) }]) }],
      rows: d.jobs,
    }));
    root.append(mail, add, list);
    if (d.other) root.append(html(`<p class="small muted">Your crontab also has ${d.other} comment or variable line(s). They are kept as they are.</p>`));
    async function edit(r) {
      const f = cronForm(r, d.home);
      if (await CP.modal({ title: 'Edit Cron Job', body: f, wide: true, buttons: [{ label: 'Cancel', value: false }, { label: 'Save', cls: 'primary', action: async () => { await rpc('cron.edit', { line: r.line, raw: r.raw, ...f.read() }); } }] })) { CP.toast('Saved'); CP.route(); }
    }
    async function del(r) {
      if (!await CP.confirm('Delete Cron Job', `Delete the job <b class="mono wrap">${esc(r.command)}</b>?`, { label: 'Delete', danger: true })) return;
      try { await rpc('cron.delete', { line: r.line, raw: r.raw }); CP.toast('Deleted'); CP.route(); } catch (e) { CP.fail(e); }
    }
  };

  // ---------------------------------------------------------------- Track DNS
  CP.views.track_dns = async (root) => {
    const look = html('<form class="panel"><div class="ph">Domain Lookup</div><div class="pb"><p>Show the DNS records other computers get for a domain.</p><label class="f"><span>Domain</span><input type="text" name="host" spellcheck="false" autocapitalize="none" placeholder="example.com"></label><button class="btn primary">Look Up</button><div class="out"></div></div></form>');
    look.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(look); const out = $('.out', look); out.innerHTML = '';
      try {
        const d = await CP.busy($('.btn', look), () => rpc('dnstrack.lookup', { host: CP.formData(look).host }));
        const text = { NXDOMAIN: 'This domain does not exist.', SERVFAIL: 'Its name servers gave no valid answer.', TIMEOUT: 'No name server answered.' }[d.status];
        out.append(CP.table({ empty: text || 'No records.', columns: [{ key: 'name', label: 'Name', cls: 'mono' }, { key: 'type', label: 'Type' }, { key: 'ttl', label: 'TTL' }, { key: 'value', label: 'Value', render: (r) => `<span class="mono wrap">${esc(r.value)}</span>` }], rows: d.records }));
      } catch (er) { CP.showError(look, er); }
    };
    const trace = html('<form class="panel"><div class="ph">Trace Route</div><div class="pb"><p>Show the network route from this server to another computer. Enter your own IP address to check the way between you and the server.</p><label class="f"><span>Domain or IP Address</span><input type="text" name="host" spellcheck="false" autocapitalize="none"></label><button class="btn primary">Trace</button><div class="out"></div></div></form>');
    trace.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(trace); const out = $('.out', trace); out.innerHTML = '';
      try {
        const d = await CP.busy($('.btn', trace), () => rpc('dnstrack.trace', { host: CP.formData(trace).host }));
        out.append(html(`<p class="small muted">Route to ${esc(d.host)} (${esc(d.ip)}). A star means that the computer at that step does not answer, which is common.</p>`),
          CP.table({ columns: [{ key: 'hop', label: 'Hop' }, { key: 'name', label: 'Host', render: (r) => esc(r.name || '*') }, { key: 'ip', label: 'Address', cls: 'mono', render: (r) => esc(r.ip && r.ip !== 'internal' ? r.ip : '') }, { key: 'ms', label: 'Time', render: (r) => (r.ms === undefined ? '' : `${r.ms} ms`) }], rows: d.hops }));
      } catch (er) { CP.showError(trace, er); }
    };
    root.append(look, trace);
  };

  // ---------------------------------------------------------------- Apache Handlers
  const HANDLER = { php: 'Run as PHP', static: 'Send as a plain file' };
  CP.views.apache_handlers = async (root) => {
    const d = await rpc('handlers.list');
    const add = html(`<form class="panel"><div class="ph">Create an Apache Handler</div><div class="pb"><label class="f"><span>Handler</span><select name="handler">${Object.entries(HANDLER).map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('')}</select></label>
      <label class="f"><span>Extension(s)</span><input type="text" name="exts" class="mono" spellcheck="false" placeholder="html inc"><span class="f-help">Separate several with spaces.</span></label><button class="btn primary">Add</button>
      <p class="small muted">CGI and server-side includes are not available: they would not run as your account.</p></div></form>`);
    add.onsubmit = async (e) => { e.preventDefault(); const f = CP.formData(add); try { await CP.busy($('.btn', add), () => rpc('handlers.add', { handler: f.handler, exts: f.exts.split(/[\s,]+/).filter(Boolean) })); CP.toast('Handler added'); CP.route(); } catch (er) { CP.showError(add, er); } };
    const mine = html('<div class="panel"><div class="ph">User Defined Handlers</div></div>');
    mine.append(CP.table({ empty: 'No handlers yet.', rows: d.handlers.flatMap((h) => h.exts.map((ext) => ({ ext, handler: h.handler }))), columns: [{ key: 'handler', label: 'Handler', render: (r) => esc(HANDLER[r.handler]) }, { key: 'ext', label: 'Extension', cls: 'mono', render: (r) => `.${esc(r.ext)}` },
      { key: 'a', label: 'Actions', sort: false, render: (r) => CP.actions([{ label: 'Delete', icon: 'trash', cls: 'danger', onClick: async () => { if (!await CP.confirm('Delete Handler', `Stop handling <b class="mono">.${esc(r.ext)}</b> files this way?`, { label: 'Delete', danger: true })) return; try { await rpc('handlers.delete', r); CP.route(); } catch (e) { CP.fail(e); } } }]) }] }));
    const sys = html('<div class="panel"><div class="ph">System Handlers</div></div>');
    sys.append(CP.table({ rows: d.system, columns: [{ key: 'handler', label: 'Handler', render: (r) => esc(HANDLER[r.handler]) }, { key: 'exts', label: 'Extensions', cls: 'mono', render: (r) => esc(r.exts.join(' ')) }] }));
    root.append(add, mine, sys);
  };

  // ---------------------------------------------------------------- User Manager
  CP.views.user_manager = async (root) => {
    const d = await rpc('subusers.list'); const s = d.services;
    const tools = html(`<button class="btn primary">${CP.icon('user-plus')} Add User</button>`); tools.onclick = () => edit(null);
    const p = html('<div class="panel"><div class="ph">Users</div></div>');
    const onoff = (x, text) => (x ? `<span class="badge ok">On</span> <span class="small muted">${esc(text)}</span>` : '<span class="badge">Off</span>');
    p.append(CP.table({
      search: true, tools, searchKeys: ['login', 'name'],
      columns: [{ key: 'login', label: 'User', render: (r) => `<b>${esc(r.name || r.login)}</b>${r.main ? ' <span class="badge">Main account</span>' : ''}<br><span class="small muted">${esc(r.main ? 'Uses every tool of the account' : r.login)}</span>` },
        { key: 'email', label: 'Email', sort: false, render: (r) => (r.main ? '' : onoff(r.email, r.email ? CP.mb(r.email.quota_mb) : '')) }, { key: 'ftp', label: 'FTP', sort: false, render: (r) => (r.main ? onoff(true, '/') : onoff(r.ftp, r.ftp ? `~${r.ftp.dir}` : '')) },
        { key: 'a', label: 'Actions', sort: false, render: (r) => (r.main ? '' : CP.actions([{ label: 'Edit', icon: 'edit', onClick: () => edit(r) }, { label: 'Delete', icon: 'trash', cls: 'danger', onClick: () => del(r) }])) }],
      rows: [{ login: d.main.login, main: true }, ...d.users],
    }));
    root.append(p);
    async function edit(r) {
      const body = html(`<form><label class="f"><span>Full Name</span><input type="text" name="name" maxlength="100" value="${esc(r ? r.name : '')}"></label>
        ${r ? `<p>Username: <b>${esc(r.login)}</b></p>` : `<label class="f"><span>Username</span><div class="input-group"><input type="text" name="user" autocomplete="off" spellcheck="false"><span class="addon">@</span><select name="domain">${d.domains.map((x) => `<option>${esc(x)}</option>`).join('')}</select></div></label>`}
        <div class="pw"></div><h3>Services</h3>
        <label class="check"><input type="checkbox" name="email" ${r && r.email ? 'checked' : ''} ${s.email ? '' : 'disabled'}> Email</label><div class="email-opt"></div>
        <label class="check"><input type="checkbox" name="ftp" ${r && r.ftp ? 'checked' : ''} ${s.ftp ? '' : 'disabled'}> FTP</label>
        <div class="ftp-opt"><label class="f"><span>Home Directory</span><div class="input-group"><span class="addon mono">~</span><input type="text" name="dir" class="mono" value="${esc(r && r.ftp ? r.ftp.dir : '/public_html/')}"></div></label></div></form>`);
      $('.pw', body).append(CP.passwordField('password', r ? 'New Password (leave empty to keep it)' : 'Password'));
      $('.email-opt', body).append(CP.limitField('mail_quota', 'Mailbox Quota', r && r.email ? r.email.quota_mb : 1024, { unit: 'MB' }));
      $('.ftp-opt', body).append(CP.limitField('ftp_quota', 'FTP Quota', r && r.ftp ? r.ftp.quota_mb : null, { unit: 'MB' }));
      const sync = () => { const f = CP.formData(body); $('.email-opt', body).classList.toggle('hidden', !f.email); $('.ftp-opt', body).classList.toggle('hidden', !f.ftp); };
      $('[name=email]', body).onchange = sync; $('[name=ftp]', body).onchange = sync; sync(); body.onsubmit = (e) => e.preventDefault();
      if (!r) { let touched = false; const dir = $('[name=dir]', body); dir.oninput = () => { touched = true; }; $('[name=user]', body).oninput = (e) => { if (!touched) dir.value = `/public_html/${e.target.value}`; }; }
      const ok = await CP.modal({ title: r ? 'Edit User' : 'Add User', body, wide: true, buttons: [{ label: 'Cancel', value: false }, { label: r ? 'Save' : 'Create', cls: 'primary', action: async () => {
        CP.checkConfirm(body); const f = CP.formData(body);
        if (r && r.email && !f.email && !await CP.confirm('Switch Email Off', `This deletes the mailbox <b>${esc(r.login)}</b> and all of its messages.`, { label: 'Delete Mailbox', danger: true })) return false;
        await rpc(r ? 'subusers.update' : 'subusers.create', { login: r ? r.login : `${f.user}@${f.domain}`, name: f.name, ...(f.password ? { password: f.password } : {}), email: f.email ? { quota_mb: CP.readLimit(body, 'mail_quota') } : null, ftp: f.ftp ? { dir: f.dir, quota_mb: CP.readLimit(body, 'ftp_quota') } : null });
        return true;
      } }] });
      if (ok) { CP.toast('Saved'); CP.route(); }
    }
    async function del(r) {
      const body = html(`<div><p>Delete the user <b>${esc(r.login)}</b>?${r.email ? ' The mailbox and all of its messages are deleted.' : ''}</p>${r.ftp ? `<label class="check"><input type="checkbox" name="files"> Also delete the folder <span class="mono">~${esc(r.ftp.dir)}</span></label>` : ''}</div>`);
      if (await CP.modal({ title: 'Delete User', body, buttons: [{ label: 'Cancel', value: false }, { label: 'Delete', cls: 'danger', action: async () => { await rpc('subusers.delete', { login: r.login, deleteFiles: !!CP.formData(body).files }); } }] })) { CP.toast('Deleted'); CP.route(); }
    }
  };
}());
