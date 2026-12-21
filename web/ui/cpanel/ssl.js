'use strict';
// Hosting panel SSL/TLS (private keys, CSRs, certificates, install) and SSL/TLS Status (AutoSSL).
(function () {
  const { $, esc, html, rpc, icon } = CP;
  const names = (a) => a.map((n) => `<span class="mono small">${esc(n)}</span>`).join('<br>');
  const subjectFields = `<details class="f"><summary>Organization details (optional)</summary>
    <label class="f"><span>Organization</span><input type="text" name="o" maxlength="64"></label>
    <label class="f"><span>Department</span><input type="text" name="ou" maxlength="64"></label>
    <label class="f"><span>City</span><input type="text" name="l" maxlength="64"></label>
    <label class="f"><span>State</span><input type="text" name="st" maxlength="64"></label>
    <label class="f"><span>Country (2 letters)</span><input type="text" name="c" maxlength="2" class="mono"></label>
    <label class="f"><span>Email</span><input type="email" name="email"></label></details>`;
  const subject = (v) => ({ o: v.o || '', ou: v.ou || '', l: v.l || '', st: v.st || '', c: (v.c || '').toUpperCase(), email: v.email || '' });
  const showPem = async (kind, id, title) => {
    try {
      const r = await rpc('ssl.getItem', { kind, id });
      const body = html(`<div><textarea rows="16" class="mono small" readonly>${esc(r.pem)}</textarea></div>`);
      CP.modal({ title, wide: true, body, buttons: [{ label: 'Copy', action: async () => { await navigator.clipboard.writeText(r.pem); CP.toast('Copied'); return false; } }, { label: 'Close', value: true }] });
    } catch (e) { CP.fail(e); }
  };
  const del = async (kind, id, what) => {
    if (!await CP.confirm(`Delete ${what}`, `Delete this ${what.toLowerCase()} from your library? Certificates already installed are not affected.`, { label: 'Delete', danger: true })) return;
    try { await rpc('ssl.deleteItem', { kind, id }); CP.route(); } catch (e) { CP.fail(e); }
  };

  CP.views.ssl_tls = async (root) => {
    const sec = CP.parseHash().params.s;
    const d = await rpc('ssl.overview');
    if (!sec) {
      root.append(html('<p class="lead">Protect your websites with HTTPS. Most people do not need this page: AutoSSL (in SSL/TLS Status) installs free certificates automatically.</p>'));
      const box = (s, title, text, link) => `<div class="panel"><div class="ph">${title}</div><div class="pb"><p>${text}</p><a class="btn" href="#/ssl_tls?s=${s}">${link}</a></div></div>`;
      root.append(html(`<div>${box('keys', 'Private Keys (KEY)', `Generate, view, upload or delete your private keys. <span class="muted">${d.keys.length} in your library.</span>`, 'Generate, view, upload, or delete your private keys.')}
        ${box('csrs', 'Certificate Signing Requests (CSR)', `Create a request to send to a certificate authority. <span class="muted">${d.csrs.length} in your library.</span>`, 'Generate, view, or delete SSL certificate signing requests.')}
        ${box('certs', 'Certificates (CRT)', `Upload the certificate you received, or make a self-signed one. <span class="muted">${d.certs.length} in your library.</span>`, 'Generate, view, upload, or delete SSL certificates.')}
        ${box('install', 'Install and Manage SSL for your site (HTTPS)', `Install a certificate on one of your domains. <span class="muted">${d.installed.filter((x) => x.source).length} of ${d.installed.length} domains have one.</span>`, 'Manage SSL sites.')}</div>`));
      return;
    }
    root.append(html(`<div class="btn-row"><a class="btn" href="#/ssl_tls">${icon('chev')} SSL/TLS</a></div>`));
    ({ keys, csrs, certs, install })[sec](root, d);
  };

  function keys(root, d) {
    const gen = html(`<form class="panel"><div class="ph">Generate a New Private Key</div><div class="pb">
      <label class="f"><span>Key Type</span><select name="type"><option value="rsa2048">RSA, 2,048-bit</option><option value="rsa4096">RSA, 4,096-bit</option><option value="ecdsa">ECDSA P-256 (prime256v1)</option></select></label>
      <label class="f"><span>Description</span><input type="text" name="label" maxlength="100"></label>
      <div class="btn-row"><button class="btn primary">Generate</button></div></div></form>`);
    gen.onsubmit = async (e) => { e.preventDefault(); try { await CP.busy($('.btn', gen), () => rpc('ssl.genKey', CP.formData(gen))); CP.toast('Key generated'); CP.route(); } catch (er) { CP.showError(gen, er); } };
    const up = html(`<form class="panel"><div class="ph">Upload a New Private Key</div><div class="pb">
      <label class="f"><span>Paste the key</span><textarea name="pem" rows="8" class="mono small" placeholder="-----BEGIN PRIVATE KEY-----"></textarea></label>
      <label class="f"><span>Description</span><input type="text" name="label" maxlength="100"></label>
      <div class="btn-row"><button class="btn primary">Save</button></div></div></form>`);
    up.onsubmit = async (e) => { e.preventDefault(); CP.clearErrors(up); try { await rpc('ssl.saveKey', CP.formData(up)); CP.toast('Key saved'); CP.route(); } catch (er) { CP.showError(up, er); } };
    const t = html('<div class="panel"><div class="ph">Private Keys on Server</div><div class="pb"></div></div>');
    $('.pb', t).append(CP.table({
      empty: 'No keys yet.',
      columns: [
        { key: 'type', label: 'Type' }, { key: 'label', label: 'Description', render: (r) => esc(r.label || '—') }, { key: 'created', label: 'Created', render: (r) => CP.date(r.created) },
        { key: 'a', label: 'Actions', sort: false, render: (r) => CP.actions([{ label: 'View', icon: 'eye', onClick: () => showPem('key', r.id, 'Private Key') }, { label: 'Delete', icon: 'trash', cls: 'danger', onClick: () => del('key', r.id, 'Key') }]) },
      ],
      rows: d.keys,
    }));
    root.append(t, gen, up);
  }

  function csrs(root, d) {
    const doms = d.installed.map((x) => x.domain);
    const f = html(`<form class="panel"><div class="ph">Generate a New Certificate Signing Request (CSR)</div><div class="pb">
      <label class="f"><span>Key</span><select name="keyId">${d.keys.map((k) => `<option value="${k.id}">${esc(k.type)} ${esc(k.label || '')} (${CP.date(k.created)})</option>`).join('')}</select>
        ${d.keys.length ? '' : '<span class="f-help">Generate a key first (Private Keys).</span>'}</label>
      <label class="f"><span>Domains</span><textarea name="names" rows="4" class="mono">${esc(doms.slice(0, 1).flatMap((x) => [x, `www.${x}`]).join('\n'))}</textarea><span class="f-help">One per line. The first is the main name; "*.example.com" covers all subdomains.</span></label>
      ${subjectFields}
      <div class="btn-row"><button class="btn primary" ${d.keys.length ? '' : 'disabled'}>Generate</button></div></div></form>`);
    f.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(f); const v = CP.formData(f);
      try {
        const r = await CP.busy($('.btn', f), () => rpc('ssl.genCsr', { keyId: Number(v.keyId), names: v.names.split(/\s+/).filter(Boolean), ...subject(v) }));
        await showPem('csr', r.id, 'Certificate Signing Request'); CP.route();
      } catch (er) { CP.showError(f, er); }
    };
    const t = html('<div class="panel"><div class="ph">Certificate Signing Requests on Server</div><div class="pb"></div></div>');
    $('.pb', t).append(CP.table({
      empty: 'No requests yet.',
      columns: [
        { key: 'names', label: 'Domains', render: (r) => names(r.names) }, { key: 'created', label: 'Created', render: (r) => CP.date(r.created) },
        { key: 'a', label: 'Actions', sort: false, render: (r) => CP.actions([{ label: 'View', icon: 'eye', onClick: () => showPem('csr', r.id, 'Certificate Signing Request') }, { label: 'Delete', icon: 'trash', cls: 'danger', onClick: () => del('csr', r.id, 'Request') }]) },
      ],
      rows: d.csrs,
    }));
    root.append(t, f);
  }

  function certs(root, d) {
    const doms = d.installed.map((x) => x.domain);
    const up = html(`<form class="panel"><div class="ph">Upload a New Certificate</div><div class="pb">
      <label class="f"><span>Paste the certificate</span><textarea name="pem" rows="8" class="mono small" placeholder="-----BEGIN CERTIFICATE-----"></textarea></label>
      <div class="btn-row"><button class="btn primary">Save Certificate</button></div></div></form>`);
    up.onsubmit = async (e) => { e.preventDefault(); CP.clearErrors(up); try { await rpc('ssl.saveCert', CP.formData(up)); CP.toast('Certificate saved'); CP.route(); } catch (er) { CP.showError(up, er); } };
    const gen = html(`<form class="panel"><div class="ph">Generate a New Self-Signed Certificate</div><div class="pb">
      <div class="alert warn">Browsers warn visitors about self-signed certificates. Use AutoSSL for a trusted certificate.</div>
      <label class="f"><span>Key</span><select name="keyId"><option value="">Generate a new 2,048-bit key</option>${d.keys.map((k) => `<option value="${k.id}">${esc(k.type)} ${esc(k.label || '')}</option>`).join('')}</select></label>
      <label class="f"><span>Domains</span><textarea name="names" rows="4" class="mono">${esc(doms.slice(0, 1).flatMap((x) => [x, `www.${x}`]).join('\n'))}</textarea></label>
      ${subjectFields}
      <div class="btn-row"><button class="btn primary">Generate</button></div></div></form>`);
    gen.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(gen); const v = CP.formData(gen);
      try { await CP.busy($('.btn', gen), () => rpc('ssl.selfSigned', { keyId: v.keyId ? Number(v.keyId) : undefined, names: v.names.split(/\s+/).filter(Boolean), ...subject(v) })); CP.toast('Certificate generated'); CP.route(); } catch (er) { CP.showError(gen, er); }
    };
    const t = html('<div class="panel"><div class="ph">Certificates on Server</div><div class="pb"></div></div>');
    $('.pb', t).append(CP.table({
      empty: 'No certificates yet.',
      columns: [
        { key: 'names', label: 'Domains', render: (r) => names(r.names) },
        { key: 'issuer', label: 'Issuer', render: (r) => (r.selfSigned ? '<span class="badge">Self-signed</span>' : esc(r.issuer)) },
        { key: 'not_after', label: 'Expires', render: (r) => `${CP.date(r.not_after)}${r.not_after < Date.now() ? ' <span class="badge err">Expired</span>' : ''}` },
        { key: 'a', label: 'Actions', sort: false, render: (r) => CP.actions([
          { label: 'Install', icon: 'lock', onClick: () => CP.go('ssl_tls', { s: 'install', cert: r.id }) },
          { label: 'View', icon: 'eye', onClick: () => showPem('cert', r.id, 'Certificate') },
          { label: 'Delete', icon: 'trash', cls: 'danger', onClick: () => del('cert', r.id, 'Certificate') }]) },
      ],
      rows: d.certs,
    }));
    root.append(t, up, gen);
  }

  function install(root, d) {
    const pre = Number(CP.parseHash().params.cert) || null;
    const list = html('<div class="panel"><div class="ph">Manage Installed SSL Websites</div><div class="pb"></div></div>');
    $('.pb', list).append(CP.table({
      columns: [
        { key: 'domain', label: 'Domain', render: (r) => `<b>${esc(r.domain)}</b>` },
        { key: 'names', label: 'Certificate Covers', render: (r) => (r.source ? names(r.names) : '<span class="muted">No certificate</span>') },
        { key: 'issuer', label: 'Issuer', render: (r) => (r.source ? `${esc(r.issuer)} <span class="small muted">(${esc(r.source)})</span>` : '') },
        { key: 'not_after', label: 'Expires', render: (r) => (r.source ? CP.date(r.not_after) : '') },
        { key: 'a', label: 'Actions', sort: false, render: (r) => (r.source ? CP.actions([{ label: 'Uninstall', icon: 'trash', cls: 'danger', onClick: async () => {
          if (!await CP.confirm('Uninstall Certificate', `Remove the certificate from <b>${esc(r.domain)}</b>? The site will no longer work over HTTPS.`, { label: 'Uninstall', danger: true })) return;
          try { await rpc('ssl.uninstall', { domain: r.domain }); CP.route(); } catch (e) { CP.fail(e); }
        } }]) : '') },
      ],
      rows: d.installed,
    }));
    const f = html(`<form class="panel"><div class="ph">Install an SSL Website</div><div class="pb">
      <label class="f"><span>Domain</span><select name="domain">${d.installed.map((x) => `<option>${esc(x.domain)}</option>`).join('')}</select></label>
      ${d.certs.length ? `<label class="f"><span>Certificate from your library</span><select name="certId"><option value="">Paste below instead</option>${d.certs.map((c) => `<option value="${c.id}" ${c.id === pre ? 'selected' : ''}>${esc(c.names.join(', '))} (${c.selfSigned ? 'self-signed' : esc(c.issuer)})</option>`).join('')}</select></label>` : ''}
      <label class="f c-paste"><span>Certificate (CRT)</span><textarea name="cert" rows="7" class="mono small" placeholder="-----BEGIN CERTIFICATE-----"></textarea></label>
      <label class="f"><span>Private Key (KEY)</span><textarea name="key" rows="7" class="mono small" placeholder="Leave empty to use the matching key from your library"></textarea></label>
      <label class="f"><span>Certificate Authority Bundle (CABUNDLE)</span><textarea name="cabundle" rows="5" class="mono small" placeholder="Optional: the intermediate certificates from your provider"></textarea></label>
      <div class="btn-row"><button class="btn primary">Install Certificate</button></div></div></form>`);
    const sel = $('[name=certId]', f);
    const sync = () => { $('.c-paste', f).hidden = !!(sel && sel.value); };
    if (sel) sel.onchange = sync; sync();
    f.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(f); const v = CP.formData(f);
      const args = { domain: v.domain, key: v.key || undefined, cabundle: v.cabundle || '' };
      if (v.certId) args.certId = Number(v.certId); else args.cert = v.cert;
      try {
        const r = await CP.busy($('.btn', f), () => rpc('ssl.install', args));
        await CP.modal({ title: 'Certificate Installed', body: html(`<div><p>The certificate is installed on <b>${esc(r.domain)}</b>.</p><dl class="kv"><dt>Covers</dt><dd>${names(r.names)}</dd><dt>Issuer</dt><dd>${esc(r.issuer)}</dd><dt>Expires</dt><dd>${CP.date(r.notAfter)}</dd></dl>
          ${r.selfSigned ? '<p class="small muted">This certificate is self-signed: browsers will show a warning.</p>' : ''}</div>`), buttons: [{ label: 'OK', value: true }] });
        CP.go('ssl_tls', { s: 'install' });
      } catch (er) { CP.showError(f, er); }
    };
    root.append(list, f);
  }

  // ---------------------------------------------------------------- SSL/TLS Status (AutoSSL)
  const STATUS = { valid: ['ok', 'AutoSSL Domain Validated'], expiring: ['warn', 'Expires soon'], expired: ['err', 'Expired'], 'self-signed': ['warn', 'Self-signed'], none: ['', 'No certificate'] };
  CP.views.ssl_status = async (root) => {
    const d = await rpc('ssl.status');
    const head = html(`<div class="panel"><div class="pb">
      <p>AutoSSL gets free, trusted certificates for your domains and renews them before they expire. It checks every day; you can also run it now.
      A domain must point to this server for its certificate to be issued.</p>
      <div class="btn-row"><button class="btn primary run" ${d.enabled ? '' : 'disabled'}>${icon('refresh')} Run AutoSSL</button>
      <button class="btn log" ${d.lastRun ? '' : 'disabled'}>View Log</button>
      <span class="muted">${!d.enabled ? 'AutoSSL is turned off on this server.' : d.running ? 'AutoSSL is running…' : d.lastRun ? `Last run ${CP.date(d.lastRun.started)}` : 'AutoSSL has not run for your account yet.'}</span></div></div></div>`);
    $('.run', head).onclick = async (e) => {
      try {
        const r = await CP.busy(e.target, () => rpc('ssl.autosslRun'));
        CP.toast('AutoSSL is running. This can take a few minutes.');
        watch(r.id);
      } catch (er) { CP.fail(er); }
    };
    $('.log', head).onclick = () => d.lastRun && showLog(d.lastRun);
    root.append(head);
    root.append(CP.table({
      search: true,
      columns: [
        { key: 'name', label: 'Domain', render: (r) => `<span class="mono">${esc(r.name)}</span>` },
        { key: 'status', label: 'Certificate Status', render: (r) => `<span class="badge ${STATUS[r.status][0]}">${STATUS[r.status][1]}</span>${r.notAfter ? ` <span class="small muted">expires ${CP.date(r.notAfter)}</span>` : ''}` },
        { key: 'issuer', label: 'Issuer', render: (r) => esc(r.issuer || '') },
        { key: 'vhost', label: 'Website', render: (r) => esc(r.vhost) },
      ],
      rows: d.names,
    }));
    function showLog(run) { CP.modal({ title: 'AutoSSL Log', wide: true, body: html(`<pre class="log">${esc(run.log || '(empty)')}</pre>`), buttons: [{ label: 'Close', value: true }] }); }
    function watch(id) {
      const t = setInterval(async () => {
        try { const r = await rpc('ssl.autosslLog', { id }); if (r.finished) { clearInterval(t); CP.toast('AutoSSL finished'); CP.route(); } } catch { clearInterval(t); }
      }, 3000);
      CP.timers.push(t);
    }
  };
}());
