#!/usr/bin/env node
'use strict';
// SSH key and password-file operations, run AS THE ACCOUNT (or as root for root's own ~/.ssh).
// Request: env CP_REQ = base64(JSON {op, args}); secrets (private keys, passphrases) arrive on stdin as JSON.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const HOME = process.env.HOME;
const SSH = path.join(HOME, '.ssh');
const AUTH = path.join(SSH, 'authorized_keys');
const ASKPASS = path.join(__dirname, 'askpass.sh');
const NOT_KEYS = new Set(['authorized_keys', 'authorized_keys2', 'known_hosts', 'known_hosts.old', 'config', 'environment', 'rc']);
const KEY_LINE = /^(ssh-(?:rsa|ed25519)|ecdsa-sha2-nistp(?:256|384|521)|sk-(?:ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com) ([A-Za-z0-9+/]{40,}={0,3})(?: ([^\r\n]*))?$/;

function fail(status, message) { throw Object.assign(new Error(message), { status }); }
function readStdin(limit = 256 * 1024) {
  return new Promise((ok, bad) => {
    const chunks = []; let n = 0;
    process.stdin.on('data', (c) => { n += c.length; if (n > limit) bad(Object.assign(new Error('Too much data'), { status: 413 })); else chunks.push(c); });
    process.stdin.on('end', () => ok(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', bad);
  });
}
function keygen(args, pass = '') {
  return new Promise((ok) => {
    const c = execFile('ssh-keygen', args, { cwd: SSH, timeout: 120000,
      env: { PATH: process.env.PATH, HOME, LC_ALL: 'C', DISPLAY: ':none', SSH_ASKPASS: ASKPASS, SSH_ASKPASS_REQUIRE: 'force', CP_KEY_PASS: pass } },
    (err, stdout, stderr) => ok({ ok: !err, stdout: String(stdout), stderr: String(stderr) }));
    c.stdin.end();
  });
}

// ~/.ssh must be a real folder of ours: a link would let writes land somewhere else.
function ensureDir() {
  let st; try { st = fs.lstatSync(SSH); } catch { fs.mkdirSync(SSH, { mode: 0o700 }); return; }
  if (!st.isDirectory()) fail(400, '~/.ssh is not a normal folder');
  if (st.mode & 0o077) fs.chmodSync(SSH, 0o700);
}
function checkName(name) {
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/.test(name) || NOT_KEYS.has(name) || name.endsWith('.pub')) fail(400, 'Use letters, digits, dots, dashes and underscores for the key name');
  return path.join(SSH, name);
}
// Reads a regular file only (never through a link), with a size cap.
function readPlain(file, max = 1024 * 1024) {
  let fd; try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); } catch (e) { if (e.code === 'ENOENT') return null; fail(400, `Cannot read ${path.basename(file)}`); }
  try { const st = fs.fstatSync(fd); if (!st.isFile() || st.size > max) fail(400, `Cannot read ${path.basename(file)}`); return fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
}
function writeAtomic(file, text, mode) {
  const tmp = `${file}.cp-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode, flag: 'wx' });
  fs.chmodSync(tmp, mode); // the umask is 077
  fs.renameSync(tmp, file);
}
function parsePublic(text) {
  const line = String(text || '').trim();
  const m = line.match(KEY_LINE);
  return m ? { type: m[1], blob: m[2], comment: (m[3] || '').slice(0, 200), line } : null;
}
// authorized_keys lines may start with options: find the key type wherever it is.
function lineBlob(line) { const m = line.match(/(?:^|\s)(?:ssh-(?:rsa|ed25519|dss)|ecdsa-sha2-\S+|sk-\S+@openssh\.com)\s+([A-Za-z0-9+/]+=*)/); return line.trim().startsWith('#') || !m ? null : m[1]; }
function authLines() { return (readPlain(AUTH) || '').split('\n'); }
function fingerprint(blob) { return `SHA256:${require('crypto').createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/, '')}`; }
function writeAuth(lines) { const t = lines.join('\n').replace(/\n+$/, ''); writeAtomic(AUTH, t ? `${t}\n` : '', 0o600); }

const OPS = {
  async list() {
    ensureDir();
    const names = fs.readdirSync(SSH); const keys = new Map(); const authorized = new Map(); const known = new Set();
    for (const l of authLines()) { const b = lineBlob(l); if (b) authorized.set(b, l.trim()); }
    for (const n of names) {
      const base = n.endsWith('.pub') ? n.slice(0, -4) : n;
      if (NOT_KEYS.has(base) || !/^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/.test(base) || /\.cp-\d+$/.test(base)) continue;
      let text; try { text = readPlain(path.join(SSH, n), 64 * 1024); } catch { continue; }
      if (text === null) continue;
      const k = keys.get(base) || { name: base, hasPrivate: false, hasPublic: false };
      if (n.endsWith('.pub')) {
        const p = parsePublic(text); if (!p) continue;
        Object.assign(k, { hasPublic: true, type: p.type, comment: p.comment, fingerprint: fingerprint(p.blob), authorized: authorized.has(p.blob) });
        known.add(p.blob);
      } else if (/^-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) k.hasPrivate = true; else continue;
      keys.set(base, k);
    }
    // Keys authorized by hand, with no matching file here.
    const others = [...authorized].filter(([blob]) => !known.has(blob)).map(([blob, line]) => ({ fingerprint: fingerprint(blob), comment: line.slice(line.indexOf(blob) + blob.length).trim().slice(0, 200), options: !KEY_LINE.test(line) }));
    return { keys: [...keys.values()].sort((a, b) => a.name.localeCompare(b.name)), others };
  },
  async generate({ name, type, bits }) {
    const { passphrase = '' } = JSON.parse(await readStdin() || '{}');
    ensureDir(); const f = checkName(name);
    if (fs.existsSync(f) || fs.existsSync(`${f}.pub`)) fail(409, 'A key with that name already exists');
    const r = await keygen(['-q', '-t', type, ...(type === 'rsa' ? ['-b', String(bits || 4096)] : []), '-C', `${process.env.USER}@${require('os').hostname()}`, '-f', f], passphrase);
    if (!r.ok) { for (const x of [f, `${f}.pub`]) fs.rmSync(x, { force: true }); fail(400, `Could not create the key: ${(r.stderr || r.stdout).trim().split('\n').pop()}`); }
    return { name, public: (readPlain(`${f}.pub`) || '').trim() };
  },
  async import({ name }) {
    const { private: priv = '', public: pub = '', passphrase = '' } = JSON.parse(await readStdin() || '{}');
    ensureDir(); const f = checkName(name);
    if (fs.existsSync(f) || fs.existsSync(`${f}.pub`)) fail(409, 'A key with that name already exists');
    if (!priv.trim() && !pub.trim()) fail(400, 'Paste a public key, a private key, or both');
    let given = null;
    if (pub.trim()) {
      given = parsePublic(pub); if (!given) fail(400, 'That is not a public key in OpenSSH format (one line, starting with ssh-ed25519, ssh-rsa or ecdsa-sha2-…)');
      const r = await new Promise((ok) => { const c = execFile('ssh-keygen', ['-l', '-f', '-'], { timeout: 10000 }, (e) => ok(!e)); c.stdin.on('error', () => {}); c.stdin.end(`${given.line}\n`); });
      if (!r) fail(400, 'The public key is damaged or incomplete');
    }
    if (priv.trim()) {
      if (/^PuTTY-User-Key-File/.test(priv.trim())) fail(400, 'This is a PuTTY key. In PuTTYgen choose Conversions, Export OpenSSH key, and import that file.');
      if (!/^-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(priv.trim())) fail(400, 'That is not a private key in OpenSSH or PEM format');
      const tmp = path.join(SSH, `${name}.cp-${process.pid}`);
      try {
        fs.writeFileSync(tmp, `${priv.replace(/\r/g, '').trim()}\n`, { mode: 0o600, flag: 'wx' });
        const r = await keygen(['-y', '-f', tmp], passphrase);
        if (!r.ok) fail(400, passphrase ? 'The private key could not be opened with that passphrase' : 'The private key could not be read. If it has a passphrase, enter it.');
        const derived = parsePublic(r.stdout.trim().split('\n').pop());
        if (!derived) fail(400, 'That kind of private key is not supported');
        if (given && given.blob !== derived.blob) fail(400, 'The public key does not belong to that private key');
        given = given || derived;
        fs.renameSync(tmp, f);
      } finally { fs.rmSync(tmp, { force: true }); }
    }
    writeAtomic(`${f}.pub`, `${given.line}\n`, 0o644);
    return { name };
  },
  async read({ name, part }) {
    const f = checkName(name); const text = readPlain(part === 'private' ? f : `${f}.pub`, 64 * 1024);
    if (text === null) fail(404, 'No such key');
    return { name, part, content: text };
  },
  async authorize({ name, on }) {
    ensureDir(); const p = parsePublic(readPlain(`${checkName(name)}.pub`, 64 * 1024));
    if (!p) fail(404, 'This key has no public part to authorize');
    const lines = authLines().filter((l) => lineBlob(l) !== p.blob);
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    if (on) lines.push(p.line);
    writeAuth(lines);
    return { name, authorized: on };
  },
  async deauthorizeOther({ fingerprint: fp }) {
    ensureDir(); const before = authLines(); const lines = before.filter((l) => { const b = lineBlob(l); return !b || fingerprint(b) !== fp; });
    if (lines.length === before.length) fail(404, 'That key is not authorized');
    writeAuth(lines); return {};
  },
  async delete({ name }) {
    const f = checkName(name); let n = 0;
    const pub = (() => { try { return parsePublic(readPlain(`${f}.pub`, 64 * 1024)); } catch { return null; } })();
    if (pub && authLines().some((l) => lineBlob(l) === pub.blob)) writeAuth(authLines().filter((l) => lineBlob(l) !== pub.blob));
    for (const x of [f, `${f}.pub`]) { try { fs.unlinkSync(x); n++; } catch (e) { if (e.code !== 'ENOENT') throw e; } }
    if (!n) fail(404, 'No such key');
    return {};
  },
  // Leech Protection: switch a Directory Privacy user off (its hash is made unusable) or on again.
  async passwdLock({ dir, user, lock }) {
    const file = path.join(HOME, '.htpasswds', path.normalize(`/${dir}`), 'passwd');
    if (!fs.realpathSync(path.dirname(file)).startsWith(`${fs.realpathSync(HOME)}/`)) fail(403, 'Path is outside your home directory');
    const text = readPlain(file); if (text === null) fail(404, 'That folder has no users');
    let hit = false;
    const next = text.split('\n').map((l) => {
      const i = l.indexOf(':'); if (i < 0 || l.slice(0, i) !== user) return l;
      const h = l.slice(i + 1); if (lock === h.startsWith('!')) return l;
      hit = true; return `${user}:${lock ? `!${h}` : h.slice(1)}`;
    }).join('\n');
    if (hit) { const st = fs.statSync(file); writeAtomic(file, next, st.mode & 0o777); }
    return { changed: hit };
  },
  async passwdUsers({ dir }) {
    const text = readPlain(path.join(HOME, '.htpasswds', path.normalize(`/${dir}`), 'passwd')) || '';
    return text.split('\n').filter((l) => l.includes(':')).map((l) => ({ user: l.split(':')[0], locked: l.split(':')[1].startsWith('!') }));
  },
};

(async () => {
  let req; try { req = JSON.parse(Buffer.from(process.env.CP_REQ || '', 'base64').toString('utf8')); } catch { req = {}; }
  delete process.env.CP_REQ;
  process.umask(0o077);
  try {
    if (!HOME || (process.getuid() === 0 && HOME !== '/root')) fail(500, 'helper must not run as root');
    if (!Object.hasOwn(OPS, req.op)) fail(400, 'unknown helper op');
    process.stdout.write(JSON.stringify({ result: await OPS[req.op](req.args || {}) }));
  } catch (e) {
    process.stderr.write(JSON.stringify({ error: e.message, status: e.status || 500 }));
    process.exitCode = 3;
  }
})();
