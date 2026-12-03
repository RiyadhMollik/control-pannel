'use strict';
const { execFile, spawn } = require('child_process');

// Run a command with an argument array (never through a shell).
function run(cmd, args = [], opts = {}) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, {
      timeout: opts.timeout || 15000,
      maxBuffer: opts.maxBuffer || 8 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C', ...(opts.env || {}) },
      cwd: opts.cwd,
    }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || (err && err.code === 'ENOENT' ? `${cmd}: command not found` : '')),
      });
    });
    if (opts.input !== undefined) { child.stdin.end(opts.input); }
  });
}

// Long-running command whose output is collected into a log (used for installs).
function runLogged(cmd, args, opts = {}, onLine = () => {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: { ...process.env, ...(opts.env || {}) } });
    const feed = (d) => String(d).split('\n').filter(Boolean).forEach(onLine);
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    child.on('error', (e) => { onLine(`error: ${e.message}`); resolve(false); });
    child.on('close', (code) => resolve(code === 0));
  });
}

async function which(cmd) {
  const r = await run('sh', ['-c', 'command -v "$1"', 'sh', cmd]);
  return r.ok ? r.stdout.trim() : null;
}

module.exports = { run, runLogged, which };
