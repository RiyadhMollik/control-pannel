'use strict';
// Admin panel: DNS Functions (Zone Manager, Add/Delete Zone, Zone Templates, Nameserver Selection) and SSL/TLS
// (Manage AutoSSL, Manage SSL Hosts). The record editor itself is shared with the hosting panel's Zone Editor.
(function () {
  const { $, esc, html, rpc, icon } = CP;
  const notInstalled = () => html('<div class="alert warn">BIND (the DNS server) is not installed. Run the installer again to add it.</div>');

  CP.views.dns_zone_manager = async (root) => {
    const d = await rpc('dns.zones');
    if (!d.available) root.append(notInstalled());
    const t = await rpc('dns.template').catch(() => ({ types: ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'SRV', 'CAA', 'NS'] }));
    await CP.zoneEditor(root, { zones: d.zones, ops: { records: 'dns.adminRecords', add: 'dns.adminAdd', edit: 'dns.adminEdit', delete: 'dns.adminDelete', sec: 'dns.adminDnssec' }, types: t.types, admin: true });
  };

  CP.views.add_dns_zone = async (root) => {
    const [accts, ns] = await Promise.all([rpc('accounts.list'), rpc('dns.nameservers').catch(() => null)]);
    const list = Array.isArray(accts) ? accts : accts.accounts;
    const f = html(`<form class="panel"><div class="ph">Add a DNS Zone</div><div class="pb">
      <p class="small muted">The zone is created from the zone template${ns ? ` with the nameservers ${ns.nameservers.map(esc).join(', ')}` : ''}.</p>
      <label class="f"><span>Domain</span><input type="text" name="domain" placeholder="example.com" spellcheck="false"></label>
      <label class="f"><span>IPv4 Address</span><input type="text" name="ip" class="mono" value="${esc(list[0] ? list[0].ip : '')}"></label>
      <label class="f"><span>Account</span><select name="account"><option value="">No account (server zone)</option>${list.map((a) => `<option value="${esc(a.username)}">${esc(a.username)} (${esc(a.domain)})</option>`).join('')}</select>
        <span class="f-help">The account can then edit the zone in its Zone Editor.</span></label>
      <div class="btn-row"><button class="btn primary">Add Zone</button></div></div></form>`);
    f.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(f); const v = CP.formData(f);
      try { await CP.busy($('.btn', f), () => rpc('dns.addZone', { domain: v.domain, ip: v.ip, account: v.account || undefined })); CP.toast(`Zone ${v.domain} added`); CP.go('dns_zone_manager', { zone: v.domain }); } catch (er) { CP.showError(f, er); }
    };
    root.append(f);
  };

  CP.views.delete_dns_zone = async (root) => {
    const d = await rpc('dns.zones');
    root.append(html('<p class="lead">Deleting a zone stops this server from answering for the domain. Websites and email that depend on it stop working for visitors who use this server for DNS.</p>'));
    root.append(CP.table({
      search: true, empty: 'There are no zones.',
      columns: [
        { key: 'zone', label: 'Zone', render: (r) => `<b>${esc(r.zone)}</b>` },
        { key: 'account', label: 'Account', render: (r) => esc(r.account || '—') }, { key: 'records', label: 'Records' },
        { key: 'a', label: '', sort: false, render: (r) => CP.actions([{ label: 'Delete', icon: 'trash', cls: 'danger', onClick: async () => {
          if (!await CP.confirm('Delete DNS Zone', `Delete the zone <b>${esc(r.zone)}</b> and its ${r.records} records? This cannot be undone.`, { label: 'Delete Zone', danger: true })) return;
          try { await rpc('dns.deleteZone', { domain: r.zone }); CP.toast('Zone deleted'); CP.route(); } catch (e) { CP.fail(e); }
        } }]) },
      ],
      rows: d.zones,
    }));
  };

  CP.views.dns_templates = async (root) => {
    const d = await rpc('dns.template');
    let rows = d.records.map((r) => ({ ttl: '', ...r }));
    root.append(html(`<p class="lead">New zones are created from this template. Placeholders: <span class="mono">%domain%</span>, <span class="mono">%ip%</span>,
      <span class="mono">%nameserver1%</span> … <span class="mono">%nameserver4%</span>. The SOA record is added automatically.</p>`));
    const f = html(`<form class="panel"><div class="ph">Zone Template</div><div class="pb"><table class="table"><thead><tr><th>Name</th><th>TTL</th><th>Type</th><th>Value</th><th></th></tr></thead><tbody></tbody></table>
      <div class="btn-row"><button type="button" class="btn add">${icon('plus')} Add Row</button><button type="button" class="btn reset">Restore Defaults</button><button class="btn primary">Save Template</button></div></div></form>`);
    const tb = $('tbody', f);
    const draw = () => {
      tb.innerHTML = rows.map((r, i) => `<tr data-i="${i}"><td><input type="text" class="mono" data-k="name" value="${esc(r.name)}"></td><td><input type="number" data-k="ttl" value="${r.ttl}" min="60" placeholder="Default" data-w="xs"></td>
        <td><select data-k="type">${d.types.map((t) => `<option ${t === r.type ? 'selected' : ''}>${t}</option>`).join('')}</select></td><td><input type="text" class="mono" data-k="value" value="${esc(r.value)}"></td>
        <td><button type="button" class="btn small danger del" aria-label="Remove row">${icon('trash')}</button></td></tr>`).join('');
    };
    draw();
    tb.oninput = tb.onchange = (e) => { const tr = e.target.closest('tr'); const k = e.target.dataset.k; if (tr && k) rows[tr.dataset.i][k] = k === 'ttl' ? Number(e.target.value) || '' : e.target.value; };
    tb.onclick = (e) => { const b = e.target.closest('.del'); if (b) { rows.splice(b.closest('tr').dataset.i, 1); draw(); } };
    $('.add', f).onclick = () => { rows.push({ name: '', ttl: '', type: 'A', value: '%ip%' }); draw(); };
    $('.reset', f).onclick = () => { rows = d.defaults.map((r) => ({ ttl: '', ...r })); draw(); };
    f.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(f);
      try { await CP.busy($('.btn.primary', f), () => rpc('dns.setTemplate', { records: rows })); CP.toast('Template saved'); } catch (er) { CP.showError(f, er); }
    };
    root.append(f);
  };

  CP.views.nameserver_setup = async (root) => {
    const d = await rpc('dns.nameservers');
    root.append(html(`<div class="stat-cards">
      <div class="stat-card"><div class="l">DNS server</div><div class="v">${d.installed ? 'BIND' : 'Not installed'}</div></div>
      <div class="stat-card"><div class="l">Status</div><div class="v">${d.running ? '<span class="badge ok">Running</span>' : '<span class="badge err">Stopped</span>'}</div></div>
      <div class="stat-card"><div class="l">Zones</div><div class="v">${d.zones}</div></div></div>`));
    const f = html(`<form class="panel"><div class="ph">Nameservers</div><div class="pb">
      <p>These names go into the NS records of new zones. Each must resolve to this server (or a server that copies its zones), and domains must be registered with them.</p>
      ${[0, 1, 2, 3].map((i) => `<label class="f"><span>Nameserver ${i + 1}${i > 1 ? ' (optional)' : ''}</span><input type="text" name="ns${i}" class="mono" value="${esc(d.nameservers[i] || '')}"></label>`).join('')}
      <label class="check f"><input type="checkbox" name="update"> Also update existing zones that still use the previous nameservers</label>
      <div class="btn-row"><button class="btn primary">Save</button></div></div></form>`);
    f.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(f); const v = CP.formData(f);
      const nameservers = [v.ns0, v.ns1, v.ns2, v.ns3].map((x) => (x || '').trim()).filter(Boolean);
      try { const r = await CP.busy($('.btn', f), () => rpc('dns.setNameservers', { nameservers, updateZones: !!v.update })); CP.toast(v.update ? `Saved; ${r.zones} zone(s) updated` : 'Saved'); } catch (er) { CP.showError(f, er); }
    };
    root.append(f);
  };

  // ---------------------------------------------------------------- SSL/TLS
  CP.views.autossl = async (root) => {
    const d = await rpc('autossl.config'); const c = d.config;
    if (!d.certbot) root.append(html('<div class="alert warn">certbot is not installed, so AutoSSL cannot run. Run the installer again to add it.</div>'));
    const f = html(`<form class="panel"><div class="ph">Providers</div><div class="pb">
      <label class="check f"><input type="checkbox" name="enabled" ${c.enabled ? 'checked' : ''}> <b>Enable AutoSSL</b> <span class="small muted">(checks every account every day and renews certificates 30 days before they expire)</span></label>
      <div class="choice">
        <label><input type="radio" name="provider" value="letsencrypt" ${c.provider === 'letsencrypt' ? 'checked' : ''}> <span><b>Let's Encrypt™</b><br><span class="small muted">Free, trusted certificates valid for 90 days.</span></span></label>
        <label><input type="radio" name="provider" value="letsencrypt-staging" ${c.provider === 'letsencrypt-staging' ? 'checked' : ''}> <span><b>Let's Encrypt staging</b><br><span class="small muted">For testing: certificates are not trusted by browsers.</span></span></label>
        <label><input type="radio" name="provider" value="custom" ${c.provider === 'custom' ? 'checked' : ''}> <span><b>Other ACME server</b><br><span class="small muted">Any ACME v2 directory URL.</span></span></label></div>
      <label class="f c-url"><span>ACME directory URL</span><input type="url" name="server" class="mono" value="${esc(c.server || '')}"></label>
      <label class="check f c-url"><input type="checkbox" name="insecure" ${c.insecure ? 'checked' : ''}> Do not verify the ACME server's certificate (test servers only)</label>
      <div class="btn-row"><button class="btn primary">Save</button></div></div></form>`);
    const sync = () => CP.$$('.c-url', f).forEach((el) => { el.hidden = CP.formData(f).provider !== 'custom'; });
    f.onchange = sync; sync();
    f.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(f); const v = CP.formData(f);
      try { await rpc('autossl.setConfig', { enabled: !!v.enabled, provider: v.provider, server: v.provider === 'custom' ? v.server : '', insecure: v.provider === 'custom' && !!v.insecure }); CP.toast('Saved'); } catch (er) { CP.showError(f, er); }
    };
    const run = html(`<div class="panel"><div class="ph">Run AutoSSL</div><div class="pb">
      <div class="btn-row"><button class="btn primary all" ${d.certbot ? '' : 'disabled'}>${icon('refresh')} Run AutoSSL For All Users</button>
      <input type="text" class="one mono" placeholder="username" data-w="m"><button class="btn user" ${d.certbot ? '' : 'disabled'}>Run for One User</button></div>
      <h4>Recent Runs</h4><div class="runs"></div></div></div>`);
    const go = async (btn, account) => {
      try { const r = await CP.busy(btn, () => rpc('autossl.runAll', account ? { account } : {})); CP.toast('AutoSSL started'); showLog(r.id); } catch (e) { CP.fail(e); }
    };
    $('.all', run).onclick = (e) => go(e.target);
    $('.user', run).onclick = (e) => { const u = $('.one', run).value.trim(); if (u) go(e.target, u); };
    $('.runs', run).append(CP.table({
      empty: 'AutoSSL has not run yet.',
      columns: [
        { key: 'started', label: 'Started', render: (r) => CP.date(r.started) },
        { key: 'account', label: 'Scope', render: (r) => esc(r.account || 'All users') },
        { key: 'finished', label: 'Status', render: (r) => (r.finished ? '<span class="badge ok">Finished</span>' : '<span class="badge info">Running</span>') },
        { key: 'a', label: '', sort: false, render: (r) => CP.actions([{ label: 'View Log', onClick: () => showLog(r.id) }]) },
      ],
      rows: d.runs,
    }));
    root.append(f, run);
    async function showLog(id) {
      const pre = html('<pre class="log">Loading…</pre>');
      const load = async () => { const r = await rpc('ssl.autosslLog', { id }); pre.textContent = r.log || '(nothing yet)'; return r.finished; };
      const timer = setInterval(async () => { try { if (await load()) clearInterval(timer); } catch { clearInterval(timer); } }, 3000);
      load().catch(CP.fail);
      await CP.modal({ title: 'AutoSSL Log', wide: true, body: pre, buttons: [{ label: 'Close', value: true }] });
      clearInterval(timer); CP.route();
    }
  };

  CP.views.ssl_hosts = async (root) => {
    const list = await rpc('ssl.hosts');
    root.append(html('<p class="lead">Every website on the server that has a certificate installed.</p>'));
    root.append(CP.table({
      search: true, empty: 'No certificates are installed.',
      columns: [
        { key: 'domain', label: 'Domain', render: (r) => `<b>${esc(r.domain)}</b>` },
        { key: 'account', label: 'Owner', render: (r) => esc(r.account) },
        { key: 'names', label: 'Covers', render: (r) => r.names.map((n) => `<span class="mono small">${esc(n)}</span>`).join('<br>') },
        { key: 'issuer', label: 'Issuer', render: (r) => `${esc(r.issuer)} <span class="small muted">(${esc(r.source)})</span>` },
        { key: 'not_after', label: 'Expires', render: (r) => `${CP.date(r.not_after)} <span class="badge ${r.daysLeft < 0 ? 'err' : r.daysLeft < 30 ? 'warn' : 'ok'}">${r.daysLeft < 0 ? 'Expired' : `${r.daysLeft} days`}</span>` },
        { key: 'a', label: '', sort: false, render: (r) => CP.actions([{ label: 'Uninstall', icon: 'trash', cls: 'danger', onClick: async () => {
          if (!await CP.confirm('Uninstall Certificate', `Remove the certificate from <b>${esc(r.domain)}</b>?`, { label: 'Uninstall', danger: true })) return;
          try { await rpc('ssl.hostUninstall', { domain: r.domain }); CP.route(); } catch (e) { CP.fail(e); }
        } }]) },
      ],
      rows: list,
    }));
  };
}());
