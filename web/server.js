#!/usr/bin/env node
'use strict';
// cp-web: serves the admin panel (2087) and hosting panel (2083) over HTTPS. Runs as the unprivileged `cp-panel`
// user. Holds sessions only; every action is forwarded to the root agent with the session's actor.
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { call, openStream, readReply } = require('./agent-client');
const { attach: attachTerminal } = require('./ws');

const UI = path.join(__dirname, 'ui');
const SHARED = path.join(__dirname, '..', 'shared');
const SSL_DIR = process.env.CP_SSL || '/etc/cp/ssl';
const DEV = process.env.CP_DEV === '1'; // plain HTTP, for local development only
const BIND = process.env.CP_BIND || '0.0.0.0';
const PANELS = {
  whm: { port: Number(process.env.CP_WHM_PORT || 2087), cookie: 'whm_session', page: 'whm.html' },
  cpanel: { port: Number(process.env.CP_CPANEL_PORT || 2083), cookie: 'cpanel_session', page: 'cpanel.html' },
};
let IDLE = 60 * 60 * 1000; // sessions expire after this long without requests (Tweak Settings)
let SAME_IP = false; // refuse a session from another address than the one that logged in (Tweak Settings)
const RECHECK = 30 * 1000; // re-validate the actor with the agent this often
// Ops the browser can never call directly (they have their own endpoints, or are install-time only).
const BLOCKED = new Set(['auth.login', 'extlogin.start', 'extlogin.startLink', 'extlogin.callback', 'extlogin.finish', 'auth.sso.redeem', 'auth.bootstrapRoot', 'auth.check', 'apitokens.authenticate', 'webdisk.login', 'webdisk.do', 'webdisk.get', 'webdisk.put', 'calendar.login', 'calendar.open']);
// While a security policy wants something from this login first (a new password, two-factor set-up), only these work.
const MUST_OPS = new Set(['secquestions.get', 'secquestions.set', 'auth.changePassword', 'twofactor.status', 'twofactor.begin', 'twofactor.enable']);

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2' };

// ---------- sessions ----------
const sessions = new Map(); // token -> { panel, actor, csrf, lastSeen, checked }
setInterval(() => { const now = Date.now(); for (const [t, s] of sessions) if (now - s.lastSeen > IDLE) sessions.delete(t); }, 60000).unref();
const loadRules = () => call('settings.web', {}, null).then((r) => { IDLE = r.sessionMinutes * 60000; SAME_IP = r.sessionIp; }, () => {}); // keep the old rules while the agent restarts
loadRules(); setInterval(loadRules, 30000).unref();

function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) { const i = part.indexOf('='); if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim(); }
  return out;
}
function setCookie(res, panel, value, maxAge) {
  const p = PANELS[panel];
  res.setHeader('Set-Cookie', `${p.cookie}=${value}; Path=/; HttpOnly; SameSite=Strict${DEV ? '' : '; Secure'}${maxAge !== undefined ? `; Max-Age=${maxAge}` : ''}`);
}
// `mark` changes whenever the login's password does, so a session made with an older password ends.
function newSession(res, panel, actor, mark = null) {
  const token = crypto.randomBytes(32).toString('hex');
  const s = { panel, actor, mark, csrf: crypto.randomBytes(24).toString('hex'), lastSeen: Date.now(), checked: Date.now(), ip: clientIp(res.req) };
  sessions.set(token, s);
  setCookie(res, panel, token);
  return s;
}
async function recheck(s, mark) {
  const { mark: now, ...actor } = await call('auth.check', mark ? { mark } : {}, s.actor);
  s.actor = { ...s.actor, ...actor }; s.mark = now || null; s.checked = Date.now();
}
// After one of these, every open session asks the agent again at its next request instead of within RECHECK.
const REVOKES = /password|suspend|terminate|delete|reset|setOwner|setPrivileges/i;
async function afterCall(op, s) {
  if (!REVOKES.test(op)) return;
  for (const x of sessions.values()) x.checked = 0;
  // Whoever changes their own password stays logged in here; their other sessions end.
  if (s && op === 'auth.changePassword') await recheck(s, null);
}
async function getSession(req, panel, { restrictedOk = false } = {}) {
  const token = cookies(req)[PANELS[panel].cookie];
  const s = token && sessions.get(token);
  if (!s || s.panel !== panel) return null;
  if (SAME_IP && s.ip !== clientIp(req)) return null;
  if (Date.now() - s.lastSeen > IDLE) { sessions.delete(token); return null; }
  s.lastSeen = Date.now();
  if (Date.now() - s.checked > RECHECK) {
    try { await recheck(s, s.mark); } catch (e) {
      if (e.status === 401 || e.status === 403) { sessions.delete(token); return null; }
      throw e;
    }
  }
  s.token = token;
  if (s.actor.must && !restrictedOk) throw Object.assign(new Error('Update your login security first: open the panel and follow the instructions.'), { status: 403 });
  return s;
}
function dropSession(req, res, panel) {
  const token = cookies(req)[PANELS[panel].cookie];
  if (token) sessions.delete(token);
  setCookie(res, panel, '', 0);
}

// ---------- helpers ----------
const originHost = (o) => { try { return new URL(o).host; } catch { return null; } }; // "null" (a sandboxed page) is no host
const parseUrl = (req) => { try { return new URL(req.url, 'http://x'); } catch { return null; } };
function clientIp(req) { return req.socket.remoteAddress ? req.socket.remoteAddress.replace(/^::ffff:/, '') : ''; }
function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': typeof body === 'object' && !Buffer.isBuffer(body) ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(data);
}
function readJson(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error('Request too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { if (!chunks.length) return resolve({}); try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); } });
    req.on('error', reject);
  });
}
function serveFile(res, file) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Not found');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
    return undefined;
  });
}
function staticPath(urlPath) {
  // /shared/features.js is also used by the browser.
  if (urlPath === '/shared/features.js') return path.join(SHARED, 'features.js');
  const rel = path.normalize(decodeURIComponent(urlPath)).replace(/^([/\\])+/, '');
  if (rel.split(/[/\\]/).some((x) => x.startsWith('.'))) return null;
  const full = path.join(UI, rel);
  return full.startsWith(UI + path.sep) ? full : null;
}

// ---------- request handling ----------
function handler(panel) {
  return async (req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    const url = parseUrl(req);
    if (!url) return send(res, 400, 'Bad request');
    const p = url.pathname;
    try {
      if (p.startsWith('/3rdparty/phpMyAdmin/') || p === '/3rdparty/phpMyAdmin') return await pmaProxy(panel, req, res, p);
      if (panel === 'cpanel' && p === '/webmail/open') return await webmailOpen(req, res, url);
      if (panel === 'cpanel' && p.startsWith('/3rdparty/roundcube/')) return await webmailProxy(req, res, url);
      if (p.startsWith('/api/')) return await api(panel, req, res, p, url);
      if (p.startsWith('/openid/')) return await openid(panel, req, res, p, url);
      if (p.startsWith('/plugin/') && req.method === 'GET') {
        // The page of a plugin: "sandbox" gives it an origin of its own, so it can reach neither the session nor the panel's pages.
        const s = await getSession(req, panel); if (!s) return send(res, 401, 'Not logged in');
        const r = await call('plugins.page', { id: p.slice(8) }, { ...s.actor, panel, ip: clientIp(req) }).catch((e) => { if (!e.status || e.status >= 500) throw e; return null; });
        if (!r) return send(res, 404, 'Not found');
        res.setHeader('Content-Security-Policy', "sandbox allow-scripts allow-forms allow-modals; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'");
        res.setHeader('X-Frame-Options', 'SAMEORIGIN');
        return send(res, 200, r.page, { 'Content-Type': 'text/html; charset=utf-8' });
      }
      if (p === '/sso' && panel === 'cpanel') return await sso(req, res, url);
      if (panel === 'cpanel' && p.startsWith('/ddns/')) return await ddnsUpdate(req, res, p, url);
      if (panel === 'cpanel' && p.startsWith('/confirm/')) return await confirmSender(req, res, p);
      if (panel === 'cpanel' && p.startsWith('/lists/unsubscribe/')) return await listUnsubscribe(req, res, p);
      if (p === '/' || p === '/index.html') return serveFile(res, path.join(UI, PANELS[panel].page));
      const f = staticPath(p);
      if (!f || /\.html$/.test(f)) return send(res, 404, 'Not found');
      return serveFile(res, f);
    } catch (e) {
      const status = e.status || (e instanceof URIError ? 400 : 500);
      if (status >= 500) console.error(`[cp-web] ${req.method} ${p}:`, e.message);
      if (!res.headersSent) send(res, status, { error: e.message, field: e.field });
      return undefined;
    }
  };
}

async function api(panel, req, res, p, url) {
  if (p === '/api/session' && req.method === 'GET') {
    const branding = await call('settings.branding', {}, null).catch(() => ({ name: 'DPanel' }));
    const s = await getSession(req, panel, { restrictedOk: true });
    // Ports as the browser sees them (they differ behind NAT or port mapping).
    const ports = { whm: Number(process.env.CP_WHM_PUBLIC_PORT || PANELS.whm.port), cpanel: Number(process.env.CP_CPANEL_PUBLIC_PORT || PANELS.cpanel.port) };
    const languages = await call('locales.list', {}, null).catch(() => ({ default: 'en', custom: [] }));
    const logins = s ? [] : await call('extlogin.providers', {}, null).catch(() => []);
    return send(res, 200, s ? { panel, branding, ports, languages, actor: s.actor, csrf: s.csrf } : { panel, branding, ports, languages, logins, actor: null });
  }
  if (p === '/api/locale' && req.method === 'GET') return send(res, 200, await call('locales.messages', { code: url.searchParams.get('code') || '' }, null));
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    // Same-origin requests only (the session cookie is SameSite=Strict as well).
    const origin = req.headers.origin;
    if (origin && originHost(origin) !== req.headers.host) return send(res, 403, { error: 'Cross-origin request refused' });
  }
  if (p === '/api/login' && req.method === 'POST') {
    const b = await readJson(req, 16 * 1024);
    const r = await call('auth.login', { panel, username: String(b.username || ''), password: String(b.password || ''), otp: b.otp ? String(b.otp) : undefined, answer: b.answer ? String(b.answer) : undefined, ip: clientIp(req) });
    if (!r.actor) return send(res, 200, { needOtp: r.needOtp, needAnswer: r.needAnswer });
    dropSession(req, res, panel);
    const s = newSession(res, panel, { ...r.actor, panel }, r.mark);
    return send(res, 200, { actor: s.actor, csrf: s.csrf, lastLogin: r.lastLogin, lastIp: r.lastIp });
  }
  if (/^Bearer /i.test(req.headers.authorization || '')) return tokenCall(panel, req, res, p);
  const s = await getSession(req, panel, { restrictedOk: true });
  if (!s) return send(res, 401, { error: 'Your session has expired. Please log in again.' });
  if (req.method !== 'GET' && req.headers['x-csrf-token'] !== s.csrf) return send(res, 403, { error: 'Invalid security token. Reload the page.' });
  if (p === '/api/openid/link' && req.method === 'POST') {
    const b = await readJson(req, 16 * 1024);
    return send(res, 200, { url: (await call('extlogin.startLink', { ...openidArgs(panel, req, res, String(b.provider || '')), password: String(b.password || '') }, { ...s.actor, panel, ip: clientIp(req) })).url });
  }
  if (p === '/api/logout' && req.method === 'POST') {
    if (s.pma) call('mysql.pmaEnd', { user: s.pma.user }, s.actor).catch(() => {});
    if (s.webmail) call('webmail.end', { token: s.webmail.token }, s.actor).catch(() => {});
    sessions.delete(s.token); setCookie(res, panel, '', 0); return send(res, 200, { ok: true });
  }

  const m = p.match(/^\/api\/rpc\/([a-zA-Z0-9_.]+)$/);
  if (s.actor.must && !(m && MUST_OPS.has(m[1]))) return send(res, 403, { error: 'Update your login security first: reload the page and follow the instructions.' });
  if (m && req.method === 'POST') {
    const op = m[1];
    if (BLOCKED.has(op)) return send(res, 404, { error: 'Unknown operation' });
    const args = await readJson(req);
    const result = await call(op, args, { ...s.actor, panel, ip: clientIp(req) });
    await afterCall(op, s);
    if (MUST_OPS.has(op)) s.checked = 0; // re-read what the login still has to do
    return send(res, 200, result === undefined ? { ok: true } : result);
  }
  // Streams: POST /api/stream/<op>?a=<base64url JSON args> uploads the request body;
  // GET /api/stream/<op>?a=... downloads (the agent checks the op is that kind of stream).
  const sm = p.match(/^\/api\/stream\/([a-zA-Z0-9_.]+)$/);
  if (sm && (req.method === 'POST' || req.method === 'GET')) {
    let args;
    try { args = JSON.parse(Buffer.from(url.searchParams.get('a') || 'e30', 'base64url').toString('utf8')); } catch { return send(res, 400, { error: 'Bad arguments' }); }
    const actor = { ...s.actor, panel, ip: clientIp(req) };
    return req.method === 'POST' ? streamIn(sm[1], args, actor, req, res) : streamOut(sm[1], args, actor, req, res);
  }
  return send(res, 404, { error: 'Not found' });
}

// API tokens: "Authorization: Bearer cpt_…" on /api/rpc/<op>. No cookie is read, so no CSRF token is needed.
// The agent checks the token and its scope; here each token gets 120 calls a minute.
const TOKEN_RATE = 120;
const tokenCalls = new Map(); // token id -> { start, n }
setInterval(() => { const now = Date.now(); for (const [k, w] of tokenCalls) if (now - w.start > 60000) tokenCalls.delete(k); }, 60000).unref();
async function tokenCall(panel, req, res, p) {
  const m = p.match(/^\/api\/rpc\/([a-zA-Z0-9_.]+)$/);
  if (!m || req.method !== 'POST' || BLOCKED.has(m[1])) return send(res, 404, { error: 'API tokens can only be used with POST /api/rpc/<operation>' });
  const ip = clientIp(req);
  const { id, actor } = await call('apitokens.authenticate', { panel, token: req.headers.authorization.slice(7).trim(), op: m[1], ip });
  const now = Date.now(); let w = tokenCalls.get(id);
  if (!w || now - w.start >= 60000) { w = { start: now, n: 0 }; tokenCalls.set(id, w); }
  if (++w.n > TOKEN_RATE) return send(res, 429, { error: 'Too many calls with this API token. Slow down.' }, { 'Retry-After': String(Math.ceil((w.start + 60000 - now) / 1000)) });
  const result = await call(m[1], await readJson(req), { ...actor, ip });
  await afterCall(m[1], null);
  return send(res, 200, result === undefined ? { ok: true } : result);
}

async function streamIn(op, args, actor, req, res) {
  const sock = openStream(op, args, actor, 'in');
  const reply = readReply(sock);
  req.pipe(sock); // ends the socket's write side when the body is complete
  req.on('aborted', () => sock.destroy());
  try {
    const { msg } = await reply;
    sock.destroy();
    return send(res, 200, msg.result === undefined || msg.result === null ? { ok: true } : msg.result);
  } catch (e) {
    req.unpipe(sock); req.resume(); // drain so the error response can be read
    throw e;
  }
}

async function streamOut(op, args, actor, req, res) {
  const sock = openStream(op, args, actor, 'out');
  sock.end();
  const { msg, rest } = await readReply(sock);
  const h = msg.header || {};
  const name = String(h.name || 'download').replace(/[^\x20-\x7e]|["\\]/g, '_');
  const headers = {
    'Content-Type': /^[a-z]+\/[a-z0-9.+-]+$/i.test(h.mime || '') ? h.mime : 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(String(h.name || 'download'))}`,
    'Cache-Control': 'no-store',
  };
  if (Number.isFinite(h.size)) headers['Content-Length'] = String(h.size);
  res.writeHead(200, headers);
  if (rest.length) res.write(rest);
  sock.pipe(res);
  sock.resume();
  sock.on('error', () => res.destroy());
  res.on('close', () => sock.destroy());
}

// ---------- phpMyAdmin ----------
// Proxies /3rdparty/phpMyAdmin/ to the internal phpMyAdmin (127.0.0.1:2090), signing in with a
// temporary MySQL login that the agent creates for this session (the account's databases only;
// all databases for the admin root). The panel's own cookies are never forwarded.
const PMA = { host: '127.0.0.1', port: Number(process.env.CP_PMA_PORT || 2090) };
async function pmaProxy(panel, req, res, p) {
  const s = await getSession(req, panel);
  if (!s) { res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' }); return res.end(); }
  if (p === '/3rdparty/phpMyAdmin') { res.writeHead(302, { Location: '/3rdparty/phpMyAdmin/' }); return res.end(); }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const origin = req.headers.origin;
    if (origin && originHost(origin) !== req.headers.host) return send(res, 403, 'Cross-origin request refused');
  }
  if (!s.pma || s.pma.expires - Date.now() < 10 * 60 * 1000) {
    s.pma = await call('mysql.pmaSession', {}, { ...s.actor, panel, ip: clientIp(req) });
  }
  const headers = { ...req.headers };
  for (const h of Object.keys(headers)) if (/^x-cp-|^x-forwarded-|^forwarded$|^connection$|^upgrade$/i.test(h)) delete headers[h];
  const ours = new Set(Object.values(PANELS).map((x) => x.cookie));
  const jar = (req.headers.cookie || '').split(';').map((c) => c.trim()).filter((c) => c && !ours.has(c.split('=')[0]));
  if (jar.length) headers.cookie = jar.join('; '); else delete headers.cookie;
  headers['x-cp-pma-auth'] = Buffer.from(`${s.pma.user}:${s.pma.password}`).toString('base64');
  if (!DEV) headers['x-cp-https'] = 'on';
  // phpMyAdmin sends its own security headers; ours (strict CSP) would break it.
  for (const h of ['Content-Security-Policy', 'X-Frame-Options']) res.removeHeader(h);
  return new Promise((resolve) => {
    const up = http.request({ ...PMA, method: req.method, path: req.url, headers }, (r) => {
      const out = { ...r.headers };
      delete out.connection; delete out['keep-alive']; delete out['transfer-encoding'];
      res.writeHead(r.statusCode, out);
      r.pipe(res);
      r.on('end', resolve);
    });
    up.on('error', () => { if (!res.headersSent) send(res, 502, 'phpMyAdmin is not available on this server.'); resolve(); });
    req.pipe(up);
    res.on('close', () => up.destroy());
  });
}

// ---------- Webmail (Roundcube on 127.0.0.1:2091) ----------
const RC = { host: '127.0.0.1', port: Number(process.env.CP_RC_PORT || 2091) };
// Forwards a request to an internal service. Client headers that only the panel may set are dropped,
// and so are the panel's own cookies, so the internal application never sees a panel session.
function forward(upstream, req, res, extra, unavailable) {
  const headers = { ...req.headers };
  for (const h of Object.keys(headers)) if (/^x-cp-|^x-forwarded-|^forwarded$|^connection$|^upgrade$/i.test(h)) delete headers[h];
  const ours = new Set(Object.values(PANELS).map((x) => x.cookie));
  const jar = (req.headers.cookie || '').split(';').map((c) => c.trim()).filter((c) => c && !ours.has(c.split('=')[0]));
  if (jar.length) headers.cookie = jar.join('; '); else delete headers.cookie;
  Object.assign(headers, extra);
  if (!DEV) headers['x-cp-https'] = 'on';
  for (const h of ['Content-Security-Policy', 'X-Frame-Options']) res.removeHeader(h);
  return new Promise((resolve) => {
    const up = http.request({ ...upstream, method: req.method, path: req.url, headers }, (r) => {
      const out = { ...r.headers };
      delete out.connection; delete out['keep-alive']; delete out['transfer-encoding'];
      res.writeHead(r.statusCode, out);
      r.pipe(res);
      r.on('end', resolve);
    });
    up.on('error', () => { if (!res.headersSent) send(res, 502, unavailable); resolve(); });
    req.pipe(up);
    res.on('close', () => up.destroy());
  });
}
function sameOrigin(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return true;
  const origin = req.headers.origin;
  return !origin || originHost(origin) === req.headers.host;
}
// Hosting panel "Check Email": a short-lived Dovecot sign-in for one mailbox of this account.
async function webmailOpen(req, res, url) {
  const s = await getSession(req, 'cpanel');
  if (!s) { res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' }); return res.end(); }
  const address = String(url.searchParams.get('address') || '').toLowerCase();
  if (s.webmail) call('webmail.end', { token: s.webmail.token }, s.actor).catch(() => {});
  s.webmail = null;
  s.webmail = await call('webmail.session', { address }, { ...s.actor, panel: 'cpanel', ip: clientIp(req) });
  res.writeHead(302, { Location: '/3rdparty/roundcube/', 'Cache-Control': 'no-store' });
  return res.end();
}
async function webmailProxy(req, res, url) {
  const s = await getSession(req, 'cpanel');
  if (!s || !s.webmail || s.webmail.expires < Date.now()) { res.writeHead(302, { Location: '/#/email_accounts', 'Cache-Control': 'no-store' }); return res.end(); }
  if (!sameOrigin(req)) return send(res, 403, 'Cross-origin request refused');
  if (url.searchParams.get('_task') === 'logout') {
    call('webmail.end', { token: s.webmail.token }, s.actor).catch(() => {});
    s.webmail = null;
    res.writeHead(302, { Location: '/#/email_accounts', 'Cache-Control': 'no-store' }); return res.end();
  }
  const auth = Buffer.from(`${s.webmail.address}:${s.webmail.token}`).toString('base64');
  return forward(RC, req, res, { 'x-cp-webmail-auth': auth }, 'Webmail is not available on this server.');
}
// Port 2096: Roundcube's own login page, for mailbox owners signing in with their email password.
function webmailHandler() {
  return async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    const url = parseUrl(req);
    if (!url) return send(res, 400, 'Bad request');
    if (!url.pathname.startsWith('/3rdparty/roundcube/')) { res.writeHead(302, { Location: '/3rdparty/roundcube/' }); return res.end(); }
    try {
      if (!sameOrigin(req)) return send(res, 403, 'Cross-origin request refused');
      return await forward(RC, req, res, {}, 'Webmail is not available on this server.');
    } catch (e) {
      console.error('[cp-web] webmail:', e.message);
      return res.headersSent ? res.destroy() : send(res, 500, 'Webmail failed');
    }
  };
}

// Admin panel "Log in to Hosting Panel": one-time token -> Hosting panel session.
// ---------- external logins (OpenID Connect) ----------
// The provider sends the browser back from another site, where the session cookie (SameSite=Strict) is not sent. A
// cookie of its own ties each login to the browser that started it.
const openidCookie = (panel) => `cp_openid_${panel}`;
const setOpenid = (res, panel, value, maxAge) => res.appendHeader('Set-Cookie', `${openidCookie(panel)}=${value}; Path=/openid; HttpOnly; SameSite=Lax${DEV ? '' : '; Secure'}; Max-Age=${maxAge}`);
const openidArgs = (panel, req, res, provider) => { const bind = crypto.randomBytes(24).toString('base64url'); setOpenid(res, panel, bind, 600); return { panel, provider, bind, redirect: `${DEV ? 'http' : 'https'}://${req.headers.host}/openid/callback` }; };
async function openid(panel, req, res, p, url) {
  const html = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const page = (status, body) => send(res, status, `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Log in</title><link rel="stylesheet" href="/common/app.css"></head><body><div class="login-wrap"><div class="login-card"><h1>Log in</h1>${body}</div></div></body></html>`, { 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'no-referrer' });
  const go = (to) => { res.writeHead(302, { Location: to, 'Cache-Control': 'no-store' }); res.end(); };
  const done = (r, state, error = '') => {
    if (r.linked) { setOpenid(res, panel, '', 0); return go(`/#/${panel === 'whm' ? 'two_factor_whm' : 'two_factor'}`); }
    if (r.actor) {
      const old = cookies(req)[PANELS[panel].cookie]; if (old) sessions.delete(old);
      newSession(res, panel, { ...r.actor, panel }, r.mark); setOpenid(res, panel, '', 0); return go('/');
    }
    return page(200, `${error ? `<div class="alert err" role="alert">${html(error)}</div>` : ''}<form method="post" action="/openid/finish"><input type="hidden" name="state" value="${html(state)}">
      ${r.needAnswer ? `<label class="f"><span>${html(r.needAnswer)}</span><input type="text" name="answer" autocomplete="off" required></label>` : ''}${r.needOtp ? '<label class="f"><span>Security Code</span><input type="text" name="otp" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" required></label>' : ''}<button class="btn primary" type="submit">Log in</button></form>`);
  };
  const bind = cookies(req)[openidCookie(panel)] || '';
  try {
    if (p === '/openid/start' && req.method === 'GET') { const r = await call('extlogin.start', openidArgs(panel, req, res, url.searchParams.get('provider') || ''), null); return go(r.url); }
    if (p === '/openid/callback' && req.method === 'GET') {
      const state = url.searchParams.get('state') || ''; if (url.searchParams.get('error')) return page(403, '<p>The login was cancelled or refused by the provider.</p><p><a href="/">Back to the login page</a></p>');
      return done(await call('extlogin.callback', { panel, state, code: url.searchParams.get('code') || '', bind, ip: clientIp(req) }, null), state);
    }
    if (p === '/openid/finish' && req.method === 'POST') {
      const o = req.headers.origin; if (o && o !== 'null' && originHost(o) !== req.headers.host) return send(res, 403, 'Cross-origin request refused');
      let body = ''; for await (const c of req) { body += c; if (body.length > 8192) return send(res, 413, 'Too large'); }
      const f = new URLSearchParams(body); const state = f.get('state') || ''; const otp = (f.get('otp') || '').replace(/\s/g, '');
      return done(await call('extlogin.finish', { panel, state, bind, ip: clientIp(req), otp: otp || undefined, answer: f.get('answer') || undefined }, null), state);
    }
  } catch (e) { if (!e.status || e.status === 500) throw e; return page(e.status, `<div class="alert err" role="alert">${html(e.message)}</div><p><a href="/">Back to the login page</a></p>`); }
  return send(res, 404, 'Not found');
}
async function sso(req, res, url) {
  const token = url.searchParams.get('token') || '';
  try {
    const r = await call('auth.sso.redeem', { token, ip: clientIp(req) });
    dropSession(req, res, 'cpanel');
    newSession(res, 'cpanel', { ...r.actor, panel: 'cpanel' });
    res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store', 'Set-Cookie': res.getHeader('Set-Cookie') });
    res.end();
  } catch (e) {
    send(res, e.status || 401, 'This login link is invalid or has expired. Return to the admin panel and try again.');
  }
}

// ---------- public links: Dynamic DNS updates and leaving a mailing list ----------
// Both carry their own secret and use no session, so the agent decides everything.
async function ddnsUpdate(req, res, p, url) {
  if (req.method !== 'GET' && req.method !== 'POST') return send(res, 405, 'Use GET or POST');
  req.resume();
  const args = { token: p.slice('/ddns/'.length), client: clientIp(req) };
  if (url.searchParams.get('ip')) args.ip = url.searchParams.get('ip');
  try { const r = await call('ddns.update', args, null); return send(res, 200, `${r.status} ${r.host} ${r.ip}\n`); } catch (e) {
    if (!e.status || e.status >= 500) throw e;
    return send(res, e.status, `error ${e.status === 400 && e.field !== undefined ? 'Bad request' : e.message}\n`);
  }
}
// The page a sender opens to confirm mail held by BoxTrapper. Only the button confirms, not opening the page.
async function confirmSender(req, res, p) {
  const html = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const page = (status, text, button = false) => send(res, status, `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex"><title>Confirm your message</title><link rel="stylesheet" href="/common/app.css"></head><body><div class="login"><div class="panel"><div class="pb"><h1>Confirm your message</h1><p>${text}</p>${button ? '<form method="post"><button class="btn primary" type="submit">Deliver My Message</button></form>' : ''}</div></div></div></body></html>`, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  if (!['GET', 'HEAD', 'POST'].includes(req.method)) return send(res, 405, 'Use GET or POST');
  req.resume();
  try {
    const r = await call('boxtrapper.confirm', { token: p.slice('/confirm/'.length), confirm: req.method === 'POST' }, null);
    return r.done ? page(200, `Thank you. Your messages to ${html(r.address)} are delivered.`) : page(200, `Your message to ${html(r.address)} is waiting.`, true);
  } catch (e) { if (!e.status || e.status >= 500) throw e; return page(404, 'This link is not valid any more.'); }
}
async function listUnsubscribe(req, res, p) {
  const html = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const page = (status, text, button = false) => send(res, status, `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex"><title>Mailing list</title><link rel="stylesheet" href="/common/app.css"></head><body><main class="coming"><h1>Mailing list</h1><p>${text}</p>${button ? '<form method="post"><button class="btn primary">Unsubscribe</button></form>' : ''}</main></body></html>`, { 'Content-Type': 'text/html; charset=utf-8' });
  // A link scanner that opens the page must not unsubscribe anyone: only the button (or a mail program's POST) does.
  if (!['GET', 'HEAD', 'POST'].includes(req.method)) return send(res, 405, 'Use GET or POST');
  req.resume();
  try {
    const r = await call('lists.unsubscribe', { token: p.slice('/lists/unsubscribe/'.length), confirm: req.method === 'POST' }, null);
    return r.subscribed ? page(200, `Stop sending messages of <strong>${html(r.list)}</strong> to ${html(r.address)}?`, true) : page(200, `${html(r.address)} no longer receives messages of <strong>${html(r.list)}</strong>.`);
  } catch (e) { if (!e.status || e.status >= 500) throw e; return page(404, 'This link is not valid any more.'); }
}

function start() {
  for (const [panel, cfg] of Object.entries(PANELS)) {
    let server;
    if (DEV) server = http.createServer(handler(panel));
    else {
      server = https.createServer({
        key: fs.readFileSync(path.join(SSL_DIR, 'panel.key')),
        cert: fs.readFileSync(path.join(SSL_DIR, 'panel.crt')),
        minVersion: 'TLSv1.2',
      }, handler(panel));
    }
    server.requestTimeout = 0; // long uploads and streams
    attachTerminal(server, panel, { session: (req) => getSession(req, panel), alive: (x) => sessions.get(x.token) === x && Date.now() - x.lastSeen <= IDLE, clientIp });
    server.headersTimeout = 30000;
    server.listen(cfg.port, BIND, () => console.log(`[cp-web] ${panel.toUpperCase()} on ${DEV ? 'http' : 'https'}://${BIND}:${cfg.port}`));
  }
  const wport = Number(process.env.CP_WEBMAIL_PORT || 2096);
  const w = DEV ? http.createServer(webmailHandler()) : https.createServer({
    key: fs.readFileSync(path.join(SSL_DIR, 'panel.key')), cert: fs.readFileSync(path.join(SSL_DIR, 'panel.crt')), minVersion: 'TLSv1.2',
  }, webmailHandler());
  w.headersTimeout = 30000;
  w.on('error', (e) => console.error(`[cp-web] webmail port ${wport}: ${e.message}`));
  const tls = DEV ? null : { key: fs.readFileSync(path.join(SSL_DIR, 'panel.key')), cert: fs.readFileSync(path.join(SSL_DIR, 'panel.crt')), minVersion: 'TLSv1.2' };
  require('./webdisk').start(Number(process.env.CP_WEBDISK_PORT || 2078), BIND, tls);
  require('./calendar').start(Number(process.env.CP_CALENDAR_PORT || 2080), BIND, tls);
  w.listen(wport, BIND, () => console.log(`[cp-web] Webmail on ${DEV ? 'http' : 'https'}://${BIND}:${wport}`));
}

if (require.main === module) {
  require('./automail').start(Number(process.env.CP_AUTOMAIL_PORT || 2094));
  // One request's unexpected error must not end the service, and with it everyone's session.
  process.on('unhandledRejection', (e) => console.error('[cp-web] unhandled:', (e && e.stack) || e));
  start();
}
module.exports = { start };
