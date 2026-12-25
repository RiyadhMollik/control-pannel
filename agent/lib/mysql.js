'use strict';
// MySQL administration as root over the local socket (Ubuntu's root uses auth_socket, so the
// agent needs no stored root password). Identifiers are validated by callers; this module
// escapes string literals and quotes identifiers.
const { run } = require('../../shared/exec');

function httpError(status, msg) { const e = new Error(msg); e.status = status; return e; }
function lit(s) {
  if (typeof s !== 'string' || s.includes('\0')) throw httpError(400, 'Invalid value');
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}
function ident(s) {
  if (!/^[A-Za-z0-9_]{1,64}$/.test(s)) throw httpError(400, `Invalid identifier: ${s}`);
  return `\`${s}\``;
}
// LIKE-pattern for "all databases starting with <prefix>_" in GRANT statements.
function prefixPattern(prefix) {
  if (!/^[a-z0-9]{1,16}$/.test(prefix)) throw httpError(400, 'Invalid prefix');
  return `\`${prefix}\\_%\``;
}

// The agent logs in over the socket without a password, as root while root uses auth_socket. Once root
// has a password (Change Database Root Password) it uses AGENT, a login only the system's root can take.
const AGENT = 'cp_agent';
let user = 'root';
// Queries go in on stdin: arguments (and so new passwords) would be visible to every user in the process list.
// With a database profile the socket leads to another server (ops/sqlprofile) and the login comes from a root-only file.
const REMOTE = '/var/lib/cp/mysql-remote.cnf';
const isRemote = () => require('fs').existsSync(REMOTE);
const loginArgs = (u) => (isRemote() ? [`--defaults-extra-file=${REMOTE}`, '--protocol=socket'] : ['--protocol=socket', `-u${u}`]);
const client = (u, query) => run('mysql', [...loginArgs(u), '--batch', '--skip-column-names'], { timeout: 60000, input: query });
async function exec(query) {
  const r = await client(user, query);
  if (r.ok || isRemote() || !/^ERROR (1045|1698) .*Access denied/m.test(r.stderr)) return r;
  const other = user === 'root' ? AGENT : 'root';
  const again = await client(other, query);
  if (!again.ok && /^ERROR (1045|1698) .*Access denied/m.test(again.stderr)) return r;
  user = other;
  return again;
}
// The login that works right now, for mysqldump and mysqlcheck.
async function adminArgs() { await exec('SELECT 1'); return loginArgs(user); }
// Creates (or repairs) the agent's own login and proves that it works.
async function ensureAgent() {
  await sql(`CREATE USER IF NOT EXISTS '${AGENT}'@'localhost' IDENTIFIED WITH auth_socket AS 'root'`);
  await sql(`ALTER USER '${AGENT}'@'localhost' IDENTIFIED WITH auth_socket AS 'root' ACCOUNT UNLOCK`);
  await sql(`GRANT ALL PRIVILEGES ON *.* TO '${AGENT}'@'localhost' WITH GRANT OPTION`);
  const r = await client(AGENT, 'SELECT CURRENT_USER()');
  if (!r.ok || r.stdout.trim() !== `${AGENT}@localhost`) throw httpError(500, 'The panel could not set up its own database login, so nothing was changed');
}

async function sql(query, { allowFail = false } = {}) {
  const r = await exec(query);
  if (!r.ok) {
    if (allowFail) return null;
    throw httpError(502, `MySQL: ${(r.stderr || '').replace(/^mysql: \[Warning\].*\n?/m, '').trim()}`);
  }
  // Batch output escapes backslash, tab, newline and NUL inside values; undo that per field.
  const unescape = (f) => f.replace(/\\([\\tn0])/g, (_, c) => ({ '\\': '\\', t: '\t', n: '\n', 0: '\0' })[c]);
  const out = r.stdout.replace(/\n$/, '');
  return out ? out.split('\n').map((l) => l.split('\t').map(unescape)) : [];
}
async function available() { return (await sql('SELECT 1', { allowFail: true })) !== null; }

module.exports = { sql, lit, ident, prefixPattern, available, adminArgs, isRemote, REMOTE, ensureAgent, AGENT };
