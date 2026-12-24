'use strict';
// Hosting panel Email group: Email Accounts, Forwarders, Email Routing, Autoresponders, Default Address, Track Delivery,
// Global Email Filters, Email Filters, Email Deliverability, Address Importer, Spam Filters, Email Disk Usage, Webmail.
(function () {
  const { $, esc, html, rpc, icon } = CP;
  const notInstalled = () => html('<div class="alert warn">Email is not installed on this server. Ask your hosting provider.</div>');
  const webmailUrl = (address) => `/webmail/open?address=${encodeURIComponent(address)}`;
  const statusLine = (r) => [r.suspendLogin && 'Login suspended', r.suspendIncoming && 'Receiving suspended', r.suspendOutgoing && 'Sending suspended'].filter(Boolean)
    .map((t) => `<span class="badge warn">${t}</span>`).join(' ');

  // ---------------------------------------------------------------- Email Accounts
  CP.views.email_accounts = async (root) => {
    const d = await rpc('email.list');
    if (!d.available) root.append(notInstalled());
    const f = html(`<form class="panel"><div class="ph">Create an Email Account</div><div class="pb">
      <label class="f"><span>Username</span><div class="input-group"><input type="text" name="local" autocomplete="off" spellcheck="false"><span class="addon">@</span>
        <select name="domain">${d.domains.map((x) => `<option>${esc(x)}</option>`).join('')}</select></div></label>
      <div class="pw"></div><div class="q"></div>
      <div class="btn-row"><button class="btn primary">Create</button></div>
      <p class="small muted">${d.limit === null ? `${d.accounts.length} email account(s), no limit.` : `${d.accounts.length} of ${d.limit} email accounts used.`}</p></div></form>`);
    $('.pw', f).append(CP.passwordField('password', 'Password'));
    $('.q', f).append(CP.limitField('quota_mb', 'Storage Space', d.maxQuota === null ? 1024 : Math.min(1024, d.maxQuota), { unit: 'MB', help: d.maxQuota === null ? '' : `Up to ${d.maxQuota} MB.` }));
    f.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(f); const v = CP.formData(f);
      try {
        CP.checkConfirm(f);
        const r = await CP.busy($('.btn.primary', f), () => rpc('email.create', { local: v.local, domain: v.domain, password: v.password, quota_mb: CP.readLimit(f, 'quota_mb') }));
        CP.toast(`Created ${r.address}`); CP.route();
      } catch (er) { CP.showError(f, er); }
    };
    root.append(f);
    const p = html('<div class="panel"><div class="ph">Email Accounts</div><div class="pb"></div></div>');
    $('.pb', p).append(CP.table({
      search: true, empty: 'You have no email accounts yet.',
      columns: [
        { key: 'address', label: 'Account @ Domain', render: (r) => `<b>${esc(r.address)}</b> ${statusLine(r)}` },
        { key: 'used', label: 'Storage: Used / Allocated', render: (r) => { const d = CP.html(`<div><span class="small">${CP.bytes(r.used || 0)} / ${CP.mb(r.quota_mb)}</span></div>`); d.prepend(CP.meter(Math.round((r.used || 0) / 1048576), r.quota_mb)); return d; } },
        { key: 'a', label: 'Actions', sort: false, render: (r) => CP.actions([
          { label: 'Check Email', icon: 'webmail', onClick: () => window.open(webmailUrl(r.address), '_blank', 'noopener') },
          { label: 'Manage', icon: 'edit', onClick: () => manage(r) },
          { label: 'Connect Devices', icon: 'info', onClick: () => devices(r) },
          { label: 'Delete', icon: 'trash', cls: 'danger', onClick: () => del(r) },
        ]) },
      ],
      rows: d.accounts,
    }));
    root.append(p);

    function manage(r) {
      const body = html(`<form><h4>Security</h4><div class="pw"></div><p class="small muted">Leave empty to keep the current password.</p>
        <h4>Storage</h4><div class="q"></div>
        <h4>Restrictions</h4>
        <label class="check f"><input type="checkbox" name="suspendLogin" ${r.suspendLogin ? 'checked' : ''}> Suspend logins (webmail, IMAP, POP3 and sending)</label>
        <label class="check f"><input type="checkbox" name="suspendIncoming" ${r.suspendIncoming ? 'checked' : ''}> Suspend receiving mail (senders get an error)</label>
        <label class="check f"><input type="checkbox" name="suspendOutgoing" ${r.suspendOutgoing ? 'checked' : ''}> Suspend sending mail</label></form>`);
      $('.pw', body).append(CP.passwordField('password', 'New Password'));
      CP.$$('input[type=password]', body).forEach((i) => { i.required = false; });
      $('.q', body).append(CP.limitField('quota_mb', 'Storage Space', r.quota_mb, { unit: 'MB' }));
      CP.modal({ title: `Manage ${r.address}`, wide: true, body, buttons: [{ label: 'Cancel', value: false }, { label: 'Update Email Settings', cls: 'primary', action: async (b) => {
        const v = CP.formData(b);
        const args = { address: r.address, quota_mb: CP.readLimit(b, 'quota_mb') || 0, suspendLogin: !!v.suspendLogin, suspendIncoming: !!v.suspendIncoming, suspendOutgoing: !!v.suspendOutgoing };
        if (v.password) { CP.checkConfirm(b); args.password = v.password; }
        await rpc('email.update', args); CP.toast('Saved'); CP.route();
      } }] });
    }
    function devices(r) {
      const host = location.hostname === '127.0.0.1' || location.hostname === 'localhost' ? d.server : location.hostname;
      const body = html(`<div>
        <p>Outlook and Thunderbird usually set themselves up: enter the email address and password there.</p>
        <p><button type="button" class="btn apple">Download Profile for iPhone, iPad and Mac</button></p>
        <p>Use these settings in your email program or phone. Use your full email address as the username.</p>
        <dl class="kv"><dt>Username</dt><dd class="mono">${esc(r.address)}</dd><dt>Password</dt><dd>The email account's password</dd>
        <dt>Incoming server</dt><dd class="mono">${esc(host)}</dd><dd>IMAP port 993 (SSL/TLS) or POP3 port 995 (SSL/TLS)</dd>
        <dt>Outgoing server (SMTP)</dt><dd class="mono">${esc(host)}</dd><dd>Port 465 (SSL/TLS) or 587 (STARTTLS); authentication required</dd>
        <dt>Webmail</dt><dd class="mono">https://${esc(host)}:2096/</dd></dl></div>`);
      $('.apple', body).onclick = () => {
        const id = () => crypto.randomUUID(); const s = (k, x) => `<key>${k}</key><string>${esc(x)}</string>`; const b = (k, x) => `<key>${k}</key><${x}/>`; const n = (k, x) => `<key>${k}</key><integer>${x}</integer>`;
        const mail = `<dict>${s('PayloadType', 'com.apple.mail.managed')}${n('PayloadVersion', 1)}${s('PayloadIdentifier', `mail.${r.address}.account`)}${s('PayloadUUID', id())}${s('PayloadDisplayName', r.address)}${s('EmailAccountDescription', r.address)}${s('EmailAccountType', 'EmailTypeIMAP')}${s('EmailAddress', r.address)}`
          + `${s('IncomingMailServerAuthentication', 'EmailAuthPassword')}${s('IncomingMailServerHostName', host)}${n('IncomingMailServerPortNumber', 993)}${b('IncomingMailServerUseSSL', 'true')}${s('IncomingMailServerUsername', r.address)}`
          + `${s('OutgoingMailServerAuthentication', 'EmailAuthPassword')}${s('OutgoingMailServerHostName', host)}${n('OutgoingMailServerPortNumber', 465)}${b('OutgoingMailServerUseSSL', 'true')}${s('OutgoingMailServerUsername', r.address)}${b('OutgoingPasswordSameAsIncomingPassword', 'true')}</dict>`;
        const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>${s('PayloadType', 'Configuration')}${n('PayloadVersion', 1)}${s('PayloadIdentifier', `mail.${r.address}`)}${s('PayloadUUID', id())}${s('PayloadDisplayName', `Email: ${r.address}`)}<key>PayloadContent</key><array>${mail}</array></dict></plist>\n`;
        const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([plist], { type: 'application/x-apple-aspen-config' })); a.download = `${r.address.replace(/[^\w.@-]/g, '_')}.mobileconfig`; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      };
      CP.modal({ title: 'Connect Devices', wide: true, buttons: [{ label: 'Close', value: true }], body });
    }
    async function del(r) {
      if (!await CP.confirm('Delete Email Account', `Delete <b>${esc(r.address)}</b> and all of its mail? This cannot be undone.`, { label: 'Delete', danger: true })) return;
      try { await rpc('email.delete', { address: r.address }); CP.toast('Deleted'); CP.route(); } catch (e) { CP.fail(e); }
    }
  };

  // ---------------------------------------------------------------- Webmail
  CP.views.webmail = async (root) => {
    const d = await rpc('email.list', { usage: false });
    root.append(html('<p class="lead">Read and send mail in your browser. Choose a mailbox to open.</p>'));
    root.append(CP.table({
      empty: 'Create an email account first (Email Accounts).',
      columns: [
        { key: 'address', label: 'Email Account', render: (r) => `<b>${esc(r.address)}</b>` },
        { key: 'a', label: '', sort: false, render: (r) => `<a class="btn primary small" href="${esc(webmailUrl(r.address))}" target="_blank" rel="noopener">${icon('webmail')} Open Webmail</a>` },
      ],
      rows: d.accounts,
    }));
  };

  // ---------------------------------------------------------------- Forwarders
  CP.views.forwarders = async (root) => {
    const d = await rpc('fwd.list');
    const f = html(`<form class="panel"><div class="ph">Add a New Forwarder</div><div class="pb">
      <label class="f"><span>Address to Forward</span><div class="input-group"><input type="text" name="local" spellcheck="false"><span class="addon">@</span>
        <select name="domain">${d.myDomains.map((x) => `<option>${esc(x)}</option>`).join('')}</select></div></label>
      <div class="f"><span>Destination</span><div class="choice">
        <label><input type="radio" name="kind" value="address" checked> Forward to Email Address</label>
        <label><input type="radio" name="kind" value="fail"> Discard and send an error to the sender</label>
        <label><input type="radio" name="kind" value="blackhole"> Discard (not recommended)</label></div></div>
      <label class="f k-dest"><span class="dl">Email address</span><input type="text" name="dest" spellcheck="false"></label>
      <div class="btn-row"><button class="btn primary">Add Forwarder</button></div></div></form>`);
    const sync = () => { const k = CP.formData(f).kind; $('.k-dest', f).hidden = k === 'blackhole'; $('.dl', f).textContent = k === 'fail' ? 'Failure message' : 'Email address'; };
    f.onchange = sync; sync();
    f.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(f); const v = CP.formData(f);
      try { await CP.busy($('.btn.primary', f), () => rpc('fwd.add', { address: `${v.local}@${v.domain}`, kind: v.kind, dest: v.dest || '' })); CP.toast('Forwarder added'); CP.route(); } catch (er) { CP.showError(f, er); }
    };
    const df = html(`<form class="panel"><div class="ph">Add a Domain Forwarder</div><div class="pb">
      <p class="small muted">Sends all mail for a domain (except addresses that have mailboxes or forwarders) to the same name at another domain.</p>
      <label class="f"><span>Domain</span><select name="domain">${d.myDomains.map((x) => `<option>${esc(x)}</option>`).join('')}</select></label>
      <label class="f"><span>To</span><input type="text" name="dest" placeholder="example.com" spellcheck="false"></label>
      <div class="btn-row"><button class="btn primary">Add Domain Forwarder</button></div></div></form>`);
    df.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(df);
      try { await rpc('fwd.addDomain', CP.formData(df)); CP.toast('Domain forwarder added'); CP.route(); } catch (er) { CP.showError(df, er); }
    };
    const del = (r) => async () => { try { await rpc('fwd.delete', { id: r.id }); CP.route(); } catch (e) { CP.fail(e); } };
    const list = html('<div class="panel"><div class="ph">Forwarders</div><div class="pb"></div></div>');
    $('.pb', list).append(CP.table({
      search: true, empty: 'There are no forwarders.',
      columns: [
        { key: 'source', label: 'Address', render: (r) => `<b>${esc(r.source)}</b>` },
        { key: 'dest', label: 'Forward To', render: (r) => (r.kind === 'address' ? esc(r.dest) : r.kind === 'fail' ? `<span class="muted">Discard with error: ${esc(r.dest)}</span>` : '<span class="muted">Discard</span>') },
        { key: 'a', label: '', sort: false, render: (r) => CP.actions([{ label: 'Delete', icon: 'trash', cls: 'danger', onClick: del(r) }]) },
      ],
      rows: d.addresses,
    }));
    const dl = html('<div class="panel"><div class="ph">Forward All Messages for a Domain</div><div class="pb"></div></div>');
    $('.pb', dl).append(CP.table({
      empty: 'There are no domain forwarders.',
      columns: [
        { key: 'domain', label: 'Domain' }, { key: 'dest', label: 'Forward To', render: (r) => esc(r.dest.slice(1)) },
        { key: 'a', label: '', sort: false, render: (r) => CP.actions([{ label: 'Delete', icon: 'trash', cls: 'danger', onClick: del(r) }]) },
      ],
      rows: d.domains,
    }));
    root.append(f, list, df, dl);
    if (d.limit !== null) root.append(html(`<p class="small muted">${d.addresses.length + d.domains.length} of ${d.limit} forwarders used.</p>`));
  };

  // ---------------------------------------------------------------- Email Routing / Default Address
  CP.views.email_routing = async (root) => {
    const d = await rpc('mailDomain.list');
    root.append(html('<p class="lead">Choose whether this server receives the mail of each domain. Use Remote when the domain\'s MX records point to another mail service.</p>'));
    root.append(CP.table({
      columns: [
        { key: 'domain', label: 'Domain', render: (r) => `<b>${esc(r.domain)}</b>` },
        { key: 'mx', label: 'MX Records', render: (r) => (r.mx.length ? r.mx.map((m) => `<span class="mono small">${esc(m)}</span>`).join('<br>') : '<span class="muted">none found</span>') },
        { key: 'routing', label: 'Routing', sort: false, render: (r) => `<select data-d="${esc(r.domain)}">${[['auto', 'Automatically Detect'], ['local', 'Local Mail Exchanger'], ['remote', 'Remote Mail Exchanger']]
          .map(([k, t]) => `<option value="${k}" ${r.routing === k ? 'selected' : ''}>${t}</option>`).join('')}</select>` },
      ],
      rows: d.domains,
    }));
    root.addEventListener('change', async (e) => {
      const s = e.target.closest('select[data-d]'); if (!s) return;
      try { await rpc('mailDomain.setRouting', { domain: s.dataset.d, routing: s.value }); CP.toast(`Routing for ${s.dataset.d} saved`); } catch (er) { CP.fail(er); }
    });
  };

  CP.views.default_address = async (root) => {
    const d = await rpc('mailDomain.list');
    root.append(html('<p class="lead">The default address catches mail sent to addresses at your domain that do not exist.</p>'));
    for (const r of d.domains) {
      const f = html(`<form class="panel"><div class="ph">${esc(r.domain)}</div><div class="pb"><div class="choice">
        <label><input type="radio" name="action" value="fail" ${r.defaultAction === 'fail' ? 'checked' : ''}> Reject with an error to the sender (recommended)</label>
        <label><input type="radio" name="action" value="forward" ${r.defaultAction === 'forward' ? 'checked' : ''}> Forward to an email address</label>
        <label><input type="radio" name="action" value="blackhole" ${r.defaultAction === 'blackhole' ? 'checked' : ''}> Discard silently</label></div>
        <label class="f t"><span>Email address</span><input type="text" name="target" value="${esc(r.defaultTarget || '')}"></label>
        <div class="btn-row"><button class="btn primary">Change</button></div></div></form>`);
      const sync = () => { $('.t', f).hidden = CP.formData(f).action !== 'forward'; };
      f.onchange = sync; sync();
      f.onsubmit = async (e) => { e.preventDefault(); CP.clearErrors(f); try { await rpc('mailDomain.setDefault', { domain: r.domain, ...CP.formData(f) }); CP.toast('Saved'); } catch (er) { CP.showError(f, er); } };
      root.append(f);
    }
  };

  // ---------------------------------------------------------------- Autoresponders
  CP.views.autoresponders = async (root) => {
    const d = await rpc('auto.list');
    const btn = html(`<div class="btn-row"><button class="btn primary">${icon('plus')} Add Autoresponder</button></div>`);
    $('button', btn).onclick = () => edit(null);
    if (!d.mailboxes.length) $('button', btn).disabled = true;
    root.append(html('<p class="lead">Send an automatic reply to everyone who writes to a mailbox, for example while you are away.</p>'), btn);
    root.append(CP.table({
      empty: d.mailboxes.length ? 'There are no autoresponders.' : 'Create an email account first.',
      columns: [
        { key: 'address', label: 'Email', render: (r) => `<b>${esc(r.address)}</b>` }, { key: 'subject', label: 'Subject' },
        { key: 'start', label: 'Active', render: (r) => `${r.start ? CP.date(r.start) : 'Now'} – ${r.stop ? CP.date(r.stop) : 'until removed'}` },
        { key: 'a', label: '', sort: false, render: (r) => CP.actions([{ label: 'Edit', icon: 'edit', onClick: () => edit(r) }, { label: 'Delete', icon: 'trash', cls: 'danger', onClick: async () => {
          try { await rpc('auto.delete', { address: r.address }); CP.route(); } catch (e) { CP.fail(e); }
        } }]) },
      ],
      rows: d.autoresponders,
    }));
    const local = (t) => (t ? new Date(t - new Date(t).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '');
    function edit(r) {
      const body = html(`<form>
        <label class="f"><span>Email</span><select name="address" ${r ? 'disabled' : ''}>${d.mailboxes.map((m) => `<option ${r && r.address === m ? 'selected' : ''}>${esc(m)}</option>`).join('')}</select></label>
        <label class="f"><span>Interval (hours)</span><input type="number" name="interval_hours" min="0" max="8760" value="${r ? r.interval_hours : 8}"><span class="f-help">How long to wait before replying to the same sender again.</span></label>
        <label class="f"><span>From</span><input type="text" name="from_name" value="${esc(r ? r.from_name || '' : '')}" placeholder="Your name"></label>
        <label class="f"><span>Subject</span><input type="text" name="subject" value="${esc(r ? r.subject : 'Out of office')}"></label>
        <label class="check f"><input type="checkbox" name="html" ${r && r.html ? 'checked' : ''}> The body is HTML</label>
        <label class="f"><span>Body</span><textarea name="body" rows="7">${esc(r ? r.body : '')}</textarea></label>
        <label class="f"><span>Start</span><input type="datetime-local" name="start" value="${local(r && r.start)}"><span class="f-help">Empty: immediately.</span></label>
        <label class="f"><span>Stop</span><input type="datetime-local" name="stop" value="${local(r && r.stop)}"><span class="f-help">Empty: never.</span></label></form>`);
      CP.modal({ title: r ? `Edit Autoresponder: ${r.address}` : 'Add Autoresponder', wide: true, body, buttons: [{ label: 'Cancel', value: false }, { label: r ? 'Save' : 'Create', cls: 'primary', action: async (b) => {
        const v = CP.formData(b);
        await rpc('auto.save', { address: r ? r.address : v.address, from_name: v.from_name, subject: v.subject, body: v.body, html: !!v.html,
          interval_hours: Number(v.interval_hours), start: v.start ? new Date(v.start).getTime() : null, stop: v.stop ? new Date(v.stop).getTime() : null });
        CP.toast('Saved'); CP.route();
      } }] });
    }
  };

  // ---------------------------------------------------------------- Filters (global and per mailbox)
  const PARTS = [['from', 'From'], ['subject', 'Subject'], ['to', 'To'], ['reply', 'Reply Address'], ['body', 'Body'], ['any', 'Any Header'], ['header', 'Header named…'], ['size', 'Message size (KB)'], ['spam', 'Spam score']];
  const OPS = [['contains', 'contains'], ['notcontains', 'does not contain'], ['is', 'equals'], ['begins', 'begins with'], ['ends', 'ends with'], ['regex', 'matches regex'], ['over', 'is over'], ['under', 'is under']];
  const ACTS = [['folder', 'Deliver to Folder'], ['redirect', 'Redirect to Email'], ['discard', 'Discard Message'], ['fail', 'Fail with Message'], ['stop', 'Stop Processing Rules']];
  function filterDialog(scope, f) {
    const rules = f ? f.rules.map((x) => ({ ...x })) : [{ part: 'from', op: 'contains', value: '', header: '' }];
    const acts = f ? f.actions.map((x) => ({ ...x })) : [{ type: 'folder', value: '' }];
    const body = html(`<form><label class="f"><span>Filter Name</span><input type="text" name="name" value="${esc(f ? f.name : '')}"></label>
      <label class="f"><span>Match</span><select name="match"><option value="all" ${!f || f.match === 'all' ? 'selected' : ''}>All rules</option><option value="any" ${f && f.match === 'any' ? 'selected' : ''}>Any rule</option></select></label>
      <h4>Rules</h4><div class="rules"></div><button type="button" class="btn small add-r">${icon('plus')} Rule</button>
      <h4>Actions</h4><div class="acts"></div><button type="button" class="btn small add-a">${icon('plus')} Action</button></form>`);
    const opt = (list, cur) => list.map(([k, t]) => `<option value="${k}" ${k === cur ? 'selected' : ''}>${t}</option>`).join('');
    const draw = () => {
      $('.rules', body).innerHTML = rules.map((r, i) => `<div class="input-group f" data-i="${i}"><select data-k="part">${opt(PARTS, r.part)}</select>
        <input type="text" data-k="header" placeholder="Header" value="${esc(r.header || '')}" ${r.part === 'header' ? '' : 'hidden'} data-w="s">
        <select data-k="op">${opt(OPS, r.op)}</select><input type="text" data-k="value" value="${esc(r.value)}">
        <button type="button" class="btn small danger" data-del="r${i}" aria-label="Remove rule">${icon('trash')}</button></div>`).join('');
      $('.acts', body).innerHTML = acts.map((a, i) => `<div class="input-group f" data-a="${i}"><select data-k="type">${opt(ACTS, a.type)}</select>
        <input type="text" data-k="value" value="${esc(a.value || '')}" ${['folder', 'redirect', 'fail'].includes(a.type) ? '' : 'hidden'} placeholder="${a.type === 'folder' ? 'Folder' : a.type === 'redirect' ? 'Email address' : 'Message'}">
        <button type="button" class="btn small danger" data-del="a${i}" aria-label="Remove action">${icon('trash')}</button></div>`).join('');
    };
    draw();
    body.addEventListener('input', (e) => {
      const k = e.target.dataset.k; if (!k) return;
      const r = e.target.closest('[data-i]'); const a = e.target.closest('[data-a]');
      if (r) rules[r.dataset.i][k] = e.target.value; else if (a) acts[a.dataset.a][k] = e.target.value;
      if (e.target.tagName === 'SELECT') draw();
    });
    body.addEventListener('change', (e) => { if (e.target.tagName === 'SELECT' && e.target.dataset.k) body.dispatchEvent(new Event('input')); });
    body.addEventListener('click', (e) => {
      const d = e.target.closest('[data-del]');
      if (d) { const [t, i] = [d.dataset.del[0], Number(d.dataset.del.slice(1))]; const list = t === 'r' ? rules : acts; if (list.length > 1) { list.splice(i, 1); draw(); } }
      if (e.target.closest('.add-r')) { rules.push({ part: 'subject', op: 'contains', value: '', header: '' }); draw(); }
      if (e.target.closest('.add-a')) { acts.push({ type: 'stop', value: '' }); draw(); }
    });
    return CP.modal({ title: f ? `Edit Filter: ${f.name}` : 'Create a New Filter', wide: true, body, buttons: [{ label: 'Cancel', value: false }, { label: 'Save', cls: 'primary', action: async (b) => {
      const v = CP.formData(b);
      await rpc('filters.save', { scope, id: f ? f.id : undefined, name: v.name, match: v.match, rules, actions: acts.map((a) => ({ type: a.type, value: a.value || '' })) });
    } }] });
  }
  async function filtersPage(root, scope, intro) {
    const d = await rpc('filters.list', { scope });
    const btn = html(`<div class="btn-row"><button class="btn primary">${icon('plus')} Create a New Filter</button></div>`);
    $('button', btn).onclick = () => filterDialog(scope, null).then((ok) => ok && CP.route());
    root.append(html(`<p class="lead">${intro}</p>`), btn);
    root.append(CP.table({
      empty: 'There are no filters.',
      columns: [
        { key: 'name', label: 'Filter Name', render: (r) => `<b>${esc(r.name)}</b>` },
        { key: 'rules', label: 'Rules', render: (r) => r.rules.map((x) => `${esc((PARTS.find((p) => p[0] === x.part) || [])[1] || x.part)} ${esc((OPS.find((o) => o[0] === x.op) || [])[1] || x.op)} <span class="mono small">${esc(x.value)}</span>`).join(r.match === 'any' ? ' <i>or</i> ' : ' <i>and</i> ') },
        { key: 'actions', label: 'Actions', render: (r) => r.actions.map((x) => `${esc((ACTS.find((a) => a[0] === x.type) || [])[1])}${x.value ? ` <span class="mono small">${esc(x.value)}</span>` : ''}`).join(', ') },
        { key: 'a', label: '', sort: false, render: (r) => CP.actions([
          { label: '↑', onClick: () => rpc('filters.move', { id: r.id, dir: -1 }).then(CP.route, CP.fail) },
          { label: '↓', onClick: () => rpc('filters.move', { id: r.id, dir: 1 }).then(CP.route, CP.fail) },
          { label: 'Edit', icon: 'edit', onClick: () => filterDialog(scope, r).then((ok) => ok && CP.route()) },
          { label: 'Delete', icon: 'trash', cls: 'danger', onClick: () => rpc('filters.delete', { id: r.id }).then(CP.route, CP.fail) },
        ]) },
      ],
      rows: d.filters,
    }));
  }
  CP.views.global_filters = (root) => filtersPage(root, '*', 'Global filters apply to every email account in your hosting account, before each account\'s own filters.');
  CP.views.email_filters = async (root, params) => {
    if (params.address) {
      root.append(html(`<div class="btn-row"><a class="btn" href="#/email_filters">${icon('chev')} All Accounts</a><span class="muted">Filters for <b>${esc(params.address)}</b></span></div>`));
      return filtersPage(root, params.address, 'Filters run in order, top to bottom, on mail that arrives in this account.');
    }
    const d = await rpc('email.list', { usage: false });
    root.append(html('<p class="lead">Choose an email account to manage its filters.</p>'));
    root.append(CP.table({
      empty: 'Create an email account first.',
      columns: [{ key: 'address', label: 'Account', render: (r) => `<b>${esc(r.address)}</b>` },
        { key: 'a', label: '', sort: false, render: (r) => CP.actions([{ label: 'Manage Filters', icon: 'filter', onClick: () => CP.go('email_filters', { address: r.address }) }]) }],
      rows: d.accounts,
    }));
  };

  // ---------------------------------------------------------------- Spam Filters
  CP.views.spam_filters = async (root) => {
    const s = await rpc('spam.get');
    const f = html(`<form class="panel"><div class="ph">Spam Filters</div><div class="pb">
      <p>Every message is scored by SpamAssassin. A score of 5 or more marks it as spam.</p>
      <label class="check f"><input type="checkbox" name="enabled" ${s.enabled ? 'checked' : ''}> <b>Process new emails and mark them as spam</b></label>
      <label class="check f"><input type="checkbox" name="spamBox" ${s.spamBox ? 'checked' : ''}> Move new spam to the "Junk" folder</label>
      <label class="check f"><input type="checkbox" name="autoDelete" ${s.autoDelete ? 'checked' : ''}> Automatically delete new spam with a score of at least</label>
      <label class="f"><span>Delete threshold</span><input type="number" name="deleteScore" min="1" max="20" value="${s.deleteScore}"></label>
      <label class="f"><span>Whitelist (never spam)</span><textarea name="whitelist" rows="4" class="mono" placeholder="friend@example.com&#10;*@partner.com">${esc(s.whitelist.join('\n'))}</textarea></label>
      <label class="f"><span>Blacklist (always deleted)</span><textarea name="blacklist" rows="4" class="mono">${esc(s.blacklist.join('\n'))}</textarea></label>
      <div class="btn-row"><button class="btn primary">Save</button></div></div></form>`);
    f.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(f); const v = CP.formData(f);
      const list = (t) => t.split(/[\s,]+/).filter(Boolean);
      try { await rpc('spam.set', { enabled: !!v.enabled, spamBox: !!v.spamBox, autoDelete: !!v.autoDelete, deleteScore: Number(v.deleteScore), whitelist: list(v.whitelist), blacklist: list(v.blacklist) }); CP.toast('Spam settings saved'); } catch (er) { CP.showError(f, er); }
    };
    root.append(f);
  };

  // ---------------------------------------------------------------- Email Deliverability
  CP.views.email_deliverability = async (root) => {
    root.append(html('<p class="lead">SPF and DKIM records let other mail servers check that mail from your domains really comes from this server, so it is not marked as spam.</p>'));
    const list = await rpc('deliver.status');
    const rec = (title, x, name) => `<div class="kv-row"><b>${title}</b> ${x.ok ? '<span class="badge ok">Valid</span>' : `<span class="badge err">${esc(x.problem || 'Problem')}</span>`}
      ${!x.ok && x.expected ? `<div class="small">Suggested record for <span class="mono">${esc(name)}</span> (TXT):</div><pre class="log small">${esc(x.expected)}</pre>` : ''}
      ${x.found.length ? `<div class="small muted">Current: <span class="mono">${x.found.map(esc).join('<br>')}</span></div>` : ''}</div>`;
    for (const d of list) {
      const p = html(`<div class="panel"><div class="ph">${esc(d.domain)} ${d.spf.ok && d.dkim.ok ? '<span class="badge ok">No problems</span>' : '<span class="badge warn">Problems exist</span>'}</div><div class="pb">
        ${rec('DKIM', d.dkim, `default._domainkey.${d.domain}`)}${rec('SPF', d.spf, d.domain)}
        <p class="small muted">DMARC: ${d.dmarc.found.length ? `<span class="mono">${esc(d.dmarc.found[0])}</span>` : 'none (optional)'}</p>
        ${d.spf.ok && d.dkim.ok ? '' : d.hostedHere ? '<div class="btn-row"><button class="btn primary">Repair</button></div>' : '<p class="small">This domain\'s DNS is hosted elsewhere: add the suggested records at your DNS provider.</p>'}</div></div>`);
      const b = $('.btn', p);
      if (b) b.onclick = async () => { try { await CP.busy(b, () => rpc('deliver.repair', { domain: d.domain })); CP.toast('DNS records updated'); CP.route(); } catch (e) { CP.fail(e); } };
      root.append(p);
    }
    if (!list.length) root.append(html('<p class="muted">No domains receive mail on this server.</p>'));
  };

  // ---------------------------------------------------------------- Track Delivery
  CP.views.track_delivery = async (root) => {
    const bar = html(`<form class="btn-row"><input type="search" name="q" placeholder="Address or text" data-w="m">
      <select name="status"><option value="all">All results</option><option value="sent">Delivered</option><option value="deferred">Deferred</option><option value="bounced">Bounced</option><option value="rejected">Rejected</option></select>
      <button class="btn primary">Run Report</button></form>`);
    const t = CP.table({
      empty: 'No deliveries found.',
      columns: [
        { key: 'status', label: 'Result', render: (r) => `<span class="badge ${{ sent: 'ok', deferred: 'warn', bounced: 'err', rejected: 'err' }[r.status] || ''}">${esc(r.status)}</span>` },
        { key: 'time', label: 'Time', render: (r) => CP.date(r.time) },
        { key: 'from', label: 'Sender', render: (r) => esc(r.from || '<>') },
        { key: 'to', label: 'Recipient', render: (r) => `${esc(r.to)}${r.origTo && r.origTo !== r.to ? `<br><span class="small muted">for ${esc(r.origTo)}</span>` : ''}` },
        { key: 'result', label: 'Details', render: (r) => `<span class="small">${esc(r.result)}</span>` },
      ],
      rows: [],
    });
    const load = async () => { try { t.update(await rpc('track.search', CP.formData(bar))); } catch (e) { CP.fail(e); } };
    bar.onsubmit = (e) => { e.preventDefault(); load(); };
    root.append(html('<p class="lead">See what happened to mail sent to and from your domains.</p>'), bar, t);
    await load();
  };

  // ---------------------------------------------------------------- Address Importer
  CP.views.address_importer = async (root) => {
    const d = await rpc('email.list', { usage: false });
    const f = html(`<form class="panel"><div class="ph">Import Email Accounts or Forwarders</div><div class="pb">
      <div class="choice"><label><input type="radio" name="kind" value="accounts" checked> Email Accounts <span class="small muted">(email or username, password[, quota MB])</span></label>
        <label><input type="radio" name="kind" value="forwarders"> Forwarders <span class="small muted">(source address, destination address)</span></label></div>
      <label class="f"><span>File (CSV, one per line)</span><input type="file" name="file" accept=".csv,.txt,text/csv,text/plain"></label>
      <label class="f"><span>…or paste</span><textarea name="csv" rows="8" class="mono" placeholder="sales@example.com,Str0ng-Passw0rd!,500"></textarea></label>
      <label class="check f"><input type="checkbox" name="header"> The first line is a header</label>
      <label class="f k-acc"><span>Domain for usernames without @</span><select name="domain">${d.domains.map((x) => `<option>${esc(x)}</option>`).join('')}</select></label>
      <label class="f k-acc"><span>Default quota (MB)</span><input type="number" name="quota_mb" min="1" value="${d.maxQuota === null ? 1024 : Math.min(1024, d.maxQuota)}"></label>
      <div class="btn-row"><button class="btn primary">Import</button></div></div></form>`);
    const sync = () => CP.$$('.k-acc', f).forEach((x) => { x.hidden = CP.formData(f).kind !== 'accounts'; });
    f.onchange = sync; sync();
    $('[name=file]', f).onchange = async (e) => { const file = e.target.files[0]; if (file) $('[name=csv]', f).value = (await file.text()).slice(0, 1024 * 1024); };
    const out = html('<div></div>');
    f.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(f); const v = CP.formData(f);
      try {
        const r = await CP.busy($('.btn.primary', f), () => rpc('import.run', { kind: v.kind, csv: v.csv, header: !!v.header, domain: v.domain, quota_mb: Number(v.quota_mb) || null }));
        out.replaceChildren(CP.table({ columns: [{ key: 'row', label: 'Row' }, { key: 'item', label: 'Item', render: (x) => esc(x.item) },
          { key: 'ok', label: 'Result', render: (x) => (x.ok ? '<span class="badge ok">Imported</span>' : `<span class="badge err">${esc(x.error)}</span>`) }], rows: r.results }));
      } catch (er) { CP.showError(f, er); }
    };
    root.append(f, out);
  };

  // ---------------------------------------------------------------- Email Disk Usage
  CP.views.email_disk_usage = async (root, params) => {
    const d = await rpc('email.list');
    const address = params.address || (d.accounts[0] && d.accounts[0].address);
    if (!address) { root.append(html('<p class="muted">You have no email accounts.</p>')); return; }
    const sel = html(`<label class="f"><span>Account</span><select>${d.accounts.map((a) => `<option ${a.address === address ? 'selected' : ''}>${esc(a.address)}</option>`).join('')}</select></label>`);
    $('select', sel).onchange = (e) => CP.go('email_disk_usage', { address: e.target.value });
    const r = await rpc('email.folders', { address });
    root.append(html('<p class="lead">See which folders use the most space, and free space by deleting old or large messages.</p>'), sel);
    root.append(CP.table({
      columns: [
        { key: 'name', label: 'Folder', render: (x) => `<b>${esc(x.name)}</b>` }, { key: 'messages', label: 'Messages' },
        { key: 'size', label: 'Size', render: (x) => CP.bytes(x.size) },
        { key: 'a', label: '', sort: false, render: (x) => (x.messages ? CP.actions([{ label: 'Manage', icon: 'trash', onClick: () => purge(x) }]) : '') },
      ],
      rows: r.folders.sort((a, b) => b.size - a.size),
    }));
    async function purge(x) {
      const body = html(`<form><p>Delete messages in <b>${esc(x.name)}</b>:</p><div class="choice">
        <label><input type="radio" name="w" value="old" checked> older than <input type="number" name="days" value="365" min="1" data-w="xs"> days</label>
        <label><input type="radio" name="w" value="big"> larger than <input type="number" name="kb" value="10240" min="1" data-w="xs"> KB</label>
        <label><input type="radio" name="w" value="all"> all ${x.messages} messages</label></div><p class="small muted">Deleted messages cannot be recovered.</p></form>`);
      const ok = await CP.modal({ title: 'Delete Messages', body, buttons: [{ label: 'Cancel', value: false }, { label: 'Delete', cls: 'danger', action: (b) => {
        const v = CP.formData(b);
        return rpc('email.purge', { address, folder: x.name, olderThanDays: v.w === 'old' ? Number(v.days) : 0, larger_kb: v.w === 'big' ? Number(v.kb) : 0 });
      } }] });
      if (ok) { CP.toast('Messages deleted'); CP.route(); }
    }
  };
}());
