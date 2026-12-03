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

async function sql(query, { allowFail = false } = {}) {
  const r = await run('mysql', ['--protocol=socket', '-uroot', '--batch', '--skip-column-names', '-e', query], { timeout: 60000 });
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

module.exports = { sql, lit, ident, prefixPattern, available };
