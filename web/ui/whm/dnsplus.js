'use strict';
// Admin panel: DNS maintenance, email records and routing, parked and forwarded domains.
(function () {
  const { $, $$, esc, html, rpc, srv } = CP;
  const ok = (x, yes = 'Yes', no = 'No') => `<span class="badge ${x ? 'ok' : 'warn'}">${x ? yes : no}</span>`;

  CP.views.hostname_a_entry = async (root) => {
    const h = await rpc('dnsadmin.hostname');
    root.append(html(`<div class="alert ${h.ok ? 'ok' : 'info'}">${h.ok ? 'The record exists on this server.' : 'This server has no A record for its own hostname.'}</div>`), srv.panel('Hostname record', `<dl class="kv"><dt>Hostname</dt><dd class="mono">${esc(h.hostname)}</dd><dt>Address</dt><dd class="mono">${esc(h.ip)}</dd><dt>Zone on this server</dt><dd>${esc(h.zone || 'None: one is created for the hostname')}</dd><dt>Record here</dt><dd>${esc(h.records.join(', ') || 'None')}</dd><dt>Public DNS answers</dt><dd>${esc(h.publicAnswer.join(', ') || 'Nothing')}</dd></dl>
      <p class="small muted">The public answer comes from the nameservers the domain is registered with. If they are not this server, add the same A record there.</p>`));
    if (!h.ok) root.append(CP.actions([{ label: 'Add the Record', cls: 'primary', onClick: (e) => srv.act(e, () => rpc('dnsadmin.addHostname')).then((r) => { if (r) { CP.toast(r.message); CP.route(); } }) }]));
  };

  CP.views.email_dns_manager = async (root) => {
    const list = await rpc('dnsadmin.emailDomains');
    root.append(html('<p>Mail programs such as Outlook and Thunderbird can find their settings through DNS. New domains get these records by themselves; add them to older domains here.</p>'),
      CP.actions([{ label: 'Add Automatic Setup Records', onClick: (e) => srv.act(e, () => rpc('dnsadmin.addMailSetup')).then((r) => (r ? srv.showLog('Automatic setup records', r.log) : null)) }]));
    const edit = async (d) => {
      const body = html(`<form><label class="f"><span>Mail servers (MX)</span><textarea name="mx" class="mono" rows="3">${esc(d.mx.map((m) => m.replace(/\.$/, '')).join('\n'))}</textarea><span class="f-help">One per line: priority and host, for example "10 mail.example.com". The lowest number is tried first.</span></label>
        <label class="f"><span>SPF</span><input type="text" class="mono" name="spf" value="${esc(d.spf[0] || d.expectedSpf)}"><span class="f-help">Servers that may send mail for the domain.${d.spf.length > 1 ? ' The zone has more than one SPF record, which makes all of them invalid. Saving keeps only this one.' : ''}</span></label>
        <label class="f"><span>DMARC</span><input type="text" class="mono" name="dmarc" value="${esc(d.dmarc[0] || 'v=DMARC1; p=none')}"><span class="f-help">What receivers do with mail that fails the checks: p=none, p=quarantine or p=reject.</span></label>
        <label class="check"><input type="checkbox" name="publishDkim" ${d.dkim.matches ? '' : 'checked'}> Publish the DKIM key of this server</label></form>`);
      const done = await CP.modal({ title: `Email records of ${d.domain}`, body, wide: true, buttons: [{ label: 'Cancel', value: false }, { label: 'Save', cls: 'primary', action: async (b) => {
        const x = CP.formData(b);
        const mx = x.mx.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const m = l.match(/^(\d+)\s+(\S+)$/); if (!m) { const e = new Error('Write each mail server as "10 mail.example.com"'); e.field = 'mx'; throw e; } return { priority: Number(m[1]), host: m[2] }; });
        await rpc('dnsadmin.setEmailRecords', { domain: d.domain, mx, spf: x.spf, dmarc: x.dmarc, publishDkim: x.publishDkim }); return true;
      } }] });
      if (done) { CP.toast('Records saved'); CP.route(); }
    };
    root.append(srv.tablePanel('Domains', { search: true, rows: list, empty: 'There are no domains.', columns: [{ key: 'domain', label: 'Domain' }, { key: 'mx', label: 'MX', render: (d) => (d.zone ? esc(d.mx.join(', ') || 'None') : 'DNS is hosted elsewhere') }, { key: 'spf', label: 'SPF', render: (d) => (d.zone ? ok(d.spf.length === 1, 'Valid', d.spf.length ? 'Several' : 'Missing') : '') },
      { key: 'dkim', label: 'DKIM', render: (d) => (d.zone ? ok(d.dkim.matches, 'Valid', d.dkim.present ? 'Different key' : 'Missing') : '') }, { key: 'dmarc', label: 'DMARC', render: (d) => (d.zone ? ok(d.dmarc.length === 1, 'Valid', d.dmarc.length ? 'Several' : 'Missing') : '') }, { key: 'x', label: '', sort: false, cls: 'actions', render: (d) => (d.zone ? CP.actions([{ label: 'Edit', onClick: () => edit(d) }]) : '') }] }));
  };

  CP.views.email_routing_whm = async (root) => {
    const list = await rpc('dnsadmin.routing');
    const names = { auto: 'Automatic (follow the MX records)', local: 'Local (mailboxes on this server)', remote: 'Remote (another server handles email)' };
    root.append(html('<p>Decides whether mail sent from this server to a domain is put in a local mailbox or delivered to the domain\'s mail servers.</p>'), srv.tablePanel('Email routing', { search: true, rows: list, empty: 'There are no domains.', columns: [{ key: 'domain', label: 'Domain' }, { key: 'account', label: 'Account' }, { key: 'mx', label: 'MX records', render: (d) => esc(d.mx ? d.mx.join(', ') || 'None' : 'DNS is hosted elsewhere') },
      { key: 'routing', label: 'Routing', render: (d) => {
        const s = html(`<select aria-label="Routing of ${esc(d.domain)}">${Object.entries(names).map(([k, t]) => `<option value="${k}" ${k === d.routing ? 'selected' : ''}>${t}</option>`).join('')}</select>`);
        s.onchange = async () => { s.disabled = true; try { await rpc('dnsadmin.setRouting', { domain: d.domain, routing: s.value }); d.routing = s.value; CP.toast('Routing saved'); } catch (e) { s.value = d.routing; CP.fail(e); } s.disabled = false; };
        return s;
      } }] }));
  };

  CP.views.enable_dkim_spf = async (root) => {
    const s = await rpc('dnsadmin.authStatus');
    if (!s.available) { root.append(html('<div class="alert warn">The mail server is not installed.</div>')); return; }
    const todo = s.domains.filter((d) => d.hosted && !(d.dkim && d.spf)).length;
    const b = CP.actions([{ label: 'Enable for All Domains', cls: 'primary', onClick: (e) => srv.act(e, () => rpc('dnsadmin.enableAuth')).then(async (r) => { if (r) { await srv.showLog('DKIM and SPF', r.log); CP.route(); } }) }]);
    root.append(html(`<p>DKIM signs outgoing mail and SPF lists the servers that may send it. Without them, other providers often treat mail as spam. ${todo ? `<b>${todo}</b> domain(s) are incomplete.` : 'All domains hosted here are complete.'} An SPF record that already exists is not changed.</p>`), b,
      srv.tablePanel('Domains', { search: true, rows: s.domains, empty: 'There are no email domains.', columns: [{ key: 'domain', label: 'Domain' }, { key: 'account', label: 'Account' }, { key: 'dkim', label: 'DKIM', render: (d) => (d.hosted ? ok(d.dkim) : 'DNS is hosted elsewhere') }, { key: 'spf', label: 'SPF', render: (d) => (d.hosted ? ok(d.spf) : '') }] }));
  };

  CP.views.nameserver_report = async (root) => {
    const draw = async (pub) => {
      const r = await rpc('dnsadmin.nsReport', { public: pub }); root.innerHTML = '';
      root.append(srv.tablePanel('Nameservers', { rows: r.servers, columns: [{ key: 'name', label: 'Nameserver', cls: 'mono' }, { key: 'configured', label: 'Set on this server', render: (s) => (s.configured ? 'Yes' : 'No') }, { key: 'zones', label: 'Zones' }, { key: 'local', label: 'A record here', render: (s) => esc(s.local.join(', ') || 'None') }, { key: 'public', label: 'Public DNS', render: (s) => esc(s.public.join(', ') || 'Does not resolve') }, { key: 'here', label: 'Points here', render: (s) => ok(s.here) }] }),
        srv.tablePanel('Zones', { search: true, rows: r.zones, empty: 'There are no zones.', columns: [{ key: 'zone', label: 'Zone' }, { key: 'account', label: 'Account', render: (z) => esc(z.account || 'Server') }, { key: 'ns', label: 'NS records here', render: (z) => esc(z.ns.join(', ')) },
          ...(pub ? [{ key: 'delegated', label: 'Registered with', render: (z) => `${esc(z.delegated.join(', ') || 'Nothing')} ${ok(z.delegated.length && z.delegated.every((n) => z.ns.includes(n)), 'Matches', 'Different')}` }] : [])] }));
      if (!pub) root.append(CP.actions([{ label: 'Compare with Public DNS', onClick: (e) => srv.act(e, () => draw(true)) }]));
    };
    await draw(false);
  };

  CP.views.park_domain = async (root) => {
    const [list, accts] = await Promise.all([rpc('dnsadmin.parked'), rpc('accounts.list')]);
    if (accts.length) {
      const f = html('<form></form>');
      f.append(srv.panel('Park a domain', `<p>A parked domain shows the main website of an account under another name.</p><div class="grid2"><label class="f"><span>Domain</span><input type="text" name="domain" placeholder="example.net"></label><label class="f"><span>On top of</span><select name="account">${accts.map((a) => `<option value="${esc(a.username)}">${esc(a.domain)} (${esc(a.username)})</option>`).join('')}</select></label></div><div class="btn-row"><button class="btn primary" type="submit">Park Domain</button></div>`));
      srv.submit(f, (d) => rpc('dnsadmin.park', d), () => { CP.toast('Domain parked'); CP.route(); }); root.append(f);
    }
    root.append(srv.tablePanel('Parked domains', { search: true, rows: list, empty: 'No domains are parked.', columns: [{ key: 'domain', label: 'Domain' }, { key: 'main', label: 'Shows' }, { key: 'account', label: 'Account' }, { key: 'x', label: '', sort: false, cls: 'actions', render: (d) => CP.actions([{ label: 'Remove', cls: 'danger', onClick: async (e) => {
      const ev = { currentTarget: e.currentTarget };
      if (await CP.confirm('Remove parked domain', `Remove <b>${esc(d.domain)}</b> with its DNS zone and email settings?`, { label: 'Remove', danger: true }) && await srv.act(ev, () => rpc('dnsadmin.unpark', { domain: d.domain }), 'Domain removed')) CP.route();
    } }]) }] }));
  };

  CP.views.dns_cleanup = async (root) => {
    const d = await rpc('dnsadmin.cleanupList');
    if (!d.zones.length && !d.files.length) { root.append(html('<div class="alert ok">There is nothing to clean up: every zone belongs to a domain on this server.</div>')); return; }
    const f = html('<form></form>');
    f.append(srv.panel('Zones that no domain uses', `<p>Check the list first. A zone may have been added by hand for a website somewhere else.</p><div class="t-wrap"><table class="t"><thead><tr><th></th><th>Zone</th><th>Created</th><th>Why it is listed</th></tr></thead><tbody>${d.zones.map((z) => `<tr><td><input type="checkbox" data-zone="${esc(z.zone)}" aria-label="Delete ${esc(z.zone)}" ${z.keep ? 'disabled' : ''}></td><td class="mono">${esc(z.zone)}</td><td>${esc(CP.date(z.created))}</td><td>${esc(z.keep ? `${z.keep}: it is kept` : z.reason)}</td></tr>`).join('')}</tbody></table></div>
      ${d.files.length ? `<label class="check"><input type="checkbox" name="files" checked> Remove ${d.files.length} zone file(s) that BIND does not use</label>` : ''}<div class="btn-row"><button class="btn danger" type="submit">Delete Selected</button></div>`));
    srv.submit(f, async (x) => {
      const zones = $$('[data-zone]:checked', f).map((c) => c.dataset.zone);
      if (!zones.length && !x.files) throw new Error('Choose what to delete');
      if (!await CP.confirm('Clean up DNS', `Delete ${zones.length} zone(s)${x.files ? ` and ${d.files.length} unused file(s)` : ''}?`, { label: 'Delete', danger: true })) return false;
      return rpc('dnsadmin.cleanup', { zones, files: !!x.files });
    }, async (r) => { await srv.showLog('DNS cleanup', r.log); CP.route(); });
    root.append(f);
  };

  CP.views.zone_ttl = async (root) => {
    const list = await rpc('dnsadmin.ttls');
    if (!list.length) { root.append(html('<div class="alert info">There are no zones.</div>')); return; }
    const f = html('<form></form>');
    f.append(srv.panel('Set the TTL of zones', `<p>The TTL is how long other servers remember an answer. Lower it a day before you move a website, and raise it afterwards.</p><div class="grid2"><label class="f"><span>New TTL</span><div class="input-group"><input type="number" name="ttl" min="60" max="604800" value="14400"><span class="addon">seconds</span></div></label></div>
      <label class="check"><input type="checkbox" name="apexNs"> Also change the nameserver (NS) records</label>
      <div class="t-wrap"><table class="t"><thead><tr><th><input type="checkbox" class="all" aria-label="Select all zones"></th><th>Zone</th><th>Account</th><th>Current TTL</th><th>Records</th></tr></thead><tbody>${list.map((z) => `<tr><td><input type="checkbox" data-zone="${esc(z.zone)}" aria-label="${esc(z.zone)}"></td><td>${esc(z.zone)}</td><td>${esc(z.account || 'Server')}</td><td>${z.lo === z.hi ? z.lo : `${z.lo} to ${z.hi}`}</td><td>${z.records}</td></tr>`).join('')}</tbody></table></div><div class="btn-row"><button class="btn primary" type="submit">Set TTL</button></div>`));
    $('.all', f).onchange = (e) => $$('[data-zone]', f).forEach((c) => { c.checked = e.target.checked; });
    srv.submit(f, (d) => { const zones = $$('[data-zone]:checked', f).map((c) => c.dataset.zone); if (!zones.length) throw new Error('Choose at least one zone'); return rpc('dnsadmin.setTtl', { zones, ttl: Number(d.ttl), apexNs: d.apexNs }); }, async (r) => { if (r.failed.length) await srv.showLog('Some zones were not changed', r.failed); CP.toast(`Changed ${r.changed} zone(s)`); CP.route(); });
    root.append(f);
  };

  CP.views.domain_forwarding = async (root) => {
    const d = await rpc('dnsadmin.forwards');
    if (d.domains.length) {
      const f = html('<form></form>');
      f.append(srv.panel('Forward a domain', `<div class="grid2"><label class="f"><span>Domain</span><select name="domain">${d.domains.map((x) => `<option value="${esc(x.domain)}">${esc(x.domain)} (${esc(x.account)})</option>`).join('')}</select></label><label class="f"><span>Forward to</span><input type="url" name="url" placeholder="https://example.com"></label>
        <label class="f"><span>Type</span><select name="code"><option value="301">Permanent (301)</option><option value="302">Temporary (302)</option></select></label><label class="f"><span>What is forwarded</span><select name="whole"><option value="1">The whole domain, keeping the rest of each address</option><option value="">Only the home page</option></select></label></div><div class="btn-row"><button class="btn primary" type="submit">Forward</button></div>`));
      srv.submit(f, (x) => rpc('dnsadmin.addForward', { domain: x.domain, url: x.url, code: Number(x.code), wholeDomain: !!x.whole }), () => { CP.toast('Domain forwarded'); CP.route(); }); root.append(f);
    }
    root.append(srv.tablePanel('Forwarding and redirects', { search: true, rows: d.redirects, empty: 'Nothing is forwarded.', columns: [{ key: 'domain', label: 'Domain', render: (r) => esc(`${r.domain === '*' ? 'All domains' : r.domain}${r.path}`) }, { key: 'target', label: 'Goes to' }, { key: 'code', label: 'Type', render: (r) => (r.code === 301 ? 'Permanent' : 'Temporary') }, { key: 'account', label: 'Account' },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (r) => CP.actions([{ label: 'Remove', cls: 'danger', onClick: (e) => srv.act(e, () => rpc('dnsadmin.removeForward', { id: r.id }), 'Removed').then((x) => x && CP.route()) }]) }] }));
  };

  CP.views.dns_sync = async (root) => {
    const out = html('<div></div>');
    root.append(srv.panel('Rebuild the DNS server\'s files', '<p>Writes every zone again from the panel\'s database, reloads the DNS server and checks that it answers with the new data. Changes made by hand in the zone files are replaced.</p><p class="small muted">This server does not copy zones to other nameservers.</p>'), CP.actions([{ label: 'Synchronize Now', cls: 'primary', onClick: (e) => srv.act(e, () => rpc('dnsadmin.sync')).then((r) => {
      if (!r) return; const bad = [...r.failed, ...r.notServed.map((z) => `${z}: the DNS server does not answer with the new data`)];
      out.innerHTML = ''; out.append(html(`<div class="alert ${bad.length ? 'err' : 'ok'}">${bad.length ? `${bad.length} problem(s)` : `All ${r.zones} zones are written and served.`}</div>`)); if (bad.length) out.append(html(`<pre class="log">${esc(bad.join('\n'))}</pre>`));
    }) }]), out);
  };
}());
