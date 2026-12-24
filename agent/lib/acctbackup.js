'use strict';
// Full account backups and restores.
// Archive layout (tar.gz):  <user>/meta.json  <user>/homedir.tar.gz  <user>/mysql/<db>.sql
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const { run, must } = require('../../shared/exec');
const mysql = require('./mysql');
const linux = require('./linux');
const { spawnAs } = require('./runas');
const paths = require('../paths');

const TMP = path.join(paths.data, 'tmp');
function tmpDir(tag) { const d = path.join(TMP, `${tag}-${crypto.randomBytes(6).toString('hex')}`); fs.mkdirSync(d, { recursive: true, mode: 0o700 }); return d; }

function pipeProcess(cmd, args, { stdin, stdout, env, uid, gid } = {}) {
  return new Promise((ok, bad) => {
    const c = spawn(cmd, args, { uid, gid, cwd: '/', env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', ...env }, stdio: ['pipe', stdout ? 'pipe' : 'ignore', 'pipe'] });
    let err = ''; c.stderr.on('data', (d) => { if (err.length < 20000) err += d; });
    if (stdout) c.stdout.pipe(stdout);
    let inErr = null;
    if (stdin) {
      // A bad input stream (for example corrupt gzip) fails the operation instead of the process.
      stdin.on('error', (e) => { inErr = Object.assign(new Error(`Could not read the input: ${e.message}`), { status: 400 }); c.kill('SIGTERM'); });
      stdin.pipe(c.stdin); c.stdin.on('error', () => {});
    } else c.stdin.end();
    if (stdout) stdout.on('error', () => c.kill('SIGTERM'));
    c.on('error', bad);
    const flushed = stdout && typeof stdout.once === 'function' && stdout.writable !== undefined
      ? new Promise((r) => { stdout.once('finish', r); stdout.once('error', r); }) : Promise.resolve();
    c.on('close', (code) => (inErr ? bad(inErr) : code === 0 ? flushed.then(ok) : bad(Object.assign(new Error(`${cmd}: ${err.trim().split('\n').slice(-2).join(' ') || `exit ${code}`}`), { status: 500 }))));
  });
}

// Streams a database dump (plain SQL) into `out`.
async function dumpDatabase(db, out) {
  if (!/^[a-z0-9_]{1,64}$/.test(db)) throw Object.assign(new Error('Invalid database'), { status: 400 });
  return pipeProcess('mysqldump', ['--protocol=socket', `-u${await mysql.adminUser()}`, '--single-transaction', '--routines', '--triggers', '--events',
    '--default-character-set=utf8mb4', '--no-tablespaces', '--', db], { stdout: out });
}

// Views, triggers, routines and events run with the rights of the login that created them. A dump names the
// old server's login, which may not exist here or may be someone else's, so imported ones belong to a login
// made for that one database. It is locked except during an import, and dropped when nothing needs it.
const definerOf = (db) => `cp_def_${db.split('_')[0].slice(0, 16)}_${crypto.createHash('sha256').update(db).digest('hex').slice(0, 8)}`;
const importing = new Map(); // db -> the import that is running
// Takes DEFINER=... out of CREATE statements. Only the start of a line is looked at, so rows stay as they are.
function withoutDefiners() {
  const { Transform } = require('stream'); const HEAD = 1024;
  const fix = (l) => (/^\s*(\/\*!\d{5,6}\s|CREATE\s)/i.test(l) ? l.replace(/\bDEFINER\s*=\s*(`[^`]*`|'[^']*'|\w+)(\s*@\s*(`[^`]*`|'[^']*'|[\w.%-]+))?/i, '') : l);
  let head = ''; let inHead = true;
  return new Transform({
    transform(chunk, _e, cb) {
      const s = chunk.toString('latin1'); const out = []; let i = 0; // latin1 keeps every byte
      while (i < s.length) {
        const nl = s.indexOf('\n', i); const end = nl < 0 ? s.length : nl + 1;
        if (!inHead) { out.push(s.slice(i, end)); if (nl >= 0) inHead = true; i = end; continue; }
        const stop = Math.min(end, i + HEAD - head.length); head += s.slice(i, stop); i = stop;
        if (stop === end && nl >= 0) { out.push(fix(head)); head = ''; } else if (head.length >= HEAD) { out.push(fix(head)); head = ''; inHead = false; }
      }
      cb(null, Buffer.from(out.join(''), 'latin1'));
    },
    flush(cb) { cb(null, Buffer.from(fix(head), 'latin1')); },
  });
}

// Imports SQL from `input` (plain or gzip) into one database through a MySQL user that
// can only access that database — a dump cannot touch anything else, whatever it contains.
async function importSql(db, input) {
  if (!/^[a-z0-9_]{1,64}$/.test(db)) throw Object.assign(new Error('Invalid database'), { status: 400 });
  const { PassThrough } = require('stream');
  // Detect gzip from the first two bytes, then replay them.
  const src = new PassThrough();
  const first = await new Promise((ok, bad) => {
    let head = Buffer.alloc(0);
    const onData = (d) => {
      head = Buffer.concat([head, d]);
      if (head.length < 2) return;
      input.off('data', onData); input.off('end', onEnd); input.pause(); ok(head);
    };
    const onEnd = () => { input.off('data', onData); ok(head); };
    input.on('data', onData); input.once('end', onEnd); input.once('error', bad);
  });
  if (!first.length) throw Object.assign(new Error('The uploaded file is empty'), { status: 400 });
  src.write(first);
  input.pipe(src); input.resume();
  let feed = src;
  if (first[0] === 0x1f && first[1] === 0x8b) { feed = zlib.createGunzip(); src.pipe(feed); }

  const user = definerOf(db);
  const pass = crypto.randomBytes(24).toString('base64url');
  // The mysql client itself obeys commands found in a dump ("\\! command", "source file", "tee file"), so it
  // must never run as root: it runs as the account that owns the database.
  const owner = linux.ids(db.split('_')[0]);
  const as = owner && owner.uid >= 1000 ? { uid: owner.uid, gid: owner.gid } : { uid: 65534, gid: 65534 };
  const sqlIn = withoutDefiners(); feed.on('error', (e) => sqlIn.destroy(e)); feed.pipe(sqlIn);
  const who = `${mysql.lit(user)}@'localhost'`; const before = importing.get(db) || Promise.resolve();
  const job = before.catch(() => {}).then(async () => {
    await mysql.sql(`CREATE USER IF NOT EXISTS ${who}`);
    try {
      await mysql.sql(`ALTER USER ${who} IDENTIFIED BY ${mysql.lit(pass)} ACCOUNT UNLOCK`);
      await mysql.sql(`GRANT ALL PRIVILEGES ON ${require('../ops/databases').grantDb(db)}.* TO ${who}`);
      await pipeProcess('mysql', ['--no-defaults', '--loose-skip-system-command', '--protocol=socket', '-u', user, '--default-character-set=utf8mb4', '--database', db], { stdin: sqlIn, env: { MYSQL_PWD: pass }, ...as });
    } finally {
      const used = await mysql.sql(`SELECT 1 FROM information_schema.TRIGGERS WHERE DEFINER = ${mysql.lit(`${user}@localhost`)} UNION SELECT 1 FROM information_schema.VIEWS WHERE DEFINER = ${mysql.lit(`${user}@localhost`)}
        UNION SELECT 1 FROM information_schema.ROUTINES WHERE DEFINER = ${mysql.lit(`${user}@localhost`)} UNION SELECT 1 FROM information_schema.EVENTS WHERE DEFINER = ${mysql.lit(`${user}@localhost`)}`, { allowFail: true });
      await mysql.sql(used && !used.length ? `DROP USER IF EXISTS ${who}` : `ALTER USER ${who} ACCOUNT LOCK`, { allowFail: true });
      input.unpipe?.(src); src.destroy();
    }
  });
  importing.set(db, job);
  try { await job; } finally { if (importing.get(db) === job) importing.delete(db); }
}

async function mysqlUsers(account) {
  const out = [];
  const rows = await mysql.sql(`SELECT User, Host FROM mysql.user WHERE User = ${mysql.lit(account)} OR User LIKE ${mysql.lit(`${account}\\_%`)}`, { allowFail: true }) || [];
  for (const [u, h] of rows) {
    const create = (await mysql.sql(`SET SESSION print_identified_with_as_hex = ON; SHOW CREATE USER ${mysql.lit(u)}@${mysql.lit(h)}`))[0][0];
    const grants = (await mysql.sql(`SHOW GRANTS FOR ${mysql.lit(u)}@${mysql.lit(h)}`)).map(([g]) => g).filter((g) => !/^GRANT USAGE ON \*\.\*/.test(g));
    out.push({ user: u, host: h, create, grants });
  }
  return out;
}

// Everything the panel knows about an account, except its files and databases.
async function describe(store, account) {
  const a = store.get('SELECT * FROM accounts WHERE username = ?', account);
  return {
    format: 1, created: Date.now(), account: a, systemPassword: linux.passwordHash(account),
    domains: store.all('SELECT * FROM domains WHERE account = ?', account),
    wildcards: store.all('SELECT parent, docroot FROM wildcards WHERE account = ?', account),
    ftp: store.all('SELECT * FROM ftp_accounts WHERE account = ?', account),
    dnssec: require('../ops/dnssec').exportKeys(store, account),
    calendars: await require('../ops/calendar').exportAll(store, account).catch(() => []),
    webdisk: store.all('SELECT login, dir, readonly, enabled, hash, created FROM webdisk_accounts WHERE account = ?', account),
    git: store.all('SELECT * FROM git_repos WHERE account = ?', account),
    remoteMysql: store.all('SELECT * FROM remote_mysql WHERE account = ?', account),
    dnsZones: store.all('SELECT zone FROM dns_zones WHERE account = ?', account).map(({ zone }) => ({ zone, records: store.all('SELECT name, ttl, type, value FROM dns_records WHERE zone = ?', zone) })),
    redirects: store.all('SELECT domain, path, code, target, www, wildcard FROM redirects WHERE account = ?', account),
    email: {
      accounts: store.all('SELECT address, domain, local, password_hash, quota_mb, suspend_login, suspend_incoming, suspend_outgoing, created FROM email_accounts WHERE account = ?', account),
      forwarders: store.all('SELECT domain, source, kind, dest, created FROM email_forwarders WHERE account = ?', account),
      autoresponders: store.all('SELECT address, from_name, subject, body, html, interval_hours, start, stop, created FROM autoresponders WHERE account = ?', account),
      filters: store.all('SELECT scope, name, match, rules, actions, enabled, position, created FROM mail_filters WHERE account = ?', account),
      domains: store.all('SELECT m.domain, m.routing, m.default_action, m.default_target FROM mail_domains m JOIN domains d ON d.domain = m.domain WHERE d.account = ?', account),
      dkim: store.all('SELECT domain FROM domains WHERE account = ?', account)
        .map(({ domain }) => ({ domain, key: require('./mail').readDkimKey(domain) })).filter((x) => x.key),
    },
    lists: store.all('SELECT * FROM mail_lists WHERE account = ?', account).map(({ id, account: _a, secret: _s, ...l }) => ({ ...l, members: store.all('SELECT address, name FROM mail_list_members WHERE list = ?', id) })),
    webSettings: store.all('SELECT key, value FROM web_settings WHERE account = ?', account),
    sslLibrary: {
      keys: store.all('SELECT label, type, pem, created FROM ssl_keys WHERE account = ?', account),
      certs: store.all('SELECT pem, names, issuer, not_after, self_signed, created FROM ssl_certs WHERE account = ?', account),
    },
    sslInstalled: store.all('SELECT domain, source FROM ssl_installed WHERE account = ?', account).map((r) => {
      const dir = require('./certs').domainDir(r.domain);
      try { return { ...r, cert: fs.readFileSync(path.join(dir, 'cert.pem'), 'utf8'), key: fs.readFileSync(path.join(dir, 'key.pem'), 'utf8') }; } catch { return null; }
    }).filter(Boolean),
    mysqlUsers: await mysql.available() ? await mysqlUsers(account) : [],
  };
}

// Creates a full backup of `account` at `outFile` (root-owned). Returns a summary.
async function createBackup(store, account, outFile, log = () => {}, { databases = true } = {}) {
  const a = store.get('SELECT * FROM accounts WHERE username = ?', account);
  if (!a) throw Object.assign(new Error('No such account'), { status: 404 });
  const dir = tmpDir(`bk-${account}`);
  const base = path.join(dir, account);
  fs.mkdirSync(path.join(base, 'mysql'), { recursive: true });
  try {
    const dbs = [];
    if (databases && await mysql.available()) {
      for (const [db] of await mysql.sql(`SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE ${mysql.lit(`${account}\\_%`)}`)) {
        await dumpDatabase(db, fs.createWriteStream(path.join(base, 'mysql', `${db}.sql`)));
        dbs.push(db); log(`Dumped database ${db}`);
      }
    }
    const meta = { ...await describe(store, account), databases: dbs };
    fs.writeFileSync(path.join(base, 'meta.json'), JSON.stringify(meta, null, 1), { mode: 0o600 });
    // Home directory: archived by the account itself, so nothing outside its permissions is read.
    const child = spawnAs(account, 'homeArchive', {});
    child.stdin.end();
    await Promise.all([pipeline(child.stdout, fs.createWriteStream(path.join(base, 'homedir.tar.gz'))), child.done]);
    log('Archived home directory');
    await must('tar', ['-czf', outFile, '-C', dir, account], { timeout: 6 * 3600 * 1000 });
    fs.chmodSync(outFile, 0o600);
    return { file: outFile, size: fs.statSync(outFile).size, databases: dbs.length };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { withoutDefiners, createBackup, describe, dumpDatabase, importSql, pipeProcess, tmpDir, TMP };
