'use strict';
// Admin panel Email tools: troubleshooter, deliverability, domain filter, greylisting, mailbox
// permissions, spamd settings and mail statistics.
(function () {
  const { $, esc, html, rpc } = CP;
  const { panel, onSubmit, onClick, selectTable, accountCols, reload } = CP.kit;
  const RESULT = { mailbox: ['ok', 'Delivered to a mailbox'], forwarded: ['info', 'Forwarded'], list: ['info', 'Mailing list'], remote: ['info', 'Sent to another server'], discarded: ['warn', 'Thrown away'], rejected: ['err', 'Refused'], failed: ['err', 'Cannot be delivered'], loop: ['err', 'Loop'] };

  // ---------- Mail Troubleshooter ----------
  const routeNode = (n) => {
    const [cls, text] = RESULT[n.result] || ['', n.result]; const li = html(`<li><b>${esc(n.address)}</b> <span class="badge ${cls}">${esc(text)}</span><ul>${n.steps.map((s) => `<li class="small">${esc(s)}</li>`).join('')}</ul></li>`);
    if (n.children.length) { const ul = html('<ul></ul>'); n.children.forEach((c) => ul.append(routeNode(c))); li.append(ul); }
    return li;
  };
  CP.views.mail_troubleshooter = async (root, params) => {
    const box = panel('Trace an Address'); const f = html(`<form><label class="f"><span>Email address</span><div class="input-group"><input type="text" name="address" value="${esc(params.address || '')}" placeholder="user@example.com" spellcheck="false" autocapitalize="none"><button class="btn primary" type="submit">Trace</button></div></label></form>`);
    const out = html('<div></div>'); box.body.append(f); root.append(box, out);
    onSubmit(f, async ({ address }) => {
      const r = await rpc('mailadm.trace', { address: address.trim() }); out.innerHTML = '';
      const p = panel('Route'); const ul = html('<ul></ul>'); ul.append(routeNode(r.route)); p.body.append(ul);
      const l = panel('Recent Deliveries', { flush: true });
      l.body.append(CP.table({ rows: r.recent, empty: 'Nothing in the mail log for this address.', columns: [{ key: 'time', label: 'Time', render: (e) => esc(CP.date(e.time)) }, { key: 'from', label: 'From' }, { key: 'status', label: 'Status' }, { key: 'result', label: 'Result' }] }));
      out.append(p, l);
    });
    if (params.address) f.requestSubmit();
  };

  // ---------- Email Deliverability ----------
  CP.views.mail_deliverability_whm = async (root) => {
    const rows = await rpc('mailadm.domains'); const state = new Map(); const box = panel('', { flush: true });
    const badge = (d, k) => { const s = state.get(d.domain); if (!s) return '<span class="muted">—</span>'; if (s.error) return k === 'spf' ? `<span class="small over">${esc(s.error)}</span>` : ''; return `<span class="badge ${s[k].ok ? 'ok' : 'err'}">${s[k].ok ? 'valid' : 'problem'}</span>`; };
    const check = async (d) => { try { state.set(d.domain, await rpc('mailadm.check', { domain: d.domain })); } catch (e) { state.set(d.domain, { error: e.message }); } };
    const manage = async (d) => {
      await check(d); t.update(rows); const s = state.get(d.domain); if (s.error) throw new Error(s.error);
      const part = (title, x, rec) => `<h3 class="section-title">${title} <span class="badge ${x.ok ? 'ok' : 'err'}">${x.ok ? 'valid' : 'problem'}</span></h3>${x.problem ? `<p>${esc(x.problem)}</p>` : ''}<dl class="kv small"><dt>Found</dt><dd class="mono">${x.found.length ? x.found.map(esc).join('<br>') : 'nothing'}</dd><dt>Suggested</dt><dd class="mono">${esc(rec)}: ${esc(x.expected || '—')}</dd></dl>`;
      const body = html(`<div>${s.hostedHere ? '' : '<div class="alert warn"><div>The DNS of this domain is hosted elsewhere. Add the suggested records at its DNS provider.</div></div>'}${part('SPF', s.spf, `${d.domain} TXT`)}${part('DKIM', s.dkim, `default._domainkey.${d.domain} TXT`)}${part('DMARC', s.dmarc, `_dmarc.${d.domain} TXT`)}${part('Reverse DNS (PTR)', s.ptr, s.ptr.ip)}
        <p class="small muted">The company that provides the server's IP address sets its reverse DNS.</p></div>`);
      const buttons = [{ label: 'Close', value: null }];
      if (s.hostedHere && !(s.spf.ok && s.dkim.ok && s.dmarc.ok)) buttons.push({ label: 'Repair SPF and DKIM', action: () => rpc('mailadm.repair', { domain: d.domain }) }, { label: 'Repair All, Add DMARC', cls: 'primary', action: () => rpc('mailadm.repair', { domain: d.domain, dmarc: true }) });
      if (await CP.modal({ title: d.domain, body, wide: true, buttons })) { CP.toast('DNS records updated'); await check(d); t.update(rows); }
    };
    const tools = onClick(html('<button type="button" class="btn sm primary">Check All</button>'), async () => { for (const d of rows) { if (!root.isConnected) return; await check(d); t.update(rows); } });
    const t = CP.table({ search: true, searchKeys: ['domain', 'account', 'owner'], tools, rows, empty: 'No domain receives mail on this server.', columns: [{ key: 'domain', label: 'Domain' }, { key: 'account', label: 'Username' },
      ...[['spf', 'SPF'], ['dkim', 'DKIM'], ['dmarc', 'DMARC'], ['ptr', 'PTR']].map(([key, label]) => ({ key, label, sort: false, render: (d) => badge(d, key) })),
      { key: 'x', label: '', sort: false, cls: 'actions', render: (d) => CP.actions([{ label: 'Manage', onClick: async (e) => { try { await CP.busy(e.currentTarget, () => manage(d)); } catch (x) { CP.fail(x); } } }]) }] });
    box.body.append(t); root.append(box);
  };

  // ---------- Filter Incoming Emails by Domain ----------
  CP.views.mail_domain_filter = async (root) => {
    const rows = await rpc('mailadm.blocked'); const add = panel('Block Domains');
    const f = html('<form><label class="f"><span>Domains, one per line</span><textarea name="add" rows="5" spellcheck="false" placeholder="spam-sender.example"></textarea><span class="f-help">Mail from these domains and their subdomains is refused. A top-level domain such as <code>zip</code> also works. The sender address can be forged, so this is not protection against a determined sender.</span></label><div class="btn-row"><button class="btn primary" type="submit">Block</button></div></form>');
    onSubmit(f, async (d) => { const list = d.add.split(/[\s,]+/).map((x) => x.replace(/^[@.]+/, '')).filter(Boolean); if (!list.length) throw Object.assign(new Error('Enter at least one domain'), { field: 'add' }); await rpc('mailadm.setBlocked', { add: list }); CP.toast('Saved'); reload(); });
    add.body.append(f); const box = panel(`Blocked Domains (${rows.length})`, { flush: true });
    const t = selectTable({ rows, key: 'domain', empty: 'No domains are blocked.', columns: [{ key: 'domain', label: 'Domain' }, { key: 'added', label: 'Added', render: (r) => esc(CP.date(r.added)) }],
      tools: onClick(html('<button type="button" class="btn sm danger">Unblock Selected</button>'), async () => { await rpc('mailadm.setBlocked', { remove: t.need() }); CP.toast('Saved'); reload(); }) });
    box.body.append(t); root.append(add, box);
  };

  // ---------- Greylisting ----------
  CP.views.greylisting = async (root) => {
    const d = await rpc('mailadm.grey', {}); const c = d.config;
    root.append(html('<p class="lead">Greylisting asks an unknown sender to try again in a few minutes. Real mail servers do; much spam software does not. The first message from a new sender arrives late.</p>'));
    CP.tabs(root, [
      { id: 'config', label: 'Configuration', render(p) {
        const f = html(`<form class="panel"><div class="pb">${d.running ? '' : '<div class="alert err"><div>The greylisting service is not running.</div></div>'}
          <label class="check f"><input type="checkbox" name="enabled" ${c.enabled ? 'checked' : ''}> Turn on greylisting</label>
          <div class="grid3"><label class="f"><span>Delay (seconds)</span><input type="number" name="delay" min="10" max="3600" value="${c.delay}"></label><label class="f"><span>Retry window (hours)</span><input type="number" name="window" min="1" max="72" value="${c.window}"></label><label class="f"><span>Remember senders (days)</span><input type="number" name="lifetime" min="1" max="365" value="${c.lifetime}"></label></div>
          <label class="f"><span>Trusted hosts, one IP address or range per line</span><textarea name="trusted" rows="6" spellcheck="false" placeholder="192.0.2.0/24 Office">${esc(c.trusted.map((t) => `${t.cidr} ${t.note}`.trim()).join('\n'))}</textarea><span class="f-help">Never delayed. Text after the address is a note.</span></label>
          <div class="f"><span class="f-label">Domains without greylisting</span><div class="priv-grid">${d.domains.map((x) => `<label class="check"><input type="checkbox" data-d="${esc(x)}" ${c.skipDomains.includes(x) ? 'checked' : ''}> ${esc(x)}</label>`).join('') || '<span class="muted">No mail domains yet.</span>'}</div></div>
          <div class="btn-row"><button class="btn primary" type="submit">Save</button></div></div></form>`);
        onSubmit(f, async (v) => {
          await rpc('mailadm.setGrey', { enabled: v.enabled, delay: Number(v.delay), window: Number(v.window), lifetime: Number(v.lifetime), skipDomains: CP.$$('[data-d]', f).filter((x) => x.checked).map((x) => x.dataset.d),
            trusted: v.trusted.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const [ip, ...note] = l.split(/\s+/); return { ip, note: note.join(' ') }; }) });
          CP.toast('Greylisting saved');
        });
        p.append(f);
      } },
      { id: 'report', label: 'Report', render: async (p) => {
        const r = await rpc('mailadm.grey', {}); const box = panel(`${r.known} known sender(s), ${r.waiting} waiting for a retry`, { flush: true });
        box.body.append(CP.table({ rows: r.entries, search: true, searchKeys: ['net', 'sender', 'rcpt'], empty: 'Nothing recorded yet.',
          tools: onClick(html('<button type="button" class="btn sm">Clear All</button>'), async () => { if (!(await CP.confirm('Clear greylisting records', 'All known senders are forgotten and will be delayed again. Continue?', { label: 'Clear', danger: true }))) return; await rpc('mailadm.clearGrey'); reload(); }),
          columns: [{ key: 'net', label: 'Network' }, { key: 'sender', label: 'From' }, { key: 'rcpt', label: 'To' }, { key: 'first', label: 'First Seen', render: (e) => esc(CP.date(e.first)) }, { key: 'last', label: 'Last Seen', render: (e) => esc(CP.date(e.last)) }, { key: 'passed', label: 'Status', render: (e) => (e.passed ? `<span class="badge ok">accepted</span> ${e.passed}` : `<span class="badge warn">waiting</span> ${e.tries}`) }] }));
        p.append(box);
      } }]);
  };

  // ---------- Repair Mailbox Permissions ----------
  CP.views.mail_permissions = async (root) => {
    const rows = await rpc('accounts.list'); const box = panel('', { flush: true }); const out = html('<div role="status"></div>');
    const t = selectTable({ rows, checked: rows.map((r) => r.username), columns: accountCols, empty: 'No accounts yet.', tools: onClick(html('<button type="button" class="btn sm primary">Repair Selected</button>'), async () => {
      const r = await rpc('mailadm.repairPerms', { usernames: t.need() }); const p = panel('Result', { flush: true });
      p.body.append(CP.table({ rows: r.results, columns: [{ key: 'username', label: 'Username' }, { key: 'owners', label: 'Owners Fixed' }, { key: 'modes', label: 'Permissions Fixed' }, { key: 'ok', label: 'Result', render: (x) => (x.ok ? '<span class="badge ok">done</span>' : `<span class="over">${esc(x.error)}</span>`) }] }));
      out.innerHTML = ''; out.append(p);
    }) });
    box.body.append(t); root.append(html('<p class="lead">Gives every file in the mail folders back to its account and makes it readable by that account only.</p>'), out, box);
  };

  // ---------- Spamd Startup Configuration ----------
  CP.views.spamd_config = async (root) => {
    const d = await rpc('mailadm.spamd'); const box = panel('Spam Scanner Processes');
    const num = (name, label, help, max) => `<label class="f"><span>${label}</span><input type="number" name="${name}" min="1" max="${max}" value="${d[name] === null ? '' : d[name]}" ${name === 'maxChildren' ? 'required' : 'placeholder="Default"'}><span class="f-help">${help}</span></label>`;
    const f = html(`<form><p>Service: <span class="badge ${d.active ? 'ok' : 'err'}">${d.active ? 'running' : 'stopped'}</span> <code>${esc(d.options || '')}</code></p><div class="grid2">
      ${num('maxChildren', 'Maximum processes', 'How many messages are checked at once. Each process needs about 100 MB of memory.', 50)}${num('maxConnPerChild', 'Messages per process', 'A process is replaced after this many messages.', 100000)}
      ${num('minSpare', 'Minimum idle processes', 'Kept ready for new messages.', 50)}${num('maxSpare', 'Maximum idle processes', 'Extra idle processes are stopped.', 50)}${num('timeoutChild', 'Time limit (seconds)', 'A check that takes longer is given up.', 3600)}</div><div class="btn-row"><button class="btn primary" type="submit">Save and Restart</button></div></form>`);
    onSubmit(f, async (v) => { await rpc('mailadm.setSpamd', Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x === '' ? null : Number(x)]))); CP.toast('Saved. The spam scanner was restarted.'); reload(); });
    box.body.append(f); root.append(box);
  };

  // ---------- Mail Statistics and Sent Summary ----------
  const period = (root, params, id) => { const s = html(`<label class="row small f">Period <select data-w="s">${[1, 7, 30].map((n) => `<option value="${n}" ${n === Number(params.days || 7) ? 'selected' : ''}>${n === 1 ? 'Last 24 hours' : `Last ${n} days`}</option>`).join('')}</select></label>`); $('select', s).onchange = (e) => CP.go(id, { days: e.target.value }); root.append(s); return Number(params.days || 7); };
  const since = (d) => html(`<p class="small muted">${d.oldest ? `From the mail log, which goes back to ${esc(CP.date(d.oldest))}.` : 'The mail log is empty.'}</p>`);
  CP.views.mail_statistics = async (root, params) => {
    const d = await rpc('mailadm.stats', { days: period(root, params, 'mail_statistics') });
    root.append(html(`<div class="stat-cards">${[['Delivered', d.total.sent], ['Received here', d.total.received], ['Delayed', d.total.deferred], ['Returned', d.total.bounced], ['Refused', d.total.rejected], ['Volume', CP.bytes(d.total.bytes)], ['Queue now', d.queue]].map(([l, x]) => `<div class="stat-card"><div class="v">${esc(x)}</div><div class="l">${l}</div></div>`).join('')}</div>`));
    const c = panel('Messages by Hour of Day'); root.append(c); CP.chart(c.body, { type: 'bar', series: [{ label: 'Messages', points: d.hours.map((n, h) => [`${h}:00`, n]) }], xLabel: 'Hour', yLabel: 'Messages', height: 200 });
    const table = (title, rows, columns) => { const p = panel(title, { flush: true }); p.body.append(CP.table({ rows, columns, empty: 'Nothing in this period.' })); return p; };
    root.append(table('By Day', d.byDay, [{ key: 'day', label: 'Day' }, { key: 'sent', label: 'Delivered' }, { key: 'deferred', label: 'Delayed' }, { key: 'bounced', label: 'Returned' }, { key: 'rejected', label: 'Refused' }]));
    const grid = html('<div class="grid2"></div>'); const two = [{ key: 'name', label: 'Name' }, { key: 'messages', label: 'Messages' }];
    grid.append(table('Top Senders', d.senders, two), table('Top Recipients', d.recipients, two), table('Top Remote Domains', d.remote, two), table('Reasons for Refusal', d.rejects, two)); root.append(grid, since(d));
  };
  CP.views.mail_sent = async (root, params) => {
    const d = await rpc('mailadm.sent', { days: period(root, params, 'mail_sent') }); const box = panel('', { flush: true });
    const detail = (g) => CP.modal({ title: `Senders of ${g.name}`, body: CP.table({ rows: g.senders, columns: [{ key: 'sender', label: 'Sender' }, { key: 'messages', label: 'Messages' }] }), wide: true, buttons: [{ label: 'Close', value: null }] });
    box.body.append(CP.table({ rows: d.groups, search: true, searchKeys: ['name', 'domain', 'owner'], empty: 'Nobody on this server sent mail in this period.', columns: [{ key: 'name', label: 'User' }, { key: 'domain', label: 'Domain' }, { key: 'owner', label: 'Owner' }, { key: 'sent', label: 'Delivered' }, { key: 'failed', label: 'Failed' }, { key: 'deferred', label: 'Delayed' }, { key: 'bytes', label: 'Volume', render: (g) => CP.bytes(g.bytes) },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (g) => CP.actions([{ label: 'Senders', onClick: () => detail(g) }]) }] }));
    root.append(box, since(d));
  };
}());
