'use strict';
// Hosting panel: BoxTrapper.
(function () {
  const { $, esc, html, rpc } = CP;
  const box = (title, flush) => { const p = html(`<section class="panel"><div class="ph">${esc(title)}</div><div class="pb${flush ? ' flush' : ''}"></div></section>`); p.body = $('.pb', p); return p; };
  const rules = (t) => t.split(/[\s,]+/).filter(Boolean);
  async function one(root, b) {
    root.append(html(`<p><a href="#/boxtrapper">All mailboxes</a></p><h2>${esc(b.address)}</h2>`));
    if (b.enabled) {
      const w = box('Waiting Messages', true); root.append(w);
      const draw = async () => {
        const list = await rpc('boxtrapper.held', { address: b.address }); w.body.innerHTML = '';
        const act = (m, action, msg) => async () => { try { await rpc('boxtrapper.act', { address: b.address, uids: [m.uid], action }); CP.toast(msg); await draw(); } catch (e) { CP.fail(e); } };
        w.body.append(CP.table({ rows: list, search: true, empty: 'No messages are waiting.', columns: [
          { key: 'subject', label: 'Message', render: (m) => `<b>${esc(m.subject || '(no subject)')}</b><br><span class="small muted">${esc(m.from)}</span>${m.spam ? ' <span class="badge warn">Spam</span>' : ''}` }, { key: 'time', label: 'Received' }, { key: 'size', label: 'Size', render: (m) => esc(CP.bytes(m.size)) },
          { key: 'x', label: '', sort: false, cls: 'actions', render: (m) => CP.actions([{ label: 'Always Allow', cls: 'primary', onClick: act(m, 'allow', 'Sender allowed') }, { label: 'Deliver Once', onClick: act(m, 'deliver', 'Delivered') }, { label: 'Delete', onClick: act(m, 'delete', 'Deleted') }, { label: 'Block', cls: 'danger', onClick: act(m, 'block', 'Sender blocked') }]) }] }));
      };
      await draw();
    }
    const c = box('Settings'); const f = html(`<form><label class="check f"><input type="checkbox" name="enabled" ${b.enabled ? 'checked' : ''}> Hold mail from unknown senders</label>
      <label class="check f"><input type="checkbox" name="auto" ${b.auto ? 'checked' : ''}> Allow people I write to</label>
      <label class="f"><span>Delete waiting messages after (days)</span><input type="number" name="days" min="1" max="60" value="${b.days}"></label>
      <div class="grid2"><label class="f"><span>Allowed senders</span><textarea name="allow" rows="8" class="mono" spellcheck="false">${esc(b.allow.join('\n'))}</textarea><span class="f-help">One address or domain per line. Add shops, banks and newsletters: they cannot confirm.</span></label>
      <label class="f"><span>Blocked senders</span><textarea name="block" rows="8" class="mono" spellcheck="false">${esc(b.block.join('\n'))}</textarea><span class="f-help">Their mail is thrown away.</span></label></div>
      <label class="f"><span>Your own text in the question to the sender</span><textarea name="note" rows="3" maxlength="500">${esc(b.note)}</textarea></label><div class="btn-row"><button class="btn primary" type="submit">Save</button></div></form>`);
    f.addEventListener('submit', async (e) => {
      e.preventDefault(); CP.clearErrors(f); const d = CP.formData(f);
      try { await CP.busy($('button[type=submit]', f), () => rpc('boxtrapper.set', { address: b.address, enabled: !!d.enabled, auto: !!d.auto, days: Number(d.days), note: d.note, allow: rules(d.allow), block: rules(d.block) })); CP.toast('Saved'); CP.route(); } catch (er) { CP.showError(f, er); }
    });
    c.body.append(f); root.append(c);
  }
  CP.views.boxtrapper = async (root, params) => {
    const list = await rpc('boxtrapper.list'); const cur = list.find((b) => b.address === params.address); if (cur) { await one(root, cur); return; }
    root.append(html('<p class="lead">BoxTrapper holds mail from people who write to you for the first time and asks them to confirm. Programs, such as shops and newsletters, cannot confirm: look through the waiting messages regularly.</p>'));
    const l = box('Mailboxes', true); l.body.append(CP.table({ rows: list, empty: 'You have no email accounts yet.', columns: [{ key: 'address', label: 'Mailbox' }, { key: 'enabled', label: 'Status', render: (b) => `<span class="badge ${b.enabled ? 'ok' : ''}">${b.enabled ? 'On' : 'Off'}</span>` },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (b) => CP.actions([{ label: 'Manage', onClick: () => CP.go('boxtrapper', { address: b.address }) }]) }] })); root.append(l);
  };
}());
