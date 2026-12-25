'use strict';
// Login security shared by both panels: two-factor set-up, API tokens, and the screen shown when a security
// policy wants a new password or two-factor authentication before the panel opens.
(function () {
  const { $, $$, esc, html, rpc } = CP;
  CP.reload = () => window.dispatchEvent(new HashChangeEvent('hashchange'));
  // Runs an action from a button; reloads the page part on success.
  CP.act = async (btn, fn, done) => { try { await CP.busy(btn, fn); if (done) CP.toast(done); CP.reload(); } catch (e) { CP.fail(e); } };
  CP.submit = (form, fn) => form.addEventListener('submit', async (ev) => {
    ev.preventDefault(); CP.clearErrors(form);
    try { await CP.busy($('button[type=submit]', form), () => fn(CP.formData(form))); } catch (e) { CP.showError(form, e); }
  });
  CP.saveText = (name, text) => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' })); a.download = name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); };

  function qr(rows) {
    const n = rows.length; let d = '';
    rows.forEach((r, y) => { for (const m of r.matchAll(/1+/g)) d += `M${m.index + 4} ${y + 4}h${m[0].length}v1h-${m[0].length}z`; });
    return `<svg xmlns="http://www.w3.org/2000/svg" width="230" height="230" viewBox="0 0 ${n + 8} ${n + 8}" shape-rendering="crispEdges" role="img" aria-label="QR code for your authenticator app"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
  }

  // Password -> QR code and secret -> code from the app. Nothing is switched on before the code is right.
  CP.twoFactorSetup = (root, onDone) => {
    root.innerHTML = '';
    const f = html(`<form class="panel"><div class="ph">Set Up Two-Factor Authentication</div><div class="pb">
      <p>After this, logging in needs your password and a six-digit code from an authenticator app on your phone.</p>
      <label class="f"><span>Your Password</span><input type="password" name="password" autocomplete="current-password" required></label>
      <div class="btn-row"><button class="btn primary" type="submit">Continue</button></div></div></form>`);
    CP.submit(f, async (d) => {
      const s = await rpc('twofactor.begin', { password: d.password });
      const g = html(`<form class="panel"><div class="ph">Link Your Authenticator App</div><div class="pb">
        <p><b>1.</b> Scan this code with your authenticator app, or type the key in by hand.</p>
        <div class="row"><div>${qr(s.qr)}</div><dl class="kv"><dt>Key</dt><dd class="mono">${esc(s.secret.match(/.{1,4}/g).join(' '))}</dd><dt>Type</dt><dd>Time based, 6 digits, 30 seconds</dd><dt></dt><dd><a href="${esc(s.uri)}">Open in an app on this device</a></dd></dl></div>
        <p><b>2.</b> Enter the code the app shows now.</p>
        <label class="f"><span>Security Code</span><input type="text" name="code" inputmode="numeric" maxlength="6" autocomplete="one-time-code" required></label>
        <div class="alert warn">If you lose your phone, ask your administrator to reset two-factor authentication. The setup expires in 10 minutes.</div>
        <div class="btn-row"><button class="btn primary" type="submit">Turn On</button></div></div></form>`);
      f.replaceWith(g); $('[name=code]', g).focus();
      CP.submit(g, async (x) => { await rpc('twofactor.enable', { code: x.code.replace(/\s/g, '') }); CP.toast('Two-factor authentication is on'); onDone(); });
    });
    root.append(f);
  };
  CP.twoFactorPanel = async (root) => {
    const s = await rpc('twofactor.status');
    const box = html('<div></div>'); root.append(box);
    if (s.viaAdmin) { box.append(html(`<div class="alert info">Two-factor authentication is ${s.enabled ? 'on' : 'off'} for this account. Only the account holder can change it here; you can reset it in the admin panel.</div>`)); return; }
    if (!s.enabled) { CP.twoFactorSetup(box, CP.reload); return; }
    const f = html(`<form class="panel"><div class="ph">Two-Factor Authentication <span class="badge ok">On</span></div><div class="pb">
      <p>Logging in needs a code from your authenticator app. To use another device, turn it off and set it up again.</p>
      ${s.required ? '<div class="alert warn">This server requires two-factor authentication. If you turn it off, you must set it up again before you can continue.</div>' : ''}
      <div class="grid2"><label class="f"><span>Your Password</span><input type="password" name="password" autocomplete="current-password" required></label>
      <label class="f"><span>Security Code</span><input type="text" name="code" inputmode="numeric" maxlength="6" autocomplete="one-time-code" required></label></div>
      <div class="btn-row"><button class="btn danger" type="submit">Turn Off</button></div></div></form>`);
    CP.submit(f, async (d) => { await rpc('twofactor.disable', d); CP.toast('Two-factor authentication is off'); if (s.required) location.reload(); else CP.reload(); });
    box.append(f);
  };

  // ---------- external logins and security questions ----------
  CP.externalLogins = async (root) => {
    const d = await rpc('extlogin.mine'); if (d.viaAdmin || (!d.providers.length && !d.links.length)) return;
    const p = html('<div class="panel"><div class="ph">External Logins</div><div class="pb"><p>Log in with an account you already have elsewhere. Your password keeps working.</p></div></div>'); const name = (id) => (d.providers.find((x) => x.id === id) || { name: id }).name;
    $('.pb', p).append(CP.table({ rows: d.links, empty: 'Nothing is linked yet.', columns: [{ key: 'provider', label: 'Provider', render: (l) => esc(name(l.provider)) }, { key: 'label', label: 'Login' }, { key: 'last_used', label: 'Last Used', render: (l) => esc(l.last_used ? CP.date(l.last_used) : 'Never') },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (l) => CP.actions([{ label: 'Remove', cls: 'danger', onClick: (e) => CP.act(e.currentTarget, () => rpc('extlogin.unlink', { id: l.id }), 'Removed') }]) }] }));
    if (d.providers.length) {
      const f = html(`<form><div class="grid2"><label class="f"><span>Provider</span><select name="provider">${d.providers.map((x) => `<option value="${esc(x.id)}">${esc(x.name)}</option>`).join('')}</select></label><label class="f"><span>Your Password</span><input type="password" name="password" autocomplete="current-password" required></label></div><div class="btn-row"><button class="btn" type="submit">Link</button></div></form>`);
      CP.submit(f, async (x) => { location.href = (await CP.request('/api/openid/link', x)).url; }); $('.pb', p).append(f);
    }
    root.append(p);
  };
  CP.questionsForm = async (root, onDone) => {
    const d = await rpc('secquestions.get'); if (d.viaAdmin || (!d.on && !d.set.length)) return; const id = `q${Math.random().toString(36).slice(2)}`;
    const f = html(`<form class="panel" autocomplete="off"><div class="ph">Security Questions${d.set.length ? ' <span class="badge ok">Set</span>' : ''}</div><div class="pb"><p>One of them is asked when you log in from an address you did not use before. Upper and lower case do not matter.</p><datalist id="${id}">${d.suggestions.map((q) => `<option value="${esc(q)}">`).join('')}</datalist>
      ${[0, 1, 2].map((i) => `<div class="grid2"><label class="f"><span>Question ${i + 1}</span><input type="text" class="q" list="${id}" maxlength="200" value="${esc(d.set[i] || d.suggestions[i])}" required></label><label class="f"><span>Answer ${i + 1}</span><input type="text" class="a" minlength="3" maxlength="200" required></label></div>`).join('')}
      <label class="f"><span>Your Password</span><input type="password" name="password" autocomplete="current-password" required></label><div class="btn-row"><button class="btn primary" type="submit">Save</button>${d.addresses.length ? '<button class="btn forget" type="button">Forget Known Addresses</button>' : ''}</div></div></form>`);
    CP.submit(f, async (x) => { const a = $$('.a', f); await rpc('secquestions.set', { password: x.password, answers: $$('.q', f).map((q, i) => ({ question: q.value, answer: a[i].value })) }); CP.toast('Security questions saved'); onDone(); });
    if ($('.forget', f)) $('.forget', f).onclick = (e) => CP.act(e.currentTarget, () => rpc('secquestions.forget'), 'Known addresses forgotten');
    root.append(f);
  };

  // ---------- API tokens ----------
  CP.tokenPanel = async (root, session, { all = false } = {}) => {
    const { tokens, ops } = await rpc('apitokens.list', { all });
    const list = html(`<div class="panel"><div class="ph">API Tokens<span class="grow"></span><button class="btn primary sm">Create Token</button></div><div class="pb flush"></div></div>`);
    $('.pb', list).append(CP.table({
      search: tokens.length > 5, empty: 'No API tokens.', searchKeys: ['name', 'owner'],
      columns: [{ key: 'name', label: 'Name' }, ...(all ? [{ key: 'owner', label: 'Owner' }] : []),
        { key: 'scope', label: 'May Use', sort: false, render: (t) => `<span class="mono">${esc(t.scope.slice(0, 4).join(', '))}</span>${t.scope.length > 4 ? ` and ${t.scope.length - 4} more` : ''}${t.ips.length ? `<br><span class="small muted">from ${esc(t.ips.join(', '))}</span>` : ''}` },
        { key: 'created', label: 'Created', render: (t) => esc(CP.date(t.created)) },
        { key: 'expires', label: 'Expires', render: (t) => (!t.expires ? '<span class="badge warn">never</span>' : t.expires < Date.now() ? '<span class="badge err">expired</span>' : esc(CP.date(t.expires))) },
        { key: 'lastUsed', label: 'Last Used', render: (t) => (t.lastUsed ? `${esc(CP.date(t.lastUsed))}<br><span class="small muted">${esc(t.lastIp || '')}</span>` : 'Never') },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (t) => CP.actions([{ label: 'Revoke', cls: 'danger', onClick: async (e) => {
          const btn = e.currentTarget;
          if (await CP.confirm('Revoke Token', `Programs that use <b>${esc(t.name)}</b> stop working at once.`, { label: 'Revoke', danger: true })) CP.act(btn, () => rpc('apitokens.revoke', { id: t.id }), 'Token revoked');
        } }]) }],
      rows: tokens,
    }));
    $('button', list).onclick = () => { list.replaceWith(form); $('[name=name]', form).focus(); };
    const groups = {}; for (const o of ops) (groups[o.name.split('.')[0]] = groups[o.name.split('.')[0]] || []).push(o);
    const form = html(`<form class="panel"><div class="ph">Create API Token</div><div class="pb">
      <div class="grid3"><label class="f"><span>Token Name</span><input type="text" name="name" maxlength="50" required></label>
        <label class="f"><span>Expires</span><select name="days"><option value="30">In 30 days</option><option value="90" selected>In 90 days</option><option value="365">In one year</option><option value="">Never</option></select></label>
        <label class="f"><span>Your Password</span><input type="password" name="password" autocomplete="current-password" required></label></div>
      <label class="f"><span>Allowed Addresses (optional)</span><input type="text" name="ips" placeholder="192.0.2.10, 198.51.100.0/24"><span class="f-help">The token works only from these addresses. Leave empty for any address.</span></label>
      <span class="f-label">What the token may do</span><p class="small muted">Give it only what the program needs. A token can never use the login, token, two-factor, SSH key and firewall tools.</p>
      <input type="hidden" name="scope"><div class="scopes"></div>
      <div class="btn-row"><button class="btn primary" type="submit">Create</button><button class="btn" type="button" data-x>Cancel</button></div></div></form>`);
    for (const [g, items] of Object.entries(groups)) {
      const el = html(`<div class="kv-row"><label class="check"><input type="checkbox" data-g="${esc(g)}"> <b>${esc(g)}</b> (everything)</label><div>${items.map((o) => `<label class="check"><input type="checkbox" data-op="${esc(o.name)}"> <span class="mono">${esc(o.name)}</span>${o.read ? ' <span class="small muted">read</span>' : ''}</label>`).join(' ')}</div></div>`);
      $('[data-g]', el).onchange = (e) => $$('[data-op]', el).forEach((c) => { c.checked = e.target.checked; c.disabled = e.target.checked; });
      $('.scopes', form).append(el);
    }
    $('[data-x]', form).onclick = CP.reload;
    CP.submit(form, async (d) => {
      const scope = [...$$('[data-g]:checked', form).map((c) => `${c.dataset.g}.*`), ...$$('[data-op]:checked:not(:disabled)', form).map((c) => c.dataset.op)];
      if (!scope.length) throw new Error('Choose at least one thing the token may do');
      const r = await rpc('apitokens.create', { name: d.name, days: d.days || null, password: d.password, scope, ips: d.ips.split(/[\s,]+/).filter(Boolean) });
      const first = scope[0].endsWith('.*') ? ops.find((o) => o.name.startsWith(scope[0].slice(0, -1))).name : scope[0];
      await CP.modal({ title: 'Your New Token', wide: true, buttons: [{ label: 'I Copied It', cls: 'primary', value: true }], body: `<div class="alert warn">Copy the token now. It is not stored and cannot be shown again.</div>
        <label class="f"><span>Token</span><input type="text" class="mono" readonly value="${esc(r.token)}"></label><span class="f-label">Example</span><pre class="log">curl -X POST ${esc(location.origin)}/api/rpc/${esc(first)} \\\n  -H "Authorization: Bearer YOUR_TOKEN" -H "Content-Type: application/json" -d '{}'</pre>` });
      CP.reload();
    });
    root.append(list);
  };

  // ---------- "do this first" screen ----------
  function mustScreen(session) {
    const need = session.actor.must; document.body.innerHTML = '';
    const el = html(`<div class="login-wrap"><div class="login-brand">${CP.wordmark(session.branding, session.actor.kind === 'admin' ? 'Admin' : 'Hosting')}</div>
      <div class="modal wide"><div class="modal-b"><div class="alert warn">${need[0] === 'password' ? 'You must choose a new password before you can continue.' : need[0] === 'questions' ? 'This server asks security questions at logins from new addresses. Choose yours to continue.' : 'This server requires two-factor authentication. Set it up to continue.'}</div><div class="work"></div>
      <button class="btn link out">Log out</button></div></div></div>`);
    document.body.append(el); $('.out', el).onclick = CP.logout;
    const work = $('.work', el); const next = () => location.reload();
    if (need[0] === 'questions') { CP.questionsForm(work, next).catch(CP.fail); return; }
    if (need[0] !== 'password') { CP.twoFactorSetup(work, next); return; }
    const f = html(`<form class="panel"><div class="ph">Change Password</div><div class="pb"><label class="f"><span>Current Password</span><input type="password" name="current" autocomplete="current-password" required></label><div class="pw"></div>
      <div class="btn-row"><button class="btn primary" type="submit">Change Password</button></div></div></form>`);
    $('.pw', f).append(CP.passwordField('password', 'New Password'));
    CP.submit(f, async (d) => { CP.checkConfirm(f); await rpc('auth.changePassword', { current: d.current, password: d.password }); next(); });
    work.append(f);
  }
  for (const name of ['whmShell', 'cpanelShell']) { const shell = CP[name]; if (shell) CP[name] = (session) => (session.actor.must && session.actor.must.length ? mustScreen(session) : shell(session)); }
}());
