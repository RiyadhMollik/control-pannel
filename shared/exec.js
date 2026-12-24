'use strict';
const { execFile, spawn } = require('child_process');

// Run a command with an argument array (never through a shell).
// opts.uid/gid run it as another user (only works when the caller is root).
function run(cmd, args = [], opts = {}) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, {
      timeout: opts.timeout || 30000,
      maxBuffer: opts.maxBuffer || 16 * 1024 * 1024,
      env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', LC_ALL: 'C', ...(opts.env || {}) },
      cwd: opts.cwd,
      uid: opts.uid,
      gid: opts.gid,
    }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || (err && err.code === 'ENOENT' ? `${cmd}: command not found` : (err && err.killed ? `${cmd}: timed out` : ''))),
      });
    });
    if (opts.input !== undefined) { child.stdin.on('error', () => {}); child.stdin.end(opts.input); } // the program may exit without reading it
  });
}

// Like run(), but throws with stderr on failure.
async function must(cmd, args = [], opts = {}) {
  const r = await run(cmd, args, opts);
  if (!r.ok) {
    const e = new Error(`${cmd} failed: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ')}`);
    e.status = 500; throw e;
  }
  return r;
}

// Long-running command; each output line goes to onLine.
function runLogged(cmd, args, opts = {}, onLine = () => {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, uid: opts.uid, gid: opts.gid, env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', ...(opts.env || {}) } });
    let buf = '';
    const feed = (d) => { buf += d; const lines = buf.split('\n'); buf = lines.pop(); lines.filter(Boolean).forEach(onLine); };
    child.stdout.on('data', feed); child.stderr.on('data', feed);
    child.on('error', (e) => { onLine(`error: ${e.message}`); resolve(false); });
    child.on('close', (code) => { if (buf) onLine(buf); resolve(code === 0); });
  });
}

async function which(cmd) {
  const r = await run('sh', ['-c', 'command -v "$1"', 'sh', cmd]);
  return r.ok ? r.stdout.trim() : null;
}

module.exports = { run, must, runLogged, which };
