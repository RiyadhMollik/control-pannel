'use strict';
// Admin panel: hostname, resolvers, services and their settings, service certificates, and IP addresses.
(function () {
  const { $, $$, esc, html, rpc, srv } = CP;

  CP.views.change_hostname = async (root) => {
    const h = await rpc('network.hostname');
    const right = h.resolvesTo.includes(h.sharedIp);
    const f = html('<form></form>');
    f.append(srv.panel('Hostname', `<dl class="kv"><dt>Current hostname</dt><dd class="mono">${esc(h.hostname)}</dd><dt>Points to</dt><dd>${h.resolvesTo.length ? esc(h.resolvesTo.join(', ')) : 'Nothing: it does not resolve in DNS'} <span class="badge ${right ? 'ok' : 'warn'}">${right ? 'This server' : 'Not this server'}</span></dd></dl>
      <label class="f"><span>New Hostname</span><input type="text" class="mono" name="hostname" placeholder="server1.example.com" autocomplete="off"><span class="f-help">Use a name that no website uses. The mail server, the hosts file, self-signed service certificates and the DNS record on this server are updated with it.</span></label>
      <div class="btn-row"><button class="btn primary" type="submit">Change Hostname</button></div>`));
    srv.submit(f, async (d) => (await CP.confirm('Change the hostname', `Change the hostname to <b>${esc(d.hostname)}</b>? Email is interrupted for a moment, and the panel restarts if its certificate changes.`, { label: 'Change Hostname' }) ? rpc('network.setHostname', d) : false),
      async (r) => { await srv.showLog('Hostname changed', r.log); CP.route(); });
    root.append(f);
  };

  CP.views.resolver_config = async (root) => {
    const r = await rpc('network.resolvers');
    const f = html('<form></form>');
    f.append(srv.panel('Resolvers', `<p>The server asks these DNS servers when it looks up other names. Each one is tested before anything changes.</p><div class="grid2">${[0, 1, 2].map((i) => `<label class="f"><span>${['Primary', 'Secondary', 'Third'][i]} Resolver${i ? ' (optional)' : ''}</span><input type="text" class="mono" data-server value="${esc(r.servers[i] || '')}"></label>`).join('')}
      <label class="f"><span>Search Domains (optional)</span><input type="text" class="mono" name="search" value="${esc(r.search.join(' '))}"></label></div><div class="btn-row"><button class="btn primary" type="submit">Test and Save</button></div>`));
    srv.submit(f, (d) => rpc('network.setResolvers', { servers: $$('[data-server]', f).map((x) => x.value.trim()).filter(Boolean), search: srv.lines(d.search) }), () => { CP.toast('Resolvers changed'); CP.route(); });
    root.append(srv.tablePanel(`In use (${r.managedBy})`, { rows: r.status, columns: [{ key: 'server', label: 'Server', cls: 'mono' }, { key: 'ok', label: 'Status', render: (x) => (x.ok ? '<span class="badge ok">Answers</span>' : `<span class="badge err">Failed</span> ${esc(x.why)}`) }, { key: 'ms', label: 'Time', render: (x) => `${x.ms} ms` }] }), f);
  };

  CP.views.service_manager = async (root) => {
    const list = await rpc('services.manager');
    const set = async (e, s, change, msg) => { if (await srv.act(e, () => rpc('services.set', { unit: s.unit, ...change }), msg)) CP.route(); };
    root.append(html('<p>A monitored service that crashes is started again within a minute, and the contacts in <a href="#/contact_manager">Contact Manager</a> are told. A service you stop yourself stays stopped.</p>'), srv.tablePanel('Services', { search: true, rows: list.filter((s) => s.installed), columns: [
      { key: 'label', label: 'Service', render: (s) => `<b>${esc(s.label)}</b><br><span class="small muted mono">${esc(s.unit)}</span>` },
      { key: 'active', label: 'Status', render: (s) => `<span class="badge ${s.active === 'active' ? 'ok' : s.active === 'failed' ? 'err' : 'warn'}">${esc(s.active)}</span>` },
      { key: 'enabled', label: 'Enabled', render: (s) => (s.enabled === 'enabled' ? 'Yes' : 'No') },
      { key: 'monitored', label: 'Monitored', render: (s) => (s.monitored ? 'Yes' : 'No') },
      { key: 'lastRestart', label: 'Last automatic restart', render: (s) => esc(CP.date(s.lastRestart)) },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (s) => CP.actions([
        !s.locked && { label: s.enabled === 'enabled' ? 'Disable' : 'Enable', cls: s.enabled === 'enabled' ? 'danger' : '', onClick: async (e) => {
          const ev = { currentTarget: e.currentTarget }; const on = s.enabled !== 'enabled';
          if (on || await CP.confirm(`Disable ${esc(s.label)}`, 'The service stops now and does not start with the server. Everything that depends on it stops working.', { label: 'Disable', danger: true })) set(ev, s, { enabled: on }, on ? 'Service enabled' : 'Service disabled');
        } },
        { label: s.monitored ? 'Stop Monitoring' : 'Monitor', onClick: (e) => set(e, s, { monitored: !s.monitored }, 'Saved') },
      ]) },
    ] }));
  };

  CP.views.apache_config = async (root) => {
    const a = await rpc('conf.apache');
    CP.tabs(root, [
      { id: 'global', label: 'Global Settings', render: (p) => { p.append(srv.settingsForm('Global settings', a.fields, (values) => rpc('conf.setApache', { values }), '<p>Apache runs PHP and .htaccess files behind nginx. Changes are tested first, then Apache restarts.</p>')); } },
      { id: 'include', label: 'Include Editor', render: (p) => {
        for (const [place, title, help] of [['pre', 'Before the websites', 'Read before the virtual hosts.'], ['post', 'After the websites', 'Read last, after all virtual hosts.']]) {
          const f = html('<form></form>');
          f.append(srv.panel(title, `<label class="f"><span>${esc(help)}</span><textarea name="content" class="mono" rows="10" spellcheck="false">${esc(a.includes[place])}</textarea><span class="f-help">Any Apache directive. If the configuration test fails, nothing is changed.</span></label><div class="btn-row"><button class="btn primary" type="submit">Test and Save</button></div>`));
          srv.submit(f, (d) => rpc('conf.setApacheInclude', { place, content: d.content }), 'Saved, Apache reloaded'); p.append(f);
        }
      } },
      { id: 'modules', label: 'Loaded Modules', render: (p) => { p.append(srv.tablePanel(`Modules (${a.modules.length})`, { search: true, rows: a.modules.map((m) => ({ m })), columns: [{ key: 'm', label: 'Module', cls: 'mono' }] })); } },
    ]);
  };

  const TLS = { 0: 'Off: passwords travel unencrypted', 1: 'Optional', 2: 'Required for logging in', 3: 'Required for logging in and files' };
  CP.views.ftp_config = async (root) => {
    const c = await rpc('conf.ftp');
    if (!c.installed) { root.append(html('<div class="alert warn">The FTP server is not installed.</div>')); return; }
    const fields = c.fields.map((f) => (f.id === 'TLS' ? { ...f, options: f.options.map((o) => ({ value: o, label: TLS[o] })) } : f));
    root.append(srv.settingsForm('FTP server', fields, (values) => rpc('conf.setFtp', { values }), '<p>The FTP server restarts with the new settings. Transfers in progress are cut off.</p>'));
  };
  CP.views.mailserver_config = async (root) => {
    const c = await rpc('conf.mail');
    if (!c.installed) { root.append(html('<div class="alert warn">The mail server is not installed.</div>')); return; }
    root.append(srv.settingsForm('Mailboxes (IMAP and POP3)', c.fields, (values) => rpc('conf.setMail', { values }), '<p>The settings are tested, then the mailbox server restarts. Limits for sending and receiving mail are in <a href="#/tweak_settings">Tweak Settings</a>.</p>'));
  };

  CP.views.service_ssl = async (root) => {
    const s = await rpc('servicessl.list');
    root.append(srv.tablePanel(`Certificates for ${s.hostname}`, { rows: s.services.filter((x) => x.installed), columns: [
      { key: 'label', label: 'Service' }, { key: 'names', label: 'Names', render: (x) => esc(x.names.join(', ')) },
      { key: 'issuer', label: 'Issuer', render: (x) => (x.selfSigned ? 'Self-signed' : esc(x.issuer)) }, { key: 'notAfter', label: 'Expires', render: (x) => esc(CP.date(x.notAfter)) },
      { key: 'problem', label: 'Status', render: (x) => (x.problem ? `<span class="badge err">Problem</span> ${esc(x.problem)}` : x.selfSigned ? '<span class="badge warn">Browsers show a warning</span>' : '<span class="badge ok">Valid</span>') },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (x) => CP.actions([{ label: 'Reset', onClick: async (e) => {
        const ev = { currentTarget: e.currentTarget };
        if (await CP.confirm('Reset certificate', `Replace the certificate of <b>${esc(x.label)}</b> with a new self-signed one?`, { label: 'Reset', danger: true }) && await srv.act(ev, () => rpc('servicessl.reset', { service: x.id }), 'New certificate installed')) setTimeout(CP.route, x.id === 'panel' ? 4000 : 0);
      } }]) },
    ] }));
    const f = html('<form></form>');
    f.append(srv.panel('Install a certificate', `<div class="f"><span class="f-label">Services</span>${s.services.filter((x) => x.installed).map((x) => `<label class="check"><input type="checkbox" data-service="${x.id}" checked> ${esc(x.label)}</label>`).join(' ')}</div>
      <label class="f"><span>Certificate (CRT)</span><textarea name="certContent" class="mono" rows="6" spellcheck="false" placeholder="-----BEGIN CERTIFICATE-----"></textarea></label>
      <label class="f"><span>Private Key</span><textarea name="key" class="mono" rows="6" spellcheck="false" autocomplete="off"></textarea><span class="f-help">Leave it empty to use the matching key from <a href="#/ssl_storage">SSL Storage Manager</a>.</span></label>
      <label class="f"><span>Certificate Authority Bundle (optional)</span><textarea name="chainContent" class="mono" rows="4" spellcheck="false"></textarea></label><div class="btn-row"><button class="btn primary" type="submit">Install</button></div>`));
    srv.submit(f, async (d) => { const services = $$('[data-service]:checked', f).map((x) => x.dataset.service); if (!services.length) throw new Error('Choose at least one service'); await rpc('servicessl.install', { services, ...d }); return services; },
      (services) => { CP.toast(services.includes('panel') ? 'Installed. The panel restarts now; you may need to log in again.' : 'Installed'); setTimeout(CP.route, services.includes('panel') ? 4000 : 0); });
    root.append(f);
  };

  // ---------- IP functions ----------
  const status = (a) => [a.primary && 'Primary', a.shared && 'Shared', a.reserved && 'Reserved', a.external && 'Outside this server (NAT)', a.missing && 'Not active'].filter(Boolean).map((x) => `<span class="badge ${x === 'Not active' ? 'err' : x === 'Reserved' ? 'warn' : 'info'}">${x}</span>`).join(' ') || '<span class="badge ok">Free</span>';
  CP.views.ip_list = async (root) => {
    const d = await rpc('ip.list');
    root.append(srv.tablePanel('IP addresses', { search: true, rows: d.addresses, columns: [
      { key: 'ip', label: 'Address', cls: 'mono', render: (a) => esc(a.prefix ? `${a.ip}/${a.prefix}` : a.ip) }, { key: 'iface', label: 'Interface', render: (a) => esc(a.iface || '—') },
      { key: 'st', label: 'Status', sort: false, render: status }, { key: 'n', label: 'Accounts', sort: false, render: (a) => String(a.sites.length) },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (a) => (a.deletable ? CP.actions([{ label: 'Delete', cls: 'danger', onClick: async (e) => {
        const ev = { currentTarget: e.currentTarget };
        if (await CP.confirm('Delete IP address', `Remove <b>${esc(a.ip)}</b> from this server?`, { label: 'Delete', danger: true }) && await srv.act(ev, () => rpc('ip.delete', { ip: a.ip }), 'Address removed')) CP.route();
      } }]) : `<span class="small muted">${esc(a.why)}</span>`) },
    ] }), html('<p><a class="btn" href="#/ip_add">Add a New IP Address</a></p>'));
  };
  CP.views.ip_add = async (root) => {
    const d = await rpc('ip.list');
    const f = html('<form></form>');
    f.append(srv.panel('New address', `<label class="f"><span>IP Address or Range</span><input type="text" class="mono" name="addresses" placeholder="192.0.2.10 or 192.0.2.10-20"><span class="f-help">Only add addresses your provider gave you. An address that another device answers for is refused.</span></label>
      <div class="grid2"><label class="f"><span>Prefix Length</span><input type="number" name="prefix" min="8" max="128" placeholder="32 (IPv4) or 128 (IPv6)"><span class="f-help">24 is the netmask 255.255.255.0. Leave it empty for a single address.</span></label>
      <label class="f"><span>Network Interface</span><select name="iface">${d.interfaces.map((i) => `<option ${i === d.defaultInterface ? 'selected' : ''}>${esc(i)}</option>`).join('')}</select></label></div>
      <label class="check"><input type="checkbox" name="reserve"> Reserve these addresses, so no account can be moved to them</label><div class="btn-row"><button class="btn primary" type="submit">Add</button></div>`));
    srv.submit(f, (x) => rpc('ip.add', { addresses: x.addresses, iface: x.iface, reserve: x.reserve, ...(x.prefix && { prefix: Number(x.prefix) }) }), (r) => { CP.toast(`Added ${r.added.join(', ')}`); CP.go('ip_list'); });
    root.append(f, html('<p class="small muted">The panel puts added addresses back after a restart. The network configuration files of the system are not changed.</p>'));
  };
  CP.views.ipv6_sites = async (root) => {
    const d = await rpc('ipv6.list');
    root.append(html('<p class="lead">Websites keep their IPv4 address. With an IPv6 address too, the server adds a matching AAAA record to every DNS name that points to the account.</p>'));
    if (!d.addresses.length) { root.append(html('<div class="alert warn">This server has no public IPv6 address yet. <a href="#/ip_add">Add the one your provider gave you</a>, with prefix length 64 if you have a whole network.</div>')); if (!d.accounts.some((a) => a.ip)) return; }
    const f = html('<form></form>'); const t = CP.table({ search: true, empty: 'There are no accounts yet.', rows: d.accounts, columns: [{ key: 'c', label: '', sort: false, render: (a) => `<input type="checkbox" data-user="${esc(a.username)}" aria-label="${esc(a.domain)}">` },
      { key: 'domain', label: 'Domain' }, { key: 'username', label: 'User' }, { key: 'ip4', label: 'IPv4', cls: 'mono' }, { key: 'ip', label: 'IPv6', cls: 'mono', render: (a) => esc(a.ip || '—') }] });
    const p = srv.panel('Accounts', ''); $('.pb', p).append(t); f.append(p, srv.panel('Address', `<label class="f"><span>What to do</span><select name="mode">${d.addresses.length ? '<option value="shared">Use one address for all chosen accounts</option><option value="own">Give each account an address of its own</option>' : ''}<option value="none">Remove the IPv6 address</option></select></label>
      ${d.addresses.length ? `<label class="f"><span>Address, or the network to take new ones from</span><select name="ip" class="mono">${d.addresses.map((a) => `<option value="${esc(a.ip)}">${esc(a.ip)}/${a.prefix}</option>`).join('')}</select></label>` : ''}<div class="btn-row"><button class="btn primary" type="submit">Apply</button></div>`));
    srv.submit(f, (x) => { const usernames = $$('[data-user]:checked', f).map((c) => c.dataset.user); if (!usernames.length) throw new Error('Choose at least one account'); return rpc('ipv6.assign', { usernames, mode: x.mode, ...(x.mode !== 'none' && { ip: x.ip }) }); }, (r) => { CP.toast(`${r.done} account(s) changed`); if (r.notes.length) CP.fail(new Error(r.notes.join('; '))); CP.route(); });
    root.append(f);
  };
  CP.views.ip_usage = async (root) => {
    const d = await rpc('ip.list');
    root.append(srv.tablePanel('Usage', { search: true, searchKeys: ['ip', 'names'], rows: d.addresses.map((a) => ({ ...a, names: a.sites.map((s) => s.domain).join(' ') })), columns: [
      { key: 'ip', label: 'Address', cls: 'mono' }, { key: 'st', label: 'Status', sort: false, render: status },
      { key: 'names', label: 'Websites', render: (a) => (a.sites.length ? a.sites.map((s) => `${esc(s.domain)} <span class="muted small">(${esc(s.username)})</span>`).join('<br>') : 'None') }, { key: 'records', label: 'DNS records' },
    ] }));
  };
  CP.views.ip_reserved = async (root) => {
    const d = await rpc('ip.list');
    root.append(html('<p>No account can be moved to a reserved address. Accounts that already use it stay.</p>'), srv.tablePanel('Reserved addresses', { rows: d.addresses.filter((a) => !a.shared), empty: 'This server only has its shared address, which cannot be reserved.', columns: [
      { key: 'ip', label: 'Address', cls: 'mono' }, { key: 'reserved', label: 'Reserved', render: (a) => (a.reserved ? '<span class="badge warn">Yes</span>' : 'No') }, { key: 'reason', label: 'Reason' },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (a) => CP.actions([{ label: a.reserved ? 'Release' : 'Reserve', onClick: async (e) => {
        const ev = { currentTarget: e.currentTarget }; let reason = '';
        if (!a.reserved) { const b = html('<label class="f"><span>Reason (optional)</span><input type="text" name="reason" maxlength="200"></label>'); const box = html('<div></div>'); box.append(b); if (!await CP.modal({ title: `Reserve ${a.ip}`, body: box, buttons: [{ label: 'Cancel', value: false }, { label: 'Reserve', cls: 'primary', value: true }] })) return; reason = $('input', b).value; }
        if (await srv.act(ev, () => rpc('ip.setReserved', { ip: a.ip, reserved: !a.reserved, reason }), 'Saved')) CP.route();
      } }]) },
    ] }));
  };
  CP.views.change_site_ip = async (root, params) => {
    const { addresses, accounts: accts } = await rpc('ip.choices'); const free = addresses.map((ip) => ({ ip }));
    if (!accts.length) { root.append(html('<div class="alert info">There are no accounts yet.</div>')); return; }
    const f = html('<form></form>');
    f.append(srv.panel('Move an account to another address', `<div class="grid2"><label class="f"><span>Account</span><select name="username">${accts.map((a) => `<option value="${esc(a.username)}" ${a.username === params.user ? 'selected' : ''}>${esc(a.domain)} (${esc(a.username)})</option>`).join('')}</select><span class="f-help cur"></span></label>
      <label class="f"><span>New Address</span><select name="ip">${free.map((a) => `<option>${esc(a.ip)}</option>`).join('')}</select></label></div><p>All A records and SPF entries of the account that hold the old address are changed too.</p><div class="btn-row"><button class="btn primary" type="submit">Change</button></div>`));
    const sel = $('[name=username]', f); const cur = () => { $('.cur', f).textContent = `Current address: ${accts.find((a) => a.username === sel.value).ip || 'shared address'}`; }; sel.onchange = cur; cur();
    srv.submit(f, (x) => rpc('ip.changeSite', x), (r) => { CP.toast(`Moved from ${r.from} to ${r.to}, ${r.records} DNS records changed`); CP.route(); });
    root.append(f);
    if (free.length < 2) root.append(html('<div class="alert info">There is only one address to choose from. An administrator can add more with Add a New IP Address.</div>'));
  };
}());
