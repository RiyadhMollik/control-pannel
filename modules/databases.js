'use strict';
const fs = require('fs');
const path = require('path');
const config = require('../lib/config');
const { run } = require('../lib/exec');
const { httpError } = require('../lib/safePath');

const CNF = path.join(config.DATA_DIR, 'my.cnf');
const NAME_RE = /^[a-zA-Z0-9_]{1,64}$/;
const HOST_RE = /^[a-zA-Z0-9_.%:-]{1,255}$/;
const SYSTEM_DBS = new Set(['information_schema', 'mysql', 'performance_schema', 'sys']);

function name(n, what = 'name') { if (!NAME_RE.test(String(n))) throw httpError(400, `Invalid ${what}: use letters, numbers and _ (max 64)`); return n; }
function host(h) { h = h || 'localhost'; if (!HOST_RE.test(h)) throw httpError(400, 'Invalid host'); return h; }
function lit(s) {
  if (typeof s !== 'string' || s.includes('\0')) throw httpError(400, 'Invalid value');
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function writeCnf() {
  const m = config.get().mysql;
  const esc = (v) => `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const lines = ['[client]', `host=${esc(m.host || '127.0.0.1')}`, `port=${Number(m.port) || 3306}`];
  if (m.user) lines.push(`user=${esc(m.user)}`);
  if (m.password) lines.push(`password=${esc(m.password)}`);
  if (m.socket) lines.push(`socket=${esc(m.socket)}`);
  fs.writeFileSync(CNF, lines.join('\n') + '\n', { mode: 0o600 });
  fs.chmodSync(CNF, 0o600);
}

async function sql(query) {
  if (!fs.existsSync(CNF)) writeCnf();
  const r = await run('mysql', [`--defaults-extra-file=${CNF}`, '--batch', '--skip-column-names', '--connect-timeout=5', '-e', query]);
  if (!r.ok) throw httpError(502, (r.stderr || 'MySQL error').replace(/^mysql: \[Warning\].*\n?/m, '').trim());
  return r.stdout.trim() ? r.stdout.trim().split('\n').map((l) => l.split('\t')) : [];
}

async function status() {
  const m = config.get().mysql;
  try {
    const [[version]] = await sql('SELECT VERSION()');
    return { connected: true, version, host: m.host, port: m.port, user: m.user };
  } catch (e) {
    return { connected: false, error: e.message, host: m.host, port: m.port, user: m.user };
  }
}

async function saveSettings({ body }) {
  const cur = config.get().mysql;
  const next = {
    host: String(body.host || '127.0.0.1'),
    port: Number(body.port) || 3306,
    user: String(body.user || ''),
    password: body.password === undefined || body.password === '********' ? cur.password : String(body.password),
    socket: body.socket ? String(body.socket) : '',
  };
  config.save({ mysql: next });
  writeCnf();
  return status();
}

async function overview() {
  const dbs = await sql(`SELECT s.schema_name, COALESCE(SUM(t.data_length + t.index_length), 0), COUNT(t.table_name)
    FROM information_schema.schemata s LEFT JOIN information_schema.tables t ON t.table_schema = s.schema_name
    GROUP BY s.schema_name ORDER BY s.schema_name`);
  const users = await sql("SELECT user, host FROM mysql.user ORDER BY user, host").catch(() => []);
  const grants = await sql("SELECT DISTINCT grantee, table_schema FROM information_schema.schema_privileges").catch(() => []);
  return {
    databases: dbs.map(([n, size, tables]) => ({ name: n, size: Number(size), tables: Number(tables), system: SYSTEM_DBS.has(n) })),
    users: users.map(([user, h]) => ({ user, host: h, system: ['mysql.sys', 'mysql.session', 'mysql.infoschema', 'debian-sys-maint', 'root'].includes(user) })),
    grants: grants.map(([grantee, db]) => ({ grantee: grantee.replace(/'/g, ''), db })),
  };
}

async function createDatabase(db) { await sql(`CREATE DATABASE \`${name(db, 'database name')}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`); }
async function createUser(user, password, h = 'localhost') {
  if (typeof password !== 'string' || password.length < 8) throw httpError(400, 'Password must be at least 8 characters');
  await sql(`CREATE USER ${lit(name(user, 'user name'))}@${lit(host(h))} IDENTIFIED BY ${lit(password)}`);
}
async function grant(user, db, h = 'localhost') {
  await sql(`GRANT ALL PRIVILEGES ON \`${name(db, 'database name')}\`.* TO ${lit(name(user, 'user name'))}@${lit(host(h))}; FLUSH PRIVILEGES`);
}

function guardSystem(db) { if (SYSTEM_DBS.has(db)) throw httpError(400, 'Refusing to touch a system database'); }

module.exports = {
  createDatabase, createUser, grant, sql,
  routes: [
    ['GET', '/api/db/status', status],
    ['POST', '/api/db/settings', saveSettings],
    ['GET', '/api/db/overview', overview],
    ['POST', '/api/db/create', async ({ body }) => { await createDatabase(body.name); return { ok: true }; }],
    ['POST', '/api/db/drop', async ({ body }) => { guardSystem(body.name); await sql(`DROP DATABASE \`${name(body.name)}\``); return { ok: true }; }],
    ['POST', '/api/db/user/create', async ({ body }) => { await createUser(body.user, body.password, body.host); return { ok: true }; }],
    ['POST', '/api/db/user/drop', async ({ body }) => {
      if (body.user === 'root') throw httpError(400, 'Refusing to drop root');
      await sql(`DROP USER ${lit(name(body.user))}@${lit(host(body.host))}`); return { ok: true };
    }],
    ['POST', '/api/db/user/password', async ({ body }) => {
      if (typeof body.password !== 'string' || body.password.length < 8) throw httpError(400, 'Password must be at least 8 characters');
      await sql(`ALTER USER ${lit(name(body.user))}@${lit(host(body.host))} IDENTIFIED BY ${lit(body.password)}`); return { ok: true };
    }],
    ['POST', '/api/db/grant', async ({ body }) => { guardSystem(body.db); await grant(body.user, body.db, body.host); return { ok: true }; }],
    ['POST', '/api/db/revoke', async ({ body }) => {
      await sql(`REVOKE ALL PRIVILEGES ON \`${name(body.db)}\`.* FROM ${lit(name(body.user))}@${lit(host(body.host))}; FLUSH PRIVILEGES`); return { ok: true };
    }],
  ],
};
