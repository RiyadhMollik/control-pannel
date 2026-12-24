'use strict';
// MySQL Databases, Database Wizard, Remote MySQL, phpMyAdmin sign-on (hosting panel) and SQL Services (admin panel).
const crypto = require('crypto');
const v = require('../../shared/validate');
const mysql = require('../lib/mysql');

const PRIVS = ['ALTER', 'ALTER ROUTINE', 'CREATE', 'CREATE ROUTINE', 'CREATE TEMPORARY TABLES', 'CREATE VIEW', 'DELETE', 'DROP', 'EVENT',
  'EXECUTE', 'INDEX', 'INSERT', 'LOCK TABLES', 'REFERENCES', 'SELECT', 'SHOW VIEW', 'TRIGGER', 'UPDATE'];
const SYSTEM_DBS = new Set(['mysql', 'information_schema', 'performance_schema', 'sys']);

const { lit } = mysql;
// In GRANT, "_" and "%" in a database name are wildcards; escape them so a grant covers exactly one database.
const grantDb = (db) => { if (!/^[a-z0-9_]{1,64}$/.test(db)) throw Object.assign(new Error('Invalid database name'), { status: 400 }); return `\`${db.replace(/_/g, '\\_')}\``; };
const suffix = v.str({ re: /^[a-z0-9_]{1,48}$/, lower: true });
const fullName = v.str({ re: /^[a-z0-9_]{1,64}$/ });
const hostRe = /^(%|[A-Za-z0-9.%_-]{1,60}|(\d{1,3}\.){3}\d{1,3}(\/(\d{1,3}\.){3}\d{1,3})?)$/;

async function needMysql(ctx) { if (!(await mysql.available())) throw ctx.httpError(503, 'MySQL is not running on this server'); }
function prefix(ctx) { return `${ctx.actor.name}_`; }
function owns(ctx, n) { if (!n.startsWith(prefix(ctx)) || n.length <= prefix(ctx).length) throw ctx.httpError(403, `${n} does not belong to your account`); return n; }
function hostsOf(ctx, account = ctx.actor.name) { return ['localhost', ...ctx.store.all('SELECT host FROM remote_mysql WHERE account = ?', account).map((r) => r.host)]; }
function limits(ctx) {
  const a = ctx.store.get('SELECT * FROM accounts WHERE username = ?', ctx.actor.name);
  return require('./accounts').limitsOf(ctx.store, a);
}

async function accountDbs(account) {
  const rows = await mysql.sql(`SELECT s.SCHEMA_NAME, COALESCE(SUM(t.data_length + t.index_length), 0) FROM information_schema.SCHEMATA s
    LEFT JOIN information_schema.tables t ON t.table_schema = s.SCHEMA_NAME
    WHERE s.SCHEMA_NAME LIKE ${lit(`${account}\\_%`)} GROUP BY s.SCHEMA_NAME ORDER BY s.SCHEMA_NAME`);
  return rows.map(([name, size]) => ({ name, size: Number(size) }));
}
async function accountUsers(account) {
  const rows = await mysql.sql(`SELECT User, Host FROM mysql.user WHERE User LIKE ${lit(`${account}\\_%`)} ORDER BY User, Host`);
  const users = new Map();
  for (const [u, h] of rows) { if (!users.has(u)) users.set(u, []); users.get(u).push(h); }
  return [...users].map(([name, hosts]) => ({ name, hosts }));
}
// Privileges of user@localhost per database, read from mysql.db.
async function privilegeMap(account) {
  const cols = await mysql.sql("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='mysql' AND TABLE_NAME='db' AND COLUMN_NAME LIKE '%\\_priv' ORDER BY ORDINAL_POSITION");
  const names = cols.map(([c]) => c);
  const rows = await mysql.sql(`SELECT Db, User, ${names.join(', ')} FROM mysql.db WHERE Host = 'localhost' AND User LIKE ${lit(`${account}\\_%`)}`);
  const colToPriv = (c) => c.replace(/_priv$/, '').replace(/_/g, ' ').toUpperCase().replace('CREATE TMP TABLE', 'CREATE TEMPORARY TABLES')
    .replace('SHOW VIEW', 'SHOW VIEW').replace('LOCK TABLES', 'LOCK TABLES').replace(/^GRANT$/, 'GRANT OPTION');
  return rows.map(([db, user, ...flags]) => {
    const privs = names.map((c, i) => (flags[i] === 'Y' ? colToPriv(c) : null)).filter((p) => p && PRIVS.includes(p));
    return { db: db.replace(/\\+_/g, '_'), user, privileges: privs.length === PRIVS.length ? ['ALL PRIVILEGES'] : privs };
  });
}

// Make user@host exist on every access host, copying the localhost credentials.
async function cloneUserTo(user, host) {
  await mysql.sql('SET SESSION print_identified_with_as_hex = ON', { allowFail: true });
  const show = await mysql.sql(`SET SESSION print_identified_with_as_hex = ON; SHOW CREATE USER ${lit(user)}@'localhost'`);
  const stmt = show[0][0].replace(/^CREATE USER `[^`]+`@`localhost`/, `CREATE USER IF NOT EXISTS ${lit(user)}@${lit(host)}`);
  await mysql.sql(stmt);
  const grants = await mysql.sql(`SHOW GRANTS FOR ${lit(user)}@'localhost'`);
  for (const [g] of grants) {
    if (/^GRANT USAGE ON \*\.\*/.test(g)) continue;
    await mysql.sql(g.replace(/ TO `[^`]+`@`localhost`/, ` TO ${lit(user)}@${lit(host)}`));
  }
}

// Remote access hosts of an account (Remote MySQL, and Manage Database Access Hosts in the admin panel).
async function addHost(store, account, host, comment) {
  const users = [account, ...(await accountUsers(account)).map((u) => u.name)];
  for (const u of users) {
    if ((await mysql.sql(`SELECT 1 FROM mysql.user WHERE User = ${lit(u)} AND Host = 'localhost'`)).length) await cloneUserTo(u, host);
  }
  store.run('INSERT INTO remote_mysql (account, host, comment) VALUES (?,?,?)', account, host, comment);
}
async function removeHost(store, account, host) {
  const users = [account, ...(await accountUsers(account)).map((u) => u.name)];
  for (const u of users) await mysql.sql(`DROP USER IF EXISTS ${lit(u)}@${lit(host)}`);
  store.run('DELETE FROM remote_mysql WHERE account = ? AND host = ?', account, host);
}
const pmaExpiry = (store) => Date.now() + store.setting('pma_session_minutes', 120) * 60000;

const ops = {
  // ---------- Hosting panel: MySQL Databases ----------
  'mysql.overview': {
    role: 'account', feature: 'mysql_databases', read: true,
    schema: v.obj({}),
    async handler(_, ctx) {
      await needMysql(ctx);
      const [dbs, users, privs] = await Promise.all([accountDbs(ctx.actor.name), accountUsers(ctx.actor.name), privilegeMap(ctx.actor.name)]);
      for (const d of dbs) d.users = privs.filter((p) => p.db === d.name);
      return { prefix: prefix(ctx), databases: dbs, users, privilegeList: PRIVS, limit: limits(ctx).databases, hosts: hostsOf(ctx) };
    },
  },
  'mysql.createDb': {
    role: 'account', feature: 'mysql_databases',
    schema: v.obj({ name: suffix }),
    target: (a) => a.name,
    async handler({ name }, ctx) {
      await needMysql(ctx);
      const db = prefix(ctx) + name;
      if (db.length > 64) throw ctx.httpError(400, 'The database name is too long (64 characters including the prefix)');
      const lim = limits(ctx).databases;
      if (lim !== null && (await accountDbs(ctx.actor.name)).length >= lim) throw ctx.httpError(403, `Your package allows ${lim} database(s)`);
      if ((await mysql.sql(`SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${lit(db)}`)).length) throw Object.assign(ctx.httpError(409, `${db} already exists`), { field: 'name' });
      await mysql.sql(`CREATE DATABASE \`${db}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      return { name: db };
    },
  },
  'mysql.deleteDb': {
    role: 'account', feature: 'mysql_databases',
    schema: v.obj({ name: fullName }),
    target: (a) => a.name,
    async handler({ name }, ctx) {
      await needMysql(ctx); owns(ctx, name);
      for (const { user } of (await privilegeMap(ctx.actor.name)).filter((p) => p.db === name)) {
        for (const h of hostsOf(ctx)) await mysql.sql(`REVOKE ALL PRIVILEGES ON ${grantDb(name)}.* FROM ${lit(user)}@${lit(h)}`, { allowFail: true });
      }
      await mysql.sql(`DROP DATABASE IF EXISTS \`${name}\``);
    },
  },
  'mysql.createUser': {
    role: 'account', feature: 'mysql_databases',
    schema: v.obj({ name: v.str({ re: /^[a-z0-9_]{1,16}$/, lower: true }), password: v.password() }),
    target: (a) => a.name,
    async handler({ name, password }, ctx) {
      await needMysql(ctx);
      const user = prefix(ctx) + name;
      if (user.length > 32) throw Object.assign(ctx.httpError(400, 'The user name is too long (32 characters including the prefix)'), { field: 'name' });
      require('./auth').checkStrength(ctx.store, password);
      if ((await mysql.sql(`SELECT 1 FROM mysql.user WHERE User = ${lit(user)}`)).length) throw Object.assign(ctx.httpError(409, `${user} already exists`), { field: 'name' });
      for (const h of hostsOf(ctx)) await mysql.sql(`CREATE USER ${lit(user)}@${lit(h)} IDENTIFIED BY ${lit(password)}`);
      return { name: user };
    },
  },
  'mysql.deleteUser': {
    role: 'account', feature: 'mysql_databases',
    schema: v.obj({ name: v.str({ re: /^[a-z0-9_]{1,32}$/ }) }),
    target: (a) => a.name,
    async handler({ name }, ctx) {
      await needMysql(ctx); owns(ctx, name);
      for (const [u, h] of await mysql.sql(`SELECT User, Host FROM mysql.user WHERE User = ${lit(name)}`)) await mysql.sql(`DROP USER ${lit(u)}@${lit(h)}`);
    },
  },
  'mysql.setPassword': {
    role: 'account', feature: 'mysql_databases',
    schema: v.obj({ name: v.str({ re: /^[a-z0-9_]{1,32}$/ }), password: v.password() }),
    target: (a) => a.name,
    async handler({ name, password }, ctx) {
      await needMysql(ctx); owns(ctx, name);
      require('./auth').checkStrength(ctx.store, password);
      for (const [u, h] of await mysql.sql(`SELECT User, Host FROM mysql.user WHERE User = ${lit(name)}`)) await mysql.sql(`ALTER USER ${lit(u)}@${lit(h)} IDENTIFIED BY ${lit(password)}`);
    },
  },
  'mysql.grant': {
    role: 'account', feature: 'mysql_databases',
    schema: v.obj({ user: v.str({ re: /^[a-z0-9_]{1,32}$/ }), db: fullName, privileges: v.arr(v.oneOf([...PRIVS, 'ALL PRIVILEGES']), { min: 0, max: 30 }) }),
    target: (a) => `${a.user} → ${a.db}`,
    async handler({ user, db, privileges }, ctx) {
      await needMysql(ctx); owns(ctx, user); owns(ctx, db);
      if (!(await mysql.sql(`SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${lit(db)}`)).length) throw ctx.httpError(404, `No database ${db}`);
      const list = privileges.includes('ALL PRIVILEGES') ? 'ALL PRIVILEGES' : privileges.join(', ');
      for (const h of hostsOf(ctx)) {
        await mysql.sql(`REVOKE ALL PRIVILEGES ON ${grantDb(db)}.* FROM ${lit(user)}@${lit(h)}`, { allowFail: true });
        if (privileges.length) await mysql.sql(`GRANT ${list} ON ${grantDb(db)}.* TO ${lit(user)}@${lit(h)}`);
      }
    },
  },
  'mysql.revoke': {
    role: 'account', feature: 'mysql_databases',
    schema: v.obj({ user: v.str({ re: /^[a-z0-9_]{1,32}$/ }), db: fullName }),
    target: (a) => `${a.user} → ${a.db}`,
    async handler({ user, db }, ctx) {
      await needMysql(ctx); owns(ctx, user); owns(ctx, db);
      for (const h of hostsOf(ctx)) await mysql.sql(`REVOKE ALL PRIVILEGES ON ${grantDb(db)}.* FROM ${lit(user)}@${lit(h)}`, { allowFail: true });
    },
  },

  // ---------- Hosting panel: Remote MySQL ----------
  'mysql.remoteList': {
    role: 'account', feature: 'remote_mysql', read: true,
    schema: v.obj({}),
    async handler(_, ctx) {
      const bind = await mysql.sql("SHOW VARIABLES LIKE 'bind_address'", { allowFail: true });
      return { hosts: ctx.store.all('SELECT host, comment FROM remote_mysql WHERE account = ? ORDER BY host', ctx.actor.name),
        listening: bind && bind[0] ? bind[0][1] : null };
    },
  },
  'mysql.remoteAdd': {
    role: 'account', feature: 'remote_mysql',
    schema: v.obj({ host: v.str({ re: hostRe }), comment: v.optional(v.str({ max: 100 }), '') }),
    target: (a) => a.host,
    async handler({ host, comment }, ctx) {
      await needMysql(ctx);
      if (host === 'localhost') throw ctx.httpError(400, 'localhost always has access');
      if (ctx.store.get('SELECT 1 FROM remote_mysql WHERE account = ? AND host = ?', ctx.actor.name, host)) throw ctx.httpError(409, 'That host is already in the list');
      await addHost(ctx.store, ctx.actor.name, host, comment);
    },
  },
  'mysql.remoteRemove': {
    role: 'account', feature: 'remote_mysql',
    schema: v.obj({ host: v.str({ re: hostRe }) }),
    target: (a) => a.host,
    async handler({ host }, ctx) {
      await needMysql(ctx);
      if (!ctx.store.get('SELECT 1 FROM remote_mysql WHERE account = ? AND host = ?', ctx.actor.name, host)) throw ctx.httpError(404, 'No such host');
      await removeHost(ctx.store, ctx.actor.name, host);
    },
  },

  // ---------- phpMyAdmin sign-on ----------
  // A temporary MySQL user with the account's rights (or, for the admin root, full rights) for 2 hours.
  'mysql.pmaSession': {
    role: 'any', audit: false,
    schema: v.obj({}),
    async handler(_, ctx) {
      await needMysql(ctx);
      const isRoot = ctx.actor.kind === 'admin' && ctx.actor.role === 'root';
      if (ctx.actor.kind === 'account') {
        const a = ctx.store.get('SELECT package FROM accounts WHERE username = ?', ctx.actor.name);
        if (require('./packages').disabledFeatures(ctx.store, a.package).has('phpmyadmin')) throw ctx.httpError(403, 'phpMyAdmin is not enabled for your account');
      } else if (!isRoot) throw ctx.httpError(403, 'Only root can use phpMyAdmin from the admin panel');
      const user = `cpses_${crypto.randomBytes(5).toString('hex')}`;
      const password = crypto.randomBytes(24).toString('base64url');
      await mysql.sql(`CREATE USER ${lit(user)}@'localhost' IDENTIFIED BY ${lit(password)}`);
      if (isRoot) await mysql.sql(`GRANT ALL PRIVILEGES ON *.* TO ${lit(user)}@'localhost'`);
      else await mysql.sql(`GRANT ALL PRIVILEGES ON ${mysql.prefixPattern(ctx.actor.name)}.* TO ${lit(user)}@'localhost'`);
      const expires = pmaExpiry(ctx.store);
      ctx.store.run('INSERT INTO pma_sessions (dbuser, account, expires) VALUES (?,?,?)', user, isRoot ? null : ctx.actor.name, expires);
      ctx.audit(user, `phpMyAdmin session for ${ctx.actor.name}`);
      return { user, password, expires };
    },
  },
  'mysql.pmaEnd': {
    role: 'any', audit: false,
    schema: v.obj({ user: v.str({ re: /^cpses_[a-f0-9]{10}$/ }) }),
    async handler({ user }, ctx) {
      const s = ctx.store.get('SELECT * FROM pma_sessions WHERE dbuser = ?', user);
      if (!s) return;
      if (ctx.actor.kind === 'account' && s.account !== ctx.actor.name) throw ctx.httpError(403, 'Not your session');
      await mysql.sql(`DROP USER IF EXISTS ${lit(user)}@'localhost'`, { allowFail: true });
      ctx.store.run('DELETE FROM pma_sessions WHERE dbuser = ?', user);
    },
  },

  // ---------- Admin panel: SQL Services ----------
  'mysql.serverOverview': {
    role: 'root', read: true,
    schema: v.obj({}),
    async handler(_, ctx) {
      await needMysql(ctx);
      const accounts = ctx.store.all('SELECT username FROM accounts').map((r) => r.username);
      const rows = await mysql.sql(`SELECT s.SCHEMA_NAME, COALESCE(SUM(t.data_length + t.index_length), 0), COUNT(t.table_name) FROM information_schema.SCHEMATA s
        LEFT JOIN information_schema.tables t ON t.table_schema = s.SCHEMA_NAME GROUP BY s.SCHEMA_NAME ORDER BY s.SCHEMA_NAME`);
      const version = (await mysql.sql('SELECT VERSION()'))[0][0];
      const users = (await mysql.sql('SELECT COUNT(*) FROM mysql.user'))[0][0];
      return {
        version, users: Number(users),
        databases: rows.filter(([n]) => !SYSTEM_DBS.has(n)).map(([name, size, tables]) => ({
          name, size: Number(size), tables: Number(tables), owner: accounts.find((a) => name.startsWith(`${a}_`)) || null,
        })),
      };
    },
  },
  'mysql.processes': {
    role: 'root', read: true,
    schema: v.obj({}),
    async handler(_, ctx) {
      await needMysql(ctx);
      const rows = await mysql.sql('SELECT ID, USER, HOST, DB, COMMAND, TIME, STATE, LEFT(INFO, 300) FROM information_schema.PROCESSLIST ORDER BY TIME DESC');
      return rows.map(([id, user, host, db, command, time, state, info]) => ({ id: Number(id), user, host, db: db === 'NULL' ? null : db, command, time: Number(time), state, info: info === 'NULL' ? null : info }));
    },
  },
  'mysql.kill': {
    role: 'root',
    schema: v.obj({ id: v.int({ min: 1 }) }),
    target: (a) => String(a.id),
    async handler({ id }) { await mysql.sql(`KILL ${id}`); },
  },
};

// Ends every phpMyAdmin session of an account (suspend, terminate).
async function endPmaSessions(store, account) {
  for (const r of store.all('SELECT dbuser FROM pma_sessions WHERE account = ?', account)) {
    await mysql.sql(`DROP USER IF EXISTS ${lit(r.dbuser)}@'localhost'`, { allowFail: true });
    store.run('DELETE FROM pma_sessions WHERE dbuser = ?', r.dbuser);
  }
}

// Drop expired phpMyAdmin users (and any left behind by a restart).
function start({ store }) {
  // With the binary log on, MySQL only lets SUPER create triggers and functions, so customers could neither
  // make nor restore them. Set once: a later choice by the administrator stays.
  setTimeout(async () => {
    if (store.setting('mysql_trust_creators') || !(await mysql.available())) return;
    if (await mysql.sql('SET PERSIST log_bin_trust_function_creators = 1', { allowFail: true })) store.setSetting('mysql_trust_creators', true);
  }, 3000).unref();
  const sweep = async () => {
    if (!(await mysql.available())) return;
    for (const s of store.all('SELECT dbuser FROM pma_sessions WHERE expires < ?', Date.now())) {
      await mysql.sql(`DROP USER IF EXISTS ${lit(s.dbuser)}@'localhost'`, { allowFail: true });
      store.run('DELETE FROM pma_sessions WHERE dbuser = ?', s.dbuser);
    }
  };
  setTimeout(() => sweep().catch(() => {}), 10000).unref();
  require('../lib/jobs').register({ id: 'pma_cleanup', title: 'Remove expired phpMyAdmin logins', schedule: '*/10 * * * *', fn: () => sweep() });
}

module.exports = { ops, start, endPmaSessions, accountDbs, accountUsers, grantDb, PRIVS, hostRe, addHost, removeHost };
