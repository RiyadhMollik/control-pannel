'use strict';
// Runs agent/helper/secop.js as a hosting account, or as root for root's own SSH keys.
const { spawn } = require('child_process');
const path = require('path');
const linux = require('./linux');

const HELPER = path.join(__dirname, '..', 'helper', 'secop.js');
function httpError(status, msg) { return Object.assign(new Error(msg), { status }); }

function runSec(user, op, args = {}, { input = '', timeout = 120000 } = {}) {
  const id = linux.ids(user);
  if (!id || (user !== 'root' && id.uid < 1000)) return Promise.reject(httpError(404, 'No such account'));
  const home = user === 'root' ? '/root' : linux.homeOf(user);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HELPER], {
      ...(user === 'root' ? {} : { uid: id.uid, gid: id.gid }), cwd: home,
      env: { HOME: home, USER: user, LOGNAME: user, PATH: '/usr/local/bin:/usr/bin:/bin', CP_REQ: Buffer.from(JSON.stringify({ op, args })).toString('base64') },
    });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { if (err.length < 65536) err += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.on('error', (e) => { clearTimeout(timer); reject(httpError(500, e.message)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) { try { return resolve(JSON.parse(out).result); } catch { return reject(httpError(500, 'Bad reply from the helper')); } }
      let p = null; try { p = JSON.parse(err.trim().split('\n').pop()); } catch { /* not JSON */ }
      return reject(httpError((p && p.status) || 500, (p && p.error) || `Operation failed (${op})`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
}

module.exports = { runSec };
