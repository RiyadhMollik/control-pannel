'use strict';
// Hosting panel security tools: SSH Access, IP Blocker, Leech Protection, ModSecurity per domain, Virus Scanner.
const fs = require('fs');
const path = require('path');
const v = require('../../shared/validate');
const { run } = require('../../shared/exec');
const linux = require('../lib/linux');
const paths = require('../paths');
const cidr = require('../lib/cidr');
const clam = require('../lib/clam');
const { DOMLOGS } = require('../lib/webconf');
const { runAs } = require('../lib/runas');
const { runSec } = require('../lib/runsec');

const MODSEC_OFF = path.join(paths.etc, 'apache', 'modsec-off');
const HOUR = 3600000;
const LEECH_WINDOW = 2 * HOUR;
const keyName = v.str({ re: /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/ });
const relDir = v.str({ min: 1, max: 1024, re: /^\/?[A-Za-z0-9._@~+ -][A-Za-z0-9._@~+/ -]*$/ });
const domainS = v.str({ re: v.RE.domain, lower: true });
const pwUser = v.str({ re: /^[A-Za-z0-9._@-]{1,64}$/ });
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\/ -]/g, '\\$&');
const field = (e, f) => Object.assign(e, { field: f });

const schema = `
CREATE TABLE IF NOT EXISTS ip_blocks (id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE,
  value TEXT NOT NULL, cidrs TEXT NOT NULL, created INTEGER NOT NULL, UNIQUE (account, value));
CREATE TABLE IF NOT EXISTS leech_dirs (account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE, path TEXT NOT NULL, max_logins INTEGER NOT NULL,
  redirect TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', disable INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, PRIMARY KEY (account, path));
CREATE TABLE IF NOT EXISTS leech_hits (account TEXT NOT NULL, path TEXT NOT NULL, user TEXT NOT NULL, ip TEXT NOT NULL, time INTEGER NOT NULL,
  PRIMARY KEY (account, path, user, ip), FOREIGN KEY (account, path) REFERENCES leech_dirs(account, path) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS leech_flags (account TEXT NOT NULL, path TEXT NOT NULL, user TEXT NOT NULL, since INTEGER NOT NULL, disabled INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account, path, user), FOREIGN KEY (account, path) REFERENCES leech_dirs(account, path) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS leech_offsets (file TEXT PRIMARY KEY, inode INTEGER NOT NULL, pos INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS modsec_off (domain TEXT PRIMARY KEY REFERENCES domains(domain) ON DELETE CASCADE, account TEXT NOT NULL);
${clam.schema}`;

const relOf = (user, abs) => abs.slice(linux.homeOf(user).length) || '/';
const domainsOf = (store, user) => store.all('SELECT * FROM domains WHERE account = ? ORDER BY type, domain', user);
const docroots = (store, user) => [...new Set(domainsOf(store, user).filter((d) => d.type !== 'alias' && d.docroot).map((d) => relOf(user, d.docroot)))];
const setBlock = (user, dir, tag, body) => runAs(user, 'htSet', { dir, tag }, { input: body });

// ---------------------------------------------------------------- IP Blocker
// An <If> section is applied after every folder's own rules, so a "Require" of Directory Privacy (here or in a
// subfolder) cannot let a blocked address back in. The address is the visitor's: nginx sets X-Real-IP itself and
// mod_remoteip trusts it only from nginx.
async function writeIpBlocks(store, user) {
  const nets = [...new Set(store.all('SELECT cidrs FROM ip_blocks WHERE account = ? ORDER BY id', user).flatMap((r) => JSON.parse(r.cidrs)))];
  const parts = [];
  for (let i = 0; i < nets.length; i += 50) parts.push(`<If "${nets.slice(i, i + 50).map((n) => `-R '${n}'`).join(' || ')}">\nRequire all denied\n</If>`);
  for (const dir of docroots(store, user)) await setBlock(user, dir, 'ipblock', parts.join('\n'));
}

// ---------------------------------------------------------------- ModSecurity per domain
const offFile = (user, domain) => path.join(MODSEC_OFF, `${user}--${domain}.conf`);
function syncModsecFiles(store) {
  fs.mkdirSync(MODSEC_OFF, { recursive: true, mode: 0o755 });
  const want = new Set(store.all('SELECT m.domain, m.account FROM modsec_off m JOIN domains d ON d.domain = m.domain AND d.account = m.account').map((r) => path.basename(offFile(r.account, r.domain))));
  for (const f of fs.readdirSync(MODSEC_OFF)) if (!want.has(f)) fs.rmSync(path.join(MODSEC_OFF, f), { force: true });
  for (const f of want) if (!fs.existsSync(path.join(MODSEC_OFF, f))) fs.writeFileSync(path.join(MODSEC_OFF, f), '# Managed by the control panel.\n<IfModule security2_module>\n    SecRuleEngine Off\n</IfModule>\n', { mode: 0o644 });
}

// ---------------------------------------------------------------- Leech Protection
// Successful logins to protected folders are read from the domain logs. A "login" is one address using a user name;
// more addresses than allowed within two hours means the password is being shared.
async function writeLeechBlock(store, user, dir) {
  const c = store.get('SELECT * FROM leech_dirs WHERE account = ? AND path = ?', user, dir);
  const users = c && c.redirect ? store.all('SELECT user FROM leech_flags WHERE account = ? AND path = ? AND disabled = 0', user, dir).map((r) => r.user) : [];
  await setBlock(user, dir, 'leech', users.length ? `RewriteEngine On\nRewriteCond %{REMOTE_USER} ^(${users.map(reEsc).join('|')})$\nRewriteRule ^ "${c.redirect.replace(/[$%\\]/g, '\\$&')}" [R=302,L]` : '');
}
function readNew(store, file) {
  let fd; try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); } catch { return []; }
  try {
    const st = fs.fstatSync(fd); if (!st.isFile()) return [];
    const o = store.get('SELECT * FROM leech_offsets WHERE file = ?', file);
    let pos = !o ? st.size : o.inode !== st.ino || o.pos > st.size ? 0 : o.pos;
    if (st.size - pos > 32 * 1024 * 1024) pos = st.size - 32 * 1024 * 1024;
    const buf = Buffer.alloc(st.size - pos); const n = fs.readSync(fd, buf, 0, buf.length, pos);
    const last = buf.subarray(0, n).lastIndexOf(10) + 1; // leave a half-written line for next time
    store.run('INSERT INTO leech_offsets (file, inode, pos) VALUES (?,?,?) ON CONFLICT(file) DO UPDATE SET inode = excluded.inode, pos = excluded.pos', file, st.ino, pos + last);
    return buf.subarray(0, last).toString('utf8').split('\n');
  } finally { fs.closeSync(fd); }
}
// The folder a request really reached: decoded, with "." and ".." resolved, as nginx and Apache see it.
// Otherwise "/members/../" with a made-up user name would count as a login to /members.
function cleanPath(target) {
  let p = target.replace(/^https?:\/\/[^/]*/i, '').split(/[?#]/)[0];
  try { p = decodeURIComponent(p); } catch { return null; }
  return p.startsWith('/') && !p.includes('\0') ? path.posix.normalize(p) : null;
}
const LINE = /^(\S+) - (.*?) \[[^\]]+\] "[A-Z]+ (\S+) HTTP\/[\d.]+" (\d{3}) /;
async function leechScan(store) {
  const now = Date.now(); const dirs = store.all('SELECT l.* FROM leech_dirs l JOIN accounts a ON a.username = l.account WHERE a.suspended = 0');
  for (const user of new Set(dirs.map((d) => d.account))) {
    const mine = dirs.filter((d) => d.account === user);
    const active = new Set((await runAs(user, 'privacyList').catch(() => [])).map((p) => p.path));
    for (const d of domainsOf(store, user).filter((x) => x.docroot)) {
      const root = relOf(user, d.docroot);
      for (const file of [`${DOMLOGS}/${d.domain}.log`, `${DOMLOGS}/${d.domain}-ssl.log`]) {
        for (const line of readNew(store, file)) {
          const m = line.match(LINE);
          // 2xx and 304 only: a redirect to HTTPS is sent before any password check.
          if (!m || !/^[A-Za-z0-9._@-]{1,64}$/.test(m[2]) || m[2] === '-' || !(m[4][0] === '2' || m[4] === '304')) continue;
          const p = cleanPath(m[3]); if (!p) continue;
          const full = path.posix.join(root, p);
          const hit = mine.filter((x) => active.has(x.path) && `${full}/`.startsWith(`${x.path}/`)).sort((a, b) => b.path.length - a.path.length)[0];
          if (hit) store.run('INSERT INTO leech_hits (account, path, user, ip, time) VALUES (?,?,?,?,?) ON CONFLICT(account, path, user, ip) DO UPDATE SET time = excluded.time', user, hit.path, m[2], m[1], now);
        }
      }
    }
    store.run('DELETE FROM leech_hits WHERE account = ? AND time < ?', user, now - LEECH_WINDOW);
    for (const c of mine) {
      const over = new Map(store.all('SELECT user, COUNT(*) n FROM leech_hits WHERE account = ? AND path = ? GROUP BY user', user, c.path).filter((r) => r.n > c.max_logins).map((r) => [r.user, r.n]));
      const flags = store.all('SELECT * FROM leech_flags WHERE account = ? AND path = ?', user, c.path); let changed = false;
      for (const f of flags) if (!f.disabled && !over.has(f.user)) { store.run('DELETE FROM leech_flags WHERE account = ? AND path = ? AND user = ?', user, c.path, f.user); changed = true; }
      for (const [name, n] of over) {
        if (flags.some((f) => f.user === name)) continue;
        const locked = c.disable ? (await runSec(user, 'passwdLock', { dir: c.path, user: name, lock: true }).catch(() => ({}))).changed : false;
        store.run('INSERT INTO leech_flags (account, path, user, since, disabled) VALUES (?,?,?,?,?)', user, c.path, name, now, locked ? 1 : 0); changed = true;
        store.run('INSERT INTO audit (time, actor, panel, ip, op, target, detail, ok) VALUES (?,?,?,?,?,?,?,1)', now, 'system', '-', null, 'leech.detected', user, `${c.path}: ${name} used from ${n} addresses${locked ? ', user switched off' : ''}`);
        if (c.email) await mailNotice(user, c, name, n, locked);
      }
      if (changed) await writeLeechBlock(store, user, c.path).catch(() => {});
    }
  }
}
async function mailNotice(user, c, name, n, locked) {
  const id = linux.ids(user);
  const text = `To: ${c.email}\nSubject: Password sharing suspected: ${name}\nContent-Type: text/plain; charset=utf-8\n\nThe user "${name}" of the protected folder ${c.path} was used from ${n} different addresses in two hours\n(the limit is ${c.max_logins}).\n\n${locked ? 'The user has been switched off. Switch it on again under Leech Protection.' : 'Consider changing its password under Directory Privacy.'}\n`;
  await run('/usr/sbin/sendmail', ['-i', '--', c.email], { uid: id.uid, gid: id.gid, cwd: '/', input: text, timeout: 20000 });
}

// Called after an account's domains change: new document roots get the account's IP blocks.
async function afterDomainChange(ctx) {
  syncModsecFiles(ctx.store);
  if (ctx.store.get('SELECT 1 FROM ip_blocks WHERE account = ?', ctx.actor.name)) await writeIpBlocks(ctx.store, ctx.actor.name);
}

const ssh = { role: 'account', feature: 'ssh_access' };
const passphrase = v.optional(v.str({ max: 256, trim: false }), '');
const ops = {
  // ---------------------------------------------------------------- SSH Access
  'ssh.list': {
    ...ssh, read: true, schema: v.obj({}),
    async handler(_, { store, actor }) {
      const a = store.get('SELECT shell, ip FROM accounts WHERE username = ?', actor.name);
      const ports = await require('./security-server').sshPorts();
      return { ...await runSec(actor.name, 'list'), shell: !!a.shell, host: a.ip, port: ports.ports[0], running: ports.running, passwords: ports.passwords };
    },
  },
  'ssh.generate': {
    ...ssh, schema: v.obj({ name: keyName, type: v.oneOf(['ed25519', 'ecdsa', 'rsa']), bits: v.optional(v.oneOf([2048, 3072, 4096])), passphrase }), target: (a) => a.name,
    handler({ name, type, bits, passphrase: p }, { actor, httpError }) {
      if (p && p.length < 5) throw field(httpError(400, 'Use at least 5 characters, or leave the passphrase empty'), 'passphrase');
      return runSec(actor.name, 'generate', { name, type, bits }, { input: { passphrase: p } });
    },
  },
  'ssh.import': {
    ...ssh, schema: v.obj({ name: keyName, privateKey: v.optional(v.str({ max: 32768, oneLine: false }), ''), publicKey: v.optional(v.str({ max: 16384 }), ''), passphrase }), target: (a) => a.name,
    handler: ({ name, privateKey, publicKey, passphrase: p }, { actor }) => runSec(actor.name, 'import', { name }, { input: { private: privateKey, public: publicKey, passphrase: p } }),
  },
  // Not marked read: looking at a private key belongs in the audit log.
  'ssh.view': { ...ssh, schema: v.obj({ name: keyName, part: v.oneOf(['private', 'public']) }), target: (a) => a.name, handler: (a, { actor }) => runSec(actor.name, 'read', a) },
  'ssh.authorize': { ...ssh, schema: v.obj({ name: keyName, on: v.bool() }), target: (a) => a.name, handler: (a, { actor }) => runSec(actor.name, 'authorize', a) },
  'ssh.deauthorizeOther': { ...ssh, schema: v.obj({ fingerprint: v.str({ re: /^SHA256:[A-Za-z0-9+/]{43}$/ }) }), handler: (a, { actor }) => runSec(actor.name, 'deauthorizeOther', a) },
  'ssh.delete': { ...ssh, schema: v.obj({ name: keyName }), target: (a) => a.name, handler: (a, { actor }) => runSec(actor.name, 'delete', a) },

  // ---------------------------------------------------------------- IP Blocker
  'ipblock.list': {
    role: 'account', feature: 'ip_blocker', read: true, schema: v.obj({}),
    handler(_, { store, actor }) { return { yourIp: actor.ip || '', blocks: store.all('SELECT id, value, cidrs, created FROM ip_blocks WHERE account = ? ORDER BY id', actor.name).map((r) => ({ ...r, cidrs: JSON.parse(r.cidrs) })) }; },
  },
  'ipblock.add': {
    role: 'account', feature: 'ip_blocker',
    schema: v.obj({ value: v.str({ min: 1, max: 100, lower: true }), includeMe: v.optional(v.bool(), false) }), target: (a) => a.value,
    async handler({ value, includeMe }, { store, actor, httpError }) {
      const nets = cidr.parse(value);
      if (!nets) throw field(httpError(400, 'Enter an address (192.0.2.1), a range (192.0.2.1-192.0.2.40), a CIDR block (192.0.2.0/24) or the start of an address (192.0.2.)'), 'value');
      if (nets.some((n) => n.endsWith('/0'))) throw field(httpError(400, 'That would block every visitor'), 'value');
      if (!includeMe && actor.ip && nets.some((n) => cidr.contains(n, actor.ip))) throw field(httpError(409, `That includes your own address (${actor.ip})`), 'value');
      if (store.get('SELECT COUNT(*) n FROM ip_blocks WHERE account = ?', actor.name).n >= 500) throw httpError(409, 'You can block at most 500 entries');
      if (store.get('SELECT 1 FROM ip_blocks WHERE account = ? AND value = ?', actor.name, value)) throw field(httpError(409, 'That is already blocked'), 'value');
      const id = store.run('INSERT INTO ip_blocks (account, value, cidrs, created) VALUES (?,?,?,?)', actor.name, value, JSON.stringify(nets), Date.now()).lastInsertRowid;
      try { await writeIpBlocks(store, actor.name); } catch (e) { store.run('DELETE FROM ip_blocks WHERE id = ?', id); await writeIpBlocks(store, actor.name).catch(() => {}); throw e; }
      return { id: Number(id), cidrs: nets };
    },
  },
  'ipblock.delete': {
    role: 'account', feature: 'ip_blocker', schema: v.obj({ id: v.int({ min: 1 }) }), target: (a) => String(a.id),
    async handler({ id }, { store, actor, httpError }) {
      if (!store.run('DELETE FROM ip_blocks WHERE id = ? AND account = ?', id, actor.name).changes) throw httpError(404, 'No such entry');
      await writeIpBlocks(store, actor.name);
    },
  },

  // ---------------------------------------------------------------- Leech Protection
  'leech.list': {
    role: 'account', feature: 'leech', read: true, schema: v.obj({}),
    async handler(_, { store, actor }) {
      const priv = await runAs(actor.name, 'privacyList'); const conf = store.all('SELECT * FROM leech_dirs WHERE account = ?', actor.name);
      const dirs = [];
      for (const p of new Set([...priv.map((x) => x.path), ...conf.map((x) => x.path)])) {
        const c = conf.find((x) => x.path === p); const users = await runSec(actor.name, 'passwdUsers', { dir: p }).catch(() => []);
        const hits = new Map(store.all('SELECT user, COUNT(*) n FROM leech_hits WHERE account = ? AND path = ? AND time > ? GROUP BY user', actor.name, p, Date.now() - LEECH_WINDOW).map((r) => [r.user, r.n]));
        dirs.push({ path: p, protected: priv.some((x) => x.path === p), config: c ? { maxLogins: c.max_logins, redirect: c.redirect, email: c.email, disable: !!c.disable } : null, users: users.map((u) => ({ ...u, addresses: hits.get(u.user) || 0 })) });
      }
      return { dirs };
    },
  },
  'leech.set': {
    role: 'account', feature: 'leech',
    schema: v.obj({
      path: relDir, maxLogins: v.int({ min: 1, max: 1000 }), disable: v.optional(v.bool(), false),
      redirect: v.optional(v.str({ max: 1000, re: /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[^\s"'<>\\`]*)?$/ }), ''), email: v.optional(v.str({ re: v.RE.email }), ''),
    }), target: (a) => a.path,
    async handler(a, { store, actor, httpError }) {
      const p = await runAs(actor.name, 'privacyGet', { path: a.path });
      if (!p.enabled) throw field(httpError(400, 'Protect this folder with a password first, under Directory Privacy'), 'path');
      if (a.redirect) {
        const u = new URL(a.redirect); const names = domainsOf(store, actor.name);
        const d = names.find((x) => x.docroot && (x.domain === u.hostname || `www.${x.domain}` === u.hostname));
        if (d && `${path.posix.join(relOf(actor.name, d.docroot), path.posix.normalize(decodeURIComponent(u.pathname)))}/`.startsWith(`${p.path}/`)) throw field(httpError(400, 'The redirect must lead outside the protected folder, or it would loop'), 'redirect');
      }
      store.run(`INSERT INTO leech_dirs (account, path, max_logins, redirect, email, disable, created) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(account, path) DO UPDATE SET max_logins = excluded.max_logins, redirect = excluded.redirect, email = excluded.email, disable = excluded.disable`, actor.name, p.path, a.maxLogins, a.redirect, a.email, a.disable ? 1 : 0, Date.now());
      for (const d of domainsOf(store, actor.name).filter((x) => x.docroot)) for (const f of [`${DOMLOGS}/${d.domain}.log`, `${DOMLOGS}/${d.domain}-ssl.log`]) if (!store.get('SELECT 1 FROM leech_offsets WHERE file = ?', f)) readNew(store, f); // start from now
      await writeLeechBlock(store, actor.name, p.path);
    },
  },
  'leech.remove': {
    role: 'account', feature: 'leech', schema: v.obj({ path: relDir }), target: (a) => a.path,
    async handler({ path: p }, { store, actor, httpError }) {
      if (!store.run('DELETE FROM leech_dirs WHERE account = ? AND path = ?', actor.name, p).changes) throw httpError(404, 'Leech Protection is not on for that folder');
      await writeLeechBlock(store, actor.name, p).catch(() => {});
    },
  },
  'leech.enableUser': {
    role: 'account', feature: 'leech', schema: v.obj({ path: relDir, user: pwUser }), target: (a) => `${a.path} ${a.user}`,
    async handler({ path: p, user }, { store, actor }) {
      await runSec(actor.name, 'passwdLock', { dir: p, user, lock: false });
      for (const t of ['leech_hits', 'leech_flags']) store.run(`DELETE FROM ${t} WHERE account = ? AND path = ? AND user = ?`, actor.name, p, user);
      await writeLeechBlock(store, actor.name, p).catch(() => {});
    },
  },

  // ---------------------------------------------------------------- ModSecurity per domain
  'modsec.domains': {
    role: 'account', feature: 'modsecurity', read: true, schema: v.obj({}),
    async handler(_, { store, actor }) {
      const off = new Set(store.all('SELECT domain FROM modsec_off WHERE account = ?', actor.name).map((r) => r.domain));
      const { engine } = await require('./security-waf').state(store);
      return { engine, domains: domainsOf(store, actor.name).filter((d) => d.type !== 'alias').map((d) => ({ domain: d.domain, on: !off.has(d.domain) })) };
    },
  },
  'modsec.setDomains': {
    role: 'account', feature: 'modsecurity', schema: v.obj({ domains: v.arr(domainS, { min: 1, max: 500 }), on: v.bool() }), target: (a) => `${a.on ? 'on' : 'off'} ${a.domains.join(' ')}`.slice(0, 200),
    async handler({ domains, on }, ctx) {
      const { store, actor, httpError } = ctx; const mine = new Set(domainsOf(store, actor.name).filter((d) => d.type !== 'alias').map((d) => d.domain));
      for (const d of domains) if (!mine.has(d)) throw httpError(404, `${d} is not on your account`);
      const before = store.all('SELECT domain FROM modsec_off WHERE account = ?', actor.name).map((r) => r.domain);
      const save = (list) => store.tx(() => { store.run('DELETE FROM modsec_off WHERE account = ?', actor.name); for (const d of list) store.run('INSERT INTO modsec_off (domain, account) VALUES (?,?)', d, actor.name); });
      save(on ? before.filter((d) => !domains.includes(d)) : [...new Set([...before, ...domains])]);
      syncModsecFiles(store);
      try { await require('./accounts').syncWeb(store, actor.name); } catch (e) { save(before); syncModsecFiles(store); throw e; }
    },
  },

  // ---------------------------------------------------------------- Virus Scanner
  'virus.status': {
    role: 'account', feature: 'virus_scanner', read: true, schema: v.obj({}),
    handler(_, { store, actor }) {
      const busy = clam.busy();
      return { problem: clam.ready(), busy: !!busy, scans: store.all('SELECT * FROM virus_scans WHERE account = ? ORDER BY id DESC LIMIT 10', actor.name).map(clam.view) };
    },
  },
  'virus.scan': {
    role: 'account', feature: 'virus_scanner', schema: v.obj({ scope: v.oneOf(Object.keys(clam.SCOPES)) }), target: (a) => a.scope,
    handler: ({ scope }, { store, actor, httpError }) => ({ id: clam.start(store, actor.name, scope, false, httpError) }),
  },
  'virus.cancel': {
    role: 'account', feature: 'virus_scanner', schema: v.obj({ id: v.int({ min: 1 }) }),
    handler({ id }, { store, actor, httpError }) {
      if (!store.get("SELECT 1 FROM virus_scans WHERE id = ? AND account = ? AND status = 'running'", id, actor.name)) throw httpError(404, 'No such scan is running');
      clam.cancel(id);
    },
  },
  // Infected files are named by the scan result, never by the caller, and handled as the account.
  'virus.clean': {
    role: 'account', feature: 'virus_scanner',
    schema: v.obj({ id: v.int({ min: 1 }), action: v.oneOf(['quarantine', 'delete', 'ignore']), files: v.arr(v.str({ max: 4096, trim: false }), { min: 1, max: 1000 }) }), target: (a) => `${a.action} ${a.files.length}`,
    async handler({ id, action, files }, { store, actor, httpError }) {
      const s = clam.view(store.get("SELECT * FROM virus_scans WHERE id = ? AND account = ? AND status <> 'running'", id, actor.name));
      if (!s) throw httpError(404, 'No such scan');
      const known = new Map(s.infected.map((i) => [i.file, i])); const failed = [];
      if (action === 'quarantine') await runAs(actor.name, 'mkdirp', { path: '/quarantine' }).then(() => runAs(actor.name, 'chmod', { paths: ['/quarantine'], mode: '0700' }));
      for (const f of files) {
        const it = known.get(f); if (!it) throw httpError(400, 'That file is not in the scan result');
        try {
          if (action === 'delete') await runAs(actor.name, 'trash', { paths: [f], permanent: true });
          if (action === 'quarantine') { await runAs(actor.name, 'chmod', { paths: [f], mode: '0400' }); await runAs(actor.name, 'move', { paths: [f], dest: '/quarantine' }); }
          it.done = { delete: 'deleted', quarantine: 'quarantined', ignore: 'ignored' }[action];
        } catch (e) { failed.push({ file: f, error: e.message }); }
      }
      store.run('UPDATE virus_scans SET infected = ? WHERE id = ?', JSON.stringify([...known.values()]), id);
      return { failed };
    },
  },
};

function start({ store }) {
  clam.recover(store);
  try { syncModsecFiles(store); } catch (e) { console.error('[security]', e.message); }
  let busy = false;
  setInterval(async () => { if (busy) return; busy = true; try { await leechScan(store); } catch (e) { console.error('[leech]', e.message); } finally { busy = false; } }, 60000).unref();
}

module.exports = { ops, schema, start, afterDomainChange, writeIpBlocks, cleanPath, leechScan };
