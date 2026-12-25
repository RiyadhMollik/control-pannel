'use strict';
// Filter Incoming Emails by Country (a Postfix policy service on 127.0.0.1) and Mailbox Conversion.
const fs = require('fs');
const net = require('net');
const v = require('../../shared/validate');
const { run } = require('../../shared/exec');
const cidr = require('../lib/cidr');
const linux = require('../lib/linux');
const mail = require('../lib/mail');

const PORT = 10034;
const bad = (msg, field, status = 400) => Object.assign(new Error(msg), { status, field });
const conf = (store) => ({ mode: 'off', countries: [], trusted: [], ...store.setting('mail_countries', {}) });
const token = `check_policy_service { inet:127.0.0.1:${PORT}, timeout=10s, default_action=DUNNO }`;
const installed = () => fs.existsSync('/usr/bin/geoiplookup') && fs.existsSync('/usr/share/GeoIP/GeoIP.dat');

// ---------------------------------------------------------------- country of an address (Ubuntu's geoip-database)
const seen = new Map();
async function countryOf(ip) {
  const a = String(ip).replace(/^::ffff:(?=\d+\.)/i, ''); if (!net.isIP(a) || !installed()) return null;
  const hit = seen.get(a); if (hit && Date.now() - hit.t < 86400000) return hit.c;
  const r = await run(net.isIPv4(a) ? 'geoiplookup' : 'geoiplookup6', [a], { timeout: 5000 });
  const m = r.stdout.match(/Edition: ([A-Z][A-Z0-9]), /); const c = m && !['A1', 'A2', 'O1', 'AP', 'EU'].includes(m[1]) ? m[1] : null;
  if (seen.size > 20000) seen.clear(); seen.set(a, { c, t: Date.now() }); return c;
}
async function decide(store, r) {
  const c = conf(store); const ip = r.client_address || '';
  if (c.mode === 'off' || r.protocol_state !== 'RCPT' || r.sasl_username || c.trusted.some((t) => cidr.contains(t, ip))) return 'DUNNO';
  const cc = await countryOf(ip); if (!cc) return 'DUNNO'; // unknown and private addresses are never refused
  if ((c.mode === 'block') !== c.countries.includes(cc)) return 'DUNNO';
  const day = new Date().toISOString().slice(0, 10); store.run('INSERT INTO mail_country_hits (day, country, n) VALUES (?,?,1) ON CONFLICT(day, country) DO UPDATE SET n = n + 1', day, cc);
  return `REJECT Mail from servers in your country (${cc}) is not accepted here`;
}
let server = null;
function listen(store) {
  if (server) return;
  server = net.createServer((sock) => {
    let buf = ''; let chain = Promise.resolve(); sock.setTimeout(300000, () => sock.destroy()); sock.on('error', () => {});
    sock.on('data', (d) => {
      buf += d; if (buf.length > 65536) { sock.destroy(); return; } let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const req = Object.fromEntries(buf.slice(0, i).split('\n').map((l) => { const j = l.indexOf('='); return [l.slice(0, j), l.slice(j + 1)]; })); buf = buf.slice(i + 2);
        chain = chain.then(() => decide(store, req)).catch((e) => { console.error('[cpd] country filter:', e.message); return 'DUNNO'; }).then((res) => { if (!sock.destroyed) sock.write(`action=${res}\n\n`); });
      }
    });
  });
  server.on('error', (e) => { console.error('[cpd] country filter:', e.message); server = null; });
  server.listen(PORT, '127.0.0.1');
}

// ---------------------------------------------------------------- Mailbox Conversion (Maildir <-> mdbox)
const converting = { now: null };
const formatOf = (b) => (mail.isMdbox(b.account, b.domain, b.local) ? 'mdbox' : 'maildir');
async function count(address) { const r = await run('doveadm', ['-f', 'tab', 'mailbox', 'status', '-u', address, 'messages', '*'], { timeout: 120000 }); if (!r.ok) throw new Error(r.stderr.trim().split('\n').pop()); return r.stdout.trim().split('\n').slice(1).reduce((n, l) => n + Number(l.split('\t').pop()), 0); }
async function convert(store, b, to) {
  const { uid, gid } = linux.ids(b.account); const home = mail.mailHome(b.account, b.domain, b.local); const as = { uid, gid, cwd: '/', timeout: 1800000 };
  const sh = async (script) => { const r = await run('/bin/sh', ['-ec', `cd "$1"; ${script}`, 'sh', home], as); if (!r.ok) throw new Error(r.stderr.trim().split('\n').pop() || 'a file operation failed'); };
  const dove = async (args) => { const r = await run('doveadm', args, { timeout: 1800000 }); if (!r.ok && r.code !== 2) throw new Error((r.stderr || r.stdout).trim().split('\n').pop()); }; // 2: done, but something changed meanwhile
  const other = async (location) => { Object.assign(mail.second, { box: location ? b : null, location }); await mail.rebuild(store);
    // Dovecot rereads its user file at most once a second: go on when it knows both users as they are now.
    const has = async (who, want) => { const r = await run('doveadm', ['user', '-f', 'mail', who]); return want ? r.stdout.trim() === want : !/^mdbox/.test(r.stdout.trim()); };
    for (let i = 0; ; i++) {
      if ((!location || await has(mail.CONVERT, location)) && await has(b.address, formatOf(b) === 'mdbox' ? 'mdbox:~/mdbox' : null)) return;
      if (i > 40) throw new Error('Dovecot did not take over the new settings'); await new Promise((r) => setTimeout(r, 300));
    }
  }; const server = ['doveadm', 'dsync-server', '-u', mail.CONVERT];
  const files = 'find . -mindepth 1 -maxdepth 1 ! -name mdbox ! -name mdbox-new ! -name mdbox-old ! -name maildir-new';
  await sh('rm -rf mdbox-new maildir-new mdbox-old');
  try { await other(to === 'mdbox' ? 'mdbox:~/mdbox-new' : 'maildir:~/maildir-new'); await dove(['backup', '-u', b.address, ...server]); } catch (e) { await sh('rm -rf mdbox-new maildir-new'); await other(null); throw e; }
  const before = await count(b.address);
  // Switch first, then fetch what arrived in between: new mail is delivered to the new place from here on.
  let back;
  if (to === 'mdbox') { await sh('mv mdbox-new mdbox'); back = 'rm -rf mdbox'; } else { await sh('mv mdbox mdbox-old; find maildir-new -mindepth 1 -maxdepth 1 -exec mv -t . {} +; rmdir maildir-new'); back = `${files} -exec rm -rf {} +; mv mdbox-old mdbox`; }
  try {
    await other(to === 'mdbox' ? 'maildir:~' : 'mdbox:~/mdbox-old'); await mail.kick(b.address);
    await dove(['sync', '-1', '-R', '-u', b.address, ...server]);
    const after = await count(b.address); if (after < before) throw new Error(`only ${after} of ${before} messages arrived`);
    await sh(to === 'mdbox' ? `${files} -exec rm -rf {} +` : 'rm -rf mdbox-old'); await other(null); return after;
  } catch (e) {
    await dove(['sync', '-1', '-u', b.address, ...server]).catch(() => {}); // keep mail that came in meanwhile
    await sh(back); await other(null); await mail.kick(b.address); throw e;
  }
}

const schema = `CREATE TABLE IF NOT EXISTS mail_country_hits (day TEXT NOT NULL, country TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, country));
CREATE TABLE IF NOT EXISTS mail_conversions (id INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, address TEXT NOT NULL, format TEXT NOT NULL, ok INTEGER NOT NULL, detail TEXT NOT NULL);`;
const ops = {
  'mailgeo.get': { role: 'root', read: true, schema: v.obj({}), handler: (_, { store }) => ({ ...conf(store), installed: installed(), running: !!server, hits: store.all("SELECT country, SUM(n) n FROM mail_country_hits WHERE day >= date('now', '-30 days') GROUP BY country ORDER BY n DESC") }) },
  'mailgeo.set': {
    role: 'root', target: (a) => `${a.mode} ${a.countries.join(' ')}`.slice(0, 200),
    schema: v.obj({ mode: v.oneOf(['off', 'block', 'only']), countries: v.arr(v.str({ re: /^[A-Z]{2}$/ }), { max: 250 }), trusted: v.arr(v.str({ min: 2, max: 60 }), { max: 500 }) }),
    async handler(a, { store }) {
      if (a.mode !== 'off' && !mail.available()) throw bad('The mail server is not installed on this server', undefined, 503);
      if (a.mode !== 'off' && !installed()) throw bad('The country database is missing. Install the packages geoip-bin and geoip-database.', undefined, 409);
      if (a.mode !== 'off' && !a.countries.length) throw bad('Choose at least one country', 'countries');
      const trusted = a.trusted.flatMap((t) => { const l = cidr.parse(t); if (!l) throw bad(`Not an IP address or range: ${t}`, 'trusted'); return l; });
      const old = conf(store); store.setSetting('mail_countries', { mode: a.mode, countries: [...new Set(a.countries)].sort(), trusted });
      try { await require('./mailadmin').applySmtpd(store); } catch (e) { store.setSetting('mail_countries', old); throw e; }
    },
  },
  'mailgeo.lookup': { role: 'root', read: true, schema: v.obj({ ip: v.str({ max: 45 }) }), async handler({ ip }) { if (!net.isIP(ip)) throw bad('Enter an IP address', 'ip'); return { country: await countryOf(ip) }; } },

  'mailfmt.list': {
    role: 'root', read: true, schema: v.obj({}),
    handler: (_, { store }) => ({ now: converting.now, boxes: store.all('SELECT address, account, domain, local FROM email_accounts ORDER BY account, address').map((b) => ({ address: b.address, account: b.account, format: formatOf(b) })), log: store.all('SELECT * FROM mail_conversions ORDER BY id DESC LIMIT 200') }),
  },
  'mailfmt.convert': {
    role: 'root', schema: v.obj({ addresses: v.arr(v.str({ max: 254, re: v.RE.email, lower: true }), { min: 1, max: 5000 }), format: v.oneOf(['maildir', 'mdbox']) }), target: (a) => `${a.addresses.length} to ${a.format}`,
    handler({ addresses, format }, { store }) {
      if (converting.now) throw bad('A conversion is already running', undefined, 409);
      const list = [...new Set(addresses)].map((a) => { const b = store.get('SELECT * FROM email_accounts WHERE address = ?', a); if (!b) throw bad(`No mailbox ${a}`, undefined, 404); return b; }).filter((b) => formatOf(b) !== format);
      if (!list.length) throw bad('These mailboxes already have that format');
      converting.now = { total: list.length, done: 0, format };
      (async () => {
        for (const b of list) {
          let ok = 1; let detail; try { detail = `${await convert(store, b, format)} messages`; } catch (e) { ok = 0; detail = `Not converted: ${e.message}`; }
          store.run('INSERT INTO mail_conversions (time, address, format, ok, detail) VALUES (?,?,?,?,?)', Date.now(), b.address, format, ok, detail.slice(0, 500)); converting.now.done++;
        }
      })().catch((e) => console.error('[cpd] conversion:', e.message)).finally(() => { converting.now = null; });
      return { started: list.length };
    },
  },
};
module.exports = { ops, schema, start: ({ store }) => listen(store), token, on: (store) => conf(store).mode !== 'off' };
