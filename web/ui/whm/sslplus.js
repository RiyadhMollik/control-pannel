'use strict';
// Admin panel: generating, installing and storing certificates, and the TLS settings of the web server.
(function () {
  const { $, $$, esc, html, rpc, srv } = CP;
  const pem = (name, label, help = '', rows = 6) => `<label class="f"><span>${label}</span><textarea name="${name}" class="mono" rows="${rows}" spellcheck="false" autocomplete="off"></textarea>${help ? `<span class="f-help">${help}</span>` : ''}</label>`;

  CP.views.ssl_generate = async (root) => {
    const f = html('<form></form>'); const out = html('<div></div>');
    f.append(srv.panel('New key, signing request and certificate', `<label class="f"><span>Domains</span><textarea name="names" rows="3" class="mono" placeholder="example.com&#10;www.example.com"></textarea><span class="f-help">One per line. The first is the common name. Wildcards such as *.example.com are allowed.</span></label>
      <div class="grid2"><label class="f"><span>Key Type</span><select name="keyType"><option value="rsa2048">RSA, 2,048-bit</option><option value="rsa4096">RSA, 4,096-bit</option><option value="ecdsa">ECDSA, P-256</option></select></label><label class="f"><span>Self-signed certificate valid for</span><div class="input-group"><input type="number" name="days" min="1" max="3650" value="365"><span class="addon">days</span></div></label>
      <label class="f"><span>Company</span><input type="text" name="o" maxlength="64"></label><label class="f"><span>Division</span><input type="text" name="ou" maxlength="64"></label><label class="f"><span>City</span><input type="text" name="l" maxlength="64"></label><label class="f"><span>State</span><input type="text" name="st" maxlength="64"></label>
      <label class="f"><span>Country (two letters)</span><input type="text" name="c" maxlength="2"></label><label class="f"><span>Email</span><input type="email" name="email" maxlength="120"></label></div><div class="btn-row"><button class="btn primary" type="submit">Create</button></div>`));
    srv.submit(f, (d) => rpc('ssladmin.generate', { ...d, names: srv.lines(d.names), days: Number(d.days), c: d.c.toUpperCase() }), (r) => {
      out.innerHTML = ''; out.append(srv.panel('Created', `<p>The private key is kept on the server in <a href="#/ssl_storage">SSL Storage Manager</a>. Send the signing request to your certificate authority; the self-signed certificate works until theirs arrives, with a browser warning.</p><h3 class="section-title">Signing request (CSR)</h3><pre class="log">${esc(r.csr)}</pre><h3 class="section-title">Self-signed certificate</h3><pre class="log">${esc(r.cert)}</pre>`)); out.scrollIntoView({ behavior: 'smooth' });
    });
    root.append(f, out);
  };

  CP.views.ssl_install_whm = async (root, params) => {
    const list = await rpc('ssladmin.domains');
    if (!list.length) { root.append(html('<div class="alert info">There are no domains yet.</div>')); return; }
    const f = html('<form></form>');
    f.append(srv.panel('Install a certificate', `<label class="f"><span>Domain</span><select name="domain">${list.map((d) => `<option value="${esc(d.domain)}" ${d.domain === params.domain ? 'selected' : ''}>${esc(d.domain)} (${esc(d.account)})</option>`).join('')}</select><span class="f-help cur"></span></label><p><button type="button" class="btn sm fill">Use a Stored Certificate</button></p>
      ${pem('certContent', 'Certificate (CRT)')}${pem('key', 'Private Key', 'Leave it empty when the matching key is stored on this server.')}${pem('chainContent', 'Certificate Authority Bundle (optional)', '', 4)}<div class="btn-row"><button class="btn primary" type="submit">Install</button></div>`));
    const sel = $('[name=domain]', f); const cur = () => { const d = list.find((x) => x.domain === sel.value); $('.cur', f).textContent = d.not_after ? `Installed now: ${d.issuer}, expires ${CP.date(d.not_after)}` : 'No certificate is installed.'; }; sel.onchange = cur; cur();
    $('.fill', f).onclick = async (e) => {
      const r = await srv.act(e, () => rpc('ssladmin.lookup', { domain: sel.value })); if (!r) return;
      if (!r.found) { CP.toast('No stored certificate covers this domain', 'info'); return; }
      $('[name=certContent]', f).value = r.cert; $('[name=chainContent]', f).value = r.chain; $('[name=key]', f).placeholder = r.hasKey ? 'The stored key is used.' : 'Paste the private key.';
    };
    srv.submit(f, (d) => rpc('ssladmin.install', d), () => { CP.toast('Certificate installed'); CP.go('ssl_hosts'); });
    root.append(f);
  };

  const KIND = { key: 'Private key', csr: 'Signing request', cert: 'Certificate' };
  CP.views.ssl_storage = async (root) => {
    const { items } = await rpc('ssladmin.storage');
    const save = (it, text) => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([`${text}\n`], { type: 'application/x-pem-file' })); a.download = `${(it.names[0] || `${it.kind}-${it.id}`).replace(/[^\w.-]/g, '_')}.${{ key: 'key', csr: 'csr', cert: 'crt' }[it.kind]}`; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 10000); };
    const ref = (it) => ({ scope: it.scope, kind: it.kind, id: it.id });
    const f = html('<form></form>');
    f.append(srv.panel('Add a certificate to the storage', `${pem('certContent', 'Certificate (CRT)')}${pem('key', 'Private Key (optional)')}<label class="f"><span>Description (optional)</span><input type="text" name="label" maxlength="100"></label><div class="btn-row"><button class="btn primary" type="submit">Save</button></div>`));
    srv.submit(f, (d) => rpc('ssladmin.saveCert', d), () => { CP.toast('Saved'); CP.route(); });
    root.append(srv.tablePanel('Stored items', { search: true, searchKeys: ['nm', 'kd', 'ow'], rows: items.map((i) => ({ ...i, nm: i.names.filter(Boolean).join(', '), kd: KIND[i.kind], ow: i.account || 'Server' })), empty: 'Nothing is stored yet.', columns: [
      { key: 'kd', label: 'Type' }, { key: 'nm', label: 'Domains or description', render: (i) => esc(i.nm || '—') }, { key: 'ow', label: 'Owner' }, { key: 'det', label: 'Details', sort: false, render: (i) => (i.kind === 'key' ? esc(i.type) : i.kind === 'cert' ? `${esc(i.self_signed ? 'Self-signed' : i.issuer)}, expires ${esc(CP.date(i.not_after))}` : '') }, { key: 'created', label: 'Created', render: (i) => esc(CP.date(i.created)) },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (i) => CP.actions([{ label: 'Download', onClick: async (e) => {
        const ev = { currentTarget: e.currentTarget };
        if (i.kind === 'key' && !await CP.confirm('Download private key', 'Anyone who has this key can pretend to be the website. The download is written to the audit log.', { label: 'Download' })) return;
        const r = await srv.act(ev, () => rpc('ssladmin.download', ref(i))); if (r) save(i, r.pem);
      } }, { label: 'Delete', cls: 'danger', onClick: async (e) => {
        const ev = { currentTarget: e.currentTarget };
        if (await CP.confirm('Delete from storage', `Delete this ${KIND[i.kind].toLowerCase()}? Installed certificates keep working.`, { label: 'Delete', danger: true }) && await srv.act(ev, () => rpc('ssladmin.delete', ref(i)), 'Deleted')) CP.route();
      } }]) },
    ] }), f);
  };

  CP.views.ssl_config = async (root) => {
    const d = await rpc('ssladmin.tls'); const c = d.config;
    const f = html('<form></form>');
    f.append(srv.panel('Encryption of websites', `<div class="choice">${[...d.presets, { id: 'custom', label: 'Custom', help: 'Choose the versions and ciphers yourself.' }].map((p) => `<label><input type="radio" name="preset" value="${p.id}" ${c.preset === p.id ? 'checked' : ''}><span><b>${esc(p.label)}</b><small>${esc(p.help)}</small></span></label>`).join('')}</div>
      <div class="own"><div class="f"><span class="f-label">TLS versions</span>${['TLSv1.2', 'TLSv1.3'].map((p) => `<label class="check"><input type="checkbox" data-p="${p}" ${!c.protocols.length || c.protocols.includes(p) ? 'checked' : ''}> ${p.replace('TLSv', 'TLS ')}</label>`).join(' ')}</div>
      <label class="f"><span>Ciphers</span><textarea name="ciphers" class="mono" rows="4" spellcheck="false">${esc(c.ciphers || d.presets.find((p) => p.id === 'balanced').ciphers)}</textarea><span class="f-help">An OpenSSL cipher list for TLS 1.2. TLS 1.3 has its own fixed ciphers.</span></label></div>
      <label class="check tick"><input type="checkbox" name="tickets" ${c.tickets ? 'checked' : ''}> Session tickets (faster repeat visits)</label><div class="btn-row"><button class="btn primary" type="submit">Test and Save</button></div>`),
    srv.panel('In use now', `<dl class="kv"><dt>TLS versions</dt><dd class="mono">${esc(d.effective.protocols || 'nginx default')}</dd><dt>Ciphers</dt><dd class="mono small">${esc(d.effective.ciphers || 'OpenSSL default')}</dd></dl>`));
    const sync = () => { const p = $('[name=preset]:checked', f).value; $('.own', f).hidden = p !== 'custom'; $('.tick', f).hidden = p === 'system'; }; $$('[name=preset]', f).forEach((r) => { r.onchange = sync; }); sync();
    srv.submit(f, (x) => rpc('ssladmin.setTls', { preset: x.preset, tickets: x.tickets, ...(x.preset === 'custom' && { protocols: $$('[data-p]:checked', f).map((b) => b.dataset.p), ciphers: x.ciphers.replace(/\s+/g, '') }) }), () => { CP.toast('Saved, web server reloaded'); CP.route(); });
    root.append(f);
  };
}());
