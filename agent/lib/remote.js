'use strict';
// Runs commands on another server over SSH for the Transfer Tool. The host key must be one the
// administrator has confirmed; the password or key is only held in memory (and a root-only file for the
// time of one connection) and is never stored or logged.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { run } = require('../../shared/exec');
const { tmpDir } = require('./acctbackup');

const ASKPASS = path.join(__dirname, '..', 'helper', 'askpass.sh');
const bad = (status, msg, field) => Object.assign(new Error(msg), { status, field });

// The keys a server presents: [{ type, fingerprint, line }].
async function hostKeys(host, port) {
  const r = await run('ssh-keyscan', ['-T', '10', '-p', String(port), '-t', 'ed25519,ecdsa,rsa', '--', host], { timeout: 45000 });
  const out = [];
  for (const l of r.stdout.split('\n')) {
    const m = l.match(/^(\S+) (ssh-ed25519|ecdsa-sha2-nistp\d+|ssh-rsa) ([A-Za-z0-9+/=]+)$/); if (!m) continue;
    out.push({ type: m[2], fingerprint: `SHA256:${crypto.createHash('sha256').update(Buffer.from(m[3], 'base64')).digest('base64').replace(/=+$/, '')}`, line: l });
  }
  if (!out.length) throw bad(502, `No SSH server answered at ${host} port ${port}`, 'host');
  return out;
}

// Opens a session: { exec(command, { stdout, maxBytes, timeout }) , close() }.
async function connect({ host, port, user, password, privatekey, fingerprints }) {
  const keys = (await hostKeys(host, port)).filter((k) => fingerprints.includes(k.fingerprint));
  if (!keys.length) throw bad(409, 'The server\'s host key is not the one you confirmed. Someone may be intercepting the connection: check the fingerprint again.', 'host');
  const dir = tmpDir('ssh'); const known = path.join(dir, 'known_hosts');
  fs.writeFileSync(known, `${keys.map((k) => k.line).join('\n')}\n`, { mode: 0o600 });
  const idFile = path.join(dir, 'id');
  if (privatekey) fs.writeFileSync(idFile, `${privatekey.replace(/\r/g, '').trim()}\n`, { mode: 0o600 });
  const base = ['-F', '/dev/null', '-T', '-p', String(port), '-l', user, '-o', `UserKnownHostsFile=${known}`, '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no',
    '-o', `HostKeyAlgorithms=${keys.flatMap((k) => (k.type === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256'] : [k.type])).join(',')}`,
    '-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=30', '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', '-o', 'ControlMaster=no', '-o', 'IdentityAgent=none', '-o', 'LogLevel=ERROR', '-o', 'NumberOfPasswordPrompts=1',
    ...(privatekey ? ['-i', idFile, '-o', 'IdentitiesOnly=yes', '-o', 'PreferredAuthentications=publickey'] : ['-o', 'PubkeyAuthentication=no', '-o', 'PreferredAuthentications=password,keyboard-interactive'])];
  return {
    // `command` is built only from fixed text and names checked by the caller.
    exec(command, { stdout = null, maxBytes = 16 * 1024 * 1024, timeout = 120000 } = {}) {
      return new Promise((ok, fail) => {
        const c = spawn('ssh', [...base, '--', host, user === 'root' ? command : `sudo -n sh -c '${command.replace(/'/g, "'\\''")}'`], {
          stdio: ['ignore', 'pipe', 'pipe'], cwd: '/',
          env: { PATH: '/usr/bin:/bin', HOME: dir, LC_ALL: 'C', SSH_ASKPASS: ASKPASS, SSH_ASKPASS_REQUIRE: 'force', CP_KEY_PASS: password || '' },
        });
        let err = ''; let size = 0; let text = []; let why = null;
        const stop = (e) => { why = why || e; c.kill('SIGKILL'); };
        const timer = setTimeout(() => stop(bad(504, 'The other server took too long')), timeout);
        c.stderr.on('data', (d) => { if (err.length < 8000) err += d; });
        c.stdout.on('data', (d) => { size += d.length; if (size > maxBytes) stop(bad(413, 'The other server sent more data than fits here')); else if (!stdout) text.push(d); });
        let written = Promise.resolve();
        if (stdout) { written = new Promise((r) => { stdout.once('finish', r); stdout.once('error', (e) => { stop(e); r(); }); }); c.stdout.pipe(stdout); }
        c.on('error', (e) => { why = why || e; });
        c.on('close', async (code) => {
          clearTimeout(timer); if (stdout && (why || code !== 0)) stdout.destroy(); else await written;
          if (why) return fail(why);
          if (code === 0) return ok(Buffer.concat(text).toString('utf8'));
          const last = err.trim().split('\n').pop().slice(0, 300);
          return fail(/permission denied/i.test(last) ? bad(403, 'The other server refused this login') : bad(502, `The other server: ${last || (code === 255 ? 'closed the connection during login' : `command failed (${code})`)}`));
        });
      });
    },
    close() { fs.rmSync(dir, { recursive: true, force: true }); },
  };
}
module.exports = { hostKeys, connect };
