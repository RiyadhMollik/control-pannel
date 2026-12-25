'use strict';
// Manage Database Profiles: keep the databases on another MySQL server. An SSH tunnel puts that server's socket where the
// local one was, so websites, phpMyAdmin and the panel go on using "localhost", and MySQL is never opened to the network.
// The tunnel uses a login without a shell there; MySQL sees that login, so nobody gets in without a database password.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const v = require('../../shared/validate');
const { run, must } = require('../../shared/exec');
const bgtask = require('../lib/bgtask');
const mysql = require('../lib/mysql');
const paths = require('../paths');
const { hostKeys } = require('../lib/remote');

const DIR = path.join(paths.data, 'mysql-profile'); const KEY = path.join(DIR, 'id'); const KNOWN = path.join(DIR, 'known_hosts'); const UNIT = 'cp-mysql-tunnel'; const UNIT_FILE = `/etc/systemd/system/${UNIT}.service`;
const SIDE = '/run/cp-mysql'; const SOCK = '/run/mysqld/mysqld.sock'; const SSH_USER = 'cp-mysql'; const DB_USER = 'cp_remote';
const httpError = (s, m, field) => Object.assign(new Error(m), { status: s, field }); const { lit } = mysql; const OWNER = 'admin:root';
const SYSTEM = new Set(['mysql', 'information_schema', 'performance_schema', 'sys', 'phpmyadmin']);
const systemUser = (u) => u === '' || /^(root|cp_agent|cp_remote|debian-sys-maint|phpmyadmin|mysql\..*|cpses_.*|cpcopy_.*)$/.test(u);

// a server: the arguments that reach it
const LOCAL = (u) => ['--no-defaults', '--protocol=socket', `--socket=${SOCK}`, `-u${u}`]; const FAR = (sock, file = path.join(DIR, 'login.cnf')) => [`--defaults-file=${file}`, '--protocol=socket', `--socket=${sock}`];
async function ask(at, query, { allowFail = false } = {}) {
  const r = await run('mysql', [...at, '--batch', '--skip-column-names'], { input: query, timeout: 120000 }); if (!r.ok) { if (allowFail) return null; throw httpError(502, `MySQL: ${r.stderr.replace(/^mysql: \[Warning\].*\n?/gm, '').trim().slice(0, 300)}`); }
  const un = (f) => f.replace(/\\([\\tn0])/g, (_, c) => ({ '\\': '\\', t: '\t', n: '\n', 0: '\0' })[c]); const o = r.stdout.replace(/\n$/, ''); return o ? o.split('\n').map((l) => l.split('\t').map(un)) : [];
}
async function localLogin() { for (const u of ['root', mysql.AGENT]) if (await ask(LOCAL(u), 'SELECT 1', { allowFail: true })) return LOCAL(u); return null; }
const until = async (fn, n = 60) => { for (let i = 0; i < n; i++) { const x = await fn(); if (x) return x; await new Promise((r) => setTimeout(r, 500)); } return null; };
const listDbs = async (at) => (await ask(at, 'SELECT SCHEMA_NAME FROM information_schema.SCHEMATA')).map((r) => r[0]).filter((d) => !SYSTEM.has(d));
const listUsers = async (at) => (await ask(at, 'SELECT User, Host FROM mysql.user')).filter(([u]) => !systemUser(u));
const id = (d) => `\`${d.replace(/`/g, '``')}\``;
const tables = async (at) => (await ask(at, `SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema NOT IN (${[...SYSTEM].map(lit).join(',')}) ORDER BY 1, 2`)).map((r) => r.join('.')).join('\n');

const sshArgs = (p, forwards) => ['-F', '/dev/null', '-N', '-T', '-p', String(p.port), '-l', SSH_USER, '-i', KEY, '-o', `UserKnownHostsFile=${KNOWN}`, '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no', '-o', 'IdentitiesOnly=yes', '-o', 'PreferredAuthentications=publickey', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'StreamLocalBindUnlink=yes', '-o', `StreamLocalBindMask=${forwards.mask}`, ...forwards.list.flatMap((f) => ['-L', f]), p.host];
// A tunnel of our own for the time of `fn`.
async function aside(p, fn) {
  fs.mkdirSync(SIDE, { recursive: true, mode: 0o711 }); const sock = path.join(SIDE, `${crypto.randomBytes(4).toString('hex')}.sock`); let err = ''; let gone = false;
  const c = spawn('ssh', sshArgs(p, { mask: '0111', list: [`${sock}:${SOCK}`] }), { stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: '/usr/bin:/bin', HOME: DIR } }); c.stderr.on('data', (d) => { if (err.length < 4000) err += d; }); c.on('close', () => { gone = true; }); c.on('error', () => { gone = true; });
  try { await until(async () => gone || fs.existsSync(sock)); if (gone || !fs.existsSync(sock)) throw httpError(502, `The other server refused the connection: ${err.trim().split('\n').pop() || 'no answer'}. Run the prepared commands there first.`); return await fn(sock); } finally { c.kill('SIGTERM'); fs.rmSync(sock, { force: true }); }
}
async function check(p) {
  return aside(p, async (sock) => {
    const at = FAR(sock); let r; try { r = await ask(at, 'SELECT CURRENT_USER(), VERSION(), @@log_bin_trust_function_creators, @@super_read_only + @@read_only'); } catch (e) { throw httpError(502, `${e.message}. Run the prepared commands there first.`); }
    const [who, version, trust, ro] = r[0]; if (who !== `${DB_USER}@localhost`) throw httpError(409, `The database server there sees this login as ${who}`); if (ro !== '0') throw httpError(409, 'The database server there is read-only');
    for (const u of ['root', SSH_USER, mysql.AGENT]) if (await ask(['--no-defaults', '--protocol=socket', `--socket=${sock}`, `-u${u}`], 'SELECT 1', { allowFail: true })) throw httpError(409, `The database server there lets "${u}" in without a password, so it cannot be used`);
    if (!/GRANT OPTION/.test((await ask(at, 'SHOW GRANTS')).join('\n'))) throw httpError(409, `${DB_USER} may not manage logins there`); return { version, trust: trust === '1' };
  });
}
const major = (x) => { const m = x.match(/^(\d+)\.(\d+)/); return Number(m[1]) * 100 + Number(m[2]); };

async function copy(from, to, log, { replace }) {
  const dbs = await listDbs(from); const users = await listUsers(from); const made = { dbs: [], users: [] };
  if (!replace) { const there = new Set(await listDbs(to)); const x = dbs.filter((d) => there.has(d)); if (x.length) throw httpError(409, `The other server already has: ${x.slice(0, 5).join(', ')}`); const tu = new Set((await listUsers(to)).map((u) => u.join('@'))); const y = users.filter((u) => tu.has(u.join('@'))); if (y.length) throw httpError(409, `The other server already has the login ${y[0].join('@')}`); }
  // The mysql client obeys commands it finds in its input, so the one that reads customer data runs as nobody, with a
  // login that exists only for this copy (all privileges: views and triggers keep their definers).
  const tmp = `cpcopy_${crypto.randomBytes(5).toString('hex')}`; const pass = `${crypto.randomBytes(24).toString('base64url')}aA1-`; const sock = to.find((x) => x.startsWith('--socket='));
  try {
    await ask(to, `CREATE USER ${lit(tmp)}@'localhost' IDENTIFIED BY ${lit(pass)}; GRANT ALL PRIVILEGES ON *.* TO ${lit(tmp)}@'localhost'`);
    log(`Copying ${users.length} logins`);
    for (const [u, h] of users) {
      const who = `${lit(u)}@${lit(h)}`; if (replace) await ask(to, `DROP USER IF EXISTS ${who}`); const [[create]] = await ask(from, `SET SESSION print_identified_with_as_hex = ON; SHOW CREATE USER ${who}`); await ask(to, create); made.users.push(who);
      for (const [g] of await ask(from, `SHOW GRANTS FOR ${who}`)) await ask(to, g);
    }
    for (const d of dbs) {
      log(`Copying ${d}`); const [[cs, co]] = await ask(from, `SELECT DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${lit(d)}`);
      if (replace) await ask(to, `DROP DATABASE IF EXISTS ${id(d)}`); await ask(to, `CREATE DATABASE ${id(d)} CHARACTER SET ${cs} COLLATE ${co}`); made.dbs.push(d);
      const a = spawn('mysqldump', [...from, '--single-transaction', '--routines', '--triggers', '--events', '--hex-blob', '--no-tablespaces', '--set-gtid-purged=OFF', '--column-statistics=0', '--default-character-set=utf8mb4', '--', d], { stdio: ['ignore', 'pipe', 'pipe'] }); const b = spawn('mysql', ['--no-defaults', '--loose-skip-system-command', '--protocol=socket', sock, '-u', tmp, '--default-character-set=utf8mb4', '--database', d], { uid: 65534, gid: 65534, cwd: '/', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', MYSQL_PWD: pass }, stdio: ['pipe', 'ignore', 'pipe'] });
      a.stdout.pipe(b.stdin); b.stdin.on('error', () => {}); const end = (c, n) => new Promise((ok, no) => { let e = ''; c.stderr.on('data', (x) => { if (e.length < 4000) e += x; }); c.on('error', no); c.on('close', (code) => (code === 0 ? ok() : no(httpError(502, `${n} ${d}: ${e.trim().split('\n').pop()}`)))); });
      try { await Promise.all([end(a, 'Reading'), end(b, 'Writing')]); } catch (e) { a.kill(); b.kill(); throw e; }
    }
    if ((await tables(from)) !== (await tables(to)) && !replace) { const f = new Set((await tables(to)).split('\n')); const lost = (await tables(from)).split('\n').filter((t) => t && !f.has(t)); if (lost.length) throw httpError(502, `Missing after copying: ${lost.slice(0, 5).join(', ')}`); }
  } catch (e) { if (!replace) { for (const d of made.dbs) await ask(to, `DROP DATABASE IF EXISTS ${id(d)}`, { allowFail: true }); for (const u of made.users) await ask(to, `DROP USER IF EXISTS ${u}`, { allowFail: true }); } throw e; } finally { await ask(to, `DROP USER IF EXISTS ${lit(tmp)}@'localhost'`, { allowFail: true }); }
  return { dbs, users: users.length };
}
const unit = (p) => `# Managed by the control panel.\n[Unit]\nDescription=Tunnel to the database server ${p.host}\nAfter=network-online.target\nWants=network-online.target\nConflicts=mysql.service\nStartLimitIntervalSec=0\n\n[Service]\nExecStart=/usr/bin/ssh ${sshArgs(p, { mask: '0111', list: [`${SOCK}:${SOCK}`, `127.0.0.1:3306:${SOCK}`] }).join(' ')}\nRuntimeDirectory=mysqld\nRuntimeDirectoryMode=0755\nRestart=always\nRestartSec=2\nNoNewPrivileges=yes\nProtectSystem=strict\nProtectHome=yes\nPrivateTmp=yes\n\n[Install]\nWantedBy=multi-user.target\n`;
async function toRemote(store, p, log) {
  const here = await localLogin(); if (!here) throw httpError(503, 'The local database server does not answer'); const mine = (await ask(here, 'SELECT VERSION()'))[0][0]; const far = await check(p); if (major(far.version) < major(mine)) throw httpError(409, `The other server has MySQL ${far.version}, which is older than ${mine} here`);
  if (!far.trust) log('Note: customers cannot create triggers there until log_bin_trust_function_creators is switched on.');
  log('Websites can only read their databases while they are copied'); await ask(here, 'SET GLOBAL super_read_only = ON'); let done = null;
  try {
    await aside(p, async (sock) => { done = await copy(here, FAR(sock), log, { replace: false }); });
    log('Switching over'); await must('systemctl', ['disable', '--now', 'mysql'], { timeout: 180000 }); fs.writeFileSync(UNIT_FILE, unit(p)); fs.copyFileSync(path.join(DIR, 'login.cnf'), mysql.REMOTE); fs.chmodSync(mysql.REMOTE, 0o600);
    await must('systemctl', ['daemon-reload']); await must('systemctl', ['enable', UNIT]); await must('systemctl', ['restart', UNIT]); if (!await until(() => mysql.available())) throw httpError(502, 'The tunnel does not work'); store.setSetting('mysql_profile', { ...p, since: Date.now(), databases: done.dbs });
  } catch (e) {
    log('Going back to the local server'); fs.rmSync(mysql.REMOTE, { force: true }); await run('systemctl', ['disable', '--now', UNIT]); fs.rmSync(UNIT_FILE, { force: true }); await run('systemctl', ['daemon-reload']); await run('systemctl', ['enable', '--now', 'mysql'], { timeout: 180000 }); const l = await until(localLogin); if (l) await ask(l, 'SET GLOBAL super_read_only = OFF; SET GLOBAL read_only = OFF', { allowFail: true });
    if (done) await aside(p, async (sock) => { for (const d of done.dbs) await ask(FAR(sock), `DROP DATABASE IF EXISTS ${id(d)}`, { allowFail: true }); for (const [u, h] of l ? await listUsers(l) : []) await ask(FAR(sock), `DROP USER IF EXISTS ${lit(u)}@${lit(h)}`, { allowFail: true }); }).catch(() => {}); throw e;
  }
  log(`Finished: ${done.dbs.length} databases are on ${p.host}. The copies here are kept, but no longer used.`); return true;
}
async function toLocal(store, p, log) {
  await check(p); log('Websites cannot use their databases while they are copied back');
  await must('systemctl', ['disable', '--now', UNIT], { timeout: 60000 }); fs.renameSync(mysql.REMOTE, `${mysql.REMOTE}.off`);
  try {
    await must('systemctl', ['enable', '--now', 'mysql'], { timeout: 180000 }); const here = await until(localLogin); if (!here) throw httpError(503, 'The local database server does not start');
    await aside(p, async (sock) => { const r = await copy(FAR(sock), here, log, { replace: true }); const left = (p.databases || []).filter((d) => !r.dbs.includes(d)); if (left.length) log(`These were deleted meanwhile, but old copies are still here: ${left.join(', ')}`); });
  } catch (e) { log('Going back to the other server'); fs.renameSync(`${mysql.REMOTE}.off`, mysql.REMOTE); await run('systemctl', ['disable', '--now', 'mysql'], { timeout: 180000 }); await run('systemctl', ['enable', '--now', UNIT]); throw e; }
  fs.rmSync(`${mysql.REMOTE}.off`, { force: true }); fs.rmSync(UNIT_FILE, { force: true }); await run('systemctl', ['daemon-reload']); store.setSetting('mysql_profile', null); log(`Finished. The databases on ${p.host} are kept; delete them there when you no longer need them.`); return true;
}

const hostS = v.str({ re: /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/, lower: true }); const portS = v.optional(v.int({ min: 1, max: 65535 }), 22);
const ops = {
  'sqlprofile.get': { role: 'root', read: true, schema: v.obj({}), async handler(_, { store }) { const r = await mysql.sql('SELECT VERSION()', { allowFail: true }); const p = store.setting('mysql_profile', null); return { active: mysql.isRemote() ? p && { host: p.host, port: p.port, since: p.since } : null, answers: !!r, version: r ? r[0][0] : null, prepared: fs.existsSync(KEY) }; } },
  'sqlprofile.prepare': { // the commands to run on the other server
    role: 'root', schema: v.obj({}), audit: false,
    async handler() {
      if (mysql.isRemote()) throw httpError(409, 'A profile is in use'); fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
      if (!fs.existsSync(KEY)) await must('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'dpanel-database', '-f', KEY]);
      const f = path.join(DIR, 'login.cnf'); let pw = (() => { try { return (fs.readFileSync(f, 'utf8').match(/^password=(\S+)$/m) || [])[1]; } catch { return null; } })(); if (!pw) { pw = `${crypto.randomBytes(24).toString('base64url')}aA1-`; fs.writeFileSync(f, `[client]\nuser=${DB_USER}\npassword=${pw}\n`, { mode: 0o600 }); }
      const pub = fs.readFileSync(`${KEY}.pub`, 'utf8').trim();
      return { commands: `id ${SSH_USER} >/dev/null 2>&1 || useradd -r -m -d /var/lib/${SSH_USER} -s /usr/sbin/nologin ${SSH_USER}\ninstall -d -m 700 -o ${SSH_USER} -g ${SSH_USER} /var/lib/${SSH_USER}/.ssh\necho 'restrict,port-forwarding ${pub}' > /var/lib/${SSH_USER}/.ssh/authorized_keys\nchown ${SSH_USER}: /var/lib/${SSH_USER}/.ssh/authorized_keys; chmod 600 /var/lib/${SSH_USER}/.ssh/authorized_keys\nmysql <<'SQL'\nCREATE USER IF NOT EXISTS '${DB_USER}'@'localhost' IDENTIFIED BY '${pw}';\nALTER USER '${DB_USER}'@'localhost' IDENTIFIED BY '${pw}';\nGRANT ALL PRIVILEGES ON *.* TO '${DB_USER}'@'localhost' WITH GRANT OPTION;\nSET PERSIST log_bin_trust_function_creators = 1;\nSQL\n` };
    },
  },
  'sqlprofile.probe': { role: 'root', read: true, schema: v.obj({ host: hostS, port: portS }), async handler({ host, port }) { return { keys: (await hostKeys(host, port)).map(({ type, fingerprint }) => ({ type, fingerprint })) }; } },
  'sqlprofile.activate': {
    role: 'root', target: (a) => a.host, schema: v.obj({ host: hostS, port: portS, fingerprints: v.arr(v.str({ re: /^SHA256:[A-Za-z0-9+/]{43}$/ }), { min: 1, max: 5 }) }),
    async handler({ host, port, fingerprints }, { store }) {
      if (mysql.isRemote()) throw httpError(409, 'A profile is already in use. Go back to the local server first.'); if (!fs.existsSync(path.join(DIR, 'login.cnf'))) throw httpError(409, 'Prepare the other server first'); if (store.get('SELECT 1 FROM backup_runs WHERE finished IS NULL AND started > ?', Date.now() - 12 * 3600000)) throw httpError(409, 'A backup is running. Try again when it has finished.');
      const keys = (await hostKeys(host, port)).filter((k) => fingerprints.includes(k.fingerprint)); if (!keys.length) throw httpError(409, 'The server\'s host key is not the one you confirmed', 'host'); fs.writeFileSync(KNOWN, `${keys.map((k) => k.line).join('\n')}\n`, { mode: 0o600 });
      const p = { host, port }; await check(p); return bgtask.start(OWNER, `Move databases to ${host}`, (log) => toRemote(store, p, log));
    },
  },
  'sqlprofile.deactivate': { role: 'root', schema: v.obj({}), async handler(_, { store }) { const p = store.setting('mysql_profile', null); if (!mysql.isRemote() || !p) throw httpError(409, 'No profile is in use'); await check(p); return bgtask.start(OWNER, 'Move databases back to this server', (log) => toLocal(store, p, log)); } },
};
// These change the local server's own files or logins, which are not in use meanwhile.
const guard = (def, actor, args, { op }) => { if (/^(sqlupgrade\.run|sqladmin\.(setRootPassword|setConfig|setSettings))$/.test(op) && mysql.isRemote()) throw httpError(409, 'The databases are on another server (Manage Database Profiles). Change this there.'); };
module.exports = { ops, guard };
