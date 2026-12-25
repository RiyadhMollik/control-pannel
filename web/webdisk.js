'use strict';
// Web Disk: WebDAV over HTTPS (port 2078). This side only speaks the protocol; agent/ops/webdisk.js checks the
// login on every request and does the file work as the hosting account.
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { call, openStream, readReply } = require('./agent-client');

const METHODS = 'OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, COPY, MOVE, PROPFIND, PROPPATCH, LOCK, UNLOCK';
const END = Buffer.from('\nCP-DONE'); // follows a complete upload, so a broken connection is never taken for the end of a file
const err = (status, message) => Object.assign(new Error(message), { status });
const xml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c])).replace(/[\0-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '?');
const href = (p, dir) => { const h = p.split('/').map(encodeURIComponent).join('/'); return dir && !h.endsWith('/') ? `${h}/` : h; };

// ---------- logins: a password that was right is remembered for five minutes; the agent still checks each request ----------
const KEY = crypto.randomBytes(32);
function remember(op) { const known = new Map(); return (req) => login(req, op, known); }
async function login(req, op, known) {
  const m = String(req.headers.authorization || '').match(/^Basic ([A-Za-z0-9+/=]{1,2000})$/i); if (!m) throw err(401, 'Log in');
  const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const id = crypto.createHmac('sha256', KEY).update(`${ip}\0${m[1]}`).digest('hex'); const now = Date.now();
  const k = known.get(id); if (k && k.until > now) return k.who;
  const text = Buffer.from(m[1], 'base64').toString('utf8'); const i = text.indexOf(':'); if (i < 1) throw err(401, 'Log in');
  const got = await call(op, { login: text.slice(0, i).slice(0, 320), password: text.slice(i + 1).slice(0, 1000), ip });
  if (known.size > 5000) for (const [a, b] of known) if (b.until <= now || known.size > 5000) known.delete(a);
  const who = { ...got, forget: () => known.delete(id) }; known.set(id, { who, until: now + 300000 }); return who;
}

// ---------- each file operation is a process of its own, so few run at a time per login ----------
const lanes = new Map();
async function lane(name, fn) {
  let l = lanes.get(name); if (!l) lanes.set(name, l = { busy: 0, wait: [] });
  if (l.busy >= 4) { if (l.wait.length >= 100) throw err(503, 'Too many requests at once'); await new Promise((r) => l.wait.push(r)); } else l.busy++;
  try { return await fn(); } finally { const next = l.wait.shift(); if (next) next(); else if (--l.busy === 0) lanes.delete(name); }
}

// ---------- locks: Windows and macOS only write to a share that offers them ----------
const locks = new Map(); // "login\0path" -> { token, until, deep, owner }
const lockKey = (who, p) => `${who.login}\0${p}`;
function locksOn(who, p, below) {
  const out = []; const now = Date.now();
  for (const [k, l] of locks) {
    if (l.until < now) { locks.delete(k); continue; }
    const [name, at] = k.split('\0'); if (name !== who.login) continue;
    if (at === p || (l.deep && (at === '/' || p.startsWith(`${at}/`))) || (below && (p === '/' || at.startsWith(`${p}/`)))) out.push(l);
  }
  return out;
}
function free(req, who, p, below) { const sent = String(req.headers.if || ''); if (locksOn(who, p, below).some((l) => !sent.includes(l.token))) throw err(423, 'Locked by another program'); }

function target(raw) {
  let p; try { p = decodeURIComponent(raw); } catch { throw err(400, 'Bad address'); }
  if (!p.startsWith('/') || p.includes('\0') || p.length > 4000 || p.split('/').some((x) => x === '..' || x === '.')) throw err(400, 'Bad address');
  return p.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
}
function destination(req) {
  let u; try { u = new URL(String(req.headers.destination || ''), `https://${req.headers.host}`); } catch { throw err(400, 'Bad destination'); }
  if (!req.headers.destination) throw err(400, 'Destination is missing');
  if (u.host !== new URL(`https://${req.headers.host}`).host) throw err(502, 'The destination is on another server');
  return target(u.pathname);
}
async function text(req) { let n = 0; const all = []; for await (const c of req) { n += c.length; if (n > 65536) throw err(413, 'Too large'); all.push(c); } return Buffer.concat(all).toString('utf8'); }

const etag = (e) => `"${Math.round(e.mtime).toString(16)}-${e.size.toString(16)}"`;
function props(e) {
  const dir = e.type === 'dir'; const t = new Date(e.mtime);
  return `<D:response><D:href>${xml(href(e.path, dir))}</D:href><D:propstat><D:prop><D:displayname>${xml(e.path === '/' ? 'Web Disk' : e.name)}</D:displayname><D:resourcetype>${dir ? '<D:collection/>' : ''}</D:resourcetype><D:getlastmodified>${t.toUTCString()}</D:getlastmodified><D:creationdate>${t.toISOString()}</D:creationdate>${dir ? '' : `<D:getcontentlength>${e.size}</D:getcontentlength><D:getcontenttype>${xml(e.mime)}</D:getcontenttype><D:getetag>${xml(etag(e))}</D:getetag>`}<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
}
const multi = (inner) => `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">${inner}</D:multistatus>`;

const diskLogin = remember('webdisk.login');
async function serve(req, res) {
  const send = (status, body = '', headers = {}) => { res.writeHead(status, { 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store', ...headers }); res.end(req.method === 'HEAD' ? undefined : body); };
  const XML = { 'Content-Type': 'application/xml; charset=utf-8' };
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox"); res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  if (!METHODS.split(', ').includes(req.method)) return send(405, 'Not supported', { Allow: METHODS });
  const who = await diskLogin(req); const auth = { login: who.login, mark: who.mark };
  const act = (op, a) => lane(who.login, () => call('webdisk.do', { ...auth, op, ...a })).catch((e) => { if (e.status === 401) who.forget(); throw e; });
  const p = target(req.url.replace(/[?#].*$/, ''));
  if (who.readonly && !['OPTIONS', 'GET', 'HEAD', 'PROPFIND'].includes(req.method)) throw err(403, 'This Web Disk login can only read');
  switch (req.method) {
    case 'OPTIONS': return send(200, '', { DAV: '1, 2', Allow: METHODS, 'MS-Author-Via': 'DAV' });
    case 'PROPFIND': {
      await text(req); const depth = String(req.headers.depth === undefined ? 'infinity' : req.headers.depth);
      if (depth !== '0' && depth !== '1') return send(403, '<?xml version="1.0" encoding="utf-8"?>\n<D:error xmlns:D="DAV:"><D:propfind-finite-depth/></D:error>', XML);
      return send(207, multi((await act(depth === '0' ? 'davStat' : 'davList', { path: p }).then((r) => (Array.isArray(r) ? r : [r]))).map(props).join('')), XML);
    }
    case 'GET': case 'HEAD': {
      const st = await act('davStat', { path: p }); if (st.type !== 'file') return send(st.type === 'dir' ? 200 : 404, st.type === 'dir' ? 'This is a Web Disk. Open it with your file manager.' : 'Not found', { 'Content-Type': 'text/plain' });
      const h = { 'Content-Type': st.mime, 'Content-Disposition': 'attachment', 'Accept-Ranges': 'bytes', ETag: etag(st), 'Last-Modified': new Date(st.mtime).toUTCString(), 'Cache-Control': 'no-store' };
      if (req.headers['if-none-match'] === h.ETag) { res.writeHead(304, h); return res.end(); }
      let start = 0; let end = st.size - 1; let status = 200;
      const m = String(req.headers.range || '').match(/^bytes=(\d{0,15})-(\d{0,15})$/);
      if (m && (m[1] || m[2]) && (!req.headers['if-range'] || req.headers['if-range'] === h.ETag)) {
        if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])); } else start = Math.max(0, st.size - Number(m[2]));
        if (start > end) return send(416, '', { 'Content-Range': `bytes */${st.size}` });
        status = 206; h['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
      }
      h['Content-Length'] = String(Math.max(0, end - start + 1));
      if (req.method === 'HEAD' || !st.size) { res.writeHead(status, h); return res.end(); }
      return lane(who.login, async () => {
        const sock = openStream('webdisk.get', { ...auth, path: p, start, end }, null, 'out'); sock.end();
        const { rest } = await readReply(sock); res.writeHead(status, h); if (rest.length) res.write(rest);
        await new Promise((done) => { sock.on('error', () => res.destroy()); res.on('close', () => { sock.destroy(); done(); }); sock.pipe(res); sock.resume(); });
      });
    }
    case 'PUT': {
      free(req, who, p); if (req.headers['content-range']) throw err(400, 'Partial uploads are not supported');
      return lane(who.login, async () => {
        const sock = openStream('webdisk.put', { ...auth, path: p }, null, 'in'); const reply = readReply(sock); reply.catch(() => {});
        req.on('close', () => { if (!req.complete) sock.destroy(); }); req.on('end', () => { if (req.complete) sock.end(END); }); req.pipe(sock, { end: false });
        try { const { msg } = await reply; sock.destroy(); send(msg.result.created ? 201 : 204, '', { ETag: etag(msg.result) }); } catch (e) { req.unpipe(sock); req.resume(); throw e; }
      });
    }
    case 'MKCOL': { if (await text(req)) throw err(415, 'A folder cannot be made from a body'); free(req, who, p); await act('davMkdir', { path: p }); return send(201); }
    case 'DELETE': { free(req, who, p, true); await act('davDelete', { path: p }); for (const k of locks.keys()) if (k === lockKey(who, p) || k.startsWith(`${lockKey(who, p)}/`)) locks.delete(k); return send(204); }
    case 'MOVE': case 'COPY': {
      const to = destination(req); if (req.method === 'MOVE') free(req, who, p, true); free(req, who, to, true);
      const r = await act(req.method === 'MOVE' ? 'davMove' : 'davCopy', { path: p, to, overwrite: String(req.headers.overwrite || 'T').toUpperCase() !== 'F' });
      if (req.method === 'MOVE') locks.delete(lockKey(who, p)); return send(r.created ? 201 : 204);
    }
    case 'PROPPATCH': { // Windows and macOS set dates and attributes that are not kept; refusing them would fail the whole copy
      const body = await text(req); await act('davStat', { path: p }); const names = [];
      const ns = Object.fromEntries([...body.matchAll(/xmlns:?([\w-]*)\s*=\s*["']([^"'<>&]{1,200})["']/g)].map((m) => [m[1], m[2]]));
      for (const b of body.matchAll(/<(?:[\w-]+:)?prop(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w-]+:)?prop>/g)) for (const m of b[1].matchAll(/<(?:([\w-]+):)?([A-Za-z_][\w.-]*)[^>]*>/g)) if (names.length < 50) names.push([ns[m[1] || ''] || 'DAV:', m[2]]);
      return send(207, multi(`<D:response><D:href>${xml(href(p))}</D:href><D:propstat><D:prop>${names.map(([n, l]) => `<x:${l} xmlns:x="${xml(n)}"/>`).join('')}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`), XML);
    }
    case 'LOCK': {
      const body = await text(req); const secs = Math.min(3600, Number((String(req.headers.timeout || '').match(/Second-(\d{1,9})/) || [])[1]) || 600); let l; let status = 200;
      if (!body) { l = locksOn(who, p).find((x) => String(req.headers.if || '').includes(x.token)); if (!l) throw err(412, 'There is no such lock'); l.until = Date.now() + secs * 1000; } else {
        if (locksOn(who, p, String(req.headers.depth) !== '0').length) throw err(423, 'Locked by another program');
        if ([...locks.keys()].filter((k) => k.startsWith(`${who.login}\0`)).length >= 500) throw err(503, 'Too many locks');
        try { await act('davStat', { path: p }); } catch (e) { if (e.status !== 404) throw e; status = 201; }
        l = { token: `urn:uuid:${crypto.randomUUID()}`, until: Date.now() + secs * 1000, deep: String(req.headers.depth) !== '0' }; locks.set(lockKey(who, p), l);
      }
      return send(status, `<?xml version="1.0" encoding="utf-8"?>\n<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>${l.deep ? 'infinity' : '0'}</D:depth><D:timeout>Second-${secs}</D:timeout><D:locktoken><D:href>${l.token}</D:href></D:locktoken><D:lockroot><D:href>${xml(href(p))}</D:href></D:lockroot></D:activelock></D:lockdiscovery></D:prop>`, { ...XML, 'Lock-Token': `<${l.token}>` });
    }
    default: { // UNLOCK
      const token = String(req.headers['lock-token'] || '').replace(/^<|>$/g, ''); const hit = [...locks].find(([k, l]) => k.startsWith(`${who.login}\0`) && l.token === token);
      if (!hit) throw err(409, 'There is no such lock'); locks.delete(hit[0]); return send(204);
    }
  }
}
function handler(req, res) {
  serve(req, res).catch((e) => {
    const status = e.status >= 400 && e.status < 600 ? e.status : 500; if (status === 500) console.error('[webdisk]', e.stack || e);
    if (res.headersSent) return res.destroy();
    const body = status === 500 ? 'Something went wrong' : e.message; const more = status === 401 ? { 'WWW-Authenticate': 'Basic realm="Web Disk", charset="UTF-8"' } : {};
    if (!req.complete) more.Connection = 'close';
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(body), ...more }); res.end(req.method === 'HEAD' ? undefined : body);
  });
}
function start(port, bind, tls) {
  const s = tls ? https.createServer(tls, handler) : http.createServer(handler);
  s.headersTimeout = 30000; s.requestTimeout = 6 * 3600000; s.timeout = 300000; // uploads may be long, but not silent
  s.on('error', (e) => console.error(`[cp-web] web disk port ${port}: ${e.message}`));
  s.listen(port, bind, () => console.log(`[cp-web] Web Disk on ${bind}:${port}`)); return s;
}
module.exports = { start, remember };
