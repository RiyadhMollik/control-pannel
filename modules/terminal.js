'use strict';
// Web terminal: a real PTY via util-linux `script`, output over Server-Sent Events, input over POST.
// Admin-only (enforced in server.js through the "terminal" section).
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { run } = require('../lib/exec');
const { httpError } = require('../lib/safePath');

const terms = new Map(); // id -> { proc, owner, backlog: Buffer[], backlogSize, clients:Set<res>, lastActive, title, exited }
const BACKLOG = 128 * 1024;
const IDLE_MS = 30 * 60 * 1000;
const MAX_PER_USER = 5;

function dims(cols, rows) {
  const c = Math.min(Math.max(parseInt(cols, 10) || 100, 20), 500);
  const r = Math.min(Math.max(parseInt(rows, 10) || 30, 5), 200);
  return { c, r };
}
function get(id, session) {
  const t = terms.get(String(id));
  if (!t || t.owner !== session.username) throw httpError(404, 'Terminal session not found');
  return t;
}
function broadcast(t, event, data) {
  for (const res of t.clients) res.write(`event: ${event}\ndata: ${data}\n\n`);
}
function kill(t) {
  try { process.kill(-t.proc.pid, 'SIGHUP'); } catch { /* already gone */ }
  setTimeout(() => { try { process.kill(-t.proc.pid, 'SIGKILL'); } catch { /* gone */ } }, 2000).unref();
}

function open({ body, session }) {
  const mine = [...terms.values()].filter((t) => t.owner === session.username && !t.exited);
  if (mine.length >= MAX_PER_USER) throw httpError(429, `At most ${MAX_PER_USER} terminals at once. Close one first.`);
  const { c, r } = dims(body.cols, body.rows);
  const shell = process.env.SHELL && /^\/[\w/.-]+$/.test(process.env.SHELL) ? process.env.SHELL : '/bin/bash';
  const proc = spawn('script', ['-qfec', `stty rows ${r} cols ${c}; exec ${shell} -l`, '/dev/null'], {
    cwd: os.homedir(), detached: true,
    env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', LANG: process.env.LANG || 'C.UTF-8' },
  });
  const id = crypto.randomBytes(12).toString('hex');
  const t = { id, proc, owner: session.username, backlog: [], backlogSize: 0, clients: new Set(), lastActive: Date.now(), created: Date.now(), exited: false };
  const onData = (d) => {
    t.backlog.push(d); t.backlogSize += d.length;
    while (t.backlogSize > BACKLOG && t.backlog.length > 1) t.backlogSize -= t.backlog.shift().length;
    broadcast(t, 'data', d.toString('base64'));
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  proc.on('error', (e) => onData(Buffer.from(`\r\n[terminal error: ${e.message}]\r\n`)));
  proc.on('close', (code) => {
    t.exited = true; broadcast(t, 'exit', String(code ?? ''));
    for (const res of t.clients) res.end();
    setTimeout(() => terms.delete(id), 60 * 1000).unref();
  });
  terms.set(id, t);
  return { id };
}

function stream({ req, res, query, session }) {
  const t = get(query.id, session);
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 2000\n\n');
  if (t.backlog.length) res.write(`event: data\ndata: ${Buffer.concat(t.backlog).toString('base64')}\n\n`);
  if (t.exited) { res.write('event: exit\ndata: \n\n'); res.end(); return undefined; }
  t.clients.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  req.on('close', () => { clearInterval(ping); t.clients.delete(res); t.lastActive = Date.now(); });
  return undefined;
}

function input({ body, session }) {
  const t = get(body.id, session);
  if (typeof body.data !== 'string' || body.data.length > 64 * 1024) throw httpError(400, 'Bad input');
  if (t.exited) throw httpError(410, 'This terminal has exited');
  t.proc.stdin.write(body.data);
  t.lastActive = Date.now();
  return { ok: true };
}

async function resize({ body, session }) {
  const t = get(body.id, session);
  const { c, r } = dims(body.cols, body.rows);
  // The shell is script's child; resizing its tty makes the kernel send SIGWINCH.
  const ps = await run('ps', ['--ppid', String(t.proc.pid), '-o', 'tty=']);
  const tty = ps.stdout.trim().split('\n')[0];
  if (!/^pts\/\d+$/.test(tty)) return { ok: false };
  await run('stty', ['-F', `/dev/${tty}`, 'rows', String(r), 'cols', String(c)]);
  return { ok: true };
}

// Reap idle terminals nobody is watching.
setInterval(() => {
  for (const t of terms.values()) if (!t.exited && !t.clients.size && Date.now() - t.lastActive > IDLE_MS) kill(t);
}, 60 * 1000).unref();
process.on('exit', () => { for (const t of terms.values()) kill(t); });

module.exports = {
  routes: [
    ['POST', '/api/terminal/open', open],
    ['GET', '/api/terminal/stream', stream],
    ['POST', '/api/terminal/input', input],
    ['POST', '/api/terminal/resize', resize],
    ['POST', '/api/terminal/close', ({ body, session }) => { kill(get(body.id, session)); return { ok: true }; }],
    ['GET', '/api/terminal/list', ({ session }) => ({
      terminals: [...terms.values()].filter((t) => t.owner === session.username && !t.exited).map((t) => ({ id: t.id, created: t.created, watching: t.clients.size })),
    })],
  ],
};
