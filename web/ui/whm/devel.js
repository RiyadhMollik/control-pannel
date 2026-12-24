'use strict';
// Admin panel: hooks, API reference, customization, panel news and the change log.
(function () {
  const { $, esc, html, rpc, srv } = CP;

  CP.views.hooks = async (root) => {
    const h = await rpc('hooks.list');
    root.append(html(`<p>A hook runs one of your scripts after something happens in the panel. Put scripts in <code>${esc(h.dir)}</code> on the server. They run as root, so they must be owned by root, not writable by anyone else, and executable. Details of the event arrive as JSON on standard input, without passwords or keys. A script is stopped after 60 seconds.</p>`));
    const usable = h.scripts.filter((s) => s.ok);
    if (usable.length) {
      const f = html('<form></form>');
      f.append(srv.panel('Add a hook', `<div class="grid2"><label class="f"><span>Event</span><select name="event">${h.events.map((e) => `<option>${esc(e)}</option>`).join('')}</select></label><label class="f"><span>Script</span><select name="script">${usable.map((s) => `<option>${esc(s.name)}</option>`).join('')}</select></label></div><div class="btn-row"><button class="btn primary" type="submit">Add Hook</button></div>`));
      srv.submit(f, (d) => rpc('hooks.add', d), () => { CP.toast('Hook added'); CP.route(); }); root.append(f);
    } else root.append(html(`<div class="alert info">There are no usable scripts in ${esc(h.dir)} yet.</div>`));
    root.append(srv.tablePanel('Hooks', { rows: h.hooks, empty: 'There are no hooks.', columns: [{ key: 'event', label: 'Event', cls: 'mono' }, { key: 'script', label: 'Script', cls: 'mono' }, { key: 'enabled', label: 'Status', render: (x) => (x.enabled ? '<span class="badge ok">On</span>' : '<span class="badge">Off</span>') },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (x) => CP.actions([{ label: 'Test', onClick: (e) => srv.act(e, () => rpc('hooks.test', { id: x.id })).then(async (r) => { if (r) { await srv.showLog(`${x.script}: exit code ${r.code}`, [r.output || '(no output)']); CP.route(); } }) }, { label: x.enabled ? 'Turn Off' : 'Turn On', onClick: (e) => srv.act(e, () => rpc('hooks.set', { id: x.id, enabled: !x.enabled })).then((r) => r && CP.route()) },
        { label: 'Delete', cls: 'danger', onClick: (e) => srv.act(e, () => rpc('hooks.delete', { id: x.id }), 'Hook deleted').then((r) => r && CP.route()) }]) }] }));
    const broken = h.scripts.filter((s) => !s.ok); if (broken.length) root.append(srv.tablePanel('Scripts that cannot be used', { rows: broken, columns: [{ key: 'name', label: 'File', cls: 'mono' }, { key: 'problem', label: 'Problem' }] }));
    root.append(srv.tablePanel('Recent runs', { rows: h.runs, empty: 'No hook has run yet.', columns: [{ key: 'time', label: 'Time', render: (r) => esc(CP.date(r.time)) }, { key: 'event', label: 'Event', cls: 'mono' }, { key: 'script', label: 'Script', cls: 'mono' }, { key: 'code', label: 'Result', render: (r) => `<span class="badge ${r.code === 0 ? 'ok' : 'err'}">${r.code === 0 ? 'OK' : `Exit ${r.code}`}</span> ${r.ms} ms` }, { key: 'output', label: 'Output', render: (r) => esc(String(r.output || '').slice(0, 200)) }] }));
  };

  const type = (a) => (a.type === 'choice' ? a.values.map((x) => JSON.stringify(x)).join(' | ') : a.type === 'list' ? `list of ${type(a.item)}` : a.type === 'map' ? `map of ${type(a.item)}` : a.type === 'object' ? `{ ${Object.entries(a.fields).map(([k, x]) => `${k}${x.optional ? '?' : ''}: ${type(x)}`).join(', ')} }` : a.type);
  const limits = (a) => [a.min !== undefined && a.min !== 0 && `min ${a.min}`, a.max !== undefined && a.max !== null && `max ${a.max}`, a.default !== undefined && a.default !== '' && `default ${JSON.stringify(a.default)}`].filter(Boolean).join(', ');
  const ROLE = { root: 'Root', admin: 'Root and resellers', account: 'Hosting account', any: 'Any login', public: 'Public' };
  CP.views.api_docs = async (root) => {
    const ops = await rpc('devel.api');
    root.append(srv.panel('How to call the API', `<p>Create a token in Manage API Tokens, then send a POST request with JSON arguments. Admin operations use the port of this panel, account operations the port of the hosting panel. The answer is JSON; errors have an <code>error</code> field and a 4xx status.</p><pre class="log">curl -X POST ${esc(location.origin)}/api/rpc/accounts.list \\
  -H "Authorization: Bearer YOUR_TOKEN" \\
  -H "Content-Type: application/json" -d '{}'</pre>`));
    root.append(srv.tablePanel(`Operations (${ops.length})`, { search: true, searchKeys: ['name', 'who'], rows: ops.map((o) => ({ ...o, who: ROLE[o.role] || o.role, n: Object.keys(o.args).length })), columns: [
      { key: 'name', label: 'Operation', cls: 'mono' }, { key: 'who', label: 'Who may call it' }, { key: 'read', label: 'Kind', render: (o) => (o.stream ? (o.stream === 'in' ? 'Upload' : 'Download') : o.read ? 'Reads' : 'Changes') },
      { key: 'n', label: 'Arguments', render: (o) => (o.n ? Object.entries(o.args).map(([k, a]) => `<div><code>${esc(k)}</code>${a.optional ? ' (optional)' : ''}: <span class="small">${esc(type(a))}${limits(a) ? ` (${esc(limits(a))})` : ''}</span></div>`).join('') : 'None') },
    ] }));
  };

  CP.views.customization = async (root) => {
    const b = await rpc('settings.branding'); let logo = b.logo || '';
    const f = html('<form></form>');
    f.append(srv.panel('Logo and login page', `<div class="f"><span class="f-label">Logo</span><p class="prev"></p><input type="file" accept="image/png,image/jpeg,image/webp" aria-label="Logo file"> <button type="button" class="btn sm rm">Remove</button><span class="f-help">PNG, JPEG or WebP, at most 64 KB. It replaces the logo letters in both panels and on the login pages. A square picture fits best.</span></div>
      <label class="f"><span>Message on the login pages</span><input type="text" name="loginMessage" maxlength="500" value="${esc(b.loginMessage || '')}"></label><label class="f"><span>Support address</span><input type="text" name="supportUrl" maxlength="300" value="${esc(b.supportUrl || '')}" placeholder="https://example.com/support or mailto:help@example.com"><span class="f-help">Shown as "Get help" on the login pages.</span></label>
      <div class="btn-row"><button class="btn primary" type="submit">Save</button><a class="btn" href="#/branding">Name and Colours</a></div>`));
    const draw = () => { $('.prev', f).innerHTML = logo ? `<img class="logo-img" alt="Current logo" src="${esc(logo)}">` : '<span class="muted">No logo: the letters are used.</span>'; $('.rm', f).hidden = !logo; }; draw();
    $('.rm', f).onclick = () => { logo = ''; draw(); };
    $('input[type=file]', f).onchange = (e) => { const file = e.target.files[0]; if (!file) return; if (file.size > 65536) { CP.toast('The picture is larger than 64 KB', 'err'); return; } const r = new FileReader(); r.onload = () => { logo = r.result; draw(); }; r.readAsDataURL(file); };
    srv.submit(f, (d) => rpc('settings.setCustomization', { logoData: logo, loginMessage: d.loginMessage, supportUrl: d.supportUrl }), 'Saved. Reload to see it everywhere.');
    root.append(f);
  };

  CP.views.panel_news = async (root) => {
    const list = await rpc('settings.newsAll'); const WHO = { both: 'Both panels', whm: 'Admin panel', cpanel: 'Hosting panels' };
    const edit = async (n = {}) => {
      const opt = (v, t, cur) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${t}</option>`;
      const body = html(`<form><label class="f"><span>Title</span><input type="text" name="title" maxlength="120" value="${esc(n.title || '')}"></label><label class="f"><span>Text</span><textarea name="body" rows="5" maxlength="4000">${esc(n.body || '')}</textarea></label><div class="grid2"><label class="f"><span>Show in</span><select name="audience">${Object.entries(WHO).map(([k, t]) => opt(k, t, n.audience)).join('')}</select></label>
        <label class="f"><span>Style</span><select name="kind">${opt('info', 'Information', n.kind)}${opt('warn', 'Warning', n.kind)}</select></label><label class="f"><span>Show for (days)</span><input type="number" name="days" min="1" max="365" placeholder="Until deleted" value="${n.expires ? Math.max(1, Math.ceil((n.expires - Date.now()) / 864e5)) : ''}"></label></div></form>`);
      if (await CP.modal({ title: n.id ? 'Edit Announcement' : 'New Announcement', body, buttons: [{ label: 'Cancel', value: false }, { label: 'Publish', cls: 'primary', action: async (b) => { const d = CP.formData(b); await rpc('settings.saveNews', { ...(n.id && { id: n.id }), title: d.title, body: d.body, audience: d.audience, kind: d.kind, ...(d.days && { days: Number(d.days) }) }); return true; } }] })) { CP.toast('Published'); CP.route(); }
    };
    root.append(html('<p>Announcements appear at the top of the home page.</p>'), CP.actions([{ label: 'New Announcement', cls: 'primary', onClick: () => edit() }]), srv.tablePanel('Announcements', { rows: list, empty: 'Nothing is announced.', columns: [{ key: 'title', label: 'Title' }, { key: 'audience', label: 'Shown in', render: (n) => WHO[n.audience] }, { key: 'created', label: 'Published', render: (n) => esc(CP.date(n.created)) }, { key: 'expires', label: 'Until', render: (n) => (!n.expires ? 'Deleted' : n.expires < Date.now() ? '<span class="badge">Expired</span>' : esc(CP.date(n.expires))) },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (n) => CP.actions([{ label: 'Edit', onClick: () => edit(n) }, { label: 'Delete', cls: 'danger', onClick: (e) => srv.act(e, () => rpc('settings.deleteNews', { id: n.id }), 'Deleted').then((r) => r && CP.route()) }]) }] }));
  };

  CP.views.panel_changelog = async (root) => {
    for (const r of await rpc('settings.changelog')) root.append(srv.panel(`${r.title} (${r.version}, ${r.date})`, `<ul>${r.changes.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>`));
  };
}());
