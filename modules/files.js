'use strict';
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const config = require('../lib/config');
const { safePath, httpError } = require('../lib/safePath');
const { run, which } = require('../lib/exec');

const root = () => config.get().fileRoot;
const MAX_EDIT = 2 * 1024 * 1024; // refuse to open files over 2 MB in the editor
const MAX_UPLOAD = 512 * 1024 * 1024;

function rel(abs) { return path.relative(fs.realpathSync(root()), abs) || ''; }
function validName(name) {
  if (typeof name !== 'string' || !name || name.length > 255 || /[\/\0]/.test(name) || name === '.' || name === '..') throw httpError(400, 'Invalid name');
  return name;
}

async function list({ query }) {
  const dir = safePath(root(), query.path || '');
  const st = await fsp.stat(dir).catch(() => null);
  if (!st || !st.isDirectory()) throw httpError(404, 'Folder not found');
  const names = await fsp.readdir(dir);
  const entries = await Promise.all(names.map(async (name) => {
    const full = path.join(dir, name);
    const l = await fsp.lstat(full).catch(() => null);
    if (!l) return null;
    const s = l.isSymbolicLink() ? await fsp.stat(full).catch(() => l) : l;
    return { name, dir: s.isDirectory(), link: l.isSymbolicLink(), size: s.size, mtime: s.mtimeMs, mode: (s.mode & 0o777).toString(8) };
  }));
  return {
    root: root(),
    path: rel(dir),
    entries: entries.filter(Boolean).sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name)),
  };
}

async function read({ query }) {
  const file = safePath(root(), query.path);
  const st = await fsp.stat(file).catch(() => null);
  if (!st || !st.isFile()) throw httpError(404, 'File not found');
  if (st.size > MAX_EDIT) throw httpError(413, 'File too large to edit here (over 2 MB). Download it instead.');
  const buf = await fsp.readFile(file);
  if (buf.includes(0)) throw httpError(415, 'This looks like a binary file. Download it instead.');
  return { path: rel(file), content: buf.toString('utf8'), mtime: st.mtimeMs };
}

async function write({ body }) {
  const file = safePath(root(), body.path);
  if (typeof body.content !== 'string') throw httpError(400, 'content required');
  await fsp.writeFile(file, body.content);
  return { ok: true };
}

async function mkdir({ body }) {
  const parent = safePath(root(), body.path || '');
  const target = safePath(root(), path.join(rel(parent), validName(body.name)));
  if (fs.existsSync(target)) throw httpError(409, 'Already exists');
  if (body.type === 'file') await fsp.writeFile(target, '');
  else await fsp.mkdir(target);
  return { ok: true };
}

async function rename({ body }) {
  const from = safePath(root(), body.path);
  if (from === fs.realpathSync(root())) throw httpError(400, 'Cannot rename the root');
  const to = safePath(root(), path.join(path.dirname(rel(from)), validName(body.name)));
  if (fs.existsSync(to)) throw httpError(409, 'A file with that name already exists');
  await fsp.rename(from, to);
  return { ok: true };
}

async function remove({ body }) {
  const paths = Array.isArray(body.paths) ? body.paths : [body.path];
  for (const p of paths) {
    const target = safePath(root(), p);
    if (target === fs.realpathSync(root())) throw httpError(400, 'Cannot delete the root folder');
    await fsp.rm(target, { recursive: true, force: true });
  }
  return { ok: true };
}

async function chmod({ body }) {
  const target = safePath(root(), body.path);
  if (!/^[0-7]{3,4}$/.test(String(body.mode))) throw httpError(400, 'Mode must be octal, e.g. 644');
  await fsp.chmod(target, parseInt(body.mode, 8));
  return { ok: true };
}

// Raw upload: the body is the file itself; target folder and name come from the query string.
function upload({ req, query }) {
  const dir = safePath(root(), query.path || '');
  const target = safePath(root(), path.join(rel(dir), validName(query.name)));
  const len = Number(req.headers['content-length'] || 0);
  if (len > MAX_UPLOAD) throw httpError(413, 'File too large (512 MB max)');
  return new Promise((resolve, reject) => {
    const tmp = `${target}.uploading-${process.pid}`;
    const out = fs.createWriteStream(tmp);
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > MAX_UPLOAD) { req.destroy(); out.destroy(); fs.rm(tmp, () => {}); reject(httpError(413, 'File too large')); } });
    req.pipe(out);
    out.on('finish', () => fs.rename(tmp, target, (e) => (e ? reject(e) : resolve({ ok: true, size }))));
    out.on('error', (e) => { fs.rm(tmp, () => {}); reject(e); });
  });
}

async function download({ res, query }) {
  const file = safePath(root(), query.path);
  const st = await fsp.stat(file).catch(() => null);
  if (!st || !st.isFile()) throw httpError(404, 'File not found');
  const name = path.basename(file).replace(/["\\\r\n]/g, '_');
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': st.size,
    'Content-Disposition': `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`,
    'X-Content-Type-Options': 'nosniff',
  });
  fs.createReadStream(file).pipe(res);
  return undefined;
}

async function compress({ body }) {
  if (!(await which('zip'))) throw httpError(501, 'zip is not installed (sudo apt install zip)');
  const dir = safePath(root(), body.path || '');
  const names = (body.names || []).map(validName);
  if (!names.length) throw httpError(400, 'Nothing selected');
  names.forEach((n) => safePath(root(), path.join(rel(dir), n)));
  const out = validName(body.archive || 'archive.zip');
  if (out.startsWith('-')) throw httpError(400, 'Archive name cannot start with -');
  const r = await run('zip', ['-r', '-q', out, '--', ...names], { cwd: dir, timeout: 300000 });
  if (!r.ok) throw httpError(500, (r.stderr || r.stdout).trim() || 'zip failed');
  return { ok: true };
}

async function extract({ body }) {
  const file = safePath(root(), body.path);
  const dir = path.dirname(file);
  let r;
  if (/\.zip$/i.test(file)) {
    if (!(await which('unzip'))) throw httpError(501, 'unzip is not installed (sudo apt install unzip)');
    // List first, and refuse archives with absolute paths or ".." entries.
    const l = await run('unzip', ['-Z1', file]);
    if (l.stdout.split('\n').some((n) => n.startsWith('/') || n.split('/').includes('..'))) throw httpError(400, 'Archive contains unsafe paths');
    r = await run('unzip', ['-o', '-q', file, '-d', dir], { timeout: 300000 });
  } else if (/\.(tar\.gz|tgz|tar|tar\.bz2|tar\.xz)$/i.test(file)) {
    const l = await run('tar', ['-tf', file]);
    if (l.stdout.split('\n').some((n) => n.startsWith('/') || n.split('/').includes('..'))) throw httpError(400, 'Archive contains unsafe paths');
    r = await run('tar', ['-xf', file, '-C', dir, '--no-same-owner'], { timeout: 300000 });
  } else throw httpError(400, 'Only .zip and .tar(.gz/.bz2/.xz) archives are supported');
  if (!r.ok) throw httpError(500, r.stderr || 'Extraction failed');
  return { ok: true };
}

module.exports = {
  routes: [
    ['GET', '/api/files/list', list],
    ['GET', '/api/files/read', read],
    ['GET', '/api/files/download', download],
    ['POST', '/api/files/write', write],
    ['POST', '/api/files/create', mkdir],
    ['POST', '/api/files/rename', rename],
    ['POST', '/api/files/delete', remove],
    ['POST', '/api/files/chmod', chmod],
    ['POST', '/api/files/upload', upload, { raw: true }],
    ['POST', '/api/files/compress', compress],
    ['POST', '/api/files/extract', extract],
  ],
};
