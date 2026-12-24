'use strict';
// Admin panel: more account information (parked and subdomains, over quota) and account functions
// (announcements, forced password change, bandwidth, demo mode, shell access).
(function () {
  const { $, esc, html, rpc } = CP;
  const { panel, onSubmit, onClick, selectTable, accountCols, statusBadge, reload } = CP.kit;

  // ---------- Account Information ----------
  const domainList = (kind, empty) => async (root) => {
    const rows = await rpc('acct.domains', { kind }); const box = panel('', { flush: true });
    box.body.append(CP.table({
      search: true, searchKeys: ['domain', 'account', 'owner', 'main', 'parent'], empty, rows,
      columns: [
        { key: 'domain', label: 'Domain', render: (d) => `<a href="http://${esc(d.domain)}" target="_blank" rel="noopener">${esc(d.domain)}</a>${d.suspended ? ' <span class="badge err">suspended</span>' : ''}` },
        ...(kind === 'alias' ? [] : [{ key: 'type', label: 'Type', render: (d) => (d.type === 'addon' ? 'Addon domain' : 'Subdomain') }, { key: 'docroot', label: 'Folder', render: (d) => `<code>${esc(d.docroot || '')}</code>` }]),
        { key: 'main', label: 'Main Domain' }, { key: 'account', label: 'Username' }, { key: 'owner', label: 'Owner' }, { key: 'ip', label: 'IP Address' },
        { key: 'created', label: 'Added', render: (d) => esc(d.created ? new Date(d.created).toLocaleDateString() : '—') },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (d) => CP.actions([{ label: 'Hosting Panel', onClick: () => CP.openCpanel(d.account) }]) },
      ],
    }));
    root.append(box);
  };
  CP.views.list_parked = domainList('alias', 'No parked domains on this server.');
  CP.views.list_subdomains = domainList('sub', 'No subdomains or addon domains on this server.');

  CP.views.over_quota = async (root) => {
    const rows = await rpc('acct.overQuota'); const box = panel('', { flush: true });
    const use = (over, used, mb) => `<span class="${over ? 'over' : ''}">${esc(CP.bytes(used))}</span> / ${esc(CP.mb(mb))}`;
    box.body.append(CP.table({
      search: true, searchKeys: ['domain', 'username', 'owner'], rows, empty: 'No account is over its disk or bandwidth limit.',
      columns: [...accountCols, { key: 'package', label: 'Package' },
        { key: 'diskUsed', label: 'Disk', render: (a) => use(a.diskOver, a.diskUsed, a.diskMb) }, { key: 'bwUsed', label: 'Bandwidth this month', render: (a) => use(a.bwOver, a.bwUsed, a.bwMb) },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (a) => CP.actions([{ label: 'Change Limits', onClick: () => CP.go('quota_modification', { user: a.username }) }, { label: 'Change Package', onClick: () => CP.go('change_package', { user: a.username }) }]) }],
    }));
    root.append(box);
  };

  // ---------- Email All Users (and Email All Resellers, in resellers.js) ----------
  CP.kit.announce = async (root, { op, who, accounts }) => {
    const box = panel('Message'); const f = html(`<form>
      <div class="grid2"><label class="f"><span>From (name)</span><input type="text" name="fromName" maxlength="100"></label>
        <label class="f"><span>From (address)</span><input type="email" name="from" placeholder="The server's own address"></label></div>
      <label class="f"><span>Subject</span><input type="text" name="subject" maxlength="200" required></label>
      <label class="f"><span>Message</span><textarea name="body" rows="12" required></textarea><span class="f-help">Plain text. <code>%username%</code>${accounts ? ' and <code>%domain%</code> are' : ' is'} replaced for each recipient.</span></label>
      ${accounts ? '<label class="check f"><input type="checkbox" name="skipSuspended" checked> Leave out suspended accounts</label><label class="check f"><input type="checkbox" name="choose"> Send only to chosen accounts</label><div class="who hidden"></div>' : ''}
      <div class="btn-row"><button class="btn primary" type="submit">Send</button><button class="btn" type="submit" value="test">Send a Test to the Server Contact</button></div><div class="out" role="status"></div></form>`);
    let table;
    if (accounts) $('[name=choose]', f).onchange = async (e) => {
      const w = $('.who', f); w.classList.toggle('hidden', !e.target.checked);
      if (!table) { table = selectTable({ rows: await rpc('accounts.list'), columns: [...accountCols, { key: 'email', label: 'Contact Email' }], empty: 'No accounts yet.' }); w.append(table); }
    };
    onSubmit(f, async (d, btn) => {
      const test = btn.value === 'test'; const args = { fromName: d.fromName, subject: d.subject, body: d.body, test };
      if (d.from) args.from = d.from;
      if (accounts) { args.skipSuspended = d.skipSuspended; if (d.choose && !test) args.usernames = table.need(); }
      if (!test && !(await CP.confirm('Send message', `Send this message to ${args.usernames ? `<b>${args.usernames.length}</b> chosen account(s)` : `<b>all ${who}</b>`}?`, { label: 'Send' }))) return;
      const r = await rpc(op, args);
      $('.out', f).innerHTML = `<div class="alert ${r.failed.length ? 'warn' : 'ok'}"><div>${r.sent} message(s) handed to the mail server.${r.skipped.length ? ` No contact email: ${esc(r.skipped.join(', '))}.` : ''}${r.failed.length ? ` Failed: ${esc(r.failed.map((x) => `${x.name} (${x.error})`).join(', '))}` : ''}</div></div>`;
    });
    box.body.append(f); root.append(box);
  };
  CP.views.email_all_users = (root) => CP.kit.announce(root, { op: 'acct.emailUsers', who: 'users', accounts: true });

  // ---------- Force Password Change ----------
  CP.views.force_password_change = async (root) => {
    const rows = await rpc('acct.passwordFlags'); const box = panel('', { flush: true });
    const set = (force) => async () => {
      const usernames = t.need();
      if (force && !(await CP.confirm('Force password change', `<b>${usernames.length}</b> account(s) must choose a new password before they can use the hosting panel again. Continue?`, { label: 'Force Change' }))) return;
      await rpc('acct.forcePassword', { usernames, force }); CP.toast('Saved'); reload();
    };
    const t = selectTable({ rows, empty: 'No accounts yet.', searchKeys: ['domain', 'username', 'owner'],
      tools: [onClick(html('<button type="button" class="btn sm primary">Force Change</button>'), set(true)), onClick(html('<button type="button" class="btn sm">Cancel the Request</button>'), set(false))],
      columns: [...accountCols, { key: 'lastLogin', label: 'Last Login', render: (a) => esc(a.lastLogin ? CP.date(a.lastLogin) : 'never') }, { key: 'force', label: 'Status', render: (a) => (a.force ? `<span class="badge warn">must change</span> <span class="small muted">since ${esc(CP.date(a.since))}</span>` : '<span class="muted">—</span>') }] });
    box.body.append(t); root.append(html('<p class="lead">The chosen accounts must set a new password at their next hosting panel login. Until then the panel does nothing else for them. Websites, email and FTP keep working.</p>'), box);
  };

  // ---------- Bandwidth ----------
  CP.views.limit_bandwidth = async (root, params) => {
    const rows = await rpc('acct.bandwidth'); const box = panel('', { flush: true });
    const edit = async (a) => {
      const f = html(`<form><p>${esc(a.domain)} has used ${esc(CP.bytes(a.bwUsed))} this month.</p>
        <label class="check f"><input type="radio" name="mode" value="package" ${a.custom ? '' : 'checked'}> Use the package's limit (${esc(CP.mb(a.packageMb))})</label><br>
        <label class="check f"><input type="radio" name="mode" value="limit" ${a.custom && a.bwMb !== null ? 'checked' : ''}> Limit to <input type="number" name="bw_mb" min="1" data-w="s" aria-label="Limit in MB" value="${a.bwMb === null ? '' : a.bwMb}"> MB a month</label><br>
        <label class="check f"><input type="radio" name="mode" value="unlimited" ${a.custom && a.bwMb === null ? 'checked' : ''}> Unlimited</label></form>`);
      $('[name=bw_mb]', f).onfocus = () => { $('[value=limit]', f).checked = true; };
      const r = await CP.modal({ title: `Bandwidth of ${a.username}`, body: f, buttons: [{ label: 'Cancel', value: null }, { label: 'Save', cls: 'primary', action: () => { const d = CP.formData(f); return rpc('acct.setBandwidth', { username: a.username, mode: d.mode, bw_mb: d.mode === 'limit' && d.bw_mb ? Number(d.bw_mb) : null }); } }] });
      if (r) { CP.toast('Bandwidth limit saved'); t.update(await rpc('acct.bandwidth')); }
    };
    const t = CP.table({
      search: true, searchKeys: ['domain', 'username', 'owner', 'package'], rows, empty: 'No accounts yet.',
      columns: [...accountCols, { key: 'bwUsed', label: 'Used this month', render: (a) => CP.bytes(a.bwUsed) }, { key: 'bwMb', label: 'Limit', render: (a) => `${esc(CP.mb(a.bwMb))} <span class="small muted">${a.custom ? 'set for this account' : `from ${esc(a.package)}`}</span>` },
        { key: 'pct', label: 'Usage', sort: false, render: (a) => { const d = html('<div></div>'); d.append(CP.meter(a.bwUsed, a.bwMb === null ? 0 : a.bwMb * 1048576)); return d; } },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (a) => CP.actions([{ label: 'Change Limit', onClick: () => edit(a) }]) }],
    });
    box.body.append(t); root.append(box);
    const pre = params.user && rows.find((a) => a.username === params.user); if (pre) edit(pre);
  };
  CP.views.unsuspend_bandwidth = async (root) => {
    const rows = await rpc('acct.bandwidth', { exceeded: true }); const box = panel('', { flush: true });
    box.body.append(CP.table({
      rows, empty: 'No account is stopped because of bandwidth.',
      columns: [...accountCols, { key: 'bwUsed', label: 'Used / Limit', render: (a) => `<span class="over">${esc(CP.bytes(a.bwUsed))}</span> / ${esc(CP.mb(a.bwMb))}` },
        { key: 'exceeded', label: 'Website', render: (a) => (a.extraUntil ? `<span class="badge warn">allowed until ${esc(CP.date(a.extraUntil))}</span>` : statusBadge(a.exceeded, 'stopped', 'running', 'err')) },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (a) => CP.actions([
          !a.extraUntil && { label: 'Allow Until Next Month', cls: 'primary', onClick: async (e) => { try { await CP.busy(e.currentTarget, () => rpc('metrics.bwUnsuspend', { username: a.username })); CP.toast(`${a.domain} is running again`); reload(); } catch (x) { CP.fail(x); } } },
          { label: 'Raise the Limit', onClick: () => CP.go('limit_bandwidth', { user: a.username }) }]) }],
    }));
    root.append(html('<p class="lead">Websites that used up their monthly bandwidth. Let one run again until the month ends, or give the account a higher limit.</p>'), box);
  };

  // ---------- Demo Mode and Shell Access ----------
  const flagView = ({ lead, on, off, op, key, label, note }) => async (root) => {
    const rows = await rpc('acct.flags'); const box = panel('', { flush: true });
    const set = (enabled) => async () => {
      const usernames = t.need(); const say = enabled ? on : off;
      if (!(await CP.confirm(say.label, `${say.ask} <b>${usernames.length === 1 ? esc(usernames[0]) : `${usernames.length} accounts`}</b>?`, { label: say.label, danger: !!say.danger }))) return;
      await rpc(op, { usernames, enabled }); CP.toast('Saved'); reload();
    };
    const t = selectTable({ rows, empty: 'No accounts yet.', searchKeys: ['domain', 'username', 'owner', 'package'],
      tools: [onClick(html(`<button type="button" class="btn sm primary">${on.label}</button>`), set(true)), onClick(html(`<button type="button" class="btn sm">${off.label}</button>`), set(false))],
      columns: [...accountCols, { key: 'package', label: 'Package' }, { key, label, render: (a) => statusBadge(a[key], 'on', 'off') + (note ? note(a) : '') }] });
    box.body.append(t); root.append(html(`<p class="lead">${lead}</p>`), box);
  };
  CP.views.demo_mode = flagView({ key: 'demo', label: 'Demo Mode', op: 'acct.setDemo', on: { label: 'Turn On', ask: 'Turn on demo mode for' }, off: { label: 'Turn Off', ask: 'Turn off demo mode for' },
    lead: 'A demo account can look at everything in its hosting panel but cannot change anything. FTP, SSH and cron jobs are off while demo mode is on.' });
  CP.views.shell_access = async (root) => {
    const rows = await rpc('acct.flags'); const box = panel('', { flush: true }); const NAME = ['off', 'normal', 'jailed'];
    const set = (label, ask, args, danger) => async () => {
      const usernames = t.need(); const who = usernames.length === 1 ? `<b>${esc(usernames[0])}</b>` : `<b>${usernames.length} accounts</b>`;
      if (!(await CP.confirm(label, `${ask} ${who}? Open shells of these accounts may be closed.`, { label, danger }))) return;
      await rpc('acct.setShell', { usernames, ...args }); CP.toast('Saved'); reload();
    };
    const button = (cls, label, ...rest) => onClick(html(`<button type="button" class="btn sm ${cls}">${label}</button>`), set(label, ...rest));
    const t = selectTable({ rows, empty: 'No accounts yet.', searchKeys: ['domain', 'username', 'owner', 'package'],
      tools: [button('primary', 'Jailed Shell', 'Allow SSH and Terminal access inside a jail for', { enabled: true, jail: true }), button('', 'Normal Shell', 'Allow SSH and Terminal access without a jail for', { enabled: true, jail: false }, true), button('', 'Disable Shell', 'Remove SSH and Terminal access from', { enabled: false })],
      columns: [...accountCols, { key: 'package', label: 'Package' }, { key: 'shell', label: 'Shell Access', render: (a) => `<span class="badge ${['', 'warn', 'ok'][a.shell]}">${NAME[a.shell]}</span>${a.shell !== a.packageShell ? ' <span class="small muted">differs from the package</span>' : ''}` }] });
    box.body.append(t);
    root.append(html(`<p class="lead">A jailed shell shows an account only its own files and processes, and the programs of the server. A normal shell can also look around the server, so give it only to people you trust.</p>${rows.length && !rows[0].jailReady ? '<div class="alert warn">The jailed shell is not installed yet. Run the installer again.</div>' : ''}<p class="small muted">The jail covers SSH, SFTP, the Terminal and cron jobs. PHP code of a website runs outside it, as the same account.</p>`), box);
  };
}());
