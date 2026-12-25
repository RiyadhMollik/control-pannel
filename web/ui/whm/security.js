'use strict';
// Admin panel: security tools.
(function () {
  const { $, $$, esc, html, rpc } = CP;
  const badge = (yes, a = 'On', b = 'Off') => `<span class="badge ${yes ? 'ok' : ''}">${yes ? a : b}</span>`;
  const panel = (title, body = '', flush = false) => html(`<div class="panel"><div class="ph">${title}</div><div class="pb ${flush ? 'flush' : ''}">${body}</div></div>`);
  const lead = (t) => html(`<p class="lead">${t}</p>`);
  const alert = (kind, t) => html(`<div class="alert ${kind}">${t}</div>`);
  const form = (title, body, label = 'Save') => html(`<form class="panel"><div class="ph">${title}</div><div class="pb">${body}<div class="btn-row"><button class="btn primary" type="submit">${label}</button></div></div></form>`);
  const danger = async (btn, title, text, label, fn, done) => { if (await CP.confirm(title, text, { label, danger: true })) CP.act(btn, fn, done); };

  // ---------------------------------------------------------------- Two-factor
  CP.views.two_factor_whm = async (root) => {
    await CP.twoFactorPanel(root); await CP.externalLogins(root); await CP.questionsForm(root, CP.reload);
    const u = await rpc('twofactor.users');
    const table = (rows, kind) => CP.table({ rows, search: true, searchKeys: ['username', 'domain'], columns: [{ key: 'username', label: 'User' }, kind === 'account' ? { key: 'domain', label: 'Domain' } : { key: 'role', label: 'Role' }, { key: 'enabled', label: 'Two-Factor', render: (r) => badge(r.enabled) },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (r) => CP.actions([r.enabled && { label: 'Reset', cls: 'danger', onClick: (e) => danger(e.currentTarget, 'Reset Two-Factor', `<b>${esc(r.username)}</b> can then log in with only the password. Do this only after you are sure who is asking.`, 'Reset', () => rpc('twofactor.reset', { kind, username: r.username }), 'Two-factor authentication was reset') }]) }] });
    if (u.admins.length) { const a = panel('Admin and Reseller Logins', '', true); $('.pb', a).append(table(u.admins, 'admin')); root.append(a); }
    const p = panel('Hosting Accounts', '', true); $('.pb', p).append(table(u.accounts, 'account')); root.append(p);
  };

  // ---------------------------------------------------------------- API tokens
  CP.views.api_tokens_whm = async (root, params, session) => {
    const all = params.all === '1';
    root.append(html(`<div class="tabs"><a href="#/api_tokens_whm" class="${all ? '' : 'on'}">Your Tokens</a><a href="#/api_tokens_whm?all=1" class="${all ? 'on' : ''}">All Tokens on This Server</a></div>`));
    await CP.tokenPanel(root, session, { all });
  };

  // ---------------------------------------------------------------- Security Policies
  CP.views.security_policies = async (root) => {
    const p = await rpc('secpolicy.get'); const c = (n, l) => `<label class="check"><input type="checkbox" name="${n}" ${p[n] ? 'checked' : ''}> ${l}</label>`;
    root.append(lead('Checked at every login. People who do not meet a policy are asked to fix it before the panel opens. API tokens keep working.'));
    const f = form('Policies', `<label class="f"><span>Maximum Password Age (days)</span><input type="number" name="passwordDays" min="0" max="3650" value="${p.passwordDays}"><span class="f-help">0 turns this off. The age of existing passwords is counted from the first login after you turn it on.</span></label>
      <div class="f"><span class="f-label">Password Age Applies To</span>${c('passwordAdmins', 'Admin and reseller logins')}${c('passwordAccounts', 'Hosting accounts')}</div>
      <div class="f"><span class="f-label">Require Two-Factor Authentication For</span>${c('twoFactorAdmins', 'Admin and reseller logins')}${c('twoFactorAccounts', 'Hosting accounts')}</div>
      <div class="f"><span class="f-label">Ask a Security Question at Logins From New Addresses For</span>${c('questionsAdmins', 'Admin and reseller logins')}${c('questionsAccounts', 'Hosting accounts')}</div>
      <p class="small muted">Minimum strength is set under <a href="#/password_strength">Password Strength Configuration</a>.</p>`);
    CP.submit(f, async (d) => { await rpc('secpolicy.set', d); CP.toast('Policies saved'); });
    root.append(f);
  };

  // ---------------------------------------------------------------- Host Access Control
  CP.views.host_access = async (root) => {
    const s = await rpc('hostaccess.get'); const skew = s.now - Date.now();
    root.append(lead('Allow or deny connections to services by address. Rules are checked from top to bottom and the first match decides. Without a match, the connection is allowed.'));
    if (s.problem) { root.append(alert('err', esc(s.problem))); }
    root.append(alert('info', `Your address is ${esc(s.yourIp || 'unknown')}. The panel ports always stay open for the address that saved the rules. New rules are undone after ${s.wait} seconds unless you keep them.`));
    if (s.pending) {
      const p = html('<div class="panel"><div class="ph">Keep the New Rules?</div><div class="pb"><p>The new rules are active. Check that you can still open a <b>new</b> SSH connection and your sites. They are undone in <b class="left"></b>.</p><div class="btn-row"><button class="btn primary">Keep These Rules</button><button class="btn danger">Undo Now</button></div></div></div>');
      const tick = () => { const n = Math.ceil((s.pending.until - Date.now() - skew) / 1000); if (n <= 0) { CP.clearTimers(); CP.toast('The rules were not confirmed and have been undone', 'warn'); setTimeout(CP.reload, 1500); } $('.left', p).textContent = `${Math.max(0, n)} seconds`; };
      tick(); CP.every(1000, tick);
      const [keep, undo] = $$('button', p);
      keep.onclick = () => CP.act(keep, () => rpc('hostaccess.confirm', { id: s.pending.id }), 'The rules are now permanent'); undo.onclick = () => CP.act(undo, () => rpc('hostaccess.revert'), 'Undone');
      root.append(p);
    }
    const rows = (s.pending ? s.pending.rules : s.rules).map((r) => ({ ...r }));
    const box = panel(`Rules<span class="grow"></span><button class="btn sm" data-add>Add Rule</button>`, '<table class="t"><thead><tr><th>Action</th><th>From</th><th>Service</th><th>Port</th><th>Comment</th><th></th></tr></thead><tbody></tbody></table>', true);
    box.append(html('<div class="pb"><button class="btn primary" data-save>Apply for a Trial</button></div>'));
    const read = () => $$('tbody tr[data-r]', box).forEach((tr, i) => { rows[i] = CP.formData(tr); });
    const draw = () => {
      const tb = $('tbody', box); tb.innerHTML = '';
      if (!rows.length) tb.append(html('<tr><td colspan="6" class="empty">No rules: every address may connect to every service.</td></tr>'));
      rows.forEach((r, i) => {
        const tr = html(`<table><tbody><tr data-r><td><select name="action"><option value="allow">Allow</option><option value="deny" ${r.action === 'deny' ? 'selected' : ''}>Deny</option></select></td><td><input type="text" name="source" value="${esc(r.source)}" placeholder="any or 192.0.2.0/24"></td>
          <td><select name="service">${s.services.map((x) => `<option value="${x.id}" ${x.id === r.service ? 'selected' : ''}>${esc(x.label)}</option>`).join('')}</select></td><td><input type="text" name="port" value="${esc(r.port || '')}" placeholder="8000-8100"></td><td><input type="text" name="comment" maxlength="100" value="${esc(r.comment || '')}"></td><td class="actions"></td></tr></tbody></table>`).querySelector('tr');
        const port = $('[name=port]', tr); const svc = $('[name=service]', tr); const sync = () => port.classList.toggle('hidden', svc.value !== 'custom'); svc.onchange = sync; sync();
        $('.actions', tr).append(CP.actions([i > 0 && { label: 'Up', onClick: () => { read(); [rows[i - 1], rows[i]] = [rows[i], rows[i - 1]]; draw(); } }, { label: 'Remove', onClick: () => { read(); rows.splice(i, 1); draw(); } }]));
        tb.append(tr);
      });
    };
    $('[data-add]', box).onclick = () => { read(); rows.push({ action: 'allow', source: '', service: 'ssh', port: '', comment: '' }); draw(); };
    const save = $('[data-save]', box); save.disabled = !!s.pending || !!s.problem;
    save.onclick = async () => {
      read();
      if (await CP.confirm('Apply These Rules', `They become active now. If you do not keep them within ${s.wait} seconds, the server puts the previous rules back by itself.`, { label: 'Apply' })) CP.act(save, () => rpc('hostaccess.apply', { rules: rows }));
    };
    draw(); root.append(box);
  };

  // ---------------------------------------------------------------- SMTP Restrictions
  CP.views.smtp_restrictions = async (root) => {
    const s = await rpc('smtprestrict.get');
    root.append(lead('Only the mail server and root may connect to other mail servers (ports 25, 465 and 587). A hacked site then cannot send spam around your sending limits. Sites can still send mail through this server.'));
    if (s.problem) root.append(alert('err', esc(s.problem)));
    if (s.enabled && !s.active) root.append(alert('err', 'The restriction is switched on but its rules are not loaded. Turn it off and on again.'));
    const p = panel(`Status ${badge(s.enabled && s.active)}`, `${s.active ? `<p>${esc(s.blocked)} connection attempts blocked since the rules were loaded.</p>` : ''}<p class="small muted">Sites that send through an outside mail service on these ports stop working while this is on.</p><div class="btn-row"><button class="btn ${s.enabled ? '' : 'primary'}">${s.enabled ? 'Turn Off' : 'Turn On'}</button></div>`);
    const b = $('button', p); b.disabled = !!s.problem; b.onclick = () => CP.act(b, () => rpc('smtprestrict.set', { enabled: !s.enabled }), 'Saved'); root.append(p);
  };

  // ---------------------------------------------------------------- ModSecurity
  const needWaf = (root, s) => { if (s.installed && s.loaded) return true; root.append(alert('warn', s.installed ? 'The ModSecurity module is installed but not enabled in Apache (<code>a2enmod security2</code>).' : 'ModSecurity is not installed. Install the packages <code>libapache2-mod-security2</code> and <code>modsecurity-crs</code>.')); return false; };
  CP.views.modsecurity_whm = async (root) => {
    const s = await rpc('modsec.config'); if (!needWaf(root, s)) return;
    if (!s.crs) root.append(alert('warn', 'The OWASP rule set (package <code>modsecurity-crs</code>) is missing: only your own rules apply.'));
    const r = (v, l, h) => `<div><label class="check"><input type="radio" name="engine" value="${v}" ${s.engine === v ? 'checked' : ''}> <b>${l}</b></label><span class="f-help">${h}</span></div>`;
    const f = form('Global Configuration', `<div class="f"><span class="f-label">Rules Engine</span>${r('On', 'Process the rules', 'Requests that look like attacks are blocked.')}${r('DetectionOnly', 'Record only', 'Matches are written to the hits list, nothing is blocked. Good for a first trial.')}${r('Off', 'Do not process the rules', 'No protection.')}</div>
      <div class="grid3"><label class="f"><span>Strictness (Paranoia Level)</span><select name="paranoia">${[1, 2, 3, 4].map((n) => `<option ${n === s.paranoia ? 'selected' : ''}>${n}</option>`).join('')}</select><span class="f-help">1 suits most servers. Higher levels find more but also block normal visitors.</span></label>
      <label class="f"><span>Block at Score</span><input type="number" name="threshold" min="3" max="100" value="${s.threshold}"><span class="f-help">A critical match counts 5. Lower is stricter.</span></label>
      <label class="f"><span>Largest Request Checked (MB)</span><input type="number" name="bodyLimitMb" min="1" max="1024" value="${s.bodyLimitMb}"></label></div>`);
    CP.submit(f, async (d) => { await rpc('modsec.setConfig', d); CP.toast('ModSecurity configuration saved'); CP.reload(); });
    const p = panel('Domains That Turned ModSecurity Off', '', true); $('.pb', p).append(CP.table({ rows: s.offDomains, empty: 'None.', columns: [{ key: 'domain', label: 'Domain' }, { key: 'account', label: 'Account' }] }));
    root.append(f, p);
  };
  CP.views.modsec_tools = async (root, params) => {
    const s = await rpc('modsec.config'); if (!needWaf(root, s)) return;
    const tab = params.tab === 'rules' ? 'rules' : 'hits';
    root.append(html(`<div class="tabs"><a href="#/modsec_tools" class="${tab === 'hits' ? 'on' : ''}">Hits List</a><a href="#/modsec_tools?tab=rules" class="${tab === 'rules' ? 'on' : ''}">Rules</a></div>`));
    if (s.engine === 'Off') root.append(alert('warn', 'ModSecurity is off. Turn it on under <a href="#/modsecurity_whm">ModSecurity Configuration</a>.'));
    const setRule = (btn, id, on) => CP.act(btn, () => rpc('modsec.setRule', { id: Number(id), on }), on ? `Rule ${id} is on again` : `Rule ${id} is off`);
    if (tab === 'hits') {
      const h = await rpc('modsec.hits'); const rows = h.hits.map((x) => ({ ...x, text: `${x.rules.map((r) => `${r.id} ${r.msg}`).join(' ')}` }));
      const p = panel('Recent Hits', '', true);
      $('.pb', p).append(CP.table({ rows, search: true, searchKeys: ['ip', 'host', 'uri', 'text'], empty: 'No hits recorded.', columns: [{ key: 'time', label: 'Time', cls: 'nowrap', render: (x) => esc(CP.date(x.time)) }, { key: 'ip', label: 'Address' }, { key: 'host', label: 'Request', render: (x) => `${esc(x.host)}<br><span class="mono small">${esc(x.uri)}</span>` },
        { key: 'text', label: 'Rules', render: (x) => x.rules.map((r) => `<div class="small"><b>${esc(r.id)}</b> ${esc(r.msg)}</div>`).join('') }, { key: 'blocked', label: 'Result', render: (x) => (x.blocked ? '<span class="badge err">blocked</span>' : '<span class="badge warn">recorded</span>') },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (x) => { const r = x.rules.find((y) => !/^(949|959|980)/.test(y.id)); return r && !h.disabled.includes(Number(r.id)) ? CP.actions([{ label: `Turn Off ${r.id}`, onClick: (e) => danger(e.currentTarget, 'Turn Off Rule', `Rule ${esc(r.id)} (${esc(r.msg)}) stops working for <b>every site</b>.`, 'Turn Off', () => rpc('modsec.setRule', { id: Number(r.id), on: false }), 'Rule turned off') }]) : ''; } }] }));
      root.append(p); return;
    }
    const cur = await rpc('modsec.rules');
    const f = form('Your Own Rules', `<p class="small muted">SecRule and SecAction directives, tested before they are used. Give each rule its own id between 1 and 99999. Rules that run programs are refused.</p><label class="f"><span>Rules</span><textarea name="rules" rows="14" class="mono" spellcheck="false">${esc(cur.rules)}</textarea></label>`, 'Test and Save');
    CP.submit(f, async (d) => { await rpc('modsec.setRules', d); CP.toast('Rules saved'); });
    const off = panel('Rules Turned Off', '<form class="row"><input type="number" name="id" min="1" placeholder="Rule id"><button class="btn" type="submit">Turn Off</button></form><div class="l"></div>');
    CP.submit($('form', off), async (d) => { await rpc('modsec.setRule', { id: d.id, on: false }); CP.reload(); });
    $('.l', off).append(CP.table({ rows: s.disabled.map((id) => ({ id })), empty: 'None.', columns: [{ key: 'id', label: 'Rule' }, { key: 'x', label: '', sort: false, cls: 'actions', render: (r) => CP.actions([{ label: 'Turn On', onClick: (e) => setRule(e.currentTarget, r.id, true) }]) }] }));
    root.append(f, off);
  };

  // ---------------------------------------------------------------- ClamAV
  CP.views.clamav = async (root) => {
    const s = await rpc('clamav.status'); const accounts = await rpc('accounts.list');
    if (!s.installed) { root.append(alert('warn', 'ClamAV is not installed. Install the packages <code>clamav</code> and <code>clamav-freshclam</code>.')); return; }
    const running = (s.update && !s.update.finished) || s.scans.some((x) => x.status === 'running');
    const p = panel('Virus Database', `<dl class="kv"><dt>Program</dt><dd>${esc(s.version)}</dd><dt>Automatic updates</dt><dd>${badge(s.auto.active)}</dd></dl><div class="d"></div><div class="btn-row"><button class="btn primary" data-up ${s.auto.active || (s.update && !s.update.finished) ? 'disabled' : ''}>Update Now</button><button class="btn" data-auto>${s.auto.active ? 'Turn Automatic Updates Off' : 'Turn Automatic Updates On'}</button></div>`);
    $('.d', p).append(CP.table({ rows: s.databases, empty: 'No virus database yet. Update now to download it (several hundred megabytes).', columns: [{ key: 'name', label: 'File' }, { key: 'version', label: 'Version' }, { key: 'signatures', label: 'Signatures', render: (d) => esc(d.signatures ? d.signatures.toLocaleString() : '') }, { key: 'size', label: 'Size', render: (d) => esc(CP.bytes(d.size)) }, { key: 'built', label: 'Built', render: (d) => esc(d.built || CP.date(d.mtime)) }] }));
    $('[data-up]', p).onclick = (e) => CP.act(e.currentTarget, () => rpc('clamav.update')); $('[data-auto]', p).onclick = (e) => CP.act(e.currentTarget, () => rpc('clamav.auto', { on: !s.auto.active }), 'Saved');
    root.append(p);
    if (s.update) { const u = panel(`Last Update ${s.update.finished ? (s.update.ok ? '<span class="badge ok">done</span>' : '<span class="badge err">failed</span>') : '<span class="spinner"></span>'}`, `<pre class="log">${esc(s.update.log.join('\n'))}</pre>`); root.append(u); }
    const f = form('Scan an Account', `<div class="grid2"><label class="f"><span>Account</span><select name="username">${accounts.map((a) => `<option value="${esc(a.username)}">${esc(a.username)} (${esc(a.domain)})</option>`).join('')}</select></label><label class="f"><span>What</span><select name="scope"><option value="home">Entire home directory</option><option value="web">Websites</option><option value="mail">Mail</option></select></label></div>`, 'Scan');
    if (s.problem || !accounts.length) $('button', f).disabled = true;
    CP.submit(f, async (d) => { await rpc('clamav.scan', d); CP.reload(); }); root.append(f);
    const h = panel('Scans', '', true); $('.pb', h).append(CP.table({ rows: s.scans, empty: 'No scans yet.', columns: [{ key: 'account', label: 'Account' }, { key: 'started', label: 'Started', render: (x) => esc(CP.date(x.started)) }, { key: 'status', label: 'Status', render: (x) => `${esc(x.status)}${x.message ? `<br><span class="small muted">${esc(x.message)}</span>` : ''}` }, { key: 'files', label: 'Files' },
      { key: 'infected', label: 'Infected', sort: false, render: (x) => (x.infected.length ? `<span class="badge err">${x.infected.length}</span>${x.infected.slice(0, 20).map((i) => `<div class="mono small">${esc(i.file)} (${esc(i.virus)})${i.done ? ` ${esc(i.done)}` : ''}</div>`).join('')}` : x.status === 'done' ? 'None' : '') },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (x) => CP.actions([x.status === 'running' && { label: 'Cancel', onClick: (e) => CP.act(e.currentTarget, () => rpc('clamav.cancel', { id: x.id })) }]) }] })); root.append(h);
    if (running) CP.every(4000, async () => { try { const n = await rpc('clamav.status'); if (!((n.update && !n.update.finished) || n.scans.some((x) => x.status === 'running'))) CP.reload(); } catch { /* next time */ } });
  };

  // ---------------------------------------------------------------- Security Advisor
  const LEVEL = { high: ['err', 'Important'], medium: ['warn', 'Warning'], low: ['info', 'Notice'], ok: ['ok', 'Good'] };
  CP.views.security_advisor = async (root) => {
    const wait = html('<div class="loading"><span class="spinner"></span> Checking the server…</div>'); root.append(wait);
    let r; try { r = await rpc('advisor.run'); } finally { wait.remove(); }
    const count = (l) => r.checks.filter((c) => c.level === l).length;
    root.append(html(`<p class="lead">${count('high')} important, ${count('medium')} warnings, ${count('low')} notices, ${count('ok')} good. Checked ${esc(CP.date(r.time))}.</p>`));
    const p = panel('Results', ''); for (const c of r.checks) $('.pb', p).append(html(`<div class="kv-row"><span class="badge ${LEVEL[c.level][0]}">${LEVEL[c.level][1]}</span> <b>${esc(c.title)}</b><div class="small muted">${esc(c.text)}${c.tool ? ` <a href="#/${esc(c.tool)}">Fix this</a>` : ''}</div></div>`));
    root.append(p);
  };

  // ---------------------------------------------------------------- Compiler Access
  CP.views.compiler_access = async (root) => {
    const s = await rpc('compilers.get');
    root.append(lead('Many exploits are compiled on the server they attack. When restricted, only root and the accounts you allow can run compilers. Installing Python or Node.js packages with native code then fails for other accounts.'));
    const p = panel(`Compilers ${s.restricted ? '<span class="badge ok">restricted</span>' : '<span class="badge warn">open to everyone</span>'}`, `<div class="l"></div><div class="btn-row"><button class="btn primary">${s.restricted ? 'Open to Everyone' : 'Restrict Compilers'}</button></div>`);
    $('.l', p).append(CP.table({ rows: s.files, empty: 'No compilers are installed now. The setting also covers those installed later.', columns: [{ key: 'path', label: 'Program' }, { key: 'mode', label: 'Mode' }, { key: 'restricted', label: 'Accounts', render: (f) => (f.restricted ? 'No access' : 'May run it') }] }));
    const b = $('.btn-row button', p); b.onclick = () => CP.act(b, () => rpc('compilers.set', { restricted: !s.restricted }), 'Saved'); root.append(p);
    const a = panel('Accounts Allowed Anyway', '<form class="row"><select name="username"></select><button class="btn" type="submit">Allow</button></form><div class="l"></div>');
    for (const u of s.accounts.filter((x) => !s.allowed.includes(x))) $('select', a).append(html(`<option>${esc(u)}</option>`));
    CP.submit($('form', a), async (d) => { if (d.username) { await rpc('compilers.user', { username: d.username, allow: true }); CP.reload(); } });
    $('.l', a).append(CP.table({ rows: s.allowed.map((username) => ({ username })), empty: 'None.', columns: [{ key: 'username', label: 'Account' }, { key: 'x', label: '', sort: false, cls: 'actions', render: (r) => CP.actions([{ label: 'Remove', onClick: (e) => CP.act(e.currentTarget, () => rpc('compilers.user', { username: r.username, allow: false }), 'Removed') }]) }] })); root.append(a);
  };

  // ---------------------------------------------------------------- root's SSH keys
  CP.views.root_ssh_keys = async (root) => {
    const s = await rpc('rootssh.list');
    root.append(lead('Keys that may log in as root over SSH, and keys this server uses to log in to others. Private keys stay on the server and are never shown here.'));
    if (!s.running) root.append(alert('warn', 'The SSH server is not running.'));
    const p = panel('Keys<span class="grow"></span><button class="btn sm" data-imp>Add a Public Key</button><button class="btn primary sm" data-gen>Generate a Key</button>', '', true);
    const auth = (k, on) => (on ? (e) => danger(e.currentTarget, 'Authorize Key', `Whoever holds <b>${esc(k.name)}</b> gets full control of this server.`, 'Authorize', () => rpc('rootssh.authorize', { name: k.name, on }), 'Key authorized') : (e) => CP.act(e.currentTarget, () => rpc('rootssh.authorize', { name: k.name, on }), 'Key deauthorized'));
    $('.pb', p).append(CP.table({ rows: s.keys, empty: 'No keys.', columns: [{ key: 'name', label: 'Name' }, { key: 'comment', label: 'Comment' }, { key: 'fingerprint', label: 'Fingerprint', render: (k) => `<span class="mono small">${esc(k.fingerprint || '')}</span>` }, { key: 'authorized', label: 'Status', render: (k) => badge(k.authorized, 'Authorized', 'Not authorized') },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (k) => CP.actions([k.hasPublic && { label: k.authorized ? 'Deauthorize' : 'Authorize', onClick: auth(k, !k.authorized) }, k.hasPublic && { label: 'Public Key', onClick: async () => { try { const r = await rpc('rootssh.view', { name: k.name }); CP.modal({ title: k.name, wide: true, body: `<textarea class="mono" rows="5" readonly>${esc(r.content)}</textarea>`, buttons: [{ label: 'Close' }] }); } catch (e) { CP.fail(e); } } },
        { label: 'Delete', cls: 'danger', onClick: (e) => danger(e.currentTarget, 'Delete Key', `Delete <b>${esc(k.name)}</b>${k.hasPrivate ? ' and its private key' : ''}?`, 'Delete', () => rpc('rootssh.delete', { name: k.name }), 'Key deleted') }]) }] }));
    $('[data-gen]', p).onclick = () => { const f = html('<div><label class="f"><span>Name</span><input type="text" name="name" value="id_ed25519"></label><label class="f"><span>Type</span><select name="type"><option value="ed25519">Ed25519</option><option value="ecdsa">ECDSA</option><option value="rsa">RSA, 4096 bits</option></select></label><label class="f"><span>Passphrase (optional)</span><input type="password" name="passphrase" autocomplete="new-password"></label></div>'); CP.modal({ title: 'Generate a Key', body: f, buttons: [{ label: 'Cancel', value: false }, { label: 'Generate', cls: 'primary', action: async () => { await rpc('rootssh.generate', CP.formData(f)); CP.reload(); } }] }); };
    $('[data-imp]', p).onclick = () => { const f = html('<div><label class="f"><span>Name</span><input type="text" name="name"></label><label class="f"><span>Public Key</span><input type="text" name="publicKey" class="mono"></label></div>'); CP.modal({ title: 'Add a Public Key', body: f, buttons: [{ label: 'Cancel', value: false }, { label: 'Add', cls: 'primary', action: async () => { await rpc('rootssh.import', CP.formData(f)); CP.toast('Key added. Authorize it to let it log in.'); CP.reload(); } }] }); };
    root.append(p);
    if (s.others.length) { const o = panel('Other Authorized Keys', '', true); $('.pb', o).append(CP.table({ rows: s.others, columns: [{ key: 'comment', label: 'Comment' }, { key: 'fingerprint', label: 'Fingerprint', render: (k) => `<span class="mono small">${esc(k.fingerprint)}</span>` }, { key: 'x', label: '', sort: false, cls: 'actions', render: (k) => CP.actions([{ label: 'Deauthorize', cls: 'danger', onClick: (e) => danger(e.currentTarget, 'Deauthorize Key', 'This key can no longer log in as root.', 'Deauthorize', () => rpc('rootssh.deauthorizeOther', { fingerprint: k.fingerprint }), 'Key deauthorized') }]) }] })); root.append(o); }
  };

  // ---------------------------------------------------------------- sudo users
  CP.views.sudo_users = async (root) => {
    const s = await rpc('sudousers.list');
    root.append(lead('Members of the <code>sudo</code> group can run any command as root with their own password. Hosting accounts cannot be added.'));
    if (!s.installed) root.append(alert('warn', 'The <code>sudo</code> program is not installed on this server, so membership has no effect until it is.'));
    const p = panel('Sudo Group', `<form class="row"><select name="user">${s.candidates.map((c) => `<option>${esc(c)}</option>`).join('')}</select><button class="btn primary" type="submit" ${s.candidates.length ? '' : 'disabled'}>Add to Group</button></form>${s.candidates.length ? '' : '<p class="small muted">There are no other server users to add. Create one with <code>adduser</code>.</p>'}<div class="l"></div>`);
    CP.submit($('form', p), async (d) => { if (await CP.confirm('Add Sudo User', `<b>${esc(d.user)}</b> gets full control of this server.`, { label: 'Add', danger: true })) { await rpc('sudousers.set', { user: d.user, on: true }); CP.reload(); } });
    $('.l', p).append(CP.table({ rows: s.members, empty: 'The group is empty.', columns: [{ key: 'name', label: 'User', render: (m) => `${esc(m.name)}${m.hosting ? ' <span class="badge err">hosting account</span>' : ''}` }, { key: 'x', label: '', sort: false, cls: 'actions', render: (m) => CP.actions([{ label: 'Remove', cls: 'danger', onClick: (e) => danger(e.currentTarget, 'Remove Sudo User', `<b>${esc(m.name)}</b> can no longer become root. Sessions already open keep their rights until they end.`, 'Remove', () => rpc('sudousers.set', { user: m.name, on: false }), 'Removed') }]) }] })); root.append(p);
  };

  // ---------------------------------------------------------------- Fork bomb protection
  CP.views.fork_bomb = async (root) => {
    const s = await rpc('forkbomb.get');
    root.append(lead('Limits what one user can start in a shell, so a runaway script cannot freeze the server. Applies to every user except root and system services, from their next login. Cron jobs are covered too; website PHP has its own limit.'));
    const f = form(`Limits ${badge(s.enabled)}`, `<label class="check f"><input type="checkbox" name="enabled" ${s.enabled ? 'checked' : ''}> Turn protection on</label><div class="grid2"><label class="f"><span>Processes per User</span><input type="number" name="nproc" min="35" max="10000" value="${s.nproc}"></label><label class="f"><span>Open Files per Process</span><input type="number" name="nofile" min="256" value="${s.nofile}"></label></div>`);
    CP.submit(f, async (d) => { await rpc('forkbomb.set', d); CP.toast('Saved'); CP.reload(); }); root.append(f);
  };

  // ---------------------------------------------------------------- SSH password logins
  CP.views.ssh_password_auth = async (root) => {
    const s = await rpc('sshauth.get');
    if (!s.installed) { root.append(alert('warn', 'The SSH server is not installed, or its configuration has an error (check with <code>sshd -t</code>).')); return; }
    root.append(lead('Passwords can be guessed, keys cannot. Turn password logins off when everyone who needs SSH or SFTP has a key.'));
    if (!s.running) root.append(alert('info', 'The SSH server is not running. The setting applies when it starts.'));
    root.append(s.keyHolders.length ? alert('ok', `Can still get in with a key: ${esc(s.keyHolders.map((k) => k.user).join(', '))}.`) : alert('warn', 'Neither root nor a sudo user has an authorized key. Add one under <a href="#/root_ssh_keys">Manage root’s SSH Keys</a> before turning passwords off.'));
    const f = form(`SSH Logins`, `<dl class="kv"><dt>Port</dt><dd>${esc(s.ports.join(', '))}</dd><dt>Root login</dt><dd>${esc(s.rootLogin)}</dd></dl><label class="check f"><input type="checkbox" name="enabled" ${s.enabled ? 'checked' : ''}> Allow logins with a password</label>
      <span class="f-help">Hosting accounts that use SFTP with a password need a key when this is off.</span><label class="check f"><input type="checkbox" name="forwarding" ${s.forwarding ? 'checked' : ''}> Allow port forwarding (tunnels)</label><span class="f-help">With tunnels, any account that can log in reaches services that only listen inside this server.</span>`);
    CP.submit(f, async (d) => {
      let force = false;
      if (!d.enabled && !s.keyHolders.length) { force = await CP.confirm('Nobody Has a Key', 'If you turn passwords off now, <b>nobody can log in over SSH</b>. Continue only if you have another way in, such as a console at your provider.', { label: 'Turn Off Anyway', danger: true }); if (!force) return; }
      await rpc('sshauth.set', { ...d, force }); CP.toast('Saved'); CP.reload();
    });
    root.append(f);
  };
}());
