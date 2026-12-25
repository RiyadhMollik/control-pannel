'use strict';
// Hosting panel Mailing Lists and Encryption (GnuPG keys).
//
// A list is an address on one of the account's domains. Postfix hands its mail to a small LMTP server in
// this process (127.0.0.1 only), which checks who may post and sends one copy to every subscriber through
// Postfix. The list address is never a relay: recipients only come from the subscriber table, copies count
// against the account's hourly sending limit, and mail that is refused is held or dropped, never bounced
// (a bounce to a forged sender would be spam itself).
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const v = require('../../shared/validate');
const { run } = require('../../shared/exec');
const mail = require('../lib/mail');
const mailer = require('../lib/mailer');
const linux = require('../lib/linux');
const paths = require('../paths');

const schema = `
CREATE TABLE IF NOT EXISTS mail_lists (id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE ON UPDATE CASCADE,
  address TEXT NOT NULL UNIQUE, domain TEXT NOT NULL, name TEXT NOT NULL, post TEXT NOT NULL DEFAULT 'members', owner_email TEXT NOT NULL, reply TEXT NOT NULL DEFAULT 'list', secret TEXT NOT NULL, created INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS mail_lists_account ON mail_lists(account);
CREATE TABLE IF NOT EXISTS mail_list_members (list INTEGER NOT NULL REFERENCES mail_lists(id) ON DELETE CASCADE, address TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', added INTEGER NOT NULL, PRIMARY KEY (list, address));
CREATE TABLE IF NOT EXISTS mail_list_held (id INTEGER PRIMARY KEY AUTOINCREMENT, list INTEGER NOT NULL REFERENCES mail_lists(id) ON DELETE CASCADE, file TEXT NOT NULL, sender TEXT NOT NULL, subject TEXT NOT NULL, reason TEXT NOT NULL, size INTEGER NOT NULL, time INTEGER NOT NULL);`;

const PORT = 10033;
const HOST = 'lists.cp.invalid'; // internal routing name; never leaves this server
const HELD = path.join(paths.data, 'lists');
const MAX = { lists: 50, members: 2000, held: 50, size: 10 * 1024 * 1024 };
const addrS = v.str({ max: 254, re: v.RE.email, lower: true });
const idS = v.int({ min: 1 });
const nameS = v.str({ min: 1, max: 80, re: /^[^\r\n<>"]*$/ });
const listFields = { name: nameS, post: v.oneOf(['members', 'moderated', 'owner']), owner_email: addrS, reply: v.optional(v.oneOf(['list', 'sender']), 'list') };

function own(ctx, id) {
  const l = ctx.store.get('SELECT * FROM mail_lists WHERE id = ? AND account = ?', id, ctx.actor.name);
  if (!l) throw ctx.httpError(404, 'No such mailing list');
  return l;
}
const exists = (store, address) => !!store.get('SELECT 1 FROM mail_lists WHERE address = ?', address);
const memberCount = (store, id) => store.get('SELECT COUNT(*) n FROM mail_list_members WHERE list = ?', id).n;
const ownDomain = (ctx, d) => !!ctx.store.get('SELECT 1 FROM domains WHERE domain = ? AND account = ?', d, ctx.actor.name);
function assertFree(ctx, address) {
  if (exists(ctx.store, address)) throw Object.assign(ctx.httpError(409, 'That mailing list already exists'), { field: 'local' });
  if (ctx.store.get('SELECT 1 FROM email_accounts WHERE address = ? UNION SELECT 1 FROM email_forwarders WHERE source = ?', address, address)) throw Object.assign(ctx.httpError(409, `${address} is already an email account or forwarder`), { field: 'local' });
}

// ---------------------------------------------------------------- unsubscribe links
const sign = (l, address) => crypto.createHmac('sha256', l.secret).update(address).digest('base64url').slice(0, 32);
const linkToken = (l, address) => `${l.id}.${Buffer.from(address).toString('base64url')}.${sign(l, address)}`;
function readToken(store, token) {
  const [id, a, mac] = String(token).split('.');
  const l = /^\d{1,12}$/.test(id) ? store.get('SELECT * FROM mail_lists WHERE id = ?', Number(id)) : null;
  if (!l || !a || !mac) return null;
  const address = Buffer.from(a, 'base64url').toString('utf8'); const want = sign(l, address);
  return mac.length === want.length && crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(want)) ? { list: l, address } : null;
}

// ---------------------------------------------------------------- messages
function splitMessage(raw) {
  let i = raw.indexOf('\r\n\r\n'); let skip = 4;
  const j = raw.indexOf('\n\n'); if (i < 0 || (j >= 0 && j < i)) { i = j; skip = 2; }
  const head = (i < 0 ? raw : raw.subarray(0, i)).toString('latin1'); const body = i < 0 ? Buffer.alloc(0) : raw.subarray(i + skip);
  const headers = [];
  for (const l of head.split(/\r?\n/)) {
    if (/^[ \t]/.test(l) && headers.length) headers[headers.length - 1][1] += `\n${l}`;
    else { const m = l.match(/^([!-9;-~]+):\s?(.*)$/); if (m) headers.push([m[1], m[2]]); }
  }
  return { headers, body, get: (n) => { const h = headers.find(([k]) => k.toLowerCase() === n.toLowerCase()); return h ? h[1] : ''; } };
}
const decodeWords = (s) => s.replace(/\r?\n[ \t]+/g, ' ').replace(/\?=\s+=\?/g, '?==?').replace(/=\?([\w-]+)\?([bq])\?([^?]*)\?=/gi, (all, cs, enc, t) => {
  const b = enc.toLowerCase() === 'b' ? Buffer.from(t, 'base64') : Buffer.from(t.replace(/_/g, ' ').replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
  try { return new TextDecoder(cs).decode(b); } catch { return all; }
});
function fromOf(msg) {
  const f = msg.get('From').replace(/\r?\n[ \t]+/g, ' '); const m = f.match(/^(.*)<([^<>]+)>[^<>]*$/);
  return { address: (m ? m[2] : f).trim().toLowerCase(), name: m ? decodeWords(m[1]).replace(/^\s*"?|"?\s*$/g, '').replace(/[\r\n"<>]/g, '').slice(0, 80) : '' };
}
// What to do with a message for a list: { send } | { hold: reason } | { drop: reason }.
function verdict(store, l, envelope, msg) {
  const from = fromOf(msg);
  if (!envelope || /^(mailer-daemon|postmaster)@/i.test(envelope)) return { drop: 'automatic message' };
  if (msg.get('List-Id') || msg.get('X-Loop')) return { drop: 'message from a mailing list' };
  if (/^auto-|^yes/i.test(msg.get('Auto-Submitted')) || /bulk|junk|list/i.test(msg.get('Precedence')) || /multipart\/report/i.test(msg.get('Content-Type'))) return { drop: 'automatic message' };
  if (!v.RE.email.test(from.address) || from.address === l.address) return { drop: 'no usable sender' };
  if (l.post === 'owner') return from.address === l.owner_email ? { hold: 'Announcement waiting for your approval' } : { drop: 'only the owner may post' };
  if (!store.get('SELECT 1 FROM mail_list_members WHERE list = ? AND address = ?', l.id, from.address) && from.address !== l.owner_email) return { hold: 'The sender is not a subscriber' };
  return l.post === 'moderated' ? { hold: 'This list is moderated' } : { send: true };
}
const KEEP = /^(subject|date|message-id|in-reply-to|references|content-(type|transfer-encoding|disposition|language|id)|mime-version)$/i;
const PORT_URL = () => Number(process.env.CP_CPANEL_PUBLIC_PORT || 2083);
function compose(l, msg, member) {
  const from = fromOf(msg); const link = `https://${os.hostname()}:${PORT_URL()}/lists/unsubscribe/${linkToken(l, member)}`;
  const kept = msg.headers.filter(([k]) => KEEP.test(k)).map(([k, x]) => [k, x.replace(/\r/g, '')]);
  const top = kept.filter(([k]) => !/^content-|^mime/i.test(k)); const part = kept.filter(([k]) => /^content-/i.test(k));
  const b = `=_cp_${crypto.randomBytes(12).toString('hex')}`;
  const head = [
    `From: ${mailer.phrase(`${from.name || from.address} via ${l.name}`)} <${l.address}>`, `To: ${mailer.phrase(l.name)} <${l.address}>`,
    `Reply-To: <${l.reply === 'sender' ? from.address : l.address}>`, ...top.map(([k, x]) => `${k}: ${x}`),
    ...(msg.get('Message-ID') ? [] : [`Message-ID: <${crypto.randomBytes(16).toString('hex')}@${l.domain}>`]),
    `List-Id: <${l.address.replace('@', '.')}>`, `List-Post: <mailto:${l.address}>`, `List-Unsubscribe: <${link}>`, 'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
    `X-Loop: ${l.address}`, 'Precedence: list', 'MIME-Version: 1.0', `Content-Type: multipart/mixed; boundary="${b}"`,
  ].join('\n');
  const footer = `-- \nYou receive this because you are subscribed to ${l.name} (${l.address}).\nUnsubscribe: ${link}\n`;
  return Buffer.concat([Buffer.from(`${head}\n\n--${b}\n${part.length ? part.map(([k, x]) => `${k}: ${x}`).join('\n') : 'Content-Type: text/plain'}\n\n`, 'latin1'),
    msg.body, Buffer.from(`\n--${b}\nContent-Type: text/plain; charset=utf-8\nContent-Transfer-Encoding: base64\n\n${Buffer.from(footer).toString('base64').replace(/(.{76})/g, '$1\n')}\n--${b}--\n`)]);
}
const norm = (raw) => (raw.includes('\r\n') ? Buffer.from(raw.toString('latin1').replace(/\r\n/g, '\n'), 'latin1') : raw);

function hold(store, l, raw, msg, reason) {
  if (store.get('SELECT COUNT(*) n FROM mail_list_held WHERE list = ?', l.id).n >= MAX.held) return note(store, l, 'dropped: too many messages are waiting');
  fs.mkdirSync(HELD, { recursive: true, mode: 0o700 });
  const file = `${crypto.randomBytes(16).toString('hex')}.eml`;
  fs.writeFileSync(path.join(HELD, file), raw, { mode: 0o600 });
  store.run('INSERT INTO mail_list_held (list, file, sender, subject, reason, size, time) VALUES (?,?,?,?,?,?,?)', l.id, file, fromOf(msg).address.slice(0, 254), decodeWords(msg.get('Subject')).slice(0, 300), reason, raw.length, Date.now());
  return true;
}
function note(store, l, detail) { store.run("INSERT INTO audit (time, actor, panel, op, target, detail, ok) VALUES (?, 'system', '-', 'lists.message', ?, ?, 1)", Date.now(), l.address, detail); }

// Sends to every subscriber. Returns false when the hourly limit has no room now.
async function distribute(store, l, raw) {
  const members = store.all('SELECT address FROM mail_list_members WHERE list = ? ORDER BY address', l.id).map((m) => m.address);
  if (!members.length) return true;
  if (!mail.countSending(store, l.account, members.length)) return false;
  const msg = splitMessage(norm(raw)); let failed = 0;
  for (const m of members) { const r = await mailer.deliver(l.address.replace('@', '-bounces@'), m, compose(l, msg, m)); if (!r.ok) failed++; }
  note(store, l, `"${decodeWords(msg.get('Subject')).slice(0, 100)}" sent to ${members.length - failed} subscriber(s)${failed ? `, ${failed} failed` : ''}`);
  return true;
}
// One message from Postfix. true = done, false = try again later.
async function incoming(store, id, envelope, raw) {
  const l = store.get('SELECT l.*, a.suspended FROM mail_lists l JOIN accounts a ON a.username = l.account WHERE l.id = ?', id);
  if (!l || l.suspended) return true;
  if (raw.length > MAX.size) { note(store, l, 'dropped: larger than 10 MB'); return true; }
  const msg = splitMessage(norm(raw)); const d = verdict(store, l, envelope, msg);
  if (d.drop) { note(store, l, `dropped: ${d.drop}`); return true; }
  if (d.hold) { hold(store, l, raw, msg, d.hold); return true; }
  const max = require('./accounts').limitsOf(store, store.get('SELECT * FROM accounts WHERE username = ?', l.account)).max_email_per_hour;
  if (max !== null && max !== undefined && memberCount(store, l.id) > max) { hold(store, l, raw, msg, `The list has more subscribers than you may send messages per hour (${max})`); return true; }
  return distribute(store, l, raw);
}

// ---------------------------------------------------------------- LMTP (RFC 2033), just what Postfix needs
let server = null;
function startLmtp(store) {
  if (server) return;
  server = net.createServer((sock) => {
    let buf = Buffer.alloc(0); let from = null; let rcpt = []; let data = false; let busy = Promise.resolve();
    const say = (s) => { if (!sock.destroyed) sock.write(`${s}\r\n`); };
    sock.setTimeout(600000, () => sock.destroy()); sock.on('error', () => {});
    say('220 lists LMTP');
    const line = (l) => {
      const cmd = l.slice(0, 4).toUpperCase(); let m;
      if (cmd === 'LHLO') say('250-lists\r\n250-8BITMIME\r\n250 ENHANCEDSTATUSCODES');
      else if ((m = l.match(/^MAIL FROM:<([^>]*)>/i))) { from = m[1].toLowerCase(); rcpt = []; say('250 2.1.0 Ok'); }
      else if ((m = l.match(/^RCPT TO:<l(\d{1,12})@lists\.cp\.invalid>/i)) && from !== null) { rcpt.push(Number(m[1])); say('250 2.1.5 Ok'); }
      else if (cmd === 'RCPT') say('550 5.1.1 Unknown list');
      else if (cmd === 'DATA') { if (rcpt.length) { data = true; say('354 End with .'); } else say('503 5.5.1 No recipients'); }
      else if (cmd === 'RSET' || cmd === 'NOOP') { if (cmd === 'RSET') { from = null; rcpt = []; } say('250 2.0.0 Ok'); }
      else if (cmd === 'QUIT') { say('221 2.0.0 Bye'); sock.end(); }
      else say('502 5.5.2 Command not recognized');
    };
    const pump = () => {
      for (;;) {
        if (data) {
          const end = buf.subarray(0, 3).equals(Buffer.from('.\r\n')) ? 0 : buf.indexOf('\r\n.\r\n');
          if (end < 0) { if (buf.length > 64 * 1024 * 1024) sock.destroy(); return; }
          const raw = Buffer.from(buf.subarray(0, end ? end + 2 : 0).toString('latin1').replace(/^\.\./gm, '.'), 'latin1');
          buf = buf.subarray(end ? end + 5 : 3); data = false;
          const [f, list] = [from, rcpt]; from = null; rcpt = [];
          busy = busy.then(async () => { for (const id of list) { let ok = false; try { ok = await incoming(store, id, f, raw); } catch (e) { console.error('[cpd] mailing list:', e.message); } say(ok ? '250 2.0.0 Ok' : '451 4.7.1 Hourly sending limit reached; try again later'); } });
          continue;
        }
        const i = buf.indexOf('\r\n'); if (i < 0) { if (buf.length > 4096) sock.destroy(); return; }
        const l = buf.subarray(0, i).toString('latin1'); buf = buf.subarray(i + 2); line(l);
      }
    };
    sock.on('data', (d) => { buf = buf.length ? Buffer.concat([buf, d]) : d; pump(); });
  });
  server.on('error', (e) => { console.error('[cpd] mailing lists:', e.message); server = null; });
  server.listen(PORT, '127.0.0.1');
}
// Aliases and the route for lists; called by lib/mail.js while it writes the Postfix maps.
function aliases(store, localDomains) {
  return store.all('SELECT id, address, domain FROM mail_lists').filter((l) => localDomains.has(l.domain)).flatMap((l) => [[l.address, `l${l.id}@${HOST}`], [l.address.replace('@', '-bounces@'), 'cp-blackhole@localhost']]);
}
async function setupTransport() {
  const cur = (await run('postconf', ['-h', 'transport_maps'])).stdout.trim();
  const want = `inline:{ { ${HOST} = lmtp:inet:127.0.0.1:${PORT} } }`;
  if (cur.includes(HOST)) return;
  await run('postconf', ['-e', `transport_maps=${cur ? `${cur}, ` : ''}${want}`]);
  await run('systemctl', ['reload', 'postfix']);
}

// ---------------------------------------------------------------- lists in backups
function checkList(l, owned) {
  if (!v.RE.email.test(l.address) || !owned.has(l.address.split('@')[1]) || !mail.LOCAL.test(l.address.split('@')[0])) return null;
  const c = v.obj(listFields)({ name: l.name, post: l.post, owner_email: l.owner_email, reply: l.reply }, '');
  const members = (Array.isArray(l.members) ? l.members.slice(0, MAX.members) : []).filter((m) => m && v.RE.email.test(m.address)).map((m) => ({ address: m.address, name: typeof m.name === 'string' ? m.name.replace(/[\r\n<>"]/g, '').slice(0, 80) : '' }));
  return { ...c, address: l.address, members };
}
function restoreLists(store, account, lists) {
  for (const l of lists) {
    const domain = l.address.split('@')[1];
    if (exists(store, l.address) || !store.get('SELECT 1 FROM domains WHERE domain = ? AND account = ?', domain, account)) continue;
    const id = Number(store.run('INSERT INTO mail_lists (account, address, domain, name, post, owner_email, reply, secret, created) VALUES (?,?,?,?,?,?,?,?,?)', account, l.address, domain, l.name, l.post, l.owner_email, l.reply, crypto.randomBytes(32).toString('hex'), Date.now()).lastInsertRowid);
    for (const m of l.members) store.run('INSERT OR IGNORE INTO mail_list_members (list, address, name, added) VALUES (?,?,?,?)', id, m.address, m.name, Date.now());
  }
}

// ---------------------------------------------------------------- GnuPG, always as the account
const locks = new Map();
async function gpg(account, args, { input = '', timeout = 60000 } = {}) {
  const { uid, gid } = linux.ids(account); const home = linux.homeOf(account);
  if (uid < 1000) throw Object.assign(new Error('Not a hosting account'), { status: 400 });
  const opts = { uid, gid, cwd: home, timeout, env: { HOME: home, USER: account } };
  const before = locks.get(account) || Promise.resolve();
  const job = before.catch(() => {}).then(async () => {
    try { return await run('gpg', ['--batch', '--no-tty', '--no-auto-key-locate', ...args], { ...opts, input }); } finally { await run('gpgconf', ['--kill', 'all'], opts); }
  });
  locks.set(account, job); return job;
}
const gpgError = (r, fallback) => Object.assign(new Error(/bad passphrase/i.test(r.stderr) ? 'That passphrase is wrong' : `${fallback}: ${(r.stderr.trim().split('\n').filter((l) => !/^gpg: (keybox|\/|directory)/.test(l)).pop() || 'GnuPG failed').replace(/^gpg: /, '').slice(0, 200)}`), { status: 400 });
const fprS = v.str({ re: /^[0-9A-F]{40,64}$/ });
const passS = v.str({ min: 8, max: 128, trim: false, re: /^[^\r\n\0]*$/ });
const ALGO = { 1: 'RSA', 17: 'DSA', 18: 'ECDH', 19: 'ECDSA', 22: 'EdDSA' };
async function keys(account) {
  const r = await gpg(account, ['--with-colons', '--fixed-list-mode', '--list-keys']); if (!r.ok) throw gpgError(r, 'The keys could not be read');
  const s = await gpg(account, ['--with-colons', '--fixed-list-mode', '--list-secret-keys']);
  const secret = new Set(); let isSec = false;
  for (const l of s.stdout.split('\n')) { const f = l.split(':'); if (f[0] === 'sec') isSec = true; else if (f[0] === 'ssb') isSec = false; else if (f[0] === 'fpr' && isSec) { secret.add(f[9]); isSec = false; } }
  const out = []; let k = null;
  for (const l of r.stdout.split('\n')) {
    const f = l.split(':');
    if (f[0] === 'pub') { k = { fingerprint: null, bits: Number(f[2]), algorithm: ALGO[f[3]] || f[3], created: Number(f[5]) * 1000, expires: f[6] ? Number(f[6]) * 1000 : null, expired: f[1] === 'e', revoked: f[1] === 'r', users: [] }; out.push(k); } else if (f[0] === 'fpr' && k && !k.fingerprint) { k.fingerprint = f[9]; k.secret = secret.has(f[9]); } else if (f[0] === 'uid' && k) k.users.push(f[9].replace(/\\x3a/g, ':'));
  }
  return out;
}

const L = { role: 'account', feature: 'mailing_lists' };
const G = { role: 'account', feature: 'email_encryption' };
const ops = {
  'lists.list': {
    ...L, read: true, schema: v.obj({}),
    handler(_, { store, actor }) {
      return { max: MAX.lists, domains: store.all('SELECT domain FROM domains WHERE account = ? ORDER BY type, domain', actor.name).map((d) => d.domain),
        lists: store.all('SELECT id, address, name, post, owner_email, reply, created FROM mail_lists WHERE account = ? ORDER BY address', actor.name).map((l) => ({ ...l, members: memberCount(store, l.id), held: store.get('SELECT COUNT(*) n FROM mail_list_held WHERE list = ?', l.id).n })) };
    },
  },
  'lists.create': {
    ...L, schema: v.obj({ local: v.str({ max: 55, re: mail.LOCAL, lower: true }), domain: v.str({ re: v.RE.domain, lower: true }), ...listFields }),
    target: (a) => `${a.local}@${a.domain}`,
    async handler(a, ctx) {
      if (!mail.available()) throw ctx.httpError(503, 'The mail server is not installed on this server');
      if (!ownDomain(ctx, a.domain)) throw Object.assign(ctx.httpError(404, `${a.domain} is not on your account`), { field: 'domain' });
      const address = `${a.local}@${a.domain}`;
      if (!v.RE.email.test(address) || a.local.endsWith('-bounces')) throw Object.assign(ctx.httpError(400, 'That address cannot be used for a list'), { field: 'local' });
      if (ctx.store.get('SELECT COUNT(*) n FROM mail_lists WHERE account = ?', ctx.actor.name).n >= MAX.lists) throw ctx.httpError(403, `An account can have ${MAX.lists} lists`);
      assertFree(ctx, address); assertFree(ctx, `${a.local}-bounces@${a.domain}`);
      const id = Number(ctx.store.run('INSERT INTO mail_lists (account, address, domain, name, post, owner_email, reply, secret, created) VALUES (?,?,?,?,?,?,?,?,?)', ctx.actor.name, address, a.domain, a.name, a.post, a.owner_email, a.reply, crypto.randomBytes(32).toString('hex'), Date.now()).lastInsertRowid);
      try { await mail.rebuild(ctx.store); } catch (e) { ctx.store.run('DELETE FROM mail_lists WHERE id = ?', id); throw e; }
      return { id, address };
    },
  },
  'lists.update': {
    ...L, schema: v.obj({ id: idS, ...listFields }), target: (a) => String(a.id),
    handler(a, ctx) { own(ctx, a.id); ctx.store.run('UPDATE mail_lists SET name = ?, post = ?, owner_email = ?, reply = ? WHERE id = ?', a.name, a.post, a.owner_email, a.reply, a.id); },
  },
  'lists.delete': {
    ...L, schema: v.obj({ id: idS }), target: (a) => String(a.id),
    async handler({ id }, ctx) {
      own(ctx, id); const files = ctx.store.all('SELECT file FROM mail_list_held WHERE list = ?', id);
      ctx.store.run('DELETE FROM mail_lists WHERE id = ?', id);
      for (const f of files) fs.rmSync(path.join(HELD, f.file), { force: true });
      await mail.rebuild(ctx.store);
    },
  },
  'lists.members': {
    ...L, read: true, schema: v.obj({ id: idS }),
    handler({ id }, ctx) { const l = own(ctx, id); return { id, address: l.address, name: l.name, max: MAX.members, members: ctx.store.all('SELECT address, name, added FROM mail_list_members WHERE list = ? ORDER BY address', id) }; },
  },
  'lists.addMembers': {
    ...L, schema: v.obj({ id: idS, members: v.arr(v.obj({ address: addrS, name: v.optional(v.str({ max: 80, re: /^[^\r\n<>"]*$/ }), '') }), { min: 1, max: MAX.members }) }),
    target: (a) => `${a.id}: ${a.members.length}`,
    handler({ id, members }, ctx) {
      const l = own(ctx, id); let added = 0;
      if (members.some((m) => m.address === l.address || exists(ctx.store, m.address))) throw ctx.httpError(400, 'A mailing list cannot be a subscriber');
      ctx.store.tx(() => {
        for (const m of members) added += Number(ctx.store.run('INSERT OR IGNORE INTO mail_list_members (list, address, name, added) VALUES (?,?,?,?)', id, m.address, m.name, Date.now()).changes);
        if (memberCount(ctx.store, id) > MAX.members) throw ctx.httpError(403, `A list can have ${MAX.members} subscribers`);
      });
      return { added };
    },
  },
  'lists.removeMembers': {
    ...L, schema: v.obj({ id: idS, addresses: v.arr(addrS, { min: 1, max: MAX.members }) }), target: (a) => `${a.id}: ${a.addresses.length}`,
    handler({ id, addresses }, ctx) { own(ctx, id); let n = 0; for (const a of addresses) n += Number(ctx.store.run('DELETE FROM mail_list_members WHERE list = ? AND address = ?', id, a).changes); return { removed: n }; },
  },
  'lists.held': {
    ...L, read: true, schema: v.obj({ id: idS }),
    handler({ id }, ctx) {
      own(ctx, id);
      return ctx.store.all('SELECT * FROM mail_list_held WHERE list = ? ORDER BY time DESC', id).map(({ file, list, ...h }) => { let preview = ''; try { preview = splitMessage(norm(fs.readFileSync(path.join(HELD, file)))).body.toString('utf8').slice(0, 2000); } catch { /* gone */ } return { ...h, preview }; });
    },
  },
  'lists.moderate': {
    ...L, schema: v.obj({ id: idS, held: idS, approve: v.bool() }), target: (a) => `${a.id} ${a.approve ? 'approve' : 'discard'}`,
    async handler({ id, held, approve }, ctx) {
      const l = own(ctx, id); const h = ctx.store.get('SELECT * FROM mail_list_held WHERE id = ? AND list = ?', held, id);
      if (!h) throw ctx.httpError(404, 'That message is no longer waiting');
      const file = path.join(HELD, h.file);
      if (approve) {
        // Taken off the list first, so two clicks cannot send it twice.
        ctx.store.run('DELETE FROM mail_list_held WHERE id = ?', held);
        const back = () => ctx.store.run('INSERT INTO mail_list_held (id, list, file, sender, subject, reason, size, time) VALUES (?,?,?,?,?,?,?,?)', h.id, h.list, h.file, h.sender, h.subject, h.reason, h.size, h.time);
        let ok; try { ok = await distribute(ctx.store, l, fs.readFileSync(file)); } catch (e) { back(); throw e; }
        if (!ok) { back(); throw ctx.httpError(429, 'This would go over your hourly sending limit. Try again later.'); }
      } else ctx.store.run('DELETE FROM mail_list_held WHERE id = ?', held);
      fs.rmSync(file, { force: true });
    },
  },
  // The link at the end of every list message (web/server.js). Without `confirm` it only says what would happen.
  'lists.unsubscribe': {
    role: 'public', audit: false,
    schema: v.obj({ token: v.str({ max: 500, re: /^[\w.-]+$/ }), confirm: v.bool() }),
    handler({ token, confirm }, ctx) {
      const t = readToken(ctx.store, token); if (!t) throw ctx.httpError(404, 'This link is not valid');
      const on = !!ctx.store.get('SELECT 1 FROM mail_list_members WHERE list = ? AND address = ?', t.list.id, t.address);
      if (confirm && on) { ctx.store.run('DELETE FROM mail_list_members WHERE list = ? AND address = ?', t.list.id, t.address); note(ctx.store, t.list, 'a subscriber left'); }
      return { list: t.list.name, address: t.address, subscribed: on && !confirm };
    },
  },

  // ---------------------------------------------------------------- Encryption
  'gpg.list': { ...G, read: true, schema: v.obj({}), handler: (_, { actor }) => keys(actor.name) },
  'gpg.create': {
    ...G, schema: v.obj({ name: v.str({ min: 2, max: 80, re: /^[^\r\n<>()\\"]*$/ }), email: addrS, comment: v.optional(v.str({ max: 80, re: /^[^\r\n<>()\\"]*$/ }), ''), type: v.oneOf(['rsa3072', 'rsa4096', 'ed25519']), days: v.int({ min: 0, max: 3650 }), password: passS }),
    target: (a) => a.email,
    async handler(a, ctx) {
      const expire = a.days ? `${a.days}d` : '0'; const uid = `${a.name}${a.comment ? ` (${a.comment})` : ''} <${a.email}>`;
      const pass = ['--pinentry-mode', 'loopback', '--passphrase-fd', '0'];
      const r = await gpg(ctx.actor.name, [...pass, '--status-fd', '1', '--quick-generate-key', uid, a.type === 'ed25519' ? 'ed25519' : a.type, 'cert,sign', expire], { input: `${a.password}\n`, timeout: 180000 });
      const fpr = (r.stdout.match(/KEY_CREATED \w ([0-9A-F]{40,64})/) || [])[1];
      if (!r.ok || !fpr) throw gpgError(r, 'The key was not created');
      const s = await gpg(ctx.actor.name, [...pass, '--quick-add-key', fpr, a.type === 'ed25519' ? 'cv25519' : a.type, 'encr', expire], { input: `${a.password}\n`, timeout: 180000 });
      if (!s.ok) throw gpgError(s, 'The encryption subkey was not created');
      return { fingerprint: fpr };
    },
  },
  'gpg.export': {
    ...G, schema: v.obj({ fingerprint: fprS, password: v.optional(passS) }), target: (a) => `${a.fingerprint}${a.password ? ' (private key)' : ''}`,
    async handler({ fingerprint, password }, ctx) {
      const r = password ? await gpg(ctx.actor.name, ['--armor', '--pinentry-mode', 'loopback', '--passphrase-fd', '0', '--export-secret-keys', fingerprint], { input: `${password}\n` }) : await gpg(ctx.actor.name, ['--armor', '--export', fingerprint]);
      if (!r.ok || !r.stdout.includes('BEGIN PGP')) throw gpgError(r, 'The key was not exported');
      return { text: r.stdout };
    },
  },
  'gpg.import': {
    ...G, schema: v.obj({ keydata: v.str({ min: 50, max: 512 * 1024, trim: false, oneLine: false }) }),
    async handler({ keydata }, ctx) {
      if (!/-----BEGIN PGP (PUBLIC|PRIVATE) KEY BLOCK-----/.test(keydata)) throw Object.assign(ctx.httpError(400, 'Paste a key that starts with "-----BEGIN PGP PUBLIC KEY BLOCK-----"'), { field: 'keydata' });
      const r = await gpg(ctx.actor.name, ['--status-fd', '1', '--import'], { input: keydata });
      const n = new Set([...r.stdout.matchAll(/IMPORT_OK \d+ ([0-9A-F]{40,64})/g)].map((m) => m[1])).size;
      if (!n) throw gpgError(r, 'No key was imported');
      return { imported: n };
    },
  },
  'gpg.delete': {
    ...G, schema: v.obj({ fingerprint: fprS }), target: (a) => a.fingerprint,
    async handler({ fingerprint }, ctx) { const r = await gpg(ctx.actor.name, ['--yes', '--delete-secret-and-public-key', fingerprint]); if (!r.ok) throw gpgError(r, 'The key was not deleted'); },
  },
};

function start({ store }) {
  if (!mail.available()) return;
  startLmtp(store);
  setupTransport().catch((e) => console.error('[cpd] mailing list route:', e.message));
  const clean = () => { // held messages expire after 14 days; files of removed lists go too
    try {
      store.run('DELETE FROM mail_list_held WHERE time < ?', Date.now() - 14 * 86400000);
      const keep = new Set(store.all('SELECT file FROM mail_list_held').map((h) => h.file));
      for (const f of fs.readdirSync(HELD)) if (!keep.has(f) && Date.now() - fs.statSync(path.join(HELD, f)).mtimeMs > 3600000) fs.rmSync(path.join(HELD, f), { force: true });
    } catch { /* nothing held yet */ }
  };
  clean(); setInterval(clean, 3600000).unref();
}

const addressOf = (h) => fromOf({ get: () => h }).address;
module.exports = { ops, schema, start, decodeWords, addressOf, aliases, exists, checkList, restoreLists };
