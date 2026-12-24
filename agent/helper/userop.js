#!/usr/bin/env node
'use strict';
// Runs AS THE HOSTING ACCOUNT (uid/gid set by the agent). Performs one file/image/git operation
// inside the account's home directory and prints a JSON result (or streams file data).
// Request: env CP_REQ = base64(JSON {op, args}). Data in/out: stdin/stdout.
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

const HOME = process.env.HOME;
const MAX_READ = 5 * 1024 * 1024;

function fail(status, message) { const e = new Error(message); e.status = status; throw e; }
function out(obj) { process.stdout.write(JSON.stringify({ ok: true, result: obj })); }

// Resolve a home-relative path, refusing anything that escapes the home directory
// (including through symlinks). `mustExist` false allows the last component to be new.
function resolve(rel, { mustExist = true } = {}) {
  if (typeof rel !== 'string' || rel.includes('\0')) fail(400, 'Invalid path');
  const clean = path.normalize(`/${rel}`).replace(/\/+$/, '') || '/';
  const full = path.join(HOME, clean);
  const homeReal = fs.realpathSync(HOME);
  let real;
  try { real = fs.realpathSync(full); } catch (e) {
    if (e.code !== 'ENOENT' || mustExist) fail(404, `Not found: ${clean}`);
    // Check the nearest existing ancestor: the missing parts below it cannot be symlinks.
    let anc = path.dirname(full); let ancReal = null;
    while (ancReal === null) {
      try { ancReal = fs.realpathSync(anc); } catch (e2) { if (e2.code !== 'ENOENT' || anc === '/') fail(404, `Not found: ${clean}`); anc = path.dirname(anc); }
    }
    if (ancReal !== homeReal && !ancReal.startsWith(`${homeReal}/`)) fail(403, 'Path is outside your home directory');
    return { full, rel: clean };
  }
  if (real !== homeReal && !real.startsWith(`${homeReal}/`)) fail(403, 'Path is outside your home directory');
  return { full, rel: clean, real };
}
const relOf = (full) => `/${path.relative(HOME, full)}`.replace(/\/$/, '') || '/';
function checkName(name) {
  if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[/\0]/.test(name) || name.length > 255) fail(400, `Invalid name: ${name}`);
  return name;
}
function isRoot(r) { return r.rel === '/'; }

function entry(dir, name) {
  const full = path.join(dir, name);
  const l = fs.lstatSync(full);
  let st = l; let target = null;
  if (l.isSymbolicLink()) { target = fs.readlinkSync(full); try { st = fs.statSync(full); } catch { st = l; } }
  return {
    name, type: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : l.isSymbolicLink() ? 'link' : 'other',
    link: l.isSymbolicLink(), target, size: st.size, mode: (st.mode & 0o7777).toString(8).padStart(4, '0'), mtime: st.mtimeMs,
    mime: mime(name),
  };
}
const MIME = { html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', json: 'application/json', php: 'application/x-httpd-php',
  txt: 'text/plain', md: 'text/markdown', xml: 'text/xml', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', ico: 'image/x-icon', zip: 'application/zip', gz: 'application/gzip', tgz: 'application/gzip',
  tar: 'application/x-tar', bz2: 'application/x-bzip2', pdf: 'application/pdf', sql: 'text/x-sql', py: 'text/x-python', sh: 'text/x-shellscript',
  htaccess: 'text/plain', ini: 'text/plain', log: 'text/plain', yml: 'text/yaml', yaml: 'text/yaml', mp4: 'video/mp4', mp3: 'audio/mpeg', woff2: 'font/woff2' };
function mime(name) { const ext = name.startsWith('.') && !name.slice(1).includes('.') ? name.slice(1) : path.extname(name).slice(1).toLowerCase(); return MIME[ext] || 'application/octet-stream'; }

function run(cmd, args, opts = {}) {
  return new Promise((ok) => {
    execFile(cmd, args, { cwd: opts.cwd || HOME, timeout: opts.timeout || 600000, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, CP_REQ: '' } },
      (err, stdout, stderr) => ok({ ok: !err, code: err ? err.code : 0, stdout: String(stdout), stderr: String(stderr) }));
  });
}
async function must(cmd, args, opts) {
  const r = await run(cmd, args, opts);
  if (!r.ok) fail(500, `${cmd}: ${(r.stderr || r.stdout).trim().split('\n').slice(-2).join(' ') || 'failed'}`);
  return r;
}
function uniqueName(dir, name) {
  if (!fs.existsSync(path.join(dir, name))) return name;
  const ext = path.extname(name); const base = name.slice(0, name.length - ext.length);
  for (let i = 1; ; i++) { const n = `${base} (${i})${ext}`; if (!fs.existsSync(path.join(dir, n))) return n; }
}
function copyRecursive(src, dest) { fs.cpSync(src, dest, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false }); }

// ---------- trash (~/.trash, like the familiar File Manager) ----------
const TRASH = path.join(HOME, '.trash');
const RESTORE = path.join(TRASH, '.trash_restore');
function readRestore() { try { return JSON.parse(fs.readFileSync(RESTORE, 'utf8')); } catch { return {}; } }
function writeRestore(m) { fs.writeFileSync(RESTORE, JSON.stringify(m)); }

// ---------- Directory Privacy (.htaccess + ~/.htpasswds) ----------
const BEGIN = '# BEGIN Directory Privacy (managed by the control panel)';
const END = '# END Directory Privacy';
function privacyPaths(r) {
  const sub = r.rel === '/' ? '' : r.rel;
  return { htaccess: path.join(r.full, '.htaccess'), passwdDir: path.join(HOME, '.htpasswds', sub), passwd: path.join(HOME, '.htpasswds', sub, 'passwd') };
}
function readPrivacy(r) {
  const p = privacyPaths(r);
  const ht = fs.existsSync(p.htaccess) ? fs.readFileSync(p.htaccess, 'utf8') : '';
  const i = ht.indexOf(BEGIN);
  const enabled = i >= 0;
  const name = enabled ? ((ht.slice(i).match(/AuthName "([^"]*)"/) || [])[1] || '') : '';
  const users = fs.existsSync(p.passwd) ? fs.readFileSync(p.passwd, 'utf8').split('\n').filter(Boolean).map((l) => l.split(':')[0]) : [];
  return { enabled, name, users };
}
function writePrivacyBlock(r, enabled, name) {
  const p = privacyPaths(r);
  let ht = fs.existsSync(p.htaccess) ? fs.readFileSync(p.htaccess, 'utf8') : '';
  const s = ht.indexOf(BEGIN); const e = ht.indexOf(END);
  if (s >= 0 && e > s) ht = ht.slice(0, s) + ht.slice(e + END.length).replace(/^\n/, '');
  if (enabled) {
    if (/["\r\n\\]/.test(name)) fail(400, 'The name cannot contain quotes or line breaks');
    if (/["\r\n\\]/.test(p.passwd)) fail(400, 'Folders whose names contain quotes or line breaks cannot be protected');
    fs.mkdirSync(p.passwdDir, { recursive: true });
    if (!fs.existsSync(p.passwd)) fs.writeFileSync(p.passwd, '', { mode: 0o640 });
    ht = `${BEGIN}\nAuthType Basic\nAuthName "${name || 'Protected'}"\nAuthUserFile "${p.passwd}"\nRequire valid-user\n${END}\n${ht}`;
  }
  if (ht.trim()) fs.writeFileSync(p.htaccess, ht, { mode: 0o644 }); else if (fs.existsSync(p.htaccess)) fs.rmSync(p.htaccess);
}

// ---------- managed .htaccess blocks (Redirects, Hotlink, Indexes, Error Pages, MIME Types) ----------
const blockMarks = (tag) => {
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(tag)) fail(400, 'Invalid block');
  return [`# BEGIN cp-${tag} (managed by the control panel)`, `# END cp-${tag}`];
};
function readBlock(file, tag) {
  const [b, e] = blockMarks(tag);
  const ht = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const i = ht.indexOf(b); const j = ht.indexOf(e);
  return { ht, i, j, b, e, body: i >= 0 && j > i ? ht.slice(i + b.length + 1, j).replace(/\n$/, '') : null };
}

// ---------- Git ----------
async function gitInfo(full) {
  const g = (args) => run('git', ['-C', full, ...args]);
  const [branch, head, remote, status] = await Promise.all([
    g(['rev-parse', '--abbrev-ref', 'HEAD']), g(['log', '-1', '--format=%H%x00%an%x00%ae%x00%at%x00%s']),
    g(['config', '--get', 'remote.origin.url']), g(['status', '--porcelain']),
  ]);
  const [sha, author, email, time, subject] = head.ok ? head.stdout.trim().split('\0') : [];
  return { branch: branch.ok ? branch.stdout.trim() : null, head: sha ? { sha, author, email, time: Number(time) * 1000, subject } : null,
    remote: remote.ok ? remote.stdout.trim() : null, dirty: status.ok && status.stdout.trim() !== '', deployable: fs.existsSync(path.join(full, '.cpanel.yml')) };
}

// ---------- Web Disk: like resolve(), but inside the login's own folder ----------
// `item` is the thing itself (a link is not followed): for removing, moving and writing.
function dav(base, p, { item = false } = {}) {
  const b = resolve(base); const inside = (real) => real === b.real || real.startsWith(`${b.real === '/' ? '' : b.real}/`);
  if (typeof p !== 'string' || p.includes('\0')) fail(400, 'Invalid path');
  const rel = path.posix.normalize(`/${p}`).replace(/(.)\/$/, '$1');
  if (!item) { const r = resolve(path.posix.join(b.rel, rel)); if (!inside(r.real)) fail(403, 'Outside this Web Disk'); return { full: r.real, rel }; }
  if (rel === '/') fail(403, 'The Web Disk itself cannot be changed');
  let parent; try { parent = resolve(path.posix.join(b.rel, path.posix.dirname(rel))); } catch (e) { fail(e.status === 404 ? 409 : e.status || 500, 'The folder does not exist'); }
  if (!inside(parent.real)) fail(403, 'Outside this Web Disk');
  if (!fs.statSync(parent.real).isDirectory()) fail(409, 'The folder does not exist');
  const full = path.join(parent.real, checkName(path.posix.basename(rel))); let st = null; try { st = fs.lstatSync(full); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return { full, rel, st };
}
const davEntry = (full, rel) => ({ ...entry(path.dirname(full), path.basename(full)), path: rel, name: path.posix.basename(rel) || '/', mime: mime(path.posix.basename(rel)) });

const OPS = {
  async davStat({ base, path: p }) { const r = dav(base, p); return davEntry(r.full, r.rel); },
  async davList({ base, path: p }) {
    const r = dav(base, p); const all = [davEntry(r.full, r.rel)]; if (all[0].type !== 'dir') return all;
    for (const n of fs.readdirSync(r.full)) { // links that lead out of the folder and odd files are not shown
      try { const rel = path.posix.join(r.rel, n); const x = dav(base, rel); const e = davEntry(x.full, rel); if (e.type === 'dir' || e.type === 'file') all.push(e); } catch { /* cannot be opened anyway */ }
    }
    return all;
  },
  async davGet({ base, path: p, start, end }) {
    const r = dav(base, p); if (!fs.statSync(r.full).isFile()) fail(400, 'Not a file');
    await new Promise((ok, bad) => { const rs = fs.createReadStream(r.full, { start: start || 0, ...(end === undefined || end === null ? {} : { end }) }); rs.pipe(process.stdout); rs.on('end', ok); rs.on('error', bad); });
  },
  async davPut({ base, path: p }) { // data on stdin, followed by a mark that says it is complete
    const r = dav(base, p, { item: true }); if (r.st && !r.st.isFile()) fail(r.st.isDirectory() ? 405 : 403, 'Only files can be written');
    const tmp = path.join(path.dirname(r.full), `.cp-upload-${process.pid}`); const END = '\nCP-DONE'; let tail = Buffer.alloc(0);
    const fh = await fs.promises.open(tmp, 'wx', r.st ? r.st.mode & 0o777 : 0o644);
    try {
      for await (const c of process.stdin) { tail = Buffer.concat([tail, c]); if (tail.length > END.length) { await fh.writeFile(tail.subarray(0, tail.length - END.length)); tail = tail.subarray(tail.length - END.length); } }
      if (tail.toString('latin1') !== END) fail(400, 'The upload was not complete');
      await fh.close(); fs.renameSync(tmp, r.full);
    } catch (e) { await fh.close().catch(() => {}); fs.rmSync(tmp, { force: true }); throw e; }
    const st = fs.statSync(r.full); return { created: !r.st, size: st.size, mtime: st.mtimeMs };
  },
  async davMkdir({ base, path: p }) { const r = dav(base, p, { item: true }); if (r.st) fail(405, 'It already exists'); fs.mkdirSync(r.full); return {}; },
  async davDelete({ base, path: p }) { const r = dav(base, p, { item: true }); if (!r.st) fail(404, 'Not found'); fs.rmSync(r.full, { recursive: true, force: true }); return {}; },
  async davMove(a) { return davTransfer(a, (from, to) => fs.renameSync(from, to)); },
  async davCopy(a) { return davTransfer(a, copyRecursive, true); },
  async list({ path: p, hidden = true }) {
    const r = resolve(p);
    if (!fs.statSync(r.full).isDirectory()) fail(400, 'Not a folder');
    const names = fs.readdirSync(r.full).filter((n) => hidden || !n.startsWith('.'));
    const items = [];
    for (const n of names) { try { items.push(entry(r.full, n)); } catch { /* vanished */ } }
    items.sort((a, b) => (a.type === 'dir') === (b.type === 'dir') ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1);
    return { path: r.rel, items };
  },
  async tree({ path: p }) { // folders only, one level
    const r = resolve(p);
    return fs.readdirSync(r.full, { withFileTypes: true }).filter((d) => d.isDirectory() || (d.isSymbolicLink() && (() => { try { return fs.statSync(path.join(r.full, d.name)).isDirectory(); } catch { return false; } })()))
      .map((d) => d.name).sort((a, b) => a.localeCompare(b));
  },
  async read({ path: p }) {
    const r = resolve(p);
    const st = fs.statSync(r.full);
    if (!st.isFile()) fail(400, 'Not a file');
    if (st.size > MAX_READ) fail(413, 'This file is too large to edit here (limit 5 MB). Download it instead.');
    const buf = fs.readFileSync(r.full);
    const binary = buf.subarray(0, 8000).includes(0);
    return { path: r.rel, size: st.size, mtime: st.mtimeMs, binary, content: binary ? null : buf.toString('utf8') };
  },
  async write({ path: p, mtime }) { // content on stdin
    const r = resolve(p, { mustExist: false });
    if (mtime && r.real && Math.abs(fs.statSync(r.full).mtimeMs - mtime) > 1) fail(409, 'The file changed on disk since you opened it. Reload it before saving.');
    const data = await readStdin(MAX_READ * 2);
    const tmp = path.join(path.dirname(r.full), `.${path.basename(r.full)}.cp-${process.pid}`);
    const mode = r.real ? fs.statSync(r.full).mode & 0o7777 : 0o644;
    fs.writeFileSync(tmp, data, { mode });
    fs.renameSync(tmp, r.full);
    return { path: r.rel, size: data.length, mtime: fs.statSync(r.full).mtimeMs };
  },
  async upload({ dir, name, overwrite = false }) { // data on stdin
    const d = resolve(dir);
    checkName(name);
    const target = path.join(d.full, overwrite ? name : uniqueName(d.full, name));
    if (overwrite && fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) fail(400, 'Refusing to overwrite a symbolic link');
    const tmp = path.join(d.full, `.cp-upload-${process.pid}`);
    await new Promise((ok, bad) => {
      const ws = fs.createWriteStream(tmp, { mode: 0o644 });
      process.stdin.pipe(ws); ws.on('finish', ok); ws.on('error', bad); process.stdin.on('error', bad);
    });
    fs.renameSync(tmp, target);
    return { path: relOf(target), size: fs.statSync(target).size };
  },
  async download({ path: p }) { // streams the file to stdout (no JSON)
    const r = resolve(p);
    if (!fs.statSync(r.full).isFile()) fail(400, 'Not a file');
    await new Promise((ok, bad) => { const rs = fs.createReadStream(r.full); rs.pipe(process.stdout); rs.on('end', ok); rs.on('error', bad); });
    return undefined;
  },
  async stat({ path: p }) {
    const r = resolve(p);
    return { ...entry(path.dirname(r.full), path.basename(r.full)), path: r.rel };
  },
  async mkdir({ dir, name }) {
    const d = resolve(dir); checkName(name);
    const full = path.join(d.full, name);
    if (fs.existsSync(full)) fail(409, `${name} already exists`);
    fs.mkdirSync(full, { mode: 0o755 });
    return { path: relOf(full) };
  },
  async mkdirp({ path: p }) { // create a folder (and parents) inside home; returns its path
    const r = resolve(p, { mustExist: false });
    if (r.real) { if (!fs.statSync(r.full).isDirectory()) fail(409, `${r.rel} is not a folder`); return { path: r.rel }; }
    const parts = r.rel.split('/').filter(Boolean); let cur = HOME;
    for (const part of parts) {
      cur = path.join(cur, part);
      if (!fs.existsSync(cur)) fs.mkdirSync(cur, { mode: 0o755 });
      const real = fs.realpathSync(cur);
      if (real !== fs.realpathSync(HOME) && !real.startsWith(`${fs.realpathSync(HOME)}/`)) fail(403, 'Path is outside your home directory');
    }
    return { path: r.rel };
  },
  async touch({ dir, name }) {
    const d = resolve(dir); checkName(name);
    const full = path.join(d.full, name);
    if (fs.existsSync(full)) fail(409, `${name} already exists`);
    fs.writeFileSync(full, '', { mode: 0o644, flag: 'wx' });
    return { path: relOf(full) };
  },
  async rename({ path: p, name }) {
    const r = resolve(p); checkName(name);
    if (isRoot(r)) fail(400, 'Cannot rename your home directory');
    const dest = path.join(path.dirname(r.full), name);
    if (fs.existsSync(dest)) fail(409, `${name} already exists`);
    fs.renameSync(r.full, dest);
    return { path: relOf(dest) };
  },
  async copy({ paths, dest }) {
    const d = resolve(dest);
    if (!fs.statSync(d.full).isDirectory()) fail(400, 'The destination must be a folder');
    const done = [];
    for (const p of paths) {
      const r = resolve(p);
      if (isRoot(r)) fail(400, 'Cannot copy your whole home directory');
      if (`${d.full}/`.startsWith(`${r.full}/`)) fail(400, `Cannot copy ${r.rel} into itself`);
      const target = path.join(d.full, uniqueName(d.full, path.basename(r.full)));
      copyRecursive(r.full, target); done.push(relOf(target));
    }
    return { done };
  },
  async move({ paths, dest }) {
    const d = resolve(dest);
    if (!fs.statSync(d.full).isDirectory()) fail(400, 'The destination must be a folder');
    const done = [];
    for (const p of paths) {
      const r = resolve(p);
      if (isRoot(r)) fail(400, 'Cannot move your home directory');
      if (`${d.full}/`.startsWith(`${r.full}/`)) fail(400, `Cannot move ${r.rel} into itself`);
      const target = path.join(d.full, path.basename(r.full));
      if (fs.existsSync(target)) fail(409, `${path.basename(r.full)} already exists in the destination`);
      fs.renameSync(r.full, target); done.push(relOf(target));
    }
    return { done };
  },
  async trash({ paths, permanent = false }) {
    const done = [];
    if (!permanent) fs.mkdirSync(TRASH, { recursive: true, mode: 0o700 });
    const map = readRestore();
    for (const p of paths) {
      const r = resolve(p);
      if (isRoot(r) || r.full === TRASH) fail(400, `Cannot delete ${r.rel}`);
      if (permanent || r.full.startsWith(`${TRASH}/`)) { fs.rmSync(r.full, { recursive: true, force: true }); done.push(r.rel); continue; }
      const name = uniqueName(TRASH, path.basename(r.full));
      fs.renameSync(r.full, path.join(TRASH, name));
      map[name] = r.rel; done.push(r.rel);
    }
    if (!permanent) writeRestore(map);
    return { done };
  },
  async restore({ names }) {
    const map = readRestore(); const done = [];
    for (const n of names) {
      checkName(n);
      const orig = map[n]; if (!orig) fail(404, `No restore information for ${n}`);
      const dest = resolve(orig, { mustExist: false });
      if (fs.existsSync(dest.full)) fail(409, `${orig} already exists`);
      fs.mkdirSync(path.dirname(dest.full), { recursive: true });
      fs.renameSync(path.join(TRASH, n), dest.full);
      delete map[n]; done.push(orig);
    }
    writeRestore(map);
    return { done };
  },
  async emptyTrash() {
    if (fs.existsSync(TRASH)) for (const n of fs.readdirSync(TRASH)) fs.rmSync(path.join(TRASH, n), { recursive: true, force: true });
    return {};
  },
  async chmod({ paths, mode }) {
    if (!/^[0-7]{3,4}$/.test(mode)) fail(400, 'Invalid permissions');
    for (const p of paths) { const r = resolve(p); if (fs.lstatSync(r.full).isSymbolicLink()) continue; fs.chmodSync(r.full, parseInt(mode, 8)); }
    return {};
  },
  async compress({ dir, paths, name, type }) {
    const d = resolve(dir); checkName(name);
    const items = paths.map((p) => { const r = resolve(p); if (path.dirname(r.full) !== d.full) fail(400, 'Items must be in the current folder'); return path.basename(r.full); });
    const out = path.join(d.full, name);
    if (fs.existsSync(out)) fail(409, `${name} already exists`);
    if (type === 'zip') await must('zip', ['-r', '-q', '-y', out, '--', ...items], { cwd: d.full });
    else {
      const flag = { tgz: '-czf', tar: '-cf', bz2: '-cjf' }[type]; if (!flag) fail(400, 'Unknown archive type');
      await must('tar', [flag, out, '--', ...items], { cwd: d.full });
    }
    return { path: relOf(out), size: fs.statSync(out).size };
  },
  async extract({ path: p, dest }) {
    const r = resolve(p); const d = resolve(dest);
    const lower = r.full.toLowerCase();
    let list;
    if (lower.endsWith('.zip')) list = (await must('zipinfo', ['-1', r.full])).stdout.split('\n');
    else if (/\.(tar|tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz)$/.test(lower)) list = (await must('tar', ['-tf', r.full])).stdout.split('\n');
    else if (lower.endsWith('.gz')) {
      const outName = uniqueName(d.full, path.basename(r.full).slice(0, -3));
      const data = await must('gzip', ['-dc', r.full]);
      fs.writeFileSync(path.join(d.full, outName), data.stdout); return { count: 1 };
    } else fail(400, 'Unsupported archive type. Use .zip, .tar, .tar.gz, .tgz, .tar.bz2 or .gz.');
    list = list.filter(Boolean);
    if (list.some((n) => n.startsWith('/') || n.split('/').includes('..'))) fail(400, 'The archive contains unsafe paths and was not extracted');
    if (lower.endsWith('.zip')) await must('unzip', ['-o', '-q', r.full, '-d', d.full]);
    else await must('tar', ['-xf', r.full, '-C', d.full, '--no-same-owner', '--no-same-permissions']);
    return { count: list.length };
  },
  async search({ path: p, query, limit = 500 }) {
    const r = resolve(p); const q = String(query).toLowerCase(); const found = [];
    const walk = (dir, depth) => {
      if (found.length >= limit || depth > 25) return;
      let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const full = path.join(dir, e.name);
        if (e.name.toLowerCase().includes(q)) { try { found.push({ ...entry(dir, e.name), path: relOf(full) }); } catch { /* */ } }
        if (e.isDirectory() && !e.isSymbolicLink()) walk(full, depth + 1);
        if (found.length >= limit) return;
      }
    };
    walk(r.full, 0);
    return { items: found, truncated: found.length >= limit };
  },
  async du({ path: p }) {
    const r = resolve(p);
    const items = [];
    for (const n of fs.readdirSync(r.full)) {
      const full = path.join(r.full, n);
      const res = await run('du', ['-sb', '--', full]);
      let st; try { st = fs.lstatSync(full); } catch { continue; }
      items.push({ name: n, dir: st.isDirectory(), size: res.ok ? Number(res.stdout.split(/\s/)[0]) : st.size });
    }
    items.sort((a, b) => b.size - a.size);
    return { path: r.rel, items, total: items.reduce((s, x) => s + x.size, 0) };
  },

  // ---------- Images (ImageMagick) ----------
  async imageInfo({ path: p }) {
    const r = resolve(p);
    const res = await must('identify', ['-format', '%w %h %m', `${r.full}[0]`]);
    const [w, h, fmt] = res.stdout.trim().split(' ');
    return { width: Number(w), height: Number(h), format: fmt };
  },
  async imageScale({ path: p, width, height, keepOld }) {
    const r = resolve(p);
    if (keepOld) copyRecursive(r.full, path.join(path.dirname(r.full), uniqueName(path.dirname(r.full), `${path.basename(r.full, path.extname(r.full))}-original${path.extname(r.full)}`)));
    await must('convert', [r.full, '-resize', `${width}x${height}!`, r.full]);
    return OPS.imageInfo({ path: p });
  },
  async imageConvert({ path: p, format }) {
    const r = resolve(p);
    const out = path.join(path.dirname(r.full), uniqueName(path.dirname(r.full), `${path.basename(r.full, path.extname(r.full))}.${format}`));
    await must('convert', [`${r.full}[0]`, out]);
    return { path: relOf(out) };
  },
  async thumbnails({ path: p, percent }) {
    const r = resolve(p);
    const thumbs = path.join(r.full, 'thumbnails'); fs.mkdirSync(thumbs, { recursive: true });
    let n = 0;
    for (const f of fs.readdirSync(r.full)) {
      if (!/\.(jpe?g|png|gif|webp)$/i.test(f)) continue;
      await must('convert', [path.join(r.full, f), '-resize', `${percent}%`, path.join(thumbs, `tn_${f}`)]); n++;
    }
    return { count: n, path: relOf(thumbs) };
  },

  // ---------- Directory Privacy ----------
  async htGet({ dir, tag }) {
    const r = resolve(dir);
    return { body: readBlock(path.join(r.full, '.htaccess'), tag).body };
  },
  async htSet({ dir, tag }) { // block body on stdin; empty removes the block
    const r = resolve(dir, { mustExist: false });
    if (!r.real) await OPS.mkdirp({ path: dir });
    if (fs.lstatSync(r.full).isSymbolicLink() || !fs.statSync(r.full).isDirectory()) fail(400, `${r.rel} is not a folder`);
    const body = (await readStdin(256 * 1024)).toString('utf8').replace(/\s+$/, '');
    const file = path.join(r.full, '.htaccess');
    if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail(400, '.htaccess is a symbolic link');
    let { ht, i, j, b, e } = readBlock(file, tag);
    if (body.includes(e) || body.includes(b)) fail(400, 'Invalid block content');
    if (i >= 0 && j > i) ht = ht.slice(0, i) + ht.slice(j + e.length).replace(/^\n/, '');
    if (body) ht = `${b}\n${body}\n${e}\n${ht}`;
    const tmp = path.join(r.full, `.htaccess.cp-${process.pid}`);
    if (ht.trim()) {
      fs.writeFileSync(tmp, ht, { mode: 0o644 });
      if (fs.existsSync(file)) fs.chmodSync(tmp, fs.statSync(file).mode & 0o777);
      fs.renameSync(tmp, file);
    } else if (fs.existsSync(file)) fs.rmSync(file);
    return { path: r.rel };
  },
  async privacyGet({ path: p }) { const r = resolve(p); return { path: r.rel, ...readPrivacy(r) }; },
  async privacySet({ path: p, enabled, name }) { const r = resolve(p); writePrivacyBlock(r, enabled, name); return readPrivacy(r); },
  async privacyUser({ path: p, user, remove }) { // password on stdin
    const r = resolve(p); const pp = privacyPaths(r);
    if (!/^[A-Za-z0-9._@-]{1,64}$/.test(user)) fail(400, 'Invalid user name');
    fs.mkdirSync(pp.passwdDir, { recursive: true });
    if (!fs.existsSync(pp.passwd)) fs.writeFileSync(pp.passwd, '', { mode: 0o640 });
    if (remove) await must('htpasswd', ['-D', pp.passwd, user]);
    else {
      const pw = (await readStdin(1024)).toString('utf8');
      await new Promise((ok, bad) => {
        const c = spawn('htpasswd', ['-B', '-i', pp.passwd, user], { cwd: HOME });
        let err = ''; c.stderr.on('data', (d) => { err += d; });
        c.on('close', (code) => (code === 0 ? ok() : bad(Object.assign(new Error(`htpasswd: ${err.trim()}`), { status: 500 }))));
        c.stdin.end(pw);
      });
    }
    fs.chmodSync(pp.passwd, 0o640);
    return readPrivacy(r);
  },
  async privacyList() { // every folder with protection enabled
    const base = path.join(HOME, '.htpasswds'); const out = [];
    const walk = (d) => {
      let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      if (ents.some((e) => e.name === 'passwd' && e.isFile())) {
        const rel = `/${path.relative(base, d)}`.replace(/\/$/, '') || '/';
        try { const r = resolve(rel); const p = readPrivacy(r); if (p.enabled) out.push({ path: rel, ...p }); } catch { /* folder gone */ }
      }
      for (const e of ents) if (e.isDirectory()) walk(path.join(d, e.name));
    };
    walk(base);
    return out;
  },

  // ---------- Git ----------
  async gitInfo({ path: p }) { const r = resolve(p); return gitInfo(r.full); },
  async gitCreate({ path: p, cloneUrl }) {
    const r = resolve(p, { mustExist: false });
    if (cloneUrl) {
      if (fs.existsSync(r.full) && fs.readdirSync(r.full).length) fail(409, 'The folder must be empty to clone into it');
      await must('git', ['clone', '--quiet', '--', cloneUrl, r.full], { timeout: 900000 });
    } else {
      fs.mkdirSync(r.full, { recursive: true });
      if (fs.existsSync(path.join(r.full, '.git'))) fail(409, 'That folder is already a Git repository');
      await must('git', ['init', '--quiet', '-b', 'main', r.full]);
    }
    return gitInfo(r.full);
  },
  async gitPull({ path: p }) {
    const r = resolve(p);
    const res = await must('git', ['-C', r.full, 'pull', '--ff-only'], { timeout: 900000 });
    return { output: (res.stdout + res.stderr).trim(), ...await gitInfo(r.full) };
  },
  async gitDeploy({ path: p }) {
    // Runs the tasks in .cpanel.yml (deployment: tasks: - command), one by one, as the account.
    const r = resolve(p);
    const yml = path.join(r.full, '.cpanel.yml');
    if (!fs.existsSync(yml)) fail(400, 'This repository has no .cpanel.yml deployment file');
    const tasks = []; let inTasks = false;
    for (const line of fs.readFileSync(yml, 'utf8').split('\n')) {
      if (/^\s*tasks\s*:/.test(line)) { inTasks = true; continue; }
      const m = inTasks && line.match(/^\s*-\s+(.*)$/);
      if (m) tasks.push(m[1].replace(/^(['"])(.*)\1$/, '$2'));
      else if (inTasks && line.trim() && !/^\s/.test(line)) inTasks = false;
    }
    if (!tasks.length) fail(400, '.cpanel.yml has no deployment tasks');
    // One shell for all tasks (so `export` carries over, as in cPanel); stop at the first failure.
    const q = (t) => `'${t.replace(/'/g, "'\\''")}'`;
    const script = ['exec 2>&1'];
    for (const t of tasks) {
      script.push(`printf '$ %s\\n' ${q(t)}`, t, '__rc=$?; if [ $__rc -ne 0 ]; then echo "(exit $__rc)"; exit $__rc; fi');
    }
    const res = await run('/bin/bash', ['-c', script.join('\n')], { cwd: r.full, timeout: 900000 });
    return { ok: res.ok, log: res.stdout.trim() };
  },

  // Home directory backup (tar.gz to stdout). Excludes the trash and old backups.
  async homeArchive() {
    await new Promise((ok, bad) => {
      const c = spawn('tar', ['-czf', '-', '--exclude=./.trash', '--exclude=./backup-*.tar.gz', '--warning=no-file-changed', '.'], { cwd: HOME });
      c.stdout.pipe(process.stdout); c.stderr.resume();
      c.on('close', (code) => (code === 0 || code === 1 ? ok() : bad(Object.assign(new Error(`tar exited ${code}`), { status: 500 }))));
    });
    return undefined;
  },
  // Restore files from a home directory archive read from stdin (extracted as the account).
  async homeRestore({ plain = false } = {}) { // plain: the agent sends an already checked, uncompressed tar
    await new Promise((ok, bad) => {
      const c = spawn('tar', [plain ? '-xf' : '-xzf', '-', '--no-same-owner', '--no-same-permissions', '--exclude=../*', '-C', HOME], { cwd: HOME });
      let err = ''; c.stderr.on('data', (d) => { err += d; });
      process.stdin.pipe(c.stdin);
      c.on('close', (code) => (code === 0 ? ok() : bad(Object.assign(new Error(`Restore failed: ${err.trim().split('\n').slice(-2).join(' ')}`), { status: 400 }))));
    });
    return {};
  },
};

function readStdin(limit) {
  return new Promise((ok, bad) => {
    const chunks = []; let n = 0;
    process.stdin.on('data', (c) => { n += c.length; if (n > limit) bad(Object.assign(new Error('Too much data'), { status: 413 })); else chunks.push(c); });
    process.stdin.on('end', () => ok(Buffer.concat(chunks)));
    process.stdin.on('error', bad);
  });
}

function davTransfer({ base, path: p, to, overwrite }, go, copying) {
  const a = dav(base, p, { item: true }); if (!a.st) fail(404, 'Not found'); if (copying) dav(base, p); // a link that leads out is not copied
  const b = dav(base, to, { item: true });
  if (a.full === b.full || `${b.full}/`.startsWith(`${a.full}/`) || `${a.full}/`.startsWith(`${b.full}/`)) fail(403, 'It cannot go there');
  if (b.st && !overwrite) fail(412, 'It already exists');
  if (!b.st) { go(a.full, b.full); return { created: true }; }
  const old = path.join(path.dirname(b.full), `.cp-old-${process.pid}`); fs.renameSync(b.full, old); // comes back when the transfer fails
  try { go(a.full, b.full); } catch (e) { fs.rmSync(b.full, { recursive: true, force: true }); fs.renameSync(old, b.full); throw e; }
  fs.rmSync(old, { recursive: true, force: true }); return { created: false };
}

(async () => {
  let req;
  try { req = JSON.parse(Buffer.from(process.env.CP_REQ || '', 'base64').toString('utf8')); } catch { req = {}; }
  delete process.env.CP_REQ;
  process.umask(0o022);
  try {
    if (!HOME || process.getuid() === 0) fail(500, 'helper must not run as root');
    const fn = OPS[req.op];
    if (!fn) fail(400, `unknown helper op ${req.op}`);
    const result = await fn(req.args || {});
    if (result !== undefined) out(result);
  } catch (e) {
    process.stderr.write(JSON.stringify({ ok: false, error: e.message, status: e.status || 500 }));
    process.exitCode = 3;
  }
})();
