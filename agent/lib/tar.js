'use strict';
// Streaming tar reader and writer. Archives from outside are never handed to `tar` as root: this reader
// yields one entry at a time, so the caller decides by name and type what is kept, and nothing in an
// archive (absolute paths, "..", links, devices, setuid bits) can touch the filesystem by itself.
const fs = require('fs');
const zlib = require('zlib');
const { pipeline } = require('stream');

const BLOCK = 512;
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

// Reads exact byte counts from any async iterable of Buffers.
class ByteSource {
  constructor(iterable, maxBytes) { this.it = iterable[Symbol.asyncIterator](); this.buf = Buffer.alloc(0); this.total = 0; this.max = maxBytes; }
  async more() {
    const { value, done } = await this.it.next();
    if (done) return false;
    this.total += value.length;
    if (this.total > this.max) throw bad('The archive is larger than allowed when unpacked');
    this.buf = this.buf.length ? Buffer.concat([this.buf, value]) : value;
    return true;
  }
  async read(n) { // n bytes, or null at a clean end
    while (this.buf.length < n) if (!(await this.more())) { if (!this.buf.length) return null; throw bad('The archive is cut short'); }
    const out = this.buf.subarray(0, n); this.buf = this.buf.subarray(n); return out;
  }
  // Yields the next `st.left` bytes; the caller can see (in st.left) what has not been read yet.
  async* chunks(st) {
    while (st.left > 0) {
      if (!this.buf.length && !(await this.more())) throw bad('The archive is cut short');
      const c = this.buf.subarray(0, st.left); this.buf = this.buf.subarray(c.length); st.left -= c.length;
      if (c.length) yield c;
    }
  }
}

const cstr = (b) => { const i = b.indexOf(0); return b.toString('utf8', 0, i < 0 ? b.length : i); };
function num(b) {
  if (b[0] & 0x80) { // GNU base-256 for large values
    let n = BigInt(b[0] & 0x7f); for (const x of b.subarray(1)) n = (n << 8n) | BigInt(x);
    if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw bad('The archive has an invalid header');
    return Number(n);
  }
  const s = b.toString('latin1').replace(/[\0 ]+/g, ''); if (!s) return 0;
  if (!/^[0-7]+$/.test(s)) throw bad('The archive has an invalid header');
  return parseInt(s, 8);
}
function parsePax(buf) {
  const out = {}; let i = 0;
  while (i < buf.length) {
    const sp = buf.indexOf(32, i); if (sp < 0) break;
    const len = Number(buf.toString('latin1', i, sp)); if (!Number.isInteger(len) || len < 5 || i + len > buf.length) throw bad('The archive has an invalid header');
    const rec = buf.toString('utf8', sp + 1, i + len - 1); const eq = rec.indexOf('='); if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}
const TYPES = { 0: 'file', '\0': 'file', 7: 'file', 1: 'hardlink', 2: 'symlink', 3: 'device', 4: 'device', 5: 'dir', 6: 'fifo' };

// "./a//b/" -> "a/b". Refuses anything that could leave the folder it is unpacked into.
function cleanName(name) {
  if (name.includes('\0') || name.startsWith('/') || name.split('/').includes('..')) throw bad('The archive contains unsafe paths');
  return name.split('/').filter((x) => x && x !== '.').join('/');
}

// Yields { name, type, link, size, mode, mtime, chunks(), buffer(max) }. Unread data is skipped.
async function* entries(iterable, { maxBytes = Infinity, maxEntries = 3e6 } = {}) {
  const src = new ByteSource(iterable, maxBytes);
  try { yield* read(src, maxEntries); } finally { if (src.it.return) await src.it.return().catch(() => {}); }
}
async function* read(src, maxEntries) {
  let ext = {}; let count = 0;
  for (;;) {
    const h = await src.read(BLOCK);
    if (!h || h.every((x) => x === 0)) return;
    let sum = 0; for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    if (num(h.subarray(148, 156)) !== sum) throw bad('This is not a valid tar archive');
    if (++count > maxEntries) throw bad('The archive has too many files');
    const flag = String.fromCharCode(h[156]);
    let size = num(h.subarray(124, 136));
    const head = Buffer.from(h); // `h` is a view that later reads may outlive
    const pad = (n) => (BLOCK - (n % BLOCK)) % BLOCK;
    if ('LKxgX'.includes(flag)) { // extended headers for the next entry
      if (size > 1024 * 1024) throw bad('The archive has an invalid header');
      const parts = []; for await (const c of src.chunks({ left: size })) parts.push(c); await src.read(pad(size));
      const body = Buffer.concat(parts);
      if (flag === 'L') ext.path = cstr(body); else if (flag === 'K') ext.linkpath = cstr(body); else if (flag === 'x' || flag === 'X') ext = { ...ext, ...parsePax(body) };
      continue;
    }
    const prefix = head.toString('latin1', 257, 262) === 'ustar' && head[263] === 48 ? cstr(head.subarray(345, 500)) : '';
    const raw = ext.path !== undefined ? ext.path : (prefix ? `${prefix}/` : '') + cstr(head.subarray(0, 100));
    if (ext.size !== undefined) { size = Number(ext.size); if (!Number.isSafeInteger(size) || size < 0) throw bad('The archive has an invalid header'); }
    const sparse = Object.keys(ext).some((k) => k.startsWith('GNU.sparse'));
    let type = sparse ? 'other' : TYPES[flag] || 'other';
    if (type === 'file' && raw.endsWith('/')) type = 'dir';
    const st = { left: size };
    const e = {
      name: cleanName(raw), type, size, link: ext.linkpath !== undefined ? ext.linkpath : cstr(head.subarray(157, 257)),
      mode: num(head.subarray(100, 108)) & 0o777, mtime: num(head.subarray(136, 148)),
      chunks: () => src.chunks(st),
      async buffer(max) { if (size > max) throw bad(`${e.name} in the archive is too large`); const p = []; for await (const c of e.chunks()) p.push(Buffer.from(c)); return Buffer.concat(p); },
    };
    ext = {};
    yield e;
    for await (const c of src.chunks(st)) void c; // whatever the caller did not read
    await src.read(pad(size));
  }
}

// ---------- writing ----------
function octal(n, len) { return `${n.toString(8).padStart(len - 1, '0')}\0`; }
function rawHeader({ name, type, size, mode, mtime, link }) {
  const h = Buffer.alloc(BLOCK);
  h.write(name, 0, 100, 'utf8'); h.write(octal(mode, 8), 100); h.write(octal(0, 8), 108); h.write(octal(0, 8), 116);
  if (size < 8 ** 11) h.write(octal(size, 12), 124); else { h.writeUInt8(0x80, 124); h.writeBigUInt64BE(BigInt(size), 128); }
  h.write(octal(Math.max(0, Math.min(mtime || 0, 8 ** 11 - 1)), 12), 136); h.write('        ', 148); h.write(type, 156);
  if (link) h.write(link, 157, 100, 'utf8');
  h.write('ustar\0', 257); h.write('00', 263);
  let sum = 0; for (const x of h) sum += x;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return h;
}
function paxRecord(k, val) { const body = ` ${k}=${val}\n`; const n = Buffer.byteLength(body); let len = n + 1; while (String(len).length + n !== len) len = String(len).length + n; return `${len}${body}`; }
const padding = (n) => Buffer.alloc((BLOCK - (n % BLOCK)) % BLOCK);
function header(e) { // e.type: file, dir, symlink, hardlink
  const type = { file: '0', dir: '5', symlink: '2', hardlink: '1' }[e.type];
  const name = e.type === 'dir' ? `${e.name}/` : e.name; const link = e.link || '';
  const out = []; let pax = '';
  if (Buffer.byteLength(name) > 100 || /[^\x20-\x7e]/.test(name)) pax += paxRecord('path', name);
  if (Buffer.byteLength(link) > 100 || /[^\x20-\x7e]/.test(link)) pax += paxRecord('linkpath', link);
  if (pax) { const b = Buffer.from(pax); out.push(rawHeader({ name: 'pax_header', type: 'x', size: b.length, mode: 0o644, mtime: e.mtime }), b, padding(b.length)); }
  out.push(rawHeader({ ...e, name, link, type, size: e.type === 'file' ? e.size : 0 }));
  return Buffer.concat(out);
}
const END = Buffer.alloc(BLOCK * 2);

// Opens a tar or tar.gz without following a symbolic link in the last component; must be a regular file.
function openArchive(file) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); } catch (e) { throw Object.assign(new Error(e.code === 'ELOOP' ? 'That is a symbolic link, not a file' : `Cannot open the archive (${e.code})`), { status: 400 }); }
  const st = fs.fstatSync(fd);
  if (!st.isFile()) { fs.closeSync(fd); throw bad('That is not a file'); }
  const magic = Buffer.alloc(2); fs.readSync(fd, magic, 0, 2, 0);
  const src = fs.createReadStream(null, { fd, start: 0, highWaterMark: 256 * 1024 });
  return magic[0] === 0x1f && magic[1] === 0x8b ? gunzip(src) : src;
}
function gunzip(src) { const gz = zlib.createGunzip({ chunkSize: 256 * 1024 }); pipeline(src, gz, () => {}); return gz; }

module.exports = { entries, header, padding, END, openArchive, gunzip, cleanName, bad };
