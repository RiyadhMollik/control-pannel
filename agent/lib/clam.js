'use strict';
// ClamAV scans. clamscan runs as the hosting account, one scan at a time on the whole server: it loads the
// complete virus database into memory for each run.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const linux = require('./linux');

const DB = '/var/lib/clamav';
const BIN = '/usr/bin/clamscan';
const SCOPES = { home: '', web: 'public_html', mail: 'mail' };
const MAX_FOUND = 1000;
let current = null; // { id, account, child }

const schema = `CREATE TABLE IF NOT EXISTS virus_scans (id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE,
  scope TEXT NOT NULL, by_admin INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, started INTEGER NOT NULL, finished INTEGER, files INTEGER, infected TEXT NOT NULL DEFAULT '[]', message TEXT);
CREATE INDEX IF NOT EXISTS virus_scans_account ON virus_scans(account, id);`;

function databases() {
  try { return fs.readdirSync(DB).filter((f) => /\.(cvd|cld|cud|hdb|hsb|ndb|ldb|mdb)$/.test(f)).map((f) => { const s = fs.statSync(path.join(DB, f)); return { name: f, size: s.size, mtime: s.mtimeMs }; }); } catch { return []; }
}
function ready() {
  if (!fs.existsSync(BIN)) return 'ClamAV is not installed on this server.';
  if (!databases().length) return 'The virus database has not been downloaded yet, so nothing can be scanned. An administrator can download it in the admin panel under ClamAV Scanner.';
  return null;
}
const view = (r) => r && { id: r.id, account: r.account, scope: r.scope, byAdmin: !!r.by_admin, status: r.status, started: r.started, finished: r.finished, files: r.files, infected: JSON.parse(r.infected), message: r.message };

function start(store, account, scope, byAdmin, httpError) {
  const why = ready(); if (why) throw httpError(409, why);
  if (current) throw httpError(409, current.account === account ? 'A scan of this account is already running' : 'Another scan is running on this server. Try again in a few minutes.');
  // clamscan needs roughly four times the database size in memory; refuse rather than push the server into swap.
  const need = databases().reduce((s, d) => s + d.size, 0) * 4;
  const avail = Number((fs.readFileSync('/proc/meminfo', 'utf8').match(/MemAvailable:\s+(\d+)/) || [])[1] || 0) * 1024;
  if (avail && avail < need) throw httpError(503, `Not enough free memory for a virus scan (needs about ${Math.ceil(need / 1048576)} MB). Try again later.`);
  const id = linux.ids(account); if (!id || id.uid < 1000) throw httpError(404, 'No such account');
  const home = linux.homeOf(account); const target = path.join(home, SCOPES[scope]);
  const scan = Number(store.run('INSERT INTO virus_scans (account, scope, by_admin, status, started) VALUES (?,?,?,?,?)', account, scope, byAdmin ? 1 : 0, 'running', Date.now()).lastInsertRowid);
  store.run('DELETE FROM virus_scans WHERE account = ? AND id NOT IN (SELECT id FROM virus_scans WHERE account = ? ORDER BY id DESC LIMIT 20)', account, account);
  const child = spawn('nice', ['-n', '15', BIN, '-r', '-i', '--stdout', '--follow-dir-symlinks=0', '--follow-file-symlinks=0', '--cross-fs=no', `--database=${DB}`, `--exclude-dir=^${home.replace(/[.+]/g, '\\$&')}/\\.trash`, target],
    { uid: id.uid, gid: id.gid, cwd: '/', env: { PATH: '/usr/bin:/bin', HOME: home, LC_ALL: 'C.UTF-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
  current = { id: scan, account, child };
  let buf = ''; let files = null; const found = []; let err = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d; const lines = buf.split('\n'); buf = lines.pop();
    for (const l of lines) {
      const m = l.match(/^(\/.*): (\S+) FOUND$/);
      if (m && m[1].startsWith(`${home}/`)) { if (found.length < MAX_FOUND) found.push({ file: m[1].slice(home.length), virus: m[2] }); continue; }
      const c = l.match(/^Scanned files: (\d+)$/); if (c) files = Number(c[1]);
    }
    if (buf.length > 65536) buf = '';
  });
  child.stderr.on('data', (d) => { if (err.length < 4096) err += d; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 3 * 3600 * 1000);
  let finished = false;
  const end = (code, signal) => {
    if (finished) return; finished = true;
    clearTimeout(timer); const cancelled = current && current.cancelled; current = null;
    // clamscan exits 0 (clean), 1 (found something) or 2 (some files could not be read).
    const ok = code === 0 || code === 1 || (code === 2 && files !== null);
    store.run('UPDATE virus_scans SET status = ?, finished = ?, files = ?, infected = ?, message = ? WHERE id = ?', cancelled ? 'cancelled' : ok ? 'done' : 'failed', Date.now(), files, JSON.stringify(found),
      cancelled ? null : ok ? (code === 2 ? 'Some files could not be read' : null) : signal ? 'The scan was stopped (it took too long or the server ran out of memory)' : err.trim().split('\n').pop().slice(0, 300), scan);
  };
  child.on('error', (e) => { err = e.message; end(-1); }); child.on('close', end);
  return scan;
}
function cancel(scan) { if (!current || current.id !== scan) return false; current.cancelled = true; current.child.kill('SIGKILL'); return true; }
function recover(store) { store.run("UPDATE virus_scans SET status = 'failed', finished = ?, message = 'The panel was restarted during the scan' WHERE status = 'running'", Date.now()); }

module.exports = { schema, SCOPES, databases, ready, start, cancel, recover, view, busy: () => current && { id: current.id, account: current.account } };
