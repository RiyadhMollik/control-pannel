'use strict';
// Packages root adds to the panel (rule sets, plugins, themes): fetched or uploaded .tar.gz files. Only plain files with
// harmless names are taken out of them, by reading the archive in memory; nothing is unpacked by name onto the disk.
const zlib = require('zlib');
const crypto = require('crypto');
const bad = (msg, field) => Object.assign(new Error(msg), { status: 400, field });
const MB = 1048576;

async function fetchFile(url, max = 20 * MB) {
  let u = url;
  for (let i = 0; i < 6; i++) {
    if (!/^https:\/\//i.test(u)) throw bad('The address must start with https://', 'url');
    let r; try { r = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(60000) }); } catch (e) { throw bad(`The address does not answer: ${(e.cause && e.cause.message) || e.message}`, 'url'); }
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { u = new URL(r.headers.get('location'), u).toString(); continue; }
    if (!r.ok) throw bad(`The address answers with error ${r.status}`, 'url');
    const parts = []; let n = 0; for await (const c of r.body) { n += c.length; if (n > max) throw bad('The package is too large', 'url'); parts.push(c); }
    return Buffer.concat(parts);
  }
  throw bad('Too many redirects', 'url');
}
// -> Map name -> Buffer. The one folder most archives have around everything is left out of the names.
function unpack(buf, { max = 60 * MB, files = 3000 } = {}) {
  let t; try { t = zlib.gunzipSync(buf, { maxOutputLength: max }); } catch { throw bad('This is not a .tar.gz file, or it is too large'); }
  const out = new Map(); let long = null; const text = (b, a, n) => b.subarray(a, a + n).toString('utf8').replace(/\0.*$/s, '');
  for (let o = 0; o + 512 <= t.length;) {
    if (!t[o]) break; const h = t.subarray(o, o + 512); const size = parseInt(text(h, 124, 12).trim() || '0', 8); const type = String.fromCharCode(h[156] || 48);
    if (!Number.isInteger(size) || size < 0 || o + 512 + size > t.length) throw bad('The archive is damaged'); const body = t.subarray(o + 512, o + 512 + size); o += 512 + Math.ceil(size / 512) * 512;
    if (type === 'L') { long = body.toString('utf8').replace(/\0.*$/s, ''); continue; }
    if (type === 'x') { const m = body.toString('utf8').match(/^\d+ path=(.*)$/m); if (m) long = m[1]; continue; }
    const prefix = text(h, 257, 5) === 'ustar' ? text(h, 345, 155) : ''; const name = long || (prefix ? `${prefix}/` : '') + text(h, 0, 100); long = null;
    if (type !== '0') continue; // folders, links and devices are not needed
    const n = name.replace(/^(\.\/)+/, ''); if (!/^[\w.@+ -]+(\/[\w.@+ -]+)*$/.test(n) || n.split('/').some((x) => x === '..' || x === '.')) continue;
    out.set(n, Buffer.from(body)); if (out.size > files) throw bad('The package has too many files');
  }
  if (!out.size) throw bad('The package holds no files');
  const top = [...out.keys()][0].split('/')[0]; if ([...out.keys()].every((k) => k.startsWith(`${top}/`))) return new Map([...out].map(([k, b]) => [k.slice(top.length + 1), b]));
  return out;
}
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
module.exports = { fetchFile, unpack, sha256, bad };
