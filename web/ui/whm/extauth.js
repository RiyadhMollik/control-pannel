'use strict';
// Admin panel: Manage External Authentications.
(function () {
  const { $, esc, html, rpc } = CP; const srv = CP.srv;
  const KNOWN = [['google', 'Google', 'https://accounts.google.com'], ['microsoft', 'Microsoft', 'https://login.microsoftonline.com/TENANT-ID/v2.0'], ['gitlab', 'GitLab', 'https://gitlab.com'], ['', 'Another provider', '']];
  CP.views.external_auth = async (root, _p, session) => {
    const d = await rpc('extlogin.config'); const ports = (session && session.ports) || {}; const back = [...new Set([location.port || 443, ports.cpanel].filter(Boolean))].map((p) => `https://${location.hostname}:${p}/openid/callback`);
    root.append(html(`<p class="lead">People can log in with an account they already have, after linking it once under Two-Factor Authentication. Register these addresses at the provider as allowed redirect addresses: ${back.map((b) => `<code>${esc(b)}</code>`).join(' ')}</p>`));
    const f = html('<form autocomplete="off"></form>');
    f.append(srv.panel('Add or Change a Provider', `<div class="btn-row">${KNOWN.map(([, n], i) => `<button type="button" class="btn sm" data-i="${i}">${n}</button>`).join('')}</div>
      <div class="grid2"><label class="f"><span>Short name</span><input type="text" name="id" maxlength="30" required><span class="f-help">Letters, digits and hyphens.</span></label><label class="f"><span>Name on the login page</span><input type="text" name="name" maxlength="40" required></label></div>
      <label class="f"><span>Issuer address</span><input type="url" name="issuer" class="mono" required></label>
      <div class="grid2"><label class="f"><span>Client ID</span><input type="text" name="clientId" class="mono" required></label><label class="f"><span>Client secret</span><input type="password" name="secret" autocomplete="new-password"><span class="f-help">Leave empty to keep the saved one.</span></label></div>
      <label class="check f"><input type="checkbox" name="enabled" checked> Show on the login page</label><div class="btn-row"><button class="btn primary" type="submit">Save</button></div>`));
    const fill = (p) => { for (const k of ['id', 'name', 'issuer', 'clientId']) $(`[name=${k}]`, f).value = p[k] || ''; $('[name=enabled]', f).checked = p.enabled !== false; $('[name=secret]', f).value = ''; };
    CP.$$('[data-i]', f).forEach((b) => { b.onclick = () => { const [id, name, issuer] = KNOWN[b.dataset.i]; fill({ id, name: id ? name : '', issuer }); }; });
    srv.submit(f, (x) => rpc('extlogin.save', { id: x.id, name: x.name, issuer: x.issuer.trim(), clientId: x.clientId.trim(), secret: x.secret, enabled: !!x.enabled }), () => { CP.toast('Saved'); CP.route(); });
    root.append(srv.tablePanel('Providers', { rows: d.providers, empty: 'No providers yet.', columns: [{ key: 'name', label: 'Name' }, { key: 'issuer', label: 'Issuer', cls: 'mono' }, { key: 'enabled', label: 'Status', render: (p) => `<span class="badge ${p.enabled ? 'ok' : ''}">${p.enabled ? 'On' : 'Off'}</span>` },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (p) => CP.actions([{ label: 'Edit', onClick: () => { fill(p); f.scrollIntoView(); } }, { label: 'Delete', cls: 'danger', onClick: async (e) => { const btn = e.currentTarget; if (await CP.confirm('Delete provider', `Delete <b>${esc(p.name)}</b> and all links to it?`, { label: 'Delete', danger: true })) CP.act(btn, () => rpc('extlogin.delete', { id: p.id }), 'Deleted'); } }]) }] }), f,
    srv.tablePanel('Linked Logins', { rows: d.links, search: true, empty: 'Nobody has linked a login.', columns: [{ key: 'who', label: 'User', render: (l) => esc(l.admin ? `${l.admin} (admin panel)` : l.account) }, { key: 'provider', label: 'Provider' }, { key: 'label', label: 'Login' }, { key: 'last_used', label: 'Last Used', render: (l) => esc(l.last_used ? CP.date(l.last_used) : 'Never') },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (l) => CP.actions([{ label: 'Remove', cls: 'danger', onClick: (e) => CP.act(e.currentTarget, () => rpc('extlogin.unlinkAny', { id: l.id }), 'Removed') }]) }] }));
  };
}());
