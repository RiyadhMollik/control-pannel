'use strict';
// Mail program setup: answers Thunderbird (autoconfig) and Outlook (autodiscover) with this server's mail
// settings. nginx passes only those addresses here. The answer depends on the domain alone, so it never
// tells whether a mailbox exists.
const http = require('http');
const { call } = require('./agent-client');

const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@([A-Za-z0-9.-]{3,253})$/;
const xml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

function thunderbird(domain, host) {
  const server = (tag, type, port, sock) => `<${tag} type="${type}"><hostname>${xml(host)}</hostname><port>${port}</port><socketType>${sock}</socketType><authentication>password-cleartext</authentication><username>%EMAILADDRESS%</username></${tag}>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<clientConfig version="1.1"><emailProvider id="${xml(domain)}"><domain>${xml(domain)}</domain><displayName>${xml(domain)}</displayName><displayShortName>${xml(domain)}</displayShortName>
${server('incomingServer', 'imap', 993, 'SSL')}
${server('incomingServer', 'pop3', 995, 'SSL')}
${server('outgoingServer', 'smtp', 465, 'SSL')}
${server('outgoingServer', 'smtp', 587, 'STARTTLS')}
</emailProvider></clientConfig>\n`;
}
function outlook(email, host) {
  const p = (type, port, enc) => `<Protocol><Type>${type}</Type><Server>${xml(host)}</Server><Port>${port}</Port><LoginName>${xml(email)}</LoginName><DomainRequired>off</DomainRequired><SPA>off</SPA><SSL>on</SSL><Encryption>${enc}</Encryption><AuthRequired>on</AuthRequired></Protocol>`;
  return `<?xml version="1.0" encoding="utf-8"?>
<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/responseschema/2006"><Response xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a"><Account><AccountType>email</AccountType><Action>settings</Action>
${p('IMAP', 993, 'SSL')}${p('POP3', 995, 'SSL')}${p('SMTP', 465, 'SSL')}
</Account></Response></Autodiscover>\n`;
}
async function answer(req, res) {
  const send = (status, body, type = 'text/plain') => { res.writeHead(status, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(body); };
  let url; try { url = new URL(req.url, 'http://x'); } catch { return send(400, 'Bad request'); }
  const discover = /^\/autodiscover\//i.test(url.pathname);
  let body = ''; req.setEncoding('utf8');
  for await (const c of req) { body += c; if (body.length > 65536) return send(413, 'Too large'); }
  let email = discover ? (body.match(/<EMailAddress>\s*([^<\s]{3,320})\s*<\/EMailAddress>/i) || [])[1] || '' : url.searchParams.get('emailaddress') || '';
  const m = email.match(EMAIL); if (!m) email = '';
  if (discover && !email) return send(400, 'Send an autodiscover request with an email address');
  const domain = (m ? m[1] : String(req.headers.host || '').replace(/:\d+$/, '').replace(/^autoconfig\./i, '')).toLowerCase();
  if (!DOMAIN.test(domain)) return send(404, 'Not found');
  try {
    const { host } = await call('mail.clientConfig', { domain }, null);
    return send(200, discover ? outlook(email, host) : thunderbird(domain, host), discover ? 'text/xml' : 'application/xml');
  } catch (e) { return send(e.status === 404 ? 404 : 503, e.status === 404 ? 'Not found' : 'Try again later'); }
}
function start(port) {
  const s = http.createServer((req, res) => { answer(req, res).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); }); });
  s.requestTimeout = 15000; s.headersTimeout = 10000;
  s.on('error', (e) => console.error(`[cp-web] mail setup port ${port}: ${e.message}`));
  s.listen(port, '127.0.0.1');
  return s;
}
module.exports = { start, thunderbird, outlook };
