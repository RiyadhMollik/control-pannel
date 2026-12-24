'use strict';
// Server notifications: notify(store, event, { subject, body, to }) sends to the contacts chosen in
// Contact Manager, by email and by webhook. It never throws, so callers need no error handling.
const crypto = require('crypto');
const dns = require('dns').promises;
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const { run } = require('../../shared/exec');

const EVENTS = {
  service_down: ['A service failed', true], service_recovered: ['A failed service was restarted', true],
  disk_full: ['A disk is almost full', true], cert_expiring: ['A certificate is about to expire', true],
  autossl_failed: ['AutoSSL could not issue a certificate', true], backup_failed: ['A backup failed', true],
  updates: ['System updates are available or were installed', true], reboot: ['The server was restarted from the panel', true],
  config_changed: ['Hostname, root password or database root password changed', true],
  admin_login: ['Someone logged in to the admin panel', false],
  account_created: ['A hosting account was created', false], account_removed: ['A hosting account was terminated', false],
  account_suspended: ['A hosting account was suspended or unsuspended', false], hook_failed: ['A hook script failed', true],
};
function register(id, title, on = true) { if (!EVENTS[id]) EVENTS[id] = [title, on]; }

const config = (store) => ({ emails: [], urls: [], events: {}, ...store.setting('notify', {}) });
function routes(store) {
  const c = config(store);
  return Object.entries(EVENTS).map(([id, [title, on]]) => ({ id, title, email: on, webhook: on, ...(c.events[id] || {}) }));
}
function recipients(store) {
  return [...new Set([store.setting('contact_email', ''), ...config(store).emails].filter(Boolean))];
}

// ---------- email ----------
const clean = (s) => String(s).replace(/[\r\n\0]+/g, ' ').trim();
const header = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`);
async function sendMail(to, subject, body) {
  const host = os.hostname();
  const msg = [`From: "Control Panel" <root@${host}>`, `To: ${to.map(clean).join(', ')}`, `Subject: ${header(clean(subject).slice(0, 200))}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`, `Message-ID: <${crypto.randomUUID()}@${host}>`, 'Auto-Submitted: auto-generated',
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '',
    Buffer.from(`${body}\n`).toString('base64').replace(/(.{76})/g, '$1\n'), ''].join('\n');
  const r = await run('sendmail', ['-i', '-f', `root@${host}`, '--', ...to], { input: msg, timeout: 30000 });
  if (!r.ok) throw new Error((r.stderr || 'sendmail failed').trim().slice(0, 200));
}

// ---------- webhooks ----------
// A webhook must point outside this server and its networks: otherwise it could be used to reach
// internal services. The address is checked after DNS and the connection is pinned to it.
const PRIVATE = new net.BlockList();
for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]) PRIVATE.addSubnet(a, n, 'ipv4');
const GLOBAL6 = new net.BlockList(); GLOBAL6.addSubnet('2000::', 3, 'ipv6');
const NOT6 = new net.BlockList(); for (const [a, n] of [['2001::', 32], ['2001:db8::', 32], ['2002::', 16]]) NOT6.addSubnet(a, n, 'ipv6');
function isPublic(ip) {
  const own = Object.values(os.networkInterfaces()).flat().some((a) => a.address === ip);
  if (own) return false;
  if (net.isIPv4(ip)) return !PRIVATE.check(ip, 'ipv4');
  return net.isIPv6(ip) && GLOBAL6.check(ip, 'ipv6') && !NOT6.check(ip, 'ipv6');
}
async function resolvePublic(url) {
  let u; try { u = new URL(url); } catch { throw Object.assign(new Error('That is not a valid address'), { status: 400 }); }
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password) throw Object.assign(new Error('Use an https:// address without a user name'), { status: 400 });
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await dns.lookup(host, { all: true }).catch(() => []);
  if (!addrs.length) throw Object.assign(new Error(`${host} does not resolve`), { status: 400 });
  if (!addrs.every((a) => isPublic(a.address))) throw Object.assign(new Error(`${host} points to a private, reserved or local address`), { status: 400 });
  return { u, addr: addrs[0] };
}
async function postWebhook(url, data) {
  const { u, addr } = await resolvePublic(url);
  const body = JSON.stringify(data);
  const lookup = (_h, o, cb) => (o && o.all ? cb(null, [addr]) : cb(null, addr.address, addr.family));
  await new Promise((ok, bad) => {
    const req = (u.protocol === 'https:' ? https : http).request(u, { method: 'POST', lookup, timeout: 10000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'User-Agent': 'control-panel-webhook' } }, (res) => {
      res.resume(); // redirects are not followed: the target would escape the address check
      if (res.statusCode >= 200 && res.statusCode < 300) ok(); else bad(new Error(`HTTP ${res.statusCode}`));
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', bad);
    req.end(body);
  });
}

// ---------- sending ----------
async function notify(store, event, { subject, body = '', to, repeatAfter = 10 * 60 * 1000 } = {}) {
  const result = { email: null, webhook: null };
  try {
    const route = routes(store).find((r) => r.id === event) || { email: true, webhook: true };
    // The same message again within a few minutes tells nobody anything new.
    if (store.get('SELECT 1 FROM notify_log WHERE event = ? AND subject = ? AND time > ?', event, subject, Date.now() - repeatAfter)) return { skipped: true };
    const id = store.run('INSERT INTO notify_log (time, event, subject, body) VALUES (?,?,?,?)', Date.now(), event, clean(subject), String(body).slice(0, 20000)).lastInsertRowid;
    const host = os.hostname();
    const mail = to && to.length ? to : recipients(store);
    if (!route.email) result.email = 'off';
    else if (!mail.length) result.email = 'no address';
    else await sendMail(mail, `[${host}] ${subject}`, body || subject).then(() => { result.email = `sent to ${mail.join(', ')}`; }, (e) => { result.email = `failed: ${e.message}`; });
    const urls = config(store).urls;
    if (!route.webhook) result.webhook = 'off';
    else if (urls.length) {
      const text = `[${host}] ${subject}${body ? `\n${body}` : ''}`;
      const out = [];
      // "text" and "content" are what chat services show; the other fields are for scripts.
      for (const url of urls) await postWebhook(url, { event, server: host, time: new Date().toISOString(), subject: clean(subject), body, text, content: text.slice(0, 1900) }).then(() => out.push('sent'), (e) => out.push(`failed: ${e.message}`));
      result.webhook = out.join('; ');
    }
    store.run('UPDATE notify_log SET email = ?, webhook = ? WHERE id = ?', result.email, result.webhook, id);
    store.run('DELETE FROM notify_log WHERE id <= (SELECT MAX(id) FROM notify_log) - 1000');
  } catch (e) { console.error('[cpd] notify:', e.message); }
  return result;
}

const schema = `CREATE TABLE IF NOT EXISTS notify_log (id INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, event TEXT NOT NULL,
  subject TEXT NOT NULL, body TEXT, email TEXT, webhook TEXT);`;

module.exports = { notify, register, routes, recipients, config, sendMail, postWebhook, resolvePublic, isPublic, EVENTS, schema };
