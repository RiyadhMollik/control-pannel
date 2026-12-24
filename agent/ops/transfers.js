'use strict';
// Admin panel Transfers: Transfer or Restore an Account, Transfer Tool, Review Transfers and Restores,
// Convert Addon Domain to Account. Restores run one after another in the background; each keeps its log.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { spawn } = require('child_process');
const v = require('../../shared/validate');
const paths = require('../paths');
const linux = require('../lib/linux');
const mysql = require('../lib/mysql');
const restore = require('../lib/restore');
const tar = require('../lib/tar');
const bk = require('../lib/acctbackup');
const remote = require('../lib/remote');

const schema = `
CREATE TABLE IF NOT EXISTS transfer_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, source TEXT NOT NULL, username TEXT, domain TEXT, status TEXT NOT NULL,
  created INTEGER NOT NULL, started INTEGER, finished INTEGER, actor TEXT, log TEXT NOT NULL DEFAULT '');`;

const DIR = path.join(paths.data, 'transfers');
const userS = v.str({ re: v.RE.username, lower: true });
const fileS = v.str({ re: /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\.(tar\.gz|tgz|tar)$/ });
const sourceS = v.obj({ upload: v.optional(fileS), path: v.optional(v.str({ max: 1000, re: /^\/[^\0\r\n]+$/ })) });
const optionsS = { overwrite: v.optional(v.bool(), false), package: v.optional(v.str({ re: v.RE.packageName })), owner: v.optional(v.str({ re: v.RE.panelUser })) };
const mkdir = () => fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });

// An uploaded archive, or a file on the server. A path inside a home directory is refused: its owner
// could swap the file while root reads it.
function fileOf(ctx, { upload, path: p }) {
  if (!upload === !p) throw ctx.httpError(400, 'Choose an uploaded archive or enter a path');
  const file = upload ? path.join(DIR, upload) : path.normalize(p);
  let st; try { st = fs.lstatSync(file); } catch { throw Object.assign(ctx.httpError(404, 'There is no such file on the server'), { field: 'path' }); }
  if (!st.isFile()) throw Object.assign(ctx.httpError(400, 'That is not a file'), { field: 'path' });
  if (p) for (let d = fs.realpathSync(file); d !== '/'; d = path.dirname(d)) if (fs.statSync(d).uid !== 0) throw Object.assign(ctx.httpError(400, 'The file and its folders must belong to root. Copy the archive to a folder like /root first, or upload it.'), { field: 'path' });
  return p ? fs.realpathSync(file) : file;
}

// ---------------------------------------------------------------- the job queue
let queue = Promise.resolve();
function job(ctx, kind, source, username, work) {
  const { store, actor } = ctx;
  if (username && store.get("SELECT 1 FROM transfer_jobs WHERE username = ? AND status IN ('waiting','running')", username)) throw ctx.httpError(409, `${username} is already being transferred`);
  const id = Number(store.run("INSERT INTO transfer_jobs (kind, source, username, status, created, actor) VALUES (?,?,?,'waiting',?,?)", kind, source, username || null, Date.now(), actor ? actor.name : 'root').lastInsertRowid);
  const log = (l) => store.run('UPDATE transfer_jobs SET log = substr(log || ?, -200000) WHERE id = ?', `${new Date().toISOString().slice(11, 19)} ${String(l).replace(/[\r\n]+/g, ' ')}\n`, id);
  queue = queue.then(async () => {
    store.run("UPDATE transfer_jobs SET status = 'running', started = ? WHERE id = ?", Date.now(), id);
    let status = 'done';
    try {
      const r = await work(log) || {};
      if (r.username) store.run('UPDATE transfer_jobs SET username = ?, domain = ? WHERE id = ?', r.username, r.domain || null, id);
      if (r.problems) { status = 'partial'; log(`Finished with ${r.problems} problem(s)`); } else log('Finished');
    } catch (e) { status = 'failed'; log(`Error: ${e.message}`); if (!e.status || e.status >= 500) console.error('[cpd] transfer:', e.stack || e.message); }
    store.run('UPDATE transfer_jobs SET status = ?, finished = ? WHERE id = ?', status, Date.now(), id);
  });
  return id;
}
const row = ({ log, ...j }) => j;

// ---------------------------------------------------------------- remote servers
const hostS = v.str({ max: 253, lower: true, re: /^(?!-)[a-z0-9.:-]{1,253}$/ });
const connS = { host: hostS, port: v.optional(v.int({ min: 1, max: 65535 }), 22), user: v.str({ re: /^[a-z_][a-z0-9_-]{0,31}$/ }), password: v.optional(v.str({ max: 256, trim: false, re: /^[^\r\n\0]*$/ })),
  privatekey: v.optional(v.str({ max: 20000, trim: false, oneLine: false })), fingerprints: v.arr(v.str({ re: /^SHA256:[A-Za-z0-9+/]{43}$/ }), { min: 1, max: 5 }) };
function creds(ctx, a) {
  if (!a.password === !a.privatekey) throw Object.assign(ctx.httpError(400, 'Enter a password or a private key'), { field: 'password' });
  if (a.privatekey && !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(a.privatekey)) throw Object.assign(ctx.httpError(400, 'That is not a private key'), { field: 'privatekey' });
  return { host: a.host, port: a.port, user: a.user, password: a.password, privatekey: a.privatekey, fingerprints: a.fingerprints };
}
async function detect(ssh) {
  const t = await ssh.exec('if test -d /var/cpanel/users; then echo KIND=cpanel; elif test -x /usr/local/sbin/cpd; then echo KIND=panel; else echo KIND=none; fi');
  const kind = (t.match(/KIND=(\w+)/) || [])[1];
  if (!kind || kind === 'none') throw Object.assign(new Error('No supported hosting panel was found on the other server'), { status: 400 });
  return kind;
}
async function remoteAccounts(ssh, kind) {
  let list;
  if (kind === 'cpanel') list = (await ssh.exec('cd /var/cpanel/users && for f in *; do printf "%s " "$f"; grep -m1 "^DNS=" "$f" || echo; done')).split('\n').map((l) => l.match(/^(\S+) DNS=(\S+)$/)).filter(Boolean).map((m) => ({ username: m[1], domain: m[2], disk: null }));
  else { const t = await ssh.exec("/usr/local/sbin/cpd call accounts.list '{}'"); list = JSON.parse(t.slice(t.search(/^[[{]/m))).map((a) => ({ username: a.username, domain: a.domain, disk: a.diskUsed })); }
  return list.filter((a) => v.RE.username.test(a.username) && v.RE.domain.test(a.domain)).map((a) => ({ username: a.username, domain: a.domain, disk: Number.isSafeInteger(a.disk) ? a.disk : null }));
}
// Packs one account on the other server, copies the archive here and removes it there.
async function fetchAccount(ssh, kind, username, log) {
  mkdir(); const name = `${kind === 'cpanel' ? 'cpmove-' : ''}${username}-${crypto.randomBytes(4).toString('hex')}.tar.gz`; const local = path.join(DIR, name);
  const dir = (await ssh.exec('umask 077; mktemp -d /root/cp-transfer.XXXXXXXXXX')).trim();
  if (!/^\/root\/cp-transfer\.[A-Za-z0-9]{10}$/.test(dir)) throw new Error('The other server gave an unexpected answer');
  try {
    log(`Packing ${username} on the other server`);
    const six = 6 * 3600 * 1000;
    if (kind === 'cpanel') await ssh.exec(`(/scripts/pkgacct ${username} ${dir} || /usr/local/cpanel/scripts/pkgacct ${username} ${dir}) >/dev/null 2>${dir}/err || { tail -n 1 ${dir}/err >&2; exit 1; }`, { timeout: six });
    else await ssh.exec(`/usr/local/sbin/cpd call transfers.export '{"username":"${username}","dir":"${dir}"}' >/dev/null`, { timeout: six });
    const file = kind === 'cpanel' ? `${dir}/cpmove-${username}.tar.gz` : `${dir}/${username}.tar.gz`;
    const size = Number((await ssh.exec(`stat -c %s ${file}`)).trim()); const { maxBytes } = restore.limits();
    if (!(size > 0)) throw new Error('The other server made no archive');
    if (size > maxBytes) throw Object.assign(new Error('Not enough free disk space for this account'), { status: 507 });
    log(`Copying ${(size / 1048576).toFixed(1)} MB`);
    await ssh.exec(`cat ${file}`, { stdout: fs.createWriteStream(local, { mode: 0o600, flags: 'wx' }), maxBytes: size, timeout: six });
    if (fs.statSync(local).size !== size) throw new Error('The copy is not complete');
    return name;
  } catch (e) { fs.rmSync(local, { force: true }); throw e; } finally { await ssh.exec(`rm -rf -- ${dir}`).catch(() => log(`Could not remove ${dir} on the other server`)); }
}

// ---------------------------------------------------------------- addon domain -> account
function addonOf(ctx, domain) {
  const d = ctx.store.get("SELECT * FROM domains WHERE domain = ? AND type = 'addon'", domain);
  if (!d) throw Object.assign(ctx.httpError(404, 'No such addon domain'), { field: 'domain' });
  const subs = ctx.store.all('SELECT * FROM domains WHERE parent = ? AND account = ?', domain, d.account);
  return { d, subs, names: new Set([domain, ...subs.map((s) => s.domain)]) };
}
// Rows that describe these domains, in insertion order, so they can be put back if anything fails.
function snapshot(store, account, names) {
  const q = [...names].map(() => '?').join(','); const n = [...names]; const at = n.map(() => 'address LIKE ?').join(' OR '); const like = n.map((x) => `%@${x}`);
  const take = (table, where, ...p) => [table, where, p, store.all(`SELECT * FROM ${table} WHERE ${where}`, ...p)];
  const lists = store.all(`SELECT id FROM mail_lists WHERE domain IN (${q})`, ...n).map((l) => l.id); const lq = lists.map(() => '?').join(',') || 'NULL';
  return [take('domains', `account = ? AND domain IN (${q})`, account, ...n), take('dns_zones', `zone IN (${q})`, ...n), take('dns_records', `zone IN (${q})`, ...n), take('mail_domains', `domain IN (${q})`, ...n),
    take('email_accounts', `domain IN (${q})`, ...n), take('autoresponders', `account = ? AND (${at})`, account, ...like), take('mail_filters', `account = ? AND (${at.replace(/address/g, 'scope')})`, account, ...like),
    take('email_forwarders', `domain IN (${q})`, ...n), take('redirects', `account = ? AND domain IN (${q})`, account, ...n), take('ssl_installed', `domain IN (${q})`, ...n),
    take('mail_lists', `domain IN (${q})`, ...n), take('mail_list_members', `list IN (${lq})`, ...lists), take('mail_list_held', `list IN (${lq})`, ...lists)];
}
const drop = (store, snap) => store.tx(() => { for (const [t, w, p] of [...snap].reverse()) store.run(`DELETE FROM ${t} WHERE ${w}`, ...p); });
const putBack = (store, snap) => store.tx(() => { for (const [t, , , rows] of snap) for (const r of rows) { const c = Object.keys(r); store.run(`INSERT OR IGNORE INTO ${t} (${c.join(', ')}) VALUES (${c.map(() => '?').join(', ')})`, ...c.map((k) => r[k])); } });
async function refresh(store, account, gone = []) {
  await require('./accounts').syncWeb(store, account, gone);
  const dns = require('../lib/dns'); const mail = require('../lib/mail');
  if (mail.available()) await mail.rebuild(store).catch(() => {});
  return { dns, mail };
}
async function convert(ctx, a, log) {
  const { store } = ctx; const { d, subs, names } = addonOf(ctx, a.domain); const from = d.account; const dir = bk.tmpDir('convert');
  const all = await bk.describe(store, from); const home = linux.homeOf(from); const rel = (p) => p.slice(home.length + 1); const root = rel(d.docroot);
  const inside = (p) => p === root || p.startsWith(`${root}/`); const pick = (l) => l.filter((x) => names.has(x.domain));
  const newHome = linux.homeOf(a.username); const remap = [[root, 'public_html']]; const paths_ = [root];
  const place = (s) => { const r = rel(s.docroot); if (inside(r)) return `${newHome}/public_html${r.slice(root.length)}`; remap.unshift([r, `public_html/${s.domain}`]); paths_.push(r); return `${newHome}/public_html/${s.domain}`; };
  const boxes = pick(all.email.accounts); const addr = new Set(boxes.map((b) => b.address));
  for (const n of names) for (const p of [`mail/${n}`, `etc/${n}`]) paths_.push(p);
  const zones = all.dnsZones.filter((z) => names.has(z.zone)); const keepOnMove = new Set(names);
  const meta = { account: { username: a.username, domain: a.domain, email: a.email, package: a.package, owner: 'root' },
    domains: [{ ...d, type: 'main', parent: null, docroot: `${newHome}/public_html` }, ...subs.map((s) => ({ ...s, type: 'sub', docroot: s.docroot ? place(s) : null }))],
    dnsZones: zones, redirects: pick(all.redirects), sslInstalled: pick(all.sslInstalled), lists: all.lists.filter((l) => names.has(l.domain)), webSettings: [], databases: [], mysqlUsers: [],
    email: { accounts: boxes, forwarders: pick(all.email.forwarders), domains: pick(all.email.domains), dkim: pick(all.email.dkim), autoresponders: all.email.autoresponders.filter((r) => addr.has(r.address)), filters: all.email.filters.filter((f) => addr.has(f.scope)) } };
  const snap = snapshot(store, from, names); let removed = false;
  try {
    // 1. Copies, read as the old account, before anything changes.
    const file = path.join(dir, 'home.tar'); const id = linux.ids(from);
    const present = paths_.filter((p) => { try { fs.lstatSync(path.join(home, p)); return true; } catch { return false; } });
    const c = spawn('tar', ['-cf', '-', '-C', home, '--', ...present], { uid: id.uid, gid: id.gid, cwd: '/', env: { PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = ''; c.stderr.on('data', (x) => { if (err.length < 4000) err += x; }); const closed = new Promise((r) => { c.on('close', r); c.on('error', () => r(-1)); });
    await pipeline(c.stdout, fs.createWriteStream(file, { mode: 0o600 })); if (await closed !== 0) throw new Error(`The files could not be copied: ${err.trim().split('\n').pop()}`);
    log(`Copied the files of ${a.domain}`);
    const dumps = [];
    for (const db of a.databases) { const f = path.join(dir, `${dumps.length}.sql`); await bk.dumpDatabase(db, fs.createWriteStream(f, { mode: 0o600 })); dumps.push({ from: db, to: `${a.username}_${db.slice(from.length + 1)}`.slice(0, 64), file: f }); }
    // 2. Move the domain.
    removed = true; drop(store, snap); await refresh(store, from, [...keepOnMove]);
    for (const n of names) require('../lib/certs').removeFiles(n);
    log(`Removed ${a.domain} from ${from}`);
    const clean = restore.sanitize(ctx, meta); for (const n of clean.notes) log(n);
    await require('./backups').recreate(ctx, clean.meta, { password: a.password });
    log(`Created the account ${a.username}`);
    await require('../lib/runas').runAs(a.username, 'trash', { paths: ['/public_html/index.html'], permanent: true }).catch(() => {});
    const s = await restore.writeHome(a.username, tar.entries(tar.openArchive(file), restore.limits()), { remap });
    log(`Moved ${s.files} file(s)${s.skipped ? `; ${s.skipped} link(s) to other folders left out` : ''}`); restore.htaccessNote(s, log);
    for (const x of dumps) { await mysql.sql(`CREATE DATABASE ${mysql.ident(x.to)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`); await bk.importSql(x.to, fs.createReadStream(x.file)); log(`Copied the database ${x.from} to ${x.to}: update the site's configuration`); }
    const { mail } = await refresh(store, a.username); if (mail.available()) await mail.writeAllSieve(store, a.username).catch(() => {});
    log(`The original files stay in ${from}'s home directory (~/${root}). Delete them when the new account works.`);
    return { username: a.username, domain: a.domain };
  } catch (e) {
    if (removed) {
      log(`Undoing: ${e.message}`);
      if (store.get('SELECT 1 FROM accounts WHERE username = ?', a.username)) await require('./accounts').ops['accounts.terminate'].handler({ username: a.username, confirm: a.username }, ctx).catch((x) => log(`Could not remove the new account: ${x.message}`));
      putBack(store, snap);
      const { dns, mail } = await refresh(store, from);
      for (const k of meta.email.dkim) mail.restoreDkimKey(k.domain, k.key);
      for (const z of zones) await dns.writeZone(store, z.zone).catch(() => {});
      for (const x of meta.sslInstalled) await require('./ssl').install(store, from, x.domain, x.cert, x.key, '', x.source).catch(() => log(`The certificate of ${x.domain} must be installed again`));
      await refresh(store, from); log(`${a.domain} is back on ${from}`);
    }
    throw e;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const R = { role: 'root' };
const ops = {
  'transfers.upload': {
    ...R, stream: 'in', schema: v.obj({ name: v.str({ max: 255 }) }), target: (a) => a.name,
    async handler({ name }, ctx) {
      if (!/\.(tar\.gz|tgz|tar)$/i.test(name)) throw ctx.httpError(400, 'Choose a .tar.gz or .tar account archive');
      mkdir(); const safe = path.basename(name).replace(/\.(tar\.gz|tgz|tar)$/i, '').replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 100) || 'archive';
      const file = `${safe}-${crypto.randomBytes(4).toString('hex')}${/\.tar$/i.test(name) ? '.tar' : '.tar.gz'}`; const { maxBytes } = restore.limits(); let n = 0;
      const limit = async function* limit(src) { for await (const c of src) { n += c.length; if (n > maxBytes) throw Object.assign(new Error('Not enough free disk space for this file'), { status: 507 }); yield c; } };
      try { await pipeline(require('./backups').streamBody(ctx), limit, fs.createWriteStream(path.join(DIR, file), { mode: 0o600, flags: 'wx' })); } catch (e) { fs.rmSync(path.join(DIR, file), { force: true }); throw e; }
      return { upload: file, size: n };
    },
  },
  'transfers.files': {
    ...R, read: true, schema: v.obj({}),
    handler() { let l = []; try { l = fs.readdirSync(DIR); } catch { /* none */ } return l.filter((f) => /\.(tar\.gz|tar)$/.test(f)).map((name) => { const s = fs.statSync(path.join(DIR, name)); return { name, size: s.size, time: s.mtimeMs }; }).sort((a, b) => b.time - a.time); },
  },
  'transfers.deleteFile': { ...R, schema: v.obj({ name: fileS }), target: (a) => a.name, handler({ name }, ctx) { const f = path.join(DIR, name); if (!fs.existsSync(f)) throw ctx.httpError(404, 'No such file'); fs.rmSync(f); } },
  'transfers.inspect': { ...R, read: true, schema: v.obj({ source: sourceS }), handler: ({ source }, ctx) => restore.inspect(ctx, fileOf(ctx, source)) },
  'transfers.restore': {
    ...R, schema: v.obj({ source: sourceS, username: userS, password: v.optional(v.password()), ...optionsS }), target: (a) => a.username,
    handler(a, ctx) {
      const file = fileOf(ctx, a.source); checkOptions(ctx, a);
      if (a.password) require('./auth').checkStrength(ctx.store, a.password);
      return { job: job(ctx, 'restore', a.source.upload || a.source.path, a.username, (log) => restore.restoreAccount(ctx, file, { expect: a.username, overwrite: a.overwrite, pkg: a.package, owner: a.owner, password: a.password, log })) };
    },
  },
  'transfers.list': { ...R, read: true, schema: v.obj({}), handler: (_, { store }) => store.all('SELECT * FROM transfer_jobs ORDER BY id DESC LIMIT 500').map(row) },
  'transfers.log': { ...R, read: true, schema: v.obj({ id: v.int({ min: 1 }) }), handler({ id }, ctx) { const j = ctx.store.get('SELECT * FROM transfer_jobs WHERE id = ?', id); if (!j) throw ctx.httpError(404, 'No such transfer'); return j; } },
  'transfers.clear': { ...R, schema: v.obj({}), handler(_, { store }) { return { removed: Number(store.run("DELETE FROM transfer_jobs WHERE status NOT IN ('waiting','running')").changes) }; } },

  // ---------- Transfer Tool ----------
  'transfers.hostKeys': { ...R, read: true, schema: v.obj({ host: hostS, port: v.optional(v.int({ min: 1, max: 65535 }), 22) }), handler: async ({ host, port }) => (await remote.hostKeys(host, port)).map(({ type, fingerprint }) => ({ type, fingerprint })) },
  'transfers.remote': {
    ...R, read: true, schema: v.obj(connS),
    async handler(a, ctx) {
      const ssh = await remote.connect(creds(ctx, a));
      try { const kind = await detect(ssh); const have = new Set(ctx.store.all('SELECT username FROM accounts').map((x) => x.username)); return { kind, accounts: (await remoteAccounts(ssh, kind)).map((x) => ({ ...x, exists: have.has(x.username), domainTaken: !!ctx.store.get('SELECT 1 FROM domains WHERE domain = ?', x.domain) })) }; } finally { ssh.close(); }
    },
  },
  'transfers.pull': {
    ...R, schema: v.obj({ ...connS, accounts: v.arr(userS, { min: 1, max: 200 }), copyOnly: v.optional(v.bool(), false), ...optionsS }), target: (a) => `${a.accounts.join(', ').slice(0, 200)} from ${a.host}`,
    handler(a, ctx) {
      const c = creds(ctx, a); checkOptions(ctx, a);
      const jobs = [...new Set(a.accounts)].map((u) => job(ctx, a.copyOnly ? 'copy' : 'transfer', a.host, u, async (log) => {
        const ssh = await remote.connect(c); let name;
        try { name = await fetchAccount(ssh, await detect(ssh), u, log); } finally { ssh.close(); }
        if (a.copyOnly) { log(`Saved as ${name}. Restore it with "Transfer or Restore an Account".`); return { username: u }; }
        try { return await restore.restoreAccount(ctx, path.join(DIR, name), { expect: u, overwrite: a.overwrite, pkg: a.package, owner: a.owner, log }); } finally { fs.rmSync(path.join(DIR, name), { force: true }); }
      }));
      return { jobs };
    },
  },
  // Called over SSH by another server's Transfer Tool.
  'transfers.export': {
    ...R, schema: v.obj({ username: userS, dir: v.str({ re: /^\/root\/cp-transfer\.[A-Za-z0-9]{10}$/ }) }), target: (a) => a.username,
    async handler({ username, dir }, ctx) { const st = fs.lstatSync(dir); if (!st.isDirectory() || st.uid !== 0) throw ctx.httpError(400, 'Not a transfer folder'); return bk.createBackup(ctx.store, username, path.join(dir, `${username}.tar.gz`)); },
  },

  // ---------- Convert Addon Domain to Account ----------
  'transfers.addons': {
    ...R, read: true, schema: v.obj({}),
    async handler(_, { store }) {
      const dbs = await mysql.available() ? (await mysql.sql('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA', { allowFail: true }) || []).map(([n]) => n) : [];
      return store.all("SELECT domain, account, docroot FROM domains WHERE type = 'addon' ORDER BY domain").map((d) => ({ ...d, docroot: d.docroot.replace(linux.homeOf(d.account), '~'), subdomains: store.all('SELECT domain FROM domains WHERE parent = ?', d.domain).map((s) => s.domain),
        mailboxes: store.get('SELECT COUNT(*) n FROM email_accounts WHERE domain = ?', d.domain).n, databases: dbs.filter((n) => n.startsWith(`${d.account}_`)) }));
    },
  },
  'transfers.convert': {
    ...R, schema: v.obj({ domain: v.str({ re: v.RE.domain, lower: true }), username: userS, password: v.password(), email: v.optional(v.str({ re: v.RE.email }), ''), package: v.str({ re: v.RE.packageName }), databases: v.optional(v.arr(v.str({ re: /^[a-z0-9_]{1,64}$/ }), { max: 100 }), []) }),
    target: (a) => `${a.domain} → ${a.username}`,
    handler(a, ctx) {
      const { d, names } = addonOf(ctx, a.domain); checkOptions(ctx, a); require('./auth').checkStrength(ctx.store, a.password);
      const bad = (s, m, f) => Object.assign(ctx.httpError(s, m), { field: f });
      if (linux.RESERVED.has(a.username) || a.username.startsWith('cp') || linux.systemUserExists(a.username) || linux.groupExists(a.username) || ctx.store.get('SELECT 1 FROM admins WHERE username = ?', a.username)) throw bad(409, 'That username is taken or reserved', 'username');
      if (a.databases.some((x) => !x.startsWith(`${d.account}_`))) throw bad(403, `Only databases of ${d.account} can be copied`, 'databases');
      const home = linux.homeOf(d.account);
      const clash = ctx.store.all('SELECT domain, docroot FROM domains WHERE account = ? AND docroot IS NOT NULL', d.account).find((x) => !names.has(x.domain) && (x.docroot === d.docroot || x.docroot.startsWith(`${d.docroot}/`)));
      if (clash || d.docroot === `${home}/public_html`) throw bad(409, `${a.domain} shares its folder with ${clash ? clash.domain : 'the main domain'}. Give it a folder of its own first.`, 'domain');
      return { job: job(ctx, 'convert', `${a.domain} (addon domain of ${d.account})`, a.username, (log) => convert(ctx, a, log)) };
    },
  },
};
function checkOptions(ctx, a) {
  if (a.package && !ctx.store.get('SELECT 1 FROM packages WHERE name = ?', a.package)) throw Object.assign(ctx.httpError(400, 'No such package'), { field: 'package' });
  if (a.owner && a.owner !== 'root' && !ctx.store.get("SELECT 1 FROM admins WHERE username = ? AND role = 'reseller'", a.owner)) throw Object.assign(ctx.httpError(400, 'No such reseller'), { field: 'owner' });
}
function start({ store }) {
  store.run("UPDATE transfer_jobs SET status = 'interrupted', finished = ? WHERE status IN ('waiting','running')", Date.now());
}
module.exports = { ops, schema, start };
