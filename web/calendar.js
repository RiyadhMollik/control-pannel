'use strict';
// Calendars and contacts over HTTPS (port 2080): checks the mailbox login with the agent, then passes the request
// to Radicale on 127.0.0.1:2095 with the secret that only this service gets.
const http = require('http');
const https = require('https');
const { call } = require('./agent-client');
const { remember } = require('./webdisk');

const PORT = Number(process.env.CP_CALENDAR_BACKEND || 2095);
const METHODS = new Set(['OPTIONS', 'GET', 'HEAD', 'PUT', 'DELETE', 'PROPFIND', 'PROPPATCH', 'REPORT', 'MKCOL', 'MKCALENDAR', 'MOVE', 'POST']); const GROWS = new Set(['PUT', 'MKCOL', 'MKCALENDAR', 'POST']);
const login = remember('calendar.login'); const PASS = ['accept', 'content-type', 'content-length', 'transfer-encoding', 'depth', 'destination', 'overwrite', 'if-match', 'if-none-match', 'host', 'user-agent', 'prefer', 'brief'];

async function serve(req, res) {
  const send = (status, text, h = {}) => { res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(text), ...(req.complete ? {} : { Connection: 'close' }), ...h }); res.end(req.method === 'HEAD' ? undefined : text); };
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox"); res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  if (/^\/\.well-known\/(caldav|carddav)\/?$/.test(req.url)) return send(301, '', { Location: '/' });
  if (!METHODS.has(req.method)) return send(405, 'Not supported');
  try {
    const who = await login(req); let secret; try { ({ secret } = await call('calendar.open', { login: who.login, mark: who.mark })); } catch (e) { if (e.status === 401) who.forget(); throw e; }
    if (who.full && GROWS.has(req.method)) return send(507, 'The storage for calendars and contacts is full');
    if (req.method === 'GET' && req.url === '/') return send(200, 'Calendars and contacts. Add this address to your calendar app.');
    const headers = { authorization: `Basic ${Buffer.from(`${who.login}:${secret}`).toString('base64')}` }; for (const h of PASS) if (req.headers[h] !== undefined) headers[h] = req.headers[h];
    const up = http.request({ host: '127.0.0.1', port: PORT, method: req.method, path: req.url, headers, timeout: 90000 }, (r) => {
      const h = { ...r.headers }; for (const x of ['connection', 'keep-alive', 'transfer-encoding', 'www-authenticate', 'set-cookie']) delete h[x];
      res.writeHead(r.statusCode === 401 ? 502 : r.statusCode, h); r.pipe(res); r.on('error', () => res.destroy());
    });
    up.on('timeout', () => up.destroy()); up.on('error', () => { if (res.headersSent) res.destroy(); else send(503, 'Calendars are not available right now'); }); res.on('close', () => up.destroy()); req.pipe(up);
  } catch (e) {
    const status = e.status >= 400 && e.status < 600 ? e.status : 500; if (status === 500) console.error('[calendar]', e.stack || e);
    if (res.headersSent) return res.destroy();
    send(status, status === 500 ? 'Something went wrong' : e.message, status === 401 ? { 'WWW-Authenticate': 'Basic realm="Calendars and Contacts", charset="UTF-8"' } : {});
  }
  return undefined;
}
function start(port, bind, tls) {
  const s = tls ? https.createServer(tls, serve) : http.createServer(serve); s.headersTimeout = 30000; s.requestTimeout = 120000; s.timeout = 120000;
  s.on('error', (e) => console.error(`[cp-web] calendar port ${port}: ${e.message}`)); s.listen(port, bind, () => console.log(`[cp-web] Calendars on ${bind}:${port}`)); return s;
}
module.exports = { start };
