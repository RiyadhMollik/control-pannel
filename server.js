#!/usr/bin/env node
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const config = require('./lib/config');

config.load();
const auth = require('./lib/auth');

const MODULES = ['system', 'files', 'databases', 'cron', 'processes', 'apps', 'web', 'backups', 'logs', 'terminal', 'users'];
const routes = new Map(); // "METHOD /path" -> { handler, raw }
for (const mod of [...MODULES.map((n) => `./modules/${n}`), './lib/tasks']) {
  for (const r of require(mod).routes) routes.set(`${r[0]} ${r[1]}`, { handler: r[2], raw: !!(r[3] && r[3].raw) });
}

// Which permission section each API prefix belongs to.
const SECTION_OF = {
  system: 'dashboard', files: 'files', db: 'databases', apps: 'apps', web: 'websites', ssl: 'websites',
  cron: 'cron', processes: 'processes', backups: 'backups', logs: 'logs', terminal: 'terminal', users: 'users', account: 'account',
};

const PUBLIC = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'",
};

function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...headers });
  res.end(data);
}

function readJson(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error('Body too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.join(PUBLIC, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 404, { error: 'Not found' });
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      // SPA fallback
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache', ...SECURITY_HEADERS });
      return fs.createReadStream(path.join(PUBLIC, 'index.html')).pipe(res);
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ...SECURITY_HEADERS });
    fs.createReadStream(file).pipe(res);
  });
}

function loggedIn(res, u, ip) {
  auth.updateUser(u.username, { lastLogin: Date.now() });
  auth.audit(u.username, 'login', ip);
  const s = auth.createSession(u.username);
  return send(res, 200, { ok: true, csrf: s.csrf }, { 'Set-Cookie': auth.sessionCookie(s.id, auth.SESSION_TTL / 1000) });
}

async function handleAuth(req, res, pathname, ip) {
  if (pathname === '/api/session' && req.method === 'GET') {
    const s = auth.getSession(req);
    return send(res, 200, {
      setup: auth.isSetup(), loggedIn: !!s, csrf: s ? s.csrf : null, hostname: os.hostname(), user: os.userInfo().username,
      me: s ? auth.publicUser(s.user) : null,
    });
  }
  if (pathname === '/api/setup' && req.method === 'POST') {
    if (auth.isSetup()) return send(res, 409, { error: 'Already set up' });
    const { username, password } = await readJson(req);
    const u = auth.createUser({ username: username || 'admin', password, role: 'admin' });
    return loggedIn(res, u, ip);
  }
  if (pathname === '/api/login' && req.method === 'POST') {
    if (auth.rateLimited(ip)) return send(res, 429, { error: 'Too many failed attempts. Try again later.' });
    const { username, password } = await readJson(req);
    const u = auth.login(username || 'admin', password);
    if (!u) {
      auth.recordFailure(ip);
      auth.audit(String(username || '').slice(0, 40), 'login-failed', ip);
      return send(res, 401, { error: 'Wrong username or password' });
    }
    auth.clearFailures(ip);
    return loggedIn(res, u, ip);
  }
  if (pathname === '/api/logout' && req.method === 'POST') {
    auth.destroySession(req);
    return send(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie('', 0) });
  }
  return false;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const { pathname } = url;
  const ip = req.socket.remoteAddress;
  try {
    if (!pathname.startsWith('/api/')) return serveStatic(req, res, pathname);
    if (await handleAuth(req, res, pathname, ip) !== false) return;

    const session = auth.getSession(req);
    if (!session) return send(res, 401, { error: 'Not logged in' });
    if (req.method !== 'GET' && req.headers['x-csrf-token'] !== session.csrf) return send(res, 403, { error: 'Bad CSRF token' });

    const route = routes.get(`${req.method} ${pathname}`);
    if (!route) return send(res, 404, { error: 'Unknown endpoint' });
    const section = SECTION_OF[pathname.split('/')[2]];
    if (!auth.can(session.user, section)) return send(res, 403, { error: 'You do not have access to this section' });

    const body = route.raw || req.method === 'GET' ? {} : await readJson(req);
    const query = Object.fromEntries(url.searchParams);
    if (req.method !== 'GET' && !/^\/api\/terminal\/(input|resize)$/.test(pathname)) {
      const detail = { ...query, ...body }; ['password', 'content', 'input', 'data'].forEach((k) => { if (k in detail) detail[k] = '…'; });
      auth.audit(session.username, pathname.slice(5), JSON.stringify(detail));
    }
    const result = await route.handler({ req, res, query, body, session, user: session.user });
    if (result === undefined) return; // handler wrote the response itself
    send(res, 200, result);
  } catch (e) {
    if (!e.status) console.error(e);
    if (!res.headersSent) send(res, e.status || 500, { error: e.message || 'Server error' });
    else res.end();
  }
});

const { host, port } = config.get();
server.listen(port, host, () => {
  console.log(`Control panel running at http://${host}:${port}`);
  if (!auth.isSetup()) console.log('First run: open the URL to create the admin account.');
});

// Exit cleanly on Ctrl+C / systemctl stop so terminal sessions are torn down too.
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
