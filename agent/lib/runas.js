'use strict';
// Runs agent/helper/userop.js as a hosting account (its uid/gid, no supplementary groups, its HOME).
const { spawn } = require('child_process');
const path = require('path');
const linux = require('./linux');

const HELPER = path.join(__dirname, '..', 'helper', 'userop.js');

function httpError(status, msg) { const e = new Error(msg); e.status = status; return e; }

// Returns the child process; the caller wires stdin/stdout. `done` resolves with the JSON result
// (or undefined for streaming ops) and rejects with the helper's error.
function spawnAs(account, op, args = {}, { timeout = 15 * 60 * 1000 } = {}) {
  const id = linux.ids(account);
  if (!id || id.uid < 1000) throw httpError(404, 'No such account');
  const home = linux.homeOf(account);
  const child = spawn(process.execPath, [HELPER], {
    uid: id.uid, gid: id.gid, cwd: home,
    env: {
      HOME: home, USER: account, LOGNAME: account, LANG: 'C.UTF-8',
      PATH: '/usr/local/bin:/usr/bin:/bin',
      GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'https:http:ssh:git', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new',
      CP_REQ: Buffer.from(JSON.stringify({ op, args })).toString('base64'),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (d) => { if (err.length < 65536) err += d; });
  const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
  child.done = new Promise((resolve, reject) => {
    child.on('error', (e) => { clearTimeout(timer); reject(httpError(500, e.message)); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) return resolve();
      let parsed = null;
      try { parsed = JSON.parse(err.trim().split('\n').pop()); } catch { /* not JSON */ }
      if (parsed && parsed.error) return reject(httpError(parsed.status || 500, parsed.error));
      return reject(httpError(500, signal ? `Operation timed out (${op})` : `Operation failed (${op}): ${err.trim().slice(-300)}`));
    });
  });
  return child;
}

// Simple call: JSON in, JSON out. `input` (string/Buffer) goes to stdin.
async function runAs(account, op, args = {}, { input, timeout } = {}) {
  const child = spawnAs(account, op, args, { timeout });
  const chunks = [];
  child.stdout.on('data', (d) => chunks.push(d));
  child.stdin.on('error', () => {});
  child.stdin.end(input === undefined ? '' : input);
  await child.done;
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text).result : undefined;
}

module.exports = { spawnAs, runAs };
