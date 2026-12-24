'use strict';
// SQL Services of the admin panel: root and user passwords, renaming and removing databases and users, the
// database map, access hosts, server settings and repairs.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const v = require('../../shared/validate');
const { run, must } = require('../../shared/exec');
const mysql = require('../lib/mysql');
const { applyFiles, serialize } = require('../lib/safeconf');
const { notify } = require('../lib/notify');
const paths = require('../paths');

const { lit } = mysql;
const db4 = () => require('./databases');
const SYSTEM_DBS = new Set(['mysql', 'information_schema', 'performance_schema', 'sys', 'phpmyadmin']);
const isSystemUser = (u) => u === '' || /^(root|debian-sys-maint|mysql\..+|cp_agent|cpses_.*|cp_.*)$/.test(u);
const dbS = v.str({ re: /^[A-Za-z0-9_]{1,64}$/ });
const newDbS = v.str({ re: /^[a-z0-9_]{1,64}$/, lower: true });
const userS = v.str({ re: /^[A-Za-z0-9_.-]{1,32}$/ });
const newUserS = v.str({ re: /^[a-z0-9_]{1,32}$/, lower: true });
const bad = (msg, field, status = 400) => Object.assign(new Error(msg), { status, field });
const q = (n) => { if (!/^[A-Za-z0-9_]{1,64}$/.test(n)) throw bad('Invalid name'); return `\`${n}\``; };
const count = async (sql) => Number((await mysql.sql(sql))[0][0]);

async function need() { if (!(await mysql.available())) throw bad('MySQL is not running on this server', undefined, 503); }
const accounts = (store) => store.all('SELECT username FROM accounts').map((r) => r.username);
const ownerOf = (list, name) => list.find((a) => name === a || name.startsWith(`${a}_`)) || null;
const dbExists = async (n) => (await mysql.sql(`SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${lit(n)}`)).length > 0;
const hostsOf = async (u) => (await mysql.sql(`SELECT Host FROM mysql.user WHERE User = ${lit(u)}`)).map(([h]) => h);
async function realDb(name) { if (SYSTEM_DBS.has(name)) throw bad('That database belongs to the system'); if (!(await dbExists(name))) throw bad(`No database named ${name}`, 'name', 404); }
async function realUser(name) {
  if (isSystemUser(name)) throw bad('That login belongs to the system');
  const h = await hostsOf(name); if (!h.length) throw bad(`No database user named ${name}`, 'name', 404);
  return h;
}

// ---------------------------------------------------------------- renaming
// MySQL has no RENAME DATABASE. The copy goes through mysqldump, so views, triggers, routines and events come along;
// the old database stays read-only until the copy has been checked, and is only dropped after that.
async function copyDb(from, to) {
  const user = await mysql.adminUser();
  const env = { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', LC_ALL: 'C' };
  // The mysql client obeys commands it finds in its input, so the one that reads customer data never runs as
  // root: it runs as nobody, with a login that exists only for this copy. It needs all privileges because views
  // and triggers keep their definers.
  const tmp = `cpcopy_${require('crypto').randomBytes(5).toString('hex')}`; const pass = require('crypto').randomBytes(24).toString('base64url');
  await mysql.sql(`CREATE USER ${lit(tmp)}@'localhost' IDENTIFIED BY ${lit(pass)}`);
  await mysql.sql(`GRANT ALL PRIVILEGES ON *.* TO ${lit(tmp)}@'localhost'`);
  const dump = spawn('mysqldump', ['--protocol=socket', `-u${user}`, '--single-transaction', '--routines', '--triggers', '--events', '--no-tablespaces', '--set-gtid-purged=OFF', '--default-character-set=utf8mb4', '--', from], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const load = spawn('mysql', ['--no-defaults', '--loose-skip-system-command', '--protocol=socket', '-u', tmp, '--default-character-set=utf8mb4', '--database', to], { uid: 65534, gid: 65534, cwd: '/', env: { ...env, MYSQL_PWD: pass }, stdio: ['pipe', 'ignore', 'pipe'] });
  load.stdin.on('error', () => {});
  dump.stdout.pipe(load.stdin);
  const done = (c, name) => new Promise((ok, no) => { let e = ''; c.stderr.on('data', (d) => { if (e.length < 4000) e += d; }); c.on('error', no); c.on('close', (code) => (code === 0 ? ok() : no(new Error(`${name}: ${e.trim().split('\n').pop() || `exit ${code}`}`)))); });
  try { await Promise.all([done(dump, 'mysqldump'), done(load, 'mysql')]); } catch (e) { dump.kill(); load.kill(); throw e; } finally { await mysql.sql(`DROP USER IF EXISTS ${lit(tmp)}@'localhost'`, { allowFail: true }); }
}
async function shape(db) {
  const s = lit(db);
  const rows = await mysql.sql(`SELECT CONCAT('t:', TABLE_TYPE, ':', TABLE_NAME) x FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${s}
    UNION ALL SELECT CONCAT('r:', ROUTINE_TYPE, ':', ROUTINE_NAME) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ${s}
    UNION ALL SELECT CONCAT('g:', TRIGGER_NAME) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ${s}
    UNION ALL SELECT CONCAT('e:', EVENT_NAME) FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ${s}`);
  return rows.map(([x]) => x).sort().join('\n');
}
async function grantsOn(db) {
  const esc = lit(db.replace(/_/g, '\\_')); const s = lit(db); const out = [];
  const who = await mysql.sql(`SELECT User, Host FROM mysql.db WHERE Db IN (${s}, ${esc}) UNION SELECT User, Host FROM mysql.tables_priv WHERE Db = ${s}
    UNION SELECT User, Host FROM mysql.columns_priv WHERE Db = ${s} UNION SELECT User, Host FROM mysql.procs_priv WHERE Db = ${s}`);
  const forms = [`\`${db}\`.`, `\`${db.replace(/_/g, '\\_')}\`.`];
  for (const [u, h] of who) {
    for (const [g] of await mysql.sql(`SHOW GRANTS FOR ${lit(u)}@${lit(h)}`)) {
      const m = g.match(/^GRANT (.+) ON ((?:TABLE |PROCEDURE |FUNCTION )?)(`[^`]+`\.)(.+) TO (`[^`]*`@`[^`]*`)( WITH GRANT OPTION)?$/);
      if (m && forms.includes(m[3])) out.push({ user: u, privs: m[1], kind: m[2], pattern: m[3] === forms[1] && m[4] === '*', rest: m[4], to: m[5], option: m[6] || '', old: m[3] });
    }
  }
  return out;
}
async function renameDb(store, from, to, { dropForeign = false } = {}) {
  return serialize(async () => {
    await realDb(from);
    if (from === to) throw bad('That is already its name', 'newName');
    if (SYSTEM_DBS.has(to) || await dbExists(to)) throw bad(`${to} already exists`, 'newName', 409);
    const size = await count(`SELECT COALESCE(SUM(data_length + index_length), 0) FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${lit(from)}`);
    const disk = fs.statfsSync('/var/lib/mysql');
    if (disk.bavail * disk.bsize < size * 1.5 + 200 * 1048576) throw bad('There is not enough free disk space to copy the database');
    const [[charset, collation]] = await mysql.sql(`SELECT DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${lit(from)}`);
    const grants = await grantsOn(from); const list = accounts(store); const target = ownerOf(list, to);
    let created = false;
    try {
      await mysql.sql(`ALTER DATABASE ${q(from)} READ ONLY = 1`);
      await mysql.sql(`CREATE DATABASE ${q(to)} CHARACTER SET ${charset} COLLATE ${collation}`); created = true;
      await copyDb(from, to);
      if (await shape(from) !== await shape(to)) throw new Error('the copy is not complete');
      for (const g of grants) {
        const o = ownerOf(list, g.user);
        if (dropForeign && o && o !== target) continue; // another account's user must not keep access
        const name = g.pattern ? `\`${to.replace(/_/g, '\\_')}\`.` : `\`${to}\`.`;
        await mysql.sql(`GRANT ${g.privs} ON ${g.kind}${name}${g.rest} TO ${g.to}${g.option}`);
      }
    } catch (e) {
      if (created) await mysql.sql(`DROP DATABASE ${q(to)}`, { allowFail: true });
      await mysql.sql(`ALTER DATABASE ${q(from)} READ ONLY = 0`, { allowFail: true });
      throw bad(`Nothing was changed: ${e.message}`);
    }
    await mysql.sql(`ALTER DATABASE ${q(from)} READ ONLY = 0`);
    await mysql.sql(`DROP DATABASE ${q(from)}`);
    for (const g of grants) await mysql.sql(`REVOKE ${g.privs} ON ${g.kind}${g.old}${g.rest} FROM ${g.to}`, { allowFail: true });
    return { name: to, grants: grants.length };
  });
}
async function renameUser(from, to) {
  const hosts = await realUser(from);
  if (isSystemUser(to)) throw bad('That name is reserved', 'newName');
  if ((await hostsOf(to)).length) throw bad(`${to} already exists`, 'newName', 409);
  await mysql.sql(`RENAME USER ${hosts.map((h) => `${lit(from)}@${lit(h)} TO ${lit(to)}@${lit(h)}`).join(', ')}`); // all hosts or none
  return { name: to };
}
// Ownership is the "account_" prefix, so a new name must keep the owner it had.
function sameOwner(store, from, to) {
  const list = accounts(store); const a = ownerOf(list, from); const b = ownerOf(list, to);
  if (a !== b) throw bad(a ? `The new name must start with ${a}_` : `Names that start with ${b}_ belong to the account ${b}. Use the Database Map Tool to assign it.`, 'newName');
}
const notLogin = (store, name) => { if (accounts(store).includes(name)) throw bad(`${name} is the main login of a hosting account and is managed with the account`, 'name'); };

// ---------------------------------------------------------------- server settings
const CNF = '/etc/mysql/mysql.conf.d/zz-cp.cnf';
const MB = 1048576;
const N = (id, title, help, min, max, unit = '', scale = 1) => ({ id, title, help, type: 'int', min, max, unit, scale });
const O = (id, title, help, options) => ({ id, title, help, type: 'select', options });
const CONFIG = [
  N('innodb_buffer_pool_size', 'InnoDB buffer pool', 'Memory for table data and indexes. The most important setting for speed.', 32, 1048576, 'MB', MB),
  N('max_connections', 'Connections at the same time', '', 10, 5000),
  N('max_user_connections', 'Connections per user', '0 is no limit. Keeps one site from using all of them.', 0, 5000),
  N('max_allowed_packet', 'Largest query or row', '', 1, 1024, 'MB', MB),
  N('tmp_table_size', 'Temporary tables in memory', 'Larger ones go to disk.', 1, 4096, 'MB', MB),
  N('max_heap_table_size', 'MEMORY tables', 'Set it to the same value as temporary tables.', 1, 4096, 'MB', MB),
  N('table_open_cache', 'Open tables', '', 64, 50000), N('thread_cache_size', 'Cached threads', '', 0, 1000),
  N('sort_buffer_size', 'Sort buffer', 'For each connection that sorts.', 32, 65536, 'KB', 1024), N('join_buffer_size', 'Join buffer', 'For each join without an index.', 32, 65536, 'KB', 1024),
  N('wait_timeout', 'Close idle connections after', '', 10, 86400, 'seconds'), N('interactive_timeout', 'Close idle client sessions after', '', 10, 86400, 'seconds'),
  O('innodb_flush_log_at_trx_commit', 'Write to disk', '1 is safest. 2 can lose the last second after a power failure but is much faster.', ['1', '2', '0']),
  O('slow_query_log', 'Log slow queries', 'Written to /var/lib/mysql/<hostname>-slow.log unless set elsewhere.', ['OFF', 'ON']),
  N('long_query_time', 'A query is slow after', '', 1, 600, 'seconds'),
  O('bind_address', 'Accept connections from', 'Other machines also need an access host, and port 3306 open in the firewall.', ['127.0.0.1', '*']),
];
async function liveConfig() {
  const rows = await mysql.sql(`SHOW GLOBAL VARIABLES WHERE Variable_name IN (${CONFIG.map((c) => lit(c.id)).join(', ')})`);
  const m = Object.fromEntries(rows);
  return Object.fromEntries(CONFIG.map((c) => [c.id, c.type === 'int' ? Math.round(Number(m[c.id]) / c.scale) : m[c.id]]));
}
async function waitMysql(ms = 60000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await mysql.available()) return; await new Promise((r) => setTimeout(r, 500)); }
  throw new Error('MySQL did not come back');
}

// ---------------------------------------------------------------- root password
async function rootWorks(password) {
  const f = path.join(paths.data, `my-${crypto.randomBytes(6).toString('hex')}.cnf`);
  try {
    fs.writeFileSync(f, `[client]\nuser=root\npassword="${password.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"\n`, { mode: 0o600, flag: 'wx' });
    return (await run('mysql', [`--defaults-file=${f}`, '--protocol=socket', '--batch', '-e', 'SELECT 1'])).ok;
  } finally { fs.rmSync(f, { force: true }); }
}

const ops = {
  'sqladmin.rootInfo': {
    role: 'root', read: true, schema: v.obj({}),
    async handler() {
      await need();
      const rows = await mysql.sql("SELECT Host, plugin FROM mysql.user WHERE User = 'root' ORDER BY Host");
      return { logins: rows.map(([host, plugin]) => ({ host, plugin })), socket: rows.some(([h, p]) => h === 'localhost' && p === 'auth_socket') };
    },
  },
  'sqladmin.setRootPassword': {
    role: 'root', schema: v.obj({ mode: v.oneOf(['password', 'socket']), password: v.optional(v.password()) }),
    async handler({ mode, password }, { store, actor }) {
      await need();
      if (mode === 'password') { if (!password) throw bad('Enter a password', 'password'); require('./auth').checkStrength(store, password); }
      // The panel gets its own login first and proves it works. Only then is root touched.
      await mysql.ensureAgent();
      const hosts = await hostsOf('root');
      const socket = () => mysql.sql("ALTER USER 'root'@'localhost' IDENTIFIED WITH auth_socket");
      if (mode === 'socket') await socket();
      else {
        const [[before]] = await mysql.sql("SELECT plugin FROM mysql.user WHERE User = 'root' AND Host = 'localhost'");
        for (const h of hosts) await mysql.sql(`ALTER USER 'root'@${lit(h)} IDENTIFIED WITH caching_sha2_password BY ${lit(password)}`);
        if (!(await rootWorks(password)) || !(await mysql.available())) { if (before === 'auth_socket') await socket(); throw new Error('The new password could not be verified'); }
      }
      await notify(store, 'config_changed', { subject: mode === 'socket' ? 'The database root login was set back to socket authentication' : 'The database root password was changed', body: `By ${actor.name} from ${actor.ip || 'the command line'}.` });
    },
  },

  'sqladmin.list': {
    role: 'root', read: true, schema: v.obj({}),
    async handler(_, { store }) {
      await need();
      const list = accounts(store);
      const dbs = await mysql.sql('SELECT s.SCHEMA_NAME, COALESCE(SUM(t.data_length + t.index_length), 0), COUNT(t.table_name) FROM information_schema.SCHEMATA s LEFT JOIN information_schema.tables t ON t.table_schema = s.SCHEMA_NAME GROUP BY s.SCHEMA_NAME ORDER BY s.SCHEMA_NAME');
      const users = new Map();
      for (const [u, h, locked] of await mysql.sql('SELECT User, Host, account_locked FROM mysql.user ORDER BY User, Host')) { if (isSystemUser(u)) continue; if (!users.has(u)) users.set(u, { name: u, hosts: [], locked: locked === 'Y' }); users.get(u).hosts.push(h); }
      return { accounts: list,
        databases: dbs.filter(([n]) => !SYSTEM_DBS.has(n)).map(([name, size, tables]) => ({ name, size: Number(size), tables: Number(tables), owner: ownerOf(list, name) })),
        users: [...users.values()].map((u) => ({ ...u, owner: ownerOf(list, u.name), main: list.includes(u.name) })) };
    },
  },
  'sqladmin.setUserPassword': {
    role: 'root', schema: v.obj({ name: userS, password: v.password() }), target: (a) => a.name,
    async handler({ name, password }, { store }) {
      await need(); const hosts = await realUser(name);
      require('./auth').checkStrength(store, password);
      for (const h of hosts) await mysql.sql(`ALTER USER ${lit(name)}@${lit(h)} IDENTIFIED BY ${lit(password)}`);
    },
  },
  'sqladmin.renameDb': {
    role: 'root', schema: v.obj({ name: dbS, newName: newDbS }), target: (a) => `${a.name} → ${a.newName}`,
    async handler({ name, newName }, { store }) { await need(); sameOwner(store, name, newName); return renameDb(store, name, newName); },
  },
  'sqladmin.dropDb': {
    role: 'root', schema: v.obj({ name: dbS, confirm: dbS }), target: (a) => a.name,
    async handler({ name, confirm }) {
      await need(); await realDb(name);
      if (confirm !== name) throw bad('Type the name of the database to confirm', 'confirm');
      const grants = await grantsOn(name);
      await mysql.sql(`DROP DATABASE ${q(name)}`);
      for (const g of grants) await mysql.sql(`REVOKE ${g.privs} ON ${g.kind}${g.old}${g.rest} FROM ${g.to}`, { allowFail: true });
    },
  },
  'sqladmin.renameUser': {
    role: 'root', schema: v.obj({ name: userS, newName: newUserS }), target: (a) => `${a.name} → ${a.newName}`,
    async handler({ name, newName }, { store }) { await need(); notLogin(store, name); notLogin(store, newName); sameOwner(store, name, newName); return renameUser(name, newName); },
  },
  'sqladmin.dropUser': {
    role: 'root', schema: v.obj({ name: userS }), target: (a) => a.name,
    async handler({ name }, { store }) {
      await need(); notLogin(store, name);
      const hosts = await realUser(name);
      await mysql.sql(`DROP USER ${hosts.map((h) => `${lit(name)}@${lit(h)}`).join(', ')}`);
    },
  },
  // Database Map Tool: hands a database or user to an account by giving it the account's prefix.
  'sqladmin.assign': {
    role: 'root', schema: v.obj({ kind: v.oneOf(['database', 'user']), name: dbS, account: v.str({ re: v.RE.username }), newName: v.str({ re: /^[a-z0-9_]{1,48}$/, lower: true }) }), target: (a) => `${a.name} → ${a.account}`,
    async handler({ kind, name, account, newName }, { store, httpError }) {
      await need();
      if (!store.get('SELECT 1 FROM accounts WHERE username = ?', account)) throw httpError(404, 'No such account');
      if (ownerOf(accounts(store), name) === account) throw bad(`${name} already belongs to ${account}`);
      const full = `${account}_${newName}`;
      if (kind === 'user') { notLogin(store, name); if (full.length > 32) throw bad('The user name is too long (32 characters with the prefix)', 'newName'); return renameUser(name, full); }
      if (full.length > 64) throw bad('The name is too long (64 characters with the prefix)', 'newName');
      return renameDb(store, name, full, { dropForeign: true });
    },
  },

  'sqladmin.hosts': {
    role: 'root', read: true, schema: v.obj({}),
    async handler(_, { store }) {
      const bind = await mysql.sql("SHOW VARIABLES LIKE 'bind_address'", { allowFail: true });
      return { hosts: store.all('SELECT account, host, comment FROM remote_mysql ORDER BY host, account'), accounts: accounts(store), listening: bind && bind[0] ? bind[0][1] : null };
    },
  },
  'sqladmin.addHost': {
    role: 'root', schema: v.obj({ account: v.optional(v.str({ re: v.RE.username }), ''), host: v.str({ re: db4().hostRe }), comment: v.optional(v.str({ max: 100 }), '') }), target: (a) => `${a.host} ${a.account || 'all accounts'}`,
    async handler({ account, host, comment }, { store, httpError }) {
      await need();
      if (host === 'localhost') throw bad('localhost always has access', 'host');
      const list = account ? [account] : accounts(store);
      if (account && !accounts(store).includes(account)) throw httpError(404, 'No such account');
      let added = 0;
      for (const a of list) if (!store.get('SELECT 1 FROM remote_mysql WHERE account = ? AND host = ?', a, host)) { await db4().addHost(store, a, host, comment); added++; }
      if (!added) throw bad('That host already has access', 'host', 409);
      return { added };
    },
  },
  'sqladmin.removeHost': {
    role: 'root', schema: v.obj({ account: v.str({ re: v.RE.username }), host: v.str({ re: db4().hostRe }) }), target: (a) => `${a.host} ${a.account}`,
    async handler({ account, host }, { store, httpError }) {
      await need();
      if (!store.get('SELECT 1 FROM remote_mysql WHERE account = ? AND host = ?', account, host)) throw httpError(404, 'No such host');
      await db4().removeHost(store, account, host);
    },
  },

  'sqladmin.config': {
    role: 'root', read: true, schema: v.obj({}),
    async handler(_, { store }) {
      await need(); const live = await liveConfig(); const set = store.setting('mysql_config', {});
      return { memoryMb: Math.floor(os.totalmem() / MB), fields: CONFIG.map((c) => ({ ...c, value: live[c.id], changed: c.id in set })) };
    },
  },
  'sqladmin.setConfig': {
    role: 'root', schema: v.obj({ values: v.map(v.str({ re: /^[a-z_]{1,60}$/ }), (x, p) => { if (!['string', 'number'].includes(typeof x)) throw new v.ValidationError(p, 'must be a simple value'); return x; }, { max: 40 }) }),
    async handler({ values }, { store }) {
      await need();
      const c = { ...store.setting('mysql_config', {}) };
      for (const [k, x] of Object.entries(values)) {
        const f = CONFIG.find((y) => y.id === k);
        if (!f) throw bad(`There is no setting called ${k}`, k);
        c[k] = f.type === 'int' ? v.int({ min: f.min, max: f.max })(x, k) : v.oneOf(f.options)(String(x), k);
      }
      if ((c.innodb_buffer_pool_size || 0) * MB > os.totalmem() * 0.75) throw bad('The buffer pool may use at most three quarters of the memory of this server', 'innodb_buffer_pool_size');
      const lines = CONFIG.filter((f) => c[f.id] !== undefined).map((f) => `${f.id} = ${f.type === 'int' ? c[f.id] * f.scale : c[f.id]}`);
      await applyFiles([{ file: CNF, content: `# Managed by the control panel (Edit Database Configuration).\n[mysqld]\n${lines.join('\n')}\n` }], {
        test: () => run('mysqld', ['--validate-config', '--user=mysql'], { timeout: 60000 }),
        activate: async () => { await run('systemctl', ['reset-failed', 'mysql']); await must('systemctl', ['restart', 'mysql'], { timeout: 180000 }); await waitMysql(); },
        verify: async () => {
          const live = await liveConfig();
          // InnoDB rounds the pool size up to whole chunks, so only the exact settings are compared.
          for (const k of ['max_connections', 'bind_address']) if (values[k] !== undefined && String(live[k]) !== String(c[k])) throw new Error(`${k} did not take effect (it is ${live[k]})`);
        },
      });
      store.setSetting('mysql_config', c);
      return liveConfig();
    },
  },

  'sqladmin.repair': {
    role: 'root', schema: v.obj({ name: dbS, action: v.oneOf(['check', 'repair', 'optimize', 'analyze']) }), target: (a) => `${a.action} ${a.name}`,
    async handler({ name, action }) {
      await need(); await realDb(name);
      const r = await run('mysqlcheck', ['--protocol=socket', `-u${await mysql.adminUser()}`, `--${action}`, '--databases', name], { timeout: 580000 });
      const tables = []; let cur = null;
      for (const l of r.stdout.split('\n')) {
        const m = l.match(/^(\S+\.\S+)(?:\s+(.*))?$/); const n = l.match(/^(note|status|error|warning|info)\s*:\s*(.*)$/i);
        if (n && cur) { cur.message = `${cur.message ? `${cur.message}; ` : ''}${n[2]}`; if (/^error/i.test(n[1])) cur.ok = false; } else if (m) { cur = { table: m[1].slice(name.length + 1), message: (m[2] || '').trim(), ok: true }; tables.push(cur); }
      }
      if (!r.ok && !tables.length) throw new Error(r.stderr.trim().split('\n').pop() || 'mysqlcheck failed');
      // InnoDB repairs itself while running; REPAIR TABLE only exists for other engines.
      for (const t of tables) if (/doesn't support repair/i.test(t.message)) { t.message = 'InnoDB table: use Check. It is repaired by MySQL itself.'; t.ok = true; }
      return { tables };
    },
  },
};

module.exports = { ops };
