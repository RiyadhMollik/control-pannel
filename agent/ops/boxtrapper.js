'use strict';
// BoxTrapper: mail from unknown senders waits in the folder "BoxTrapper" until the sender confirms it on a web page
// or the owner lets it through. The Sieve script of the mailbox (lib/mail.js) does the sorting; every minute this
// module writes to new senders once, lets confirmed mail through and removes what is too old.
const crypto = require('crypto');
const os = require('os');
const v = require('../../shared/validate');
const { run } = require('../../shared/exec');
const jobs = require('../lib/jobs');
const mail = require('../lib/mail');
const mailer = require('../lib/mailer');

const FOLDER = 'BoxTrapper';
const MAX = { rules: 1000, perRun: 30 };
const DEF = { enabled: false, auto: true, days: 15, note: '', allow: [], block: [] };
const schema = 'CREATE TABLE IF NOT EXISTS boxtrapper_asked (address TEXT NOT NULL REFERENCES email_accounts(address) ON DELETE CASCADE ON UPDATE CASCADE, sender TEXT NOT NULL, time INTEGER NOT NULL, PRIMARY KEY (address, sender));';
const addrS = v.str({ max: 254, re: v.RE.email, lower: true });
const RULE = /^(\*@)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const ruleS = (x, p) => { const s = v.str({ min: 3, max: 254, lower: true })(x, p); if (v.RE.email.test(s)) return s; if (RULE.test(s)) return s.startsWith('*@') ? s : `*@${s}`; throw new v.ValidationError(p, `"${s}" must be an email address or a domain`); };
const bad = (status, msg, field) => Object.assign(new Error(msg), { status, field });

// Settings live with the account's other web settings, so backups and transfers carry them.
const all = (store, account) => JSON.parse((store.get("SELECT value FROM web_settings WHERE account = ? AND key = 'boxtrapper'", account) || { value: '{}' }).value);
const strings = (l) => (Array.isArray(l) ? l.filter((x) => typeof x === 'string' && (v.RE.email.test(x) || RULE.test(x))).slice(0, MAX.rules) : []); // a restored backup may hold anything
const of = (store, box) => { const c = { ...DEF, ...(all(store, box.account)[box.address] || {}) }; return { enabled: c.enabled === true, auto: c.auto === true, days: Math.min(60, Math.max(1, Math.round(Number(c.days)) || 15)), note: String(c.note).slice(0, 500), allow: strings(c.allow), block: strings(c.block) }; };
function save(store, box, c) {
  const m = all(store, box.account); m[box.address] = c;
  store.run("INSERT INTO web_settings (account, key, value) VALUES (?, 'boxtrapper', ?) ON CONFLICT(account, key) DO UPDATE SET value = excluded.value", box.account, JSON.stringify(m));
}
async function change(store, box, fn) { const old = of(store, box); const c = { ...old, ...fn(old) }; save(store, box, c); try { await mail.writeSieve(store, box.address); } catch (e) { save(store, box, old); throw e; } return c; }
const mine = (ctx, address) => { const b = ctx.store.get('SELECT * FROM email_accounts WHERE address = ? AND account = ?', address, ctx.actor.name); if (!b) throw bad(404, 'No such mailbox'); return b; };
const matches = (list, a) => list.some((r) => (r.startsWith('*@') ? a.endsWith(r.slice(1)) : r === a));

// The part of a mailbox's Sieve script; lib/mail.js puts it after the filters and before the autoresponder.
const glob = (r) => (r.startsWith('*@') ? `*@${r.slice(2)}` : r.replace(/[*?\\]/g, '\\$&'));
const str = (s) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
function sieve(store, box) {
  const c = of(store, box); if (!c.enabled) return [];
  const list = (l) => `[${l.map((r) => str(glob(r))).join(', ')}]`; const out = [];
  if (c.block.length) out.push(`if address :matches "from" ${list(c.block)} { discard; stop; }`);
  out.push(c.allow.length ? `if not address :matches "from" ${list(c.allow)} { fileinto :create "${FOLDER}"; stop; }` : `fileinto :create "${FOLDER}"; stop;`);
  return out;
}

// ---------------------------------------------------------------- held mail, through doveadm (which acts as the mailbox's owner)
const uidsS = v.arr(v.int({ min: 1, max: 4294967295 }), { min: 1, max: 500 });
async function held(address, limit = 500) {
  const r = await run('doveadm', ['-f', 'json', 'fetch', '-u', address, 'uid date.received size.virtual flags hdr.from hdr.subject hdr.auto-submitted hdr.precedence hdr.list-id hdr.x-spam-flag hdr.return-path', 'mailbox', FOLDER, 'all'], { timeout: 60000 });
  if (!r.ok || !r.stdout.trim()) return [];
  const { decodeWords, addressOf } = require('./mailplus'); let list; try { list = JSON.parse(r.stdout); } catch { return []; }
  return list.slice(-limit).reverse().map((m) => ({ uid: Number(m.uid), time: m['date.received'], size: Number(m['size.virtual']), from: addressOf(m['hdr.from'] || ''), name: decodeWords(m['hdr.from'] || '').slice(0, 200), subject: decodeWords(m['hdr.subject'] || '').slice(0, 300),
    machine: /^auto-/i.test(m['hdr.auto-submitted'] || '') || /bulk|junk|list/i.test(m['hdr.precedence'] || '') || !!m['hdr.list-id'] || /^<>\s*$/.test(m['hdr.return-path'] || ''), spam: /^yes/i.test(m['hdr.x-spam-flag'] || '') }));
}
async function release(address, uids) { if (uids.length) { const r = await run('doveadm', ['move', '-u', address, 'INBOX', 'mailbox', FOLDER, 'uid', uids.join(',')], { timeout: 120000 }); if (!r.ok) throw new Error(`The messages could not be moved: ${r.stderr.trim().split('\n').pop()}`); } }
async function drop(address, uids) { if (uids.length) { const r = await run('doveadm', ['expunge', '-u', address, 'mailbox', FOLDER, 'uid', uids.join(',')], { timeout: 120000 }); if (!r.ok) throw new Error(`The messages could not be deleted: ${r.stderr.trim().split('\n').pop()}`); } }

// ---------------------------------------------------------------- confirmation links: mailbox, sender and a signature only this server can make
function key(store) { let k = store.setting('boxtrapper_key', null); if (!k) { k = crypto.randomBytes(32).toString('hex'); store.setSetting('boxtrapper_key', k); } return k; }
const sign = (store, a, s) => crypto.createHmac('sha256', key(store)).update(`${a}\n${s}`).digest('base64url').slice(0, 32);
const token = (store, a, s) => `${Buffer.from(a).toString('base64url')}.${Buffer.from(s).toString('base64url')}.${sign(store, a, s)}`;
function read(store, t) {
  const [a64, s64, mac] = t.split('.'); if (!mac) return null;
  const a = Buffer.from(a64, 'base64url').toString(); const s = Buffer.from(s64, 'base64url').toString(); const want = sign(store, a, s);
  if (mac.length !== want.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(want))) return null;
  const box = store.get('SELECT * FROM email_accounts WHERE address = ?', a); return box ? { box, sender: s } : null;
}
async function ask(store, box, c, m) {
  if (!mail.countSending(store, box.account, 1)) return false;
  store.run('INSERT OR REPLACE INTO boxtrapper_asked (address, sender, time) VALUES (?,?,?)', box.address, m.from, Date.now());
  const url = `https://${os.hostname()}:${Number(process.env.CP_CPANEL_PUBLIC_PORT || 2083)}/confirm/${token(store, box.address, m.from)}`;
  await mailer.send({ from: box.address, to: m.from, subject: 'Please confirm your message', headers: { 'Auto-Submitted': 'auto-replied', Precedence: 'bulk', 'X-Loop': box.address },
    text: `Hello,\n\nyour message to ${box.address} is waiting, because you write to this address for the first time. Open this page and press the button to deliver it:\n\n${url}\n\n${c.note ? `${c.note}\n\n` : ''}You only have to do this once. If you did not send a message, ignore this one.\n` });
  return true;
}
async function sweep(store) {
  let asked = 0; let freed = 0;
  for (const box of store.all("SELECT e.* FROM email_accounts e JOIN accounts a ON a.username = e.account WHERE a.suspended = 0 AND e.account IN (SELECT account FROM web_settings WHERE key = 'boxtrapper')")) {
    let c = of(store, box); if (!c.enabled) continue;
    try {
      if (c.auto) { // people the owner writes to may answer
        const r = await run('doveadm', ['-f', 'json', 'fetch', '-u', box.address, 'hdr.to hdr.cc', 'mailbox', 'Sent', 'savedsince', '3h'], { timeout: 60000 });
        let sentTo = []; try { sentTo = JSON.parse(r.stdout || '[]'); } catch { /* no folder yet */ }
        const add = [...new Set(sentTo.flatMap((m) => `${m['hdr.to'] || ''},${m['hdr.cc'] || ''}`.toLowerCase().match(/[^\s<>,;:"()]+@[^\s<>,;:"()]+/g) || []))].filter((a) => v.RE.email.test(a) && !matches(c.allow, a) && !matches(c.block, a)).slice(0, MAX.rules - c.allow.length);
        if (add.length) c = await change(store, box, (o) => ({ allow: [...o.allow, ...add] }));
      }
      const list = await held(box.address);
      const go = list.filter((m) => matches(c.allow, m.from)); await release(box.address, go.map((m) => m.uid)); freed += go.length;
      let n = 0;
      for (const m of list) {
        // Never answer programs, spam or this server's own mailboxes: that would make loops and annoy innocent people.
        if (n >= MAX.perRun || m.machine || m.spam || go.includes(m) || !v.RE.email.test(m.from) || m.from === box.address || /^(mailer-daemon|postmaster|no-?reply|do-?not-?reply|bounces?)@/.test(m.from) || matches(c.block, m.from)) continue;
        if (store.get('SELECT 1 FROM boxtrapper_asked WHERE address = ? AND sender = ? AND time > ?', box.address, m.from, Date.now() - 14 * 86400000)) continue;
        if (!await ask(store, box, c, m)) break; n++; asked++;
      }
      if (new Date().getMinutes() === 7) await run('doveadm', ['expunge', '-u', box.address, 'mailbox', FOLDER, 'savedbefore', `${c.days}d`], { timeout: 60000 });
    } catch (e) { console.error(`[cpd] boxtrapper ${box.address}:`, e.message); }
  }
  store.run('DELETE FROM boxtrapper_asked WHERE time < ?', Date.now() - 14 * 86400000);
  return `${asked} asked, ${freed} let through`;
}

const A = { role: 'account', feature: 'boxtrapper' };
const ops = {
  'boxtrapper.list': {
    ...A, read: true, schema: v.obj({}),
    handler: (_, { store, actor }) => store.all('SELECT * FROM email_accounts WHERE account = ? ORDER BY address', actor.name).map((b) => { const c = of(store, b); return { address: b.address, enabled: c.enabled, auto: c.auto, days: c.days, note: c.note, allow: c.allow, block: c.block }; }),
  },
  'boxtrapper.set': {
    ...A, target: (a) => a.address,
    schema: v.obj({ address: addrS, enabled: v.bool(), auto: v.bool(), days: v.int({ min: 1, max: 60 }), note: v.optional(v.str({ max: 500, oneLine: false }), ''), allow: v.arr(ruleS, { max: MAX.rules }), block: v.arr(ruleS, { max: MAX.rules }) }),
    async handler({ address, ...c }, ctx) {
      const box = mine(ctx, address); const both = c.allow.find((r) => c.block.includes(r)); if (both) throw bad(400, `${both} is in both lists`, 'block');
      const was = of(ctx.store, box); await change(ctx.store, box, () => ({ ...c, allow: [...new Set(c.allow)], block: [...new Set(c.block)] }));
      if (was.enabled && !c.enabled) await release(address, (await held(address)).map((m) => m.uid)); // nothing may stay hidden
    },
  },
  'boxtrapper.held': { ...A, read: true, schema: v.obj({ address: addrS }), async handler({ address }, ctx) { mine(ctx, address); return held(address); } },
  'boxtrapper.act': {
    ...A, schema: v.obj({ address: addrS, uids: uidsS, action: v.oneOf(['deliver', 'allow', 'delete', 'block']) }), target: (a) => `${a.address} ${a.action}`,
    async handler({ address, uids, action }, ctx) {
      const box = mine(ctx, address); let list = (await held(address)).filter((m) => uids.includes(m.uid)); if (!list.length) throw bad(404, 'Those messages are not waiting any more');
      if (action === 'allow' || action === 'block') {
        const who = [...new Set(list.map((m) => m.from))].filter((a) => v.RE.email.test(a)); const [to, not] = action === 'allow' ? ['allow', 'block'] : ['block', 'allow'];
        await change(ctx.store, box, (o) => { const l = [...new Set([...o[to], ...who])]; if (l.length > MAX.rules) throw bad(400, `At most ${MAX.rules} entries fit in the list`); return { [to]: l, [not]: o[not].filter((r) => !who.includes(r)) }; });
        list = (await held(address)).filter((m) => who.includes(m.from) || uids.includes(m.uid));
      }
      await (action === 'deliver' || action === 'allow' ? release : drop)(address, list.map((m) => m.uid)); return { count: list.length };
    },
  },
  'boxtrapper.confirm': { // the page behind the link in the message to the sender
    role: 'public', schema: v.obj({ token: v.str({ max: 1000, re: /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{32}$/ }), confirm: v.bool() }), audit: false,
    async handler({ token: t, confirm }, { store }) {
      const x = read(store, t); if (!x || !of(store, x.box).enabled || matches(of(store, x.box).block, x.sender)) throw bad(404, 'This link is not valid any more');
      if (!confirm) return { address: x.box.address, done: matches(of(store, x.box).allow, x.sender) };
      if (!matches(of(store, x.box).allow, x.sender)) await change(store, x.box, (o) => { if (o.allow.length >= MAX.rules) throw bad(409, 'The list is full'); return { allow: [...o.allow, x.sender] }; });
      await release(x.box.address, (await held(x.box.address)).filter((m) => m.from === x.sender).map((m) => m.uid));
      return { address: x.box.address, done: true };
    },
  },
};
function start() { jobs.register({ id: 'boxtrapper', title: 'BoxTrapper', schedule: '* * * * *', help: 'Asks new senders for a confirmation and lets confirmed mail through.', fn: sweep }); }
module.exports = { ops, schema, start, sieve, sweep };
