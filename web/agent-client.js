'use strict';
// Client for the root agent's Unix socket. One persistent connection, requests multiplexed by id.
const net = require('net');

const SOCKET = process.env.CP_SOCKET || '/run/cp/agent.sock';
let sock = null; let buf = ''; let nextId = 1;
const pending = new Map();

function failAll(err) { for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(err); } pending.clear(); }

function connect() {
  if (sock && !sock.destroyed) return sock;
  sock = net.createConnection(SOCKET);
  sock.setEncoding('utf8');
  buf = '';
  sock.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      const p = pending.get(msg.id);
      if (!p) continue;
      pending.delete(msg.id); clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result);
      else { const e = new Error(msg.error); e.status = msg.status || 500; e.field = msg.field; p.reject(e); }
    }
  });
  const onDown = (e) => { sock = null; failAll(Object.assign(new Error(`Panel agent unavailable${e && e.code ? ` (${e.code})` : ''}`), { status: 503 })); };
  sock.on('error', onDown);
  sock.on('close', () => onDown());
  return sock;
}

// call('accounts.list', {}, actor) -> result
function call(op, args = {}, actor = null, { timeout = 600000 } = {}) {
  return new Promise((resolve, reject) => {
    const s = connect();
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(Object.assign(new Error('The panel agent did not answer in time'), { status: 504 })); }, timeout);
    pending.set(id, { resolve, reject, timer });
    s.write(`${JSON.stringify({ id, op, args, actor })}\n`);
  });
}

// Stream connection: a fresh socket that carries one operation's raw data.
// Resolves with { sock, header, rest } once the agent's first reply line arrives (for 'out' ops), or
// with the socket immediately (for 'in' ops: write data, end(), then await readReply(sock)).
function openStream(op, args, actor, dir) {
  const sock = net.createConnection({ path: SOCKET, allowHalfOpen: true });
  sock.write(`${JSON.stringify({ id: 1, stream: dir, op, args, actor })}\n`);
  return sock;
}
function readReply(sock, { timeout = 3600000 } = {}) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => { sock.destroy(); reject(Object.assign(new Error('The panel agent did not answer in time'), { status: 504 })); }, timeout);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      const i = buf.indexOf(10);
      if (i < 0) return;
      sock.off('data', onData); sock.pause(); clearTimeout(timer);
      let msg; try { msg = JSON.parse(buf.subarray(0, i).toString('utf8')); } catch { return reject(Object.assign(new Error('Bad reply from agent'), { status: 502 })); }
      if (!msg.ok) return reject(Object.assign(new Error(msg.error), { status: msg.status || 500 }));
      return resolve({ msg, rest: buf.subarray(i + 1) });
    };
    sock.on('data', onData);
    sock.on('error', (e) => { clearTimeout(timer); reject(Object.assign(new Error(`Panel agent unavailable (${e.code || e.message})`), { status: 503 })); });
    sock.on('end', () => { clearTimeout(timer); if (!buf.includes(10)) reject(Object.assign(new Error('The agent closed the connection'), { status: 502 })); });
  });
}

module.exports = { call, openStream, readReply };
