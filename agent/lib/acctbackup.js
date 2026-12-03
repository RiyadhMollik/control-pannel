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

function pipeProcess(cmd, args, { stdin, stdout, env } = {}) {
  return new Promise((ok, bad) => {
    const c = spawn(cmd, args, { env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', ...env }, stdio: ['pipe', stdout ? 'pipe' : 'ignore', 'pipe'] });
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
function dumpDatabase(db, out) {
  if (!/^[a-z0-9_]{1,64}$/.test(db)) throw Object.assign(new Error('Invalid database'), { status: 400 });
  return pipeProcess('mysqldump', ['--protocol=socket', '-uroot', '--single-transaction', '--routines', '--triggers', '--events',
    '--default-character-set=utf8mb4', '--no-tablespaces', '--', db], { stdout: out });
}

// Imports SQL from `input` (plain or gzip) into one database through a temporary MySQL user that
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

  const user = `cpimp_${crypto.randomBytes(5).toString('hex')}`;
  const pass = crypto.randomBytes(24).toString('base64url');
  const dir = tmpDir('import');
  const cnf = path.join(dir, 'my.cnf');
  fs.writeFileSync(cnf, `[client]\nuser=${user}\npassword=${pass}\nprotocol=socket\n`, { mode: 0o600 });
  await mysql.sql(`CREATE USER ${mysql.lit(user)}@'localhost' IDENTIFIED BY ${mysql.lit(pass)}`);
  try {
    await mysql.sql(`GRANT ALL PRIVILEGES ON ${require('../ops/databases').grantDb(db)}.* TO ${mysql.lit(user)}@'localhost'`);
    await pipeProcess('mysql', [`--defaults-extra-file=${cnf}`, '--default-character-set=utf8mb4', '--database', db], { stdin: feed });
  } finally {
    await mysql.sql(`DROP USER IF EXISTS ${mysql.lit(user)}@'localhost'`, { allowFail: true });
    fs.rmSync(dir, { recursive: true, force: true });
    input.unpipe?.(src); src.destroy();
  }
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

// Creates a full backup of `account` at `outFile` (root-owned). Returns a summary.
async function createBackup(store, account, outFile, log = () => {}) {
  const a = store.get('SELECT * FROM accounts WHERE username = ?', account);
  if (!a) throw Object.assign(new Error('No such account'), { status: 404 });
  const dir = tmpDir(`bk-${account}`);
  const base = path.join(dir, account);
  fs.mkdirSync(path.join(base, 'mysql'), { recursive: true });
  try {
    const dbs = [];
    if (await mysql.available()) {
      for (const [db] of await mysql.sql(`SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE ${mysql.lit(`${account}\\_%`)}`)) {
        await dumpDatabase(db, fs.createWriteStream(path.join(base, 'mysql', `${db}.sql`)));
        dbs.push(db); log(`Dumped database ${db}`);
      }
    }
    const meta = {
      format: 1, created: Date.now(), account: a,
      domains: store.all('SELECT * FROM domains WHERE account = ?', account),
      ftp: store.all('SELECT * FROM ftp_accounts WHERE account = ?', account),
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
      databases: dbs,
    };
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

// Restores an account from a backup made by createBackup. Recreates the account if it is missing.
async function restoreBackup(store, file, log = () => {}, { recreate }) {
  const dir = tmpDir('restore');
  try {
    const list = (await must('tar', ['-tzf', file], { timeout: 3600 * 1000 })).stdout.split('\n').filter(Boolean);
    if (list.some((n) => n.startsWith('/') || n.split('/').includes('..'))) throw Object.assign(new Error('Unsafe paths in backup'), { status: 400 });
    await must('tar', ['-xzf', file, '-C', dir, '--no-same-owner'], { timeout: 6 * 3600 * 1000 });
    const top = fs.readdirSync(dir);
    if (top.length !== 1) throw Object.assign(new Error('Not a valid account backup'), { status: 400 });
    const base = path.join(dir, top[0]);
    const meta = JSON.parse(fs.readFileSync(path.join(base, 'meta.json'), 'utf8'));
    const account = meta.account.username;
    if (account !== top[0] || !/^[a-z][a-z0-9]{0,15}$/.test(account)) throw Object.assign(new Error('Not a valid account backup'), { status: 400 });

    if (!store.get('SELECT 1 FROM accounts WHERE username = ?', account)) {
      await recreate(meta); log(`Recreated account ${account}`);
    }
    // Files, extracted as the account.
    const child = spawnAs(account, 'homeRestore', {});
    child.stdout.resume();
    await Promise.all([pipeline(fs.createReadStream(path.join(base, 'homedir.tar.gz')), child.stdin), child.done]);
    log('Restored home directory');
    // Databases and their users.
    if (await mysql.available()) {
      for (const db of meta.databases || []) {
        if (!db.startsWith(`${account}_`) || !/^[a-z0-9_]{1,64}$/.test(db)) continue;
        await mysql.sql(`CREATE DATABASE IF NOT EXISTS \`${db}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
        await importSql(db, fs.createReadStream(path.join(base, 'mysql', `${db}.sql`)));
        log(`Restored database ${db}`);
      }
      for (const u of meta.mysqlUsers || []) {
        if (u.user !== account && !u.user.startsWith(`${account}_`)) continue;
        if (!/^CREATE USER `[a-z0-9_]+`@`[^`]+` IDENTIFIED WITH '?[a-z0-9_]+'? AS /.test(u.create)) continue;
        await mysql.sql(u.create.replace(/^CREATE USER /, 'CREATE USER IF NOT EXISTS '), { allowFail: true });
        for (const g of u.grants) {
          // Only grants on this account's own databases are re-applied.
          const m = g.match(/^GRANT (.+) ON `([^`]+)`\.\* TO `([a-z0-9_]+)`@`([^`]+)`$/);
          if (!m || m[3] !== u.user) continue;
          const dbPattern = m[2].replace(/\\/g, '');
          if (!dbPattern.startsWith(`${account}_`)) continue;
          await mysql.sql(g, { allowFail: true });
        }
      }
      log('Restored MySQL users');
    }
    return { account, meta };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { createBackup, restoreBackup, dumpDatabase, importSql, pipeProcess, tmpDir, TMP };
