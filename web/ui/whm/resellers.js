'use strict';
// Admin panel: reseller tools (ownership, privileges and totals, messages, accounts and usage).
(function () {
  const { $, esc, html, rpc } = CP;
  const { panel, onSubmit, onClick, selectTable, accountCols, options, reload } = CP.kit;

  CP.views.change_owner = async (root) => {
    const [rows, resellers] = await Promise.all([rpc('accounts.list'), rpc('resellers.list')]); const box = panel('', { flush: true });
    const to = html(`<select data-w="s" aria-label="New owner">${options(['root', ...resellers.map((r) => r.username)])}</select>`);
    const go = onClick(html('<button type="button" class="btn sm primary">Change Owner</button>'), async () => {
      const usernames = t.need(); const owner = to.value;
      if (!(await CP.confirm('Change owner', `Give <b>${usernames.length === 1 ? esc(usernames[0]) : `${usernames.length} accounts`}</b> to <b>${esc(owner)}</b>?`, { label: 'Change Owner' }))) return;
      const r = await rpc('resellers.setOwner', { usernames, owner }); CP.toast(`${r.count} account(s) changed`);
      t.update(await rpc('accounts.list')); notes.innerHTML = r.notes.length ? `<div class="alert warn"><div>${r.notes.map(esc).join('<br>')}</div></div>` : '';
    });
    const t = selectTable({ rows, columns: [...accountCols, { key: 'package', label: 'Package' }], empty: 'No accounts yet.', searchKeys: ['domain', 'username', 'owner'], tools: [html('<span class="small">New owner</span>'), to, go] });
    const notes = html('<div role="status"></div>'); box.body.append(t); root.append(notes, box);
  };

  // Chooses a reseller, then renders the page part for it.
  async function pickReseller(root, params, render) {
    const list = await rpc('resellers.list');
    if (!list.length) { root.append(html('<div class="alert info"><div>There are no resellers yet. Create one in <a href="#/reseller_center">Reseller Center</a>.</div></div>')); return; }
    const box = panel('Reseller'); box.body.append(html(`<label class="f"><span>Reseller</span><select>${options(list.map((r) => r.username), params.reseller)}</select></label>`));
    const body = html('<div></div>'); root.append(box, body); const sel = $('select', box);
    const show = async () => { body.innerHTML = ''; try { await render(body, sel.value); } catch (e) { body.append(html(`<div class="alert err">${esc(e.message)}</div>`)); } };
    sel.onchange = show; await show();
  }
  CP.views.reseller_privileges = (root, params) => pickReseller(root, params, async (body, username) => {
    const d = await rpc('resellers.privileges', { username }); const groups = [...new Set(d.privileges.map((p) => p.group))];
    const f = html(`<form><div class="panel"><div class="ph">Privileges of ${esc(username)}</div><div class="pb"><div class="row"><button type="button" class="btn sm all">Allow All</button><button type="button" class="btn sm none">Allow None</button></div>
      ${groups.map((g) => `<h3 class="section-title">${esc(g)}</h3><div class="priv-grid">${d.privileges.filter((p) => p.group === g).map((p) => `<label class="check"><input type="checkbox" data-priv="${esc(p.id)}" ${p.allowed ? 'checked' : ''}> ${esc(p.label)}</label>`).join('')}</div>`).join('')}
      <p class="small muted">A reseller always works on their own accounts only. The server checks these privileges for every action.</p></div></div>
      <div class="panel"><div class="ph">Resource Totals</div><div class="pb"><p class="small muted">Given out now: ${d.totals.accounts} account(s), ${esc(CP.mb(d.totals.disk_mb))} disk, ${esc(CP.mb(d.totals.bw_mb))} bandwidth.</p><div class="lims"></div>
        <label class="check"><input type="checkbox" name="oversell" ${d.oversell ? 'checked' : ''}> Allow overselling: count what accounts use, not what they were given</label></div></div>
      <div class="panel"><div class="ph">Nameservers</div><div class="pb"><p class="small muted">Used for new domains of this reseller's customers. Leave empty to use the server's own${d.serverNameservers.length ? ` (${esc(d.serverNameservers.join(', '))})` : ''}.</p>
        <div class="grid2">${[0, 1, 2, 3].map((i) => `<label class="f"><span>Nameserver ${i + 1}</span><input type="text" ${i ? '' : 'name="nameservers"'} class="ns" value="${esc(d.nameservers[i] || '')}" spellcheck="false" autocapitalize="none"></label>`).join('')}</div>
        <label class="check"><input type="checkbox" name="updateZones"> Also change the zones their customers already have</label></div></div>
      <div class="btn-row"><button class="btn primary" type="submit">Save</button></div></form>`);
    $('.lims', f).append(CP.limitField('max_accounts', 'Accounts', d.limits.max_accounts), CP.limitField('disk_mb', 'Total Disk Space', d.limits.disk_mb, { unit: 'MB' }), CP.limitField('bw_mb', 'Total Monthly Bandwidth', d.limits.bw_mb, { unit: 'MB' }));
    const boxes = CP.$$('[data-priv]', f); $('.all', f).onclick = () => boxes.forEach((b) => { b.checked = true; }); $('.none', f).onclick = () => boxes.forEach((b) => { b.checked = false; });
    onSubmit(f, async (v) => {
      const r = await rpc('resellers.setPrivileges', { username, allowed: boxes.filter((b) => b.checked).map((b) => b.dataset.priv), limits: { max_accounts: CP.readLimit(f, 'max_accounts'), disk_mb: CP.readLimit(f, 'disk_mb'), bw_mb: CP.readLimit(f, 'bw_mb') },
        oversell: v.oversell, nameservers: CP.$$('.ns', f).map((i) => i.value.trim()).filter(Boolean), updateZones: v.updateZones });
      CP.toast(r.zones ? `Saved. ${r.zones} zone(s) changed.` : 'Saved');
    });
    body.append(f);
  });

  CP.views.reseller_ips = (root, params) => pickReseller(root, params, async (body, username) => {
    const d = await rpc('resellerips.get', { username });
    const f = html(`<form><div class="panel"><div class="ph">Main Shared Address</div><div class="pb"><label class="f"><span>New accounts of ${esc(username)} use</span><select name="shared" class="mono"><option value="">${esc(d.main)} (the server's shared address)</option>
      ${d.addresses.filter((a) => a.ip !== d.main && (!a.reserved || a.ip === d.shared)).map((a) => `<option ${a.ip === d.shared ? 'selected' : ''}>${esc(a.ip)}</option>`).join('')}</select><span class="f-help">Accounts that exist already keep their address.</span></label></div></div>
      <div class="panel"><div class="ph">Other Addresses This Reseller May Use</div><div class="pb"><p class="small muted">With these, the reseller can use Change Site’s IP Address for their own accounts.</p>${d.addresses.filter((a) => a.ip !== d.main).map((a) => `<label class="check"><input type="checkbox" data-ip="${esc(a.ip)}" ${d.delegated.includes(a.ip) ? 'checked' : ''} ${a.reserved ? 'disabled' : ''}> <span class="mono">${esc(a.ip)}</span> <span class="small muted">${a.accounts} account(s)${a.reserved ? ', reserved' : ''}${a.others.length ? `, also ${esc(a.others.join(', '))}` : ''}</span></label>`).join('') || '<p>The server has no other addresses. <a href="#/ip_add">Add one</a>.</p>'}</div></div>
      <div class="btn-row"><button class="btn primary" type="submit">Save</button></div></form>`);
    onSubmit(f, async (x) => { await rpc('resellerips.set', { username, shared: x.shared || null, delegated: CP.$$('[data-ip]:checked', f).map((i) => i.dataset.ip) }); CP.toast('Saved'); });
    body.append(f);
  });
  CP.views.reseller_reset = (root, params) => pickReseller(root, params, async (body, username) => {
    const p = html(`<div class="panel"><div class="ph">Reset ${esc(username)}</div><div class="pb"><p>This gives <b>${esc(username)}</b> every reseller privilege again and removes their totals, nameservers and addresses. Their accounts, packages and password stay.</p></div></div>`);
    $('.pb', p).append(CP.actions([{ label: 'Reset Reseller', cls: 'danger', onClick: async () => { if (!await CP.confirm('Reset Reseller', `Reset <b>${esc(username)}</b>? Limits you set for this reseller no longer apply.`, { label: 'Reset', danger: true })) return; try { await rpc('resellers.reset', { username }); CP.toast('Reset'); } catch (e) { CP.fail(e); } } }]));
    body.append(p);
  });

  CP.views.email_resellers = (root) => CP.kit.announce(root, { op: 'resellers.email', who: 'resellers', accounts: false });

  const usageOf = (used, mb) => `${esc(CP.bytes(used))} / ${esc(CP.mb(mb))}`;
  CP.views.reseller_accounts = async (root, params, session) => {
    const isRoot = session.actor.role === 'root'; const d = await rpc('resellers.usage', isRoot && params.reseller ? { username: params.reseller } : {}); const box = panel('', { flush: true });
    const tools = isRoot ? html(`<label class="row small">Owner <select data-w="s"><option value="">All</option>${options(d.summary.map((s) => s.username), params.reseller)}</select></label>`) : null;
    if (tools) $('select', tools).onchange = (e) => CP.go('reseller_accounts', e.target.value ? { reseller: e.target.value } : undefined);
    box.body.append(CP.table({
      search: true, searchKeys: ['domain', 'username', 'owner', 'package'], tools, rows: d.accounts, empty: 'No accounts.',
      columns: [{ key: 'domain', label: 'Domain', render: (a) => `${esc(a.domain)}${a.suspended ? ' <span class="badge err">suspended</span>' : ''}` }, { key: 'username', label: 'Username' }, { key: 'owner', label: 'Owner' }, { key: 'package', label: 'Package' },
        { key: 'diskUsed', label: 'Disk', render: (a) => usageOf(a.diskUsed, a.limits.disk_mb) }, { key: 'bwUsed', label: 'Bandwidth', render: (a) => usageOf(a.bwUsed, a.limits.bw_mb) },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (a) => CP.actions([{ label: 'Hosting Panel', onClick: () => CP.openCpanel(a.username) }, { label: 'Modify', onClick: () => CP.go('modify_account', { user: a.username }) }]) }],
    }));
    root.append(box);
  };
  CP.views.reseller_usage = async (root, _p, session) => {
    const d = await rpc('resellers.usage'); const box = panel('', { flush: true });
    const of = (n, max) => `${n} / ${max === null ? 'unlimited' : max}`;
    box.body.append(CP.table({
      rows: d.summary, empty: 'No resellers yet.', search: d.summary.length > 10,
      columns: [{ key: 'username', label: 'Reseller' }, { key: 'accounts', label: 'Accounts', render: (r) => esc(of(r.accounts, r.limits.max_accounts)) }, { key: 'suspended', label: 'Suspended' },
        { key: 'diskUsed', label: 'Disk used', render: (r) => esc(CP.bytes(r.diskUsed)) }, { key: 'dg', label: 'Disk given out / total', sort: false, render: (r) => esc(`${CP.mb(r.allocated.disk_mb)} / ${CP.mb(r.limits.disk_mb)}`) },
        { key: 'bwUsed', label: 'Bandwidth this month', render: (r) => esc(CP.bytes(r.bwUsed)) }, { key: 'bg', label: 'Bandwidth given out / total', sort: false, render: (r) => esc(`${CP.mb(r.allocated.bw_mb)} / ${CP.mb(r.limits.bw_mb)}`) },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (r) => CP.actions([session.actor.role === 'root' && { label: 'Accounts', onClick: () => CP.go('reseller_accounts', { reseller: r.username }) },
          session.actor.role === 'root' && r.username !== 'root' && { label: 'Privileges', onClick: () => CP.go('reseller_privileges', { reseller: r.username }) }]) }],
    }));
    // Manage Account Status: suspend or unsuspend several accounts at once.
    const status = panel('Manage Account Status', { flush: true });
    const set = (suspend) => async () => {
      const usernames = t.need(); const f = html(`<div><p>${suspend ? 'Suspend' : 'Unsuspend'} <b>${usernames.length === 1 ? esc(usernames[0]) : `${usernames.length} accounts`}</b>?</p>${suspend ? '<label class="f"><span>Reason</span><input type="text" name="reason" maxlength="200"></label>' : ''}</div>`);
      const r = await CP.modal({ title: suspend ? 'Suspend accounts' : 'Unsuspend accounts', body: f, buttons: [{ label: 'Cancel', value: null }, { label: suspend ? 'Suspend' : 'Unsuspend', cls: suspend ? 'danger' : 'primary', action: () => rpc('acct.bulkStatus', { usernames, suspend, reason: suspend ? $('input', f).value : '' }) }] });
      if (!r) return;
      const bad = r.results.filter((x) => !x.ok); if (bad.length) CP.fail(new Error(bad.map((x) => `${x.username}: ${x.error}`).join('; '))); else CP.toast('Saved');
      reload();
    };
    const t = selectTable({ rows: d.accounts, empty: 'No accounts.', searchKeys: ['domain', 'username', 'owner'],
      tools: [onClick(html('<button type="button" class="btn sm danger">Suspend</button>'), set(true)), onClick(html('<button type="button" class="btn sm">Unsuspend</button>'), set(false))],
      columns: [...accountCols, { key: 'suspended', label: 'Status', render: (a) => (a.suspended ? `<span class="badge err">suspended</span> <span class="small muted">${esc(a.suspendReason || '')}</span>` : '<span class="badge ok">active</span>') }] });
    status.body.append(t); root.append(box, status);
  };
}());
