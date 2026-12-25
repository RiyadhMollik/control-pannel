'use strict';
// Hosting panel: security tools.
(function () {
  const { $, $$, esc, html, rpc } = CP;
  const on = (yes, a = 'On', b = 'Off') => `<span class="badge ${yes ? 'ok' : ''}">${yes ? a : b}</span>`;

  CP.views.two_factor = async (root) => { await CP.twoFactorPanel(root); await CP.externalLogins(root); await CP.questionsForm(root, CP.reload); };
  CP.views.api_tokens = (root, _p, session) => CP.tokenPanel(root, session);

  // ---------------------------------------------------------------- SSH Access
  CP.views.ssh_access = async (root, _p, _s, acct) => {
    const s = await rpc('ssh.list');
    root.append(html(`<p class="lead">SSH gives you a command line on the server and SFTP file transfer. Log in with a key instead of your password: create one here, authorize it, and keep the private key on your own computer.</p>`));
    if (!s.running) root.append(html('<div class="alert warn">The SSH server is not running at the moment. You can prepare your keys now.</div>'));
    root.append(html(`<div class="panel"><div class="ph">Connection</div><div class="pb"><dl class="kv"><dt>Server</dt><dd>${esc(s.host || acct.domain)}</dd><dt>Port</dt><dd>${esc(s.port)}</dd><dt>User</dt><dd>${esc(acct.username)}</dd><dt>Password logins</dt><dd>${s.passwords ? 'Allowed' : 'Off, a key is required'}</dd><dt>Command</dt><dd class="mono">ssh -p ${esc(s.port)} ${esc(acct.username)}@${esc(s.host || acct.domain)}</dd></dl></div></div>`));
    const list = html('<div class="panel"><div class="ph">Your Keys<span class="grow"></span><button class="btn sm" data-imp>Import Key</button><button class="btn primary sm" data-gen>Generate a New Key</button></div><div class="pb flush"></div></div>');
    const show = async (k, part) => {
      try {
        const r = await rpc('ssh.view', { name: k.name, part });
        const save = await CP.modal({ title: `${part === 'private' ? 'Private' : 'Public'} Key: ${k.name}`, wide: true, body: `${part === 'private' ? '<div class="alert warn">Anyone who has this key can log in as you. Never send it to anyone.</div>' : ''}<textarea class="mono" rows="12" readonly>${esc(r.content)}</textarea>`, buttons: [{ label: 'Close', value: false }, { label: 'Download', cls: 'primary', value: true }] });
        if (save) CP.saveText(part === 'private' ? k.name : `${k.name}.pub`, r.content);
      } catch (e) { CP.fail(e); }
    };
    $('.pb', list).append(CP.table({
      empty: 'You have no SSH keys yet.', rows: s.keys,
      columns: [{ key: 'name', label: 'Name' }, { key: 'type', label: 'Type', render: (k) => esc((k.type || '').replace(/^ssh-|^ecdsa-sha2-/, '')) }, { key: 'fingerprint', label: 'Fingerprint', render: (k) => `<span class="mono small">${esc(k.fingerprint || '')}</span>` },
        { key: 'authorized', label: 'Status', render: (k) => on(k.authorized, 'Authorized', 'Not authorized') },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (k) => CP.actions([
          k.hasPublic && { label: k.authorized ? 'Deauthorize' : 'Authorize', cls: k.authorized ? '' : 'primary', onClick: (e) => CP.act(e.currentTarget, () => rpc('ssh.authorize', { name: k.name, on: !k.authorized }), k.authorized ? 'Key deauthorized' : 'Key authorized') },
          k.hasPublic && { label: 'Public Key', onClick: () => show(k, 'public') }, k.hasPrivate && { label: 'Private Key', onClick: () => show(k, 'private') },
          { label: 'Delete', cls: 'danger', onClick: async (e) => { const b = e.currentTarget; if (await CP.confirm('Delete Key', `Delete the key <b>${esc(k.name)}</b>? It can no longer be used to log in.`, { label: 'Delete', danger: true })) CP.act(b, () => rpc('ssh.delete', { name: k.name }), 'Key deleted'); } }]) }],
    }));
    $('[data-gen]', list).onclick = () => {
      const f = html(`<div><label class="f"><span>Key Name</span><input type="text" name="name" value="id_ed25519"></label>
        <label class="f"><span>Key Type</span><select name="type"><option value="ed25519">Ed25519 (recommended)</option><option value="ecdsa">ECDSA</option><option value="rsa">RSA, 4096 bits (for old programs)</option></select></label>
        <label class="f"><span>Passphrase (optional)</span><input type="password" name="passphrase" autocomplete="new-password"><span class="f-help">Protects the private key if somebody copies it.</span></label>
        <label class="check"><input type="checkbox" name="auth" checked> Authorize the key right away</label></div>`);
      CP.modal({ title: 'Generate a New Key', body: f, buttons: [{ label: 'Cancel', value: false }, { label: 'Generate', cls: 'primary', action: async () => {
        const d = CP.formData(f); await rpc('ssh.generate', { name: d.name, type: d.type, passphrase: d.passphrase });
        if (d.auth) await rpc('ssh.authorize', { name: d.name, on: true });
        CP.toast('Key created. Download the private key to your computer.'); CP.reload();
      } }] });
    };
    $('[data-imp]', list).onclick = () => {
      const f = html(`<div><label class="f"><span>Key Name</span><input type="text" name="name"></label><label class="f"><span>Public Key</span><input type="text" name="publicKey" class="mono" placeholder="ssh-ed25519 AAAA… you@computer"></label>
        <label class="f"><span>Private Key (optional)</span><textarea name="privateKey" rows="5"></textarea><span class="f-help">Only needed if this server must log in to other servers. The public key can then stay empty.</span></label>
        <label class="f"><span>Passphrase of the private key</span><input type="password" name="passphrase" autocomplete="off"></label></div>`);
      CP.modal({ title: 'Import Key', body: f, wide: true, buttons: [{ label: 'Cancel', value: false }, { label: 'Import', cls: 'primary', action: async () => { await rpc('ssh.import', CP.formData(f)); CP.toast('Key imported'); CP.reload(); } }] });
    };
    root.append(list);
    if (s.others.length) {
      const o = html('<div class="panel"><div class="ph">Other Authorized Keys</div><div class="pb flush"></div></div>');
      $('.pb', o).append(CP.table({ rows: s.others, columns: [{ key: 'comment', label: 'Comment' }, { key: 'fingerprint', label: 'Fingerprint', render: (k) => `<span class="mono small">${esc(k.fingerprint)}</span>` },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (k) => CP.actions([{ label: 'Deauthorize', cls: 'danger', onClick: (e) => CP.act(e.currentTarget, () => rpc('ssh.deauthorizeOther', { fingerprint: k.fingerprint }), 'Key deauthorized') }]) }] }));
      root.append(o);
    }
  };

  // ---------------------------------------------------------------- IP Blocker
  CP.views.ip_blocker = async (root) => {
    const s = await rpc('ipblock.list');
    root.append(html('<p class="lead">Blocked visitors get an "access denied" page on all your sites. Folders with their own password stay blocked too.</p>'));
    const f = html(`<form class="panel"><div class="ph">Add an IP or Range</div><div class="pb"><label class="f"><span>IP Address or Range</span><input type="text" name="value" required><span class="f-help">
      One address: 192.0.2.1 or 2001:db8::1. A range: 192.0.2.1-192.0.2.40 or 192.0.2.1-40. A CIDR block: 192.0.2.0/24. The start of an address: 192.0.2. &nbsp; Your address is ${esc(s.yourIp)}.</span></label>
      <div class="btn-row"><button class="btn primary" type="submit">Add</button></div></div></form>`);
    CP.submit(f, async (d) => {
      try { await rpc('ipblock.add', { value: d.value }); } catch (e) {
        if (e.status !== 409 || !/your own address/.test(e.message)) throw e;
        if (!await CP.confirm('Block Yourself?', `${esc(e.message)}. You would no longer see your own sites from here. The panel keeps working.`, { label: 'Block Anyway', danger: true })) return;
        await rpc('ipblock.add', { value: d.value, includeMe: true });
      }
      CP.toast('Blocked'); CP.reload();
    });
    const t = html('<div class="panel"><div class="ph">Currently Blocked</div><div class="pb flush"></div></div>');
    $('.pb', t).append(CP.table({ rows: s.blocks, search: s.blocks.length > 10, empty: 'Nobody is blocked.', columns: [{ key: 'value', label: 'Entry' }, { key: 'cidrs', label: 'Blocks', sort: false, render: (b) => `<span class="mono small">${esc(b.cidrs.slice(0, 6).join(', '))}${b.cidrs.length > 6 ? ' …' : ''}</span>` }, { key: 'created', label: 'Added', render: (b) => esc(CP.date(b.created)) },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (b) => CP.actions([{ label: 'Unblock', onClick: (e) => CP.act(e.currentTarget, () => rpc('ipblock.delete', { id: b.id }), 'Unblocked') }]) }] }));
    root.append(f, t);
  };

  // ---------------------------------------------------------------- Leech Protection
  CP.views.leech = async (root) => {
    const { dirs } = await rpc('leech.list');
    root.append(html('<p class="lead">Finds out when people share the password of a protected folder: a user name used from more addresses than you allow within two hours is redirected or switched off. Logins are checked once a minute.</p>'));
    if (!dirs.length) { root.append(html('<div class="alert info">You have no password-protected folders. Protect one under <a href="#/directory_privacy">Directory Privacy</a> first.</div>')); return; }
    for (const d of dirs) {
      const c = d.config || { maxLogins: 4, redirect: '', email: '', disable: false };
      const f = html(`<form class="panel"><div class="ph">${esc(d.path)} ${on(d.config && d.protected)}${d.protected ? '' : ' <span class="badge warn">no longer password protected</span>'}</div><div class="pb">
        <div class="grid2"><label class="f"><span>Addresses Allowed per User in 2 Hours</span><input type="number" name="maxLogins" min="1" max="1000" value="${esc(c.maxLogins)}"></label>
        <label class="f"><span>Redirect Them To (optional)</span><input type="text" name="redirect" value="${esc(c.redirect)}" placeholder="https://example.com/shared-password"></label>
        <label class="f"><span>Send an Email Alert To (optional)</span><input type="email" name="email" value="${esc(c.email)}"></label>
        <label class="f"><span>Compromised Users</span><span class="check"><input type="checkbox" name="disable" ${c.disable ? 'checked' : ''}> Switch the user off</span><span class="f-help">A user who is off gets the password prompt again instead of the redirect.</span></label></div>
        <div class="users"></div><div class="btn-row"><button class="btn primary" type="submit">${d.config ? 'Save' : 'Turn On'}</button>${d.config ? '<button class="btn danger" type="button" data-off>Turn Off</button>' : ''}</div></div></form>`);
      CP.submit(f, async (x) => { await rpc('leech.set', { ...x, path: d.path }); CP.toast('Leech Protection is on'); CP.reload(); });
      if (d.config) $('[data-off]', f).onclick = (e) => CP.act(e.currentTarget, () => rpc('leech.remove', { path: d.path }), 'Leech Protection is off');
      if (d.users.length) $('.users', f).append(CP.table({ rows: d.users, columns: [{ key: 'user', label: 'User' }, { key: 'addresses', label: 'Addresses in 2 Hours' }, { key: 'locked', label: 'Status', render: (u) => (u.locked ? '<span class="badge err">switched off</span>' : '<span class="badge ok">active</span>') },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (u) => { const a = CP.actions([u.locked && { label: 'Switch On', onClick: (e) => CP.act(e.currentTarget, () => rpc('leech.enableUser', { path: d.path, user: u.user }), 'User switched on') }]); $$('button', a).forEach((b) => { b.type = 'button'; }); return a; } }] }));
      root.append(f);
    }
  };

  // ---------------------------------------------------------------- ModSecurity
  CP.views.modsecurity = async (root) => {
    const s = await rpc('modsec.domains');
    root.append(html('<p class="lead">ModSecurity checks requests to your sites and stops common attacks. Leave it on unless it breaks something, and turn it off for one domain only while you look for the cause.</p>'));
    if (s.engine !== 'On') root.append(html(`<div class="alert warn">${s.engine === 'Off' ? 'Your host has not turned ModSecurity on, so no domain is protected now. Your choices here apply when it is.' : 'Your host runs ModSecurity in detection mode: attacks are recorded but not blocked.'}</div>`));
    const set = (btn, domains, yes) => CP.act(btn, () => rpc('modsec.setDomains', { domains, on: yes }), yes ? 'ModSecurity is on' : 'ModSecurity is off');
    const all = s.domains.map((d) => d.domain);
    const p = html('<div class="panel"><div class="ph">Your Domains<span class="grow"></span><button class="btn sm" data-on>Enable All</button><button class="btn sm" data-off>Disable All</button></div><div class="pb flush"></div></div>');
    $('[data-on]', p).onclick = (e) => set(e.currentTarget, all, true);
    $('[data-off]', p).onclick = async (e) => { const b = e.currentTarget; if (await CP.confirm('Disable ModSecurity', 'All your sites lose this protection.', { label: 'Disable All', danger: true })) set(b, all, false); };
    $('.pb', p).append(CP.table({ rows: s.domains, search: all.length > 10, columns: [{ key: 'domain', label: 'Domain' }, { key: 'on', label: 'Status', render: (d) => on(d.on) }, { key: 'x', label: '', sort: false, cls: 'actions', render: (d) => CP.actions([{ label: d.on ? 'Turn Off' : 'Turn On', onClick: (e) => set(e.currentTarget, [d.domain], !d.on) }]) }] }));
    root.append(p);
  };

  // ---------------------------------------------------------------- Virus Scanner
  const SCOPE = { home: 'Entire home directory', web: 'Public web space', mail: 'Mail' };
  CP.views.virus_scanner = async (root) => {
    let s = await rpc('virus.status');
    if (s.problem) root.append(html(`<div class="alert warn">${esc(s.problem)}</div>`));
    const f = html(`<form class="panel"><div class="ph">Start a New Scan</div><div class="pb">${Object.entries(SCOPE).map(([k, l], i) => `<label class="check"><input type="radio" name="scope" value="${k}" ${i ? '' : 'checked'}> ${l}</label>`).join('')}
      <div class="btn-row"><button class="btn primary" type="submit" ${s.problem || s.busy ? 'disabled' : ''}>Scan Now</button></div></div></form>`);
    CP.submit(f, async (d) => { await rpc('virus.scan', { scope: d.scope }); CP.reload(); });
    const box = html('<div></div>'); root.append(f, box);
    const draw = () => {
      box.innerHTML = '';
      const last = s.scans[0]; if (!last) return;
      const left = last.infected.filter((i) => !i.done);
      const p = html(`<div class="panel"><div class="ph">Latest Scan: ${esc(SCOPE[last.scope])}</div><div class="pb"><p class="st"></p><div class="res"></div></div></div>`);
      $('.st', p).innerHTML = last.status === 'running' ? `<span class="spinner"></span> Scanning since ${esc(CP.date(last.started))}. You can leave this page.` : last.status === 'done' ? `${last.infected.length ? `<span class="badge err">${last.infected.length} infected</span>` : '<span class="badge ok">Clean</span>'} ${esc(last.files)} files checked, finished ${esc(CP.date(last.finished))}. ${esc(last.message || '')}` : `<span class="badge warn">${esc(last.status)}</span> ${esc(last.message || '')}`;
      if (last.status === 'running') { const b = html('<button class="btn">Cancel</button>'); b.onclick = () => CP.act(b, () => rpc('virus.cancel', { id: last.id })); $('.res', p).append(b); }
      if (last.infected.length) {
        const t = CP.table({ rows: last.infected, columns: [{ key: 's', label: '', sort: false, render: (i) => (i.done ? '' : `<input type="checkbox" data-f="${esc(i.file)}" checked>`) }, { key: 'file', label: 'File', render: (i) => `<span class="mono">${esc(i.file)}</span>` }, { key: 'virus', label: 'Found' }, { key: 'done', label: 'Status', render: (i) => (i.done ? `<span class="badge">${esc(i.done)}</span>` : '<span class="badge err">infected</span>') }] });
        $('.res', p).append(t);
        if (left.length) {
          const clean = async (btn, action, files) => { try { const r = await CP.busy(btn, () => rpc('virus.clean', { id: last.id, action, files })); r.failed.forEach((x) => CP.toast(`${x.file}: ${x.error}`, 'err')); CP.reload(); } catch (e) { CP.fail(e); } };
          const row = html('<div class="btn-row"><button class="btn primary" data-a="quarantine">Move to Quarantine</button><button class="btn danger" data-a="delete">Delete</button><button class="btn" data-a="ignore">Ignore</button></div>');
          $$('button', row).forEach((b) => { b.onclick = async () => { const files = $$('[data-f]:checked', t).map((c) => c.dataset.f); if (!files.length) return CP.toast('Select files first', 'warn'); if (b.dataset.a === 'delete' && !await CP.confirm('Delete Files', `Delete ${files.length} file(s) for good? This cannot be undone.`, { label: 'Delete', danger: true })) return undefined; return clean(b, b.dataset.a, files); }; });
          $('.res', p).append(row);
        }
      }
      box.append(p);
    };
    draw();
    if (s.scans[0] && s.scans[0].status === 'running') CP.every(3000, async () => { try { s = await rpc('virus.status'); if (s.scans[0].status !== 'running') CP.reload(); } catch { /* next time */ } });
  };
}());
