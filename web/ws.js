'use strict';
// The one WebSocket of the panel: /ws/terminal. A connection needs the panel's session cookie, an Origin
// header naming this very host, and a single-use token that the page fetched through /api/rpc (which checks
// the CSRF token). Bytes are then relayed to and from the root agent's `terminal.open` stream.
const crypto = require('crypto');
const { call, openStream, readReply } = require('./agent-client');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 1024 * 1024;
const MAX_QUEUE = 4 * 1024 * 1024;

function frame(opcode, data) {
  const n = data.length;
  const h = n < 126 ? Buffer.from([0x80 | opcode, n]) : n < 65536 ? Buffer.from([0x80 | opcode, 126, n >> 8, n & 255]) : Buffer.alloc(10);
  if (n >= 65536) { h[0] = 0x80 | opcode; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([h, data]);
}
function closeFrame(code, reason = '') { const b = Buffer.alloc(2); b.writeUInt16BE(code); return frame(8, Buffer.concat([b, Buffer.from(reason).subarray(0, 120)])); }

// Decodes client frames (always masked); throws on anything outside the protocol.
class Reader {
  constructor(on) { this.buf = Buffer.alloc(0); this.on = on; this.parts = []; this.size = 0; this.kind = 0; }
  push(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = b[0] & 0x80; const op = b[0] & 15; let len = b[1] & 127; let at = 2;
      if (b[0] & 0x70 || !(b[1] & 0x80)) throw new Error('bad frame');
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); at = 4; } else if (len === 127) { if (b.length < 10) return; const big = b.readBigUInt64BE(2); if (big > BigInt(MAX_MESSAGE)) throw new Error('too large'); len = Number(big); at = 10; }
      if (len > MAX_MESSAGE || (op >= 8 && (len > 125 || !fin))) throw new Error('bad frame');
      if (b.length < at + 4 + len) return;
      const mask = b.subarray(at, at + 4); const data = Buffer.from(b.subarray(at + 4, at + 4 + len));
      for (let i = 0; i < len; i++) data[i] ^= mask[i & 3];
      this.buf = b.subarray(at + 4 + len);
      if (op >= 8) { this.on(op, data); continue; }
      if (op === 0 ? !this.kind : this.kind) throw new Error('bad continuation');
      if (op !== 0) { if (op > 2) throw new Error('bad opcode'); this.kind = op; this.parts = []; this.size = 0; }
      this.size += len; if (this.size > MAX_MESSAGE) throw new Error('too large');
      this.parts.push(data);
      if (fin) { const kind = this.kind; this.kind = 0; this.on(kind, Buffer.concat(this.parts)); this.parts = []; }
    }
  }
}

const agentFrame = (type, body) => { const h = Buffer.alloc(5); h[0] = type; h.writeUInt32BE(body.length, 1); return Buffer.concat([h, body]); };
const clamp = (n, lo, hi, d) => (Number.isInteger(n) ? Math.max(lo, Math.min(hi, n)) : d);

// session(req): the panel session behind the request's cookie, or null; alive(s): is it still signed in?
function attach(server, panel, { session, alive, clientIp }) {
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const refuse = (status, text) => { socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); };
    open(req, socket, head, refuse).catch((e) => {
      if (!e.status || e.status >= 500) console.error('[cp-web] terminal:', e.message);
      if (!socket.destroyed) refuse(e.status || 500, 'Refused');
    });
  });

  async function open(req, socket, head, refuse) {
    const url = new URL(req.url, 'http://x');
    const key = req.headers['sec-websocket-key'];
    if (url.pathname !== '/ws/terminal') return refuse(404, 'Not Found');
    if (req.method !== 'GET' || !/^websocket$/i.test(req.headers.upgrade || '') || req.headers['sec-websocket-version'] !== '13' || !/^[A-Za-z0-9+/]{22}==$/.test(key || '')) return refuse(400, 'Bad Request');
    let origin = null;
    try { origin = new URL(req.headers.origin); } catch { /* missing or bad */ }
    if (!origin || origin.host !== req.headers.host || origin.protocol !== (socket.encrypted ? 'https:' : 'http:')) return refuse(403, 'Forbidden');
    const s = await session(req);
    if (!s) return refuse(401, 'Unauthorized');
    const token = url.searchParams.get('t') || '';
    if (!/^[a-f0-9]{64}$/.test(token)) return refuse(403, 'Forbidden');
    const actor = { ...s.actor, panel, ip: clientIp(req) };
    const up = openStream('terminal.open', { token, cols: clamp(Number(url.searchParams.get('cols')), 2, 500, 80), rows: clamp(Number(url.searchParams.get('rows')), 2, 200, 24) }, actor, 'duplex');
    const gone = () => up.destroy();
    socket.on('close', gone);
    const { rest } = await readReply(up, { timeout: 20000 });
    if (socket.destroyed) { up.destroy(); return undefined; }
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${crypto.createHash('sha1').update(key + GUID).digest('base64')}\r\n\r\n`);
    socket.setNoDelay(true); socket.setTimeout(0);

    let closed = false;
    const finish = (code, reason) => {
      if (closed) return; closed = true;
      clearInterval(watch); up.destroy();
      if (!socket.destroyed) { socket.write(closeFrame(code, reason)); socket.end(); setTimeout(() => socket.destroy(), 2000).unref(); }
    };
    // Closed when the session ends (log out, expiry) or the account loses the right to a shell.
    let ticks = 0; let pong = true;
    const watch = setInterval(() => {
      if (!alive(s)) return finish(4001, 'Your session has ended');
      ticks += 1;
      if (ticks % 10 === 0) {
        if (!pong) return finish(1001, 'Connection lost');
        pong = false; socket.write(frame(9, Buffer.alloc(0)));
      }
      if (ticks % 5 === 0) call('terminal.allowed', {}, actor).catch((e) => { if (e.status === 401 || e.status === 403) finish(4003, e.message); });
      return undefined;
    }, 3000);
    const out = (d) => {
      if (closed) return;
      if (!socket.write(frame(2, d)) && socket.writableLength > MAX_QUEUE) { up.pause(); socket.once('drain', () => up.resume()); }
    };
    if (rest.length) out(rest);
    up.on('data', out);
    up.on('end', () => finish(1000, 'Session ended'));
    up.on('close', () => finish(1000, 'Session ended'));
    up.on('error', () => finish(1011, 'Terminal unavailable'));
    up.resume();

    const reader = new Reader((op, data) => {
      if (op === 8) return finish(1000, '');
      if (op === 9) return socket.write(frame(10, data));
      if (op === 10) { pong = true; return undefined; }
      if (op === 2) { s.lastSeen = Date.now(); return up.write(agentFrame(0, data)); } // keys
      let m; try { m = JSON.parse(data.toString('utf8')); } catch { return finish(1003, 'Bad message'); }
      if (m && m.resize) { const b = Buffer.alloc(4); b.writeUInt16BE(clamp(m.resize[0], 2, 500, 80)); b.writeUInt16BE(clamp(m.resize[1], 2, 200, 24), 2); up.write(agentFrame(1, b)); }
      return undefined;
    });
    const feed = (d) => { try { reader.push(d); } catch { finish(1002, 'Protocol error'); } };
    socket.on('data', feed);
    if (head.length) feed(head);
    socket.resume();
    return undefined;
  }
}

module.exports = { attach };
