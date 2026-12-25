'use strict';
// Hosting panel: Mailing Lists and Encryption (GnuPG keys).
(function () {
  // ---------- Calendars and Contacts ----------
  CP.views.calendars_contacts = async (root) => {
    const { esc, html, rpc } = CP; const d = await rpc('calendar.list');
    if (!d.available) { root.append(html('<div class="alert warn">Calendars are not installed on this server. Ask your hosting provider.</div>')); return; }
    const host = /^(localhost|127\.)/.test(location.hostname) ? d.host : location.hostname; const url = `https://${host}:${d.port}/`;
    root.append(html('<p class="lead">Every email account has a private calendar and address book. Add them to your phone or computer and changes appear on all your devices.</p>'),
      html(`<div class="panel"><div class="ph">How to connect</div><div class="pb"><dl class="kv"><dt>Server address</dt><dd class="mono">${esc(url)}</dd><dt>User name</dt><dd>The full email address</dd><dt>Password</dt><dd>The password of the email account</dd></dl>
        <p><b>iPhone and iPad:</b> Settings, Calendar (or Contacts), Accounts, Add Account, Other, then Add CalDAV or CardDAV Account.</p><p><b>Android:</b> install the app DAVx⁵ and choose Login with URL and user name.</p><p><b>Thunderbird:</b> New Calendar, On the Network. For contacts: New Address Book, Add CardDAV Address Book.</p></div></div>`));
    const p = html('<div class="panel"><div class="ph">Email Accounts</div><div class="pb"></div></div>'); CP.$('.pb', p).append(CP.table({ search: true, empty: 'There are no email accounts yet. Create one first.', rows: d.accounts, columns: [{ key: 'address', label: 'Account' }, { key: 'events', label: 'Events and tasks' }, { key: 'contacts', label: 'Contacts' }, { key: 'bytes', label: 'Size', render: (r) => CP.bytes(r.bytes) }] })); root.append(p);
  };

  const { $, esc, html, rpc } = CP;
  const act = (title, text, label, danger, fn) => async () => { if (!(await CP.confirm(title, text, { label, danger }))) return; try { await fn(); CP.route(); } catch (e) { CP.fail(e); } };
  const submit = (f, fn) => f.addEventListener('submit', async (ev) => { ev.preventDefault(); CP.clearErrors(f); try { await CP.busy($('button[type=submit]', f), () => fn(CP.formData(f))); } catch (e) { CP.showError(f, e); } });
  const box = (title, flush) => { const p = html(`<div class="panel"><div class="ph">${esc(title)}</div><div class="pb ${flush ? 'flush' : ''}"></div></div>`); p.body = $('.pb', p); return p; };

  // ---------- Mailing Lists ----------
  const POST = { members: 'Subscribers only', moderated: 'Every message waits for approval', owner: 'Only the owner' };
  const settings = (l = {}) => `<label class="f"><span>List name</span><input type="text" name="name" maxlength="80" value="${esc(l.name || '')}" required></label>
    <label class="f"><span>Owner's email address</span><input type="email" name="owner_email" value="${esc(l.owner_email || '')}" required><span class="f-help">Receives notices about the list.</span></label>
    <label class="f"><span>Who may post</span><select name="post">${Object.entries(POST).map(([k, t]) => `<option value="${k}" ${k === l.post ? 'selected' : ''}>${t}</option>`).join('')}</select><span class="f-help">Sender addresses can be forged. For an important list, let every message wait for approval.</span></label>
    <label class="f"><span>Replies go to</span><select name="reply"><option value="sender" ${l.reply === 'sender' ? 'selected' : ''}>The person who wrote the message</option><option value="list" ${l.reply === 'list' ? 'selected' : ''}>The whole list</option></select></label>`;
  const pickSettings = ({ name, owner_email, post, reply }) => ({ name, owner_email, post, reply });
  async function manage(root, l) {
    const d = await rpc('lists.members', { id: l.id }); const back = html('<p><a href="#/mailing_lists">Back to all lists</a></p>'); root.append(back, html(`<h2 class="section-title">${esc(l.name)} <span class="muted small">${esc(l.address)}</span></h2>`));
    CP.tabs(root, [
      { id: 'members', label: `Subscribers (${d.members.length})`, render(p) {
        const f = html('<form><label class="f"><span>Addresses to add, one per line</span><textarea name="members" rows="5" spellcheck="false" placeholder="Ann Example &lt;ann@example.com&gt;"></textarea><span class="f-help">Only add people who asked to be on the list. Every message carries an unsubscribe link.</span></label><div class="btn-row"><button class="btn primary" type="submit">Add Subscribers</button></div></form>');
        submit(f, async (v) => {
          const members = v.members.split('\n').map((x) => x.trim()).filter(Boolean).map((x) => { const m = x.match(/^(.*?)\s*<([^<>]+)>$/); return m ? { name: m[1].replace(/^"|"$/g, ''), address: m[2].trim() } : { address: x }; });
          if (!members.length) throw Object.assign(new Error('Enter at least one address'), { field: 'members' });
          const r = await rpc('lists.addMembers', { id: l.id, members }); CP.toast(`${r.added} subscriber(s) added`); CP.route();
        });
        const add = box('Add Subscribers'); add.body.append(f); const list = box('Subscribers', true);
        list.body.append(CP.table({ rows: d.members, search: true, empty: 'No subscribers yet.', columns: [{ key: 'address', label: 'Address' }, { key: 'name', label: 'Name' }, { key: 'added', label: 'Added', render: (m) => esc(CP.date(m.added)) },
          { key: 'x', label: '', sort: false, cls: 'actions', render: (m) => CP.actions([{ label: 'Remove', cls: 'danger', onClick: act('Remove subscriber', `Remove <b>${esc(m.address)}</b> from the list?`, 'Remove', true, () => rpc('lists.removeMembers', { id: l.id, addresses: [m.address] })) }]) }] }));
        p.append(add, list);
      } },
      { id: 'held', label: `Waiting Messages (${l.held})`, render: async (p) => {
        const rows = await rpc('lists.held', { id: l.id }); if (!rows.length) { p.append(html('<div class="alert info"><div>No messages are waiting.</div></div>')); return; }
        for (const h of rows) {
          const b = box(h.subject || '(no subject)'); b.body.append(html(`<dl class="kv small"><dt>From</dt><dd>${esc(h.sender)}</dd><dt>Received</dt><dd>${esc(CP.date(h.time))}, ${esc(CP.bytes(h.size))}</dd><dt>Why it waits</dt><dd>${esc(h.reason)}</dd></dl>`), html(`<pre class="log">${esc(h.preview)}</pre>`),
            CP.actions([{ label: 'Send to the List', cls: 'primary', onClick: act('Send message', `Send this message to all ${l.members} subscriber(s)?`, 'Send', false, () => rpc('lists.moderate', { id: l.id, held: h.id, approve: true })) }, { label: 'Discard', cls: 'danger', onClick: act('Discard message', 'Delete this message without sending it?', 'Discard', true, () => rpc('lists.moderate', { id: l.id, held: h.id, approve: false })) }]));
          p.append(b);
        }
      } },
      { id: 'settings', label: 'Settings', render(p) { const b = box('Settings'); const f = html(`<form>${settings(l)}<div class="btn-row"><button class="btn primary" type="submit">Save</button></div></form>`); submit(f, async (v) => { await rpc('lists.update', { id: l.id, ...pickSettings(v) }); CP.toast('Saved'); CP.route(); }); b.body.append(f); p.append(b); } }]);
  }
  CP.views.mailing_lists = async (root, params) => {
    const d = await rpc('lists.list'); const cur = params.list && d.lists.find((l) => String(l.id) === params.list); if (cur) { await manage(root, cur); return; }
    const c = box('Create a List'); const f = html(`<form><div class="f"><span class="f-label">List address</span><div class="input-group"><input type="text" name="local" placeholder="news" aria-label="Address before the @ sign" maxlength="55" spellcheck="false" autocapitalize="none" required><span class="addon">@</span><select name="domain" aria-label="Domain">${d.domains.map((x) => `<option>${esc(x)}</option>`).join('')}</select></div></div>${settings()}<div class="btn-row"><button class="btn primary" type="submit">Create List</button></div></form>`);
    submit(f, async (v) => { const r = await rpc('lists.create', { local: v.local, domain: v.domain, ...pickSettings(v) }); CP.toast(`${r.address} created`); CP.go('mailing_lists', { list: r.id }); });
    c.body.append(f); const l = box(`Your Lists (${d.lists.length} of ${d.max})`, true);
    l.body.append(CP.table({ rows: d.lists, empty: 'No mailing lists yet.', columns: [{ key: 'address', label: 'Address', render: (x) => `<b>${esc(x.address)}</b><br><span class="small muted">${esc(x.name)}</span>` }, { key: 'post', label: 'Who May Post', render: (x) => esc(POST[x.post]) }, { key: 'members', label: 'Subscribers' }, { key: 'held', label: 'Waiting', render: (x) => (x.held ? `<span class="badge warn">${x.held}</span>` : '0') },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (x) => CP.actions([{ label: 'Manage', onClick: () => CP.go('mailing_lists', { list: x.id }) }, { label: 'Delete', cls: 'danger', onClick: act('Delete list', `Delete <b>${esc(x.address)}</b>, its ${x.members} subscriber(s) and waiting messages?`, 'Delete', true, () => rpc('lists.delete', { id: x.id })) }]) }] }));
    root.append(l, c);
  };

  // ---------- Encryption ----------
  const showText = (title, text, name) => { const b = html(`<div><textarea readonly rows="14" class="mono" aria-label="${esc(title)}">${esc(text)}</textarea></div>`); return CP.modal({ title, body: b, wide: true, buttons: [{ label: 'Close', value: null }, { label: 'Save as File', cls: 'primary', action: () => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 10000); return false; } }] }); };
  CP.views.email_encryption = async (root) => {
    const keys = await rpc('gpg.list'); const l = box('Your Keys', true); const short = (k) => k.fingerprint.slice(-16);
    root.append(html('<p class="lead">GnuPG keys for signing and encrypting email. Give your public key to people who write to you; keep the private key secret. The keys are stored in your home folder.</p>'));
    const priv = async (k) => {
      const f = html('<form><p>The private key can read all mail encrypted for you. Keep the file safe.</p><label class="f"><span>Passphrase of the key</span><input type="password" name="password" autocomplete="off"></label></form>'); f.onsubmit = (e) => e.preventDefault();
      const r = await CP.modal({ title: 'Export private key', body: f, buttons: [{ label: 'Cancel', value: null }, { label: 'Export', cls: 'primary', action: () => rpc('gpg.export', { fingerprint: k.fingerprint, password: $('input', f).value }) }] }); if (r) await showText('Private key', r.text, `${short(k)}-private.asc`);
    };
    l.body.append(CP.table({ rows: keys, empty: 'No keys yet.', columns: [{ key: 'users', label: 'User', sort: false, render: (k) => `${k.users.map(esc).join('<br>')}<br><span class="small muted mono">${esc(k.fingerprint)}</span>` }, { key: 'algorithm', label: 'Type', render: (k) => esc(`${k.algorithm}${k.bits ? ` ${k.bits}` : ''}`) }, { key: 'secret', label: 'Holds', render: (k) => (k.secret ? '<span class="badge ok">private and public</span>' : '<span class="badge">public only</span>') },
      { key: 'expires', label: 'Expires', render: (k) => (k.revoked ? '<span class="badge err">revoked</span>' : k.expired ? '<span class="badge err">expired</span>' : esc(k.expires ? new Date(k.expires).toLocaleDateString() : 'never')) },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (k) => CP.actions([{ label: 'Public Key', onClick: async () => { try { await showText('Public key', (await rpc('gpg.export', { fingerprint: k.fingerprint })).text, `${short(k)}-public.asc`); } catch (e) { CP.fail(e); } } }, k.secret && { label: 'Private Key', onClick: () => priv(k) },
        { label: 'Delete', cls: 'danger', onClick: act('Delete key', k.secret ? 'Delete this key? Mail encrypted for it can no longer be read unless you have a copy of the private key.' : 'Delete this public key?', 'Delete', true, () => rpc('gpg.delete', { fingerprint: k.fingerprint })) }]) }] }));
    const c = box('Create a Key'); const f = html(`<form autocomplete="off"><div class="grid2"><label class="f"><span>Your name</span><input type="text" name="name" maxlength="80" required></label><label class="f"><span>Email address</span><input type="email" name="email" required></label><label class="f"><span>Comment (optional)</span><input type="text" name="comment" maxlength="80"></label>
      <label class="f"><span>Key type</span><select name="type"><option value="rsa3072">RSA 3072 (works everywhere)</option><option value="rsa4096">RSA 4096 (slower)</option><option value="ed25519">Ed25519 (modern programs)</option></select></label><label class="f"><span>Valid for</span><select name="days"><option value="365">1 year</option><option value="730" selected>2 years</option><option value="1825">5 years</option><option value="0">Without end</option></select></label></div><div class="pw"></div>
      <p class="small muted">The passphrase is not stored. Without it the private key cannot be used.</p><div class="btn-row"><button class="btn primary" type="submit">Create Key</button></div></form>`);
    $('.pw', f).append(CP.passwordField('password', 'Passphrase')); submit(f, async (v) => { CP.checkConfirm(f); await rpc('gpg.create', { name: v.name, email: v.email, comment: v.comment, type: v.type, days: Number(v.days), password: v.password }); CP.toast('Key created'); CP.route(); });
    c.body.append(f); const i = box('Import a Key'); const g = html('<form><label class="f"><span>Key text</span><textarea name="keydata" rows="6" spellcheck="false" placeholder="-----BEGIN PGP PUBLIC KEY BLOCK-----"></textarea></label><div class="btn-row"><button class="btn primary" type="submit">Import</button></div></form>');
    submit(g, async (v) => { const r = await rpc('gpg.import', { keydata: v.keydata }); CP.toast(`${r.imported} key(s) imported`); CP.route(); }); i.body.append(g); root.append(l, c, i);
  };
}());
