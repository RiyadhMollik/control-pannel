'use strict';
// Sends notices from the server itself through the local Postfix (sendmail), one message per recipient.
const os = require('os');
const crypto = require('crypto');
const { run } = require('../../shared/exec');
const v = require('../../shared/validate');

// RFC 2047 words of at most 75 characters, so any text is safe in a header.
function word(s) {
  const t = String(s).replace(/[\r\n\0]+/g, ' ');
  if (/^[\x20-\x7e]*$/.test(t) && t.length < 900 && !t.includes('=?')) return t;
  const out = []; let cur = '';
  for (const ch of t) { if (Buffer.byteLength(cur + ch) > 42) { out.push(cur); cur = ''; } cur += ch; }
  if (cur) out.push(cur);
  return out.map((x) => `=?UTF-8?B?${Buffer.from(x).toString('base64')}?=`).join('\r\n ');
}
const phrase = (s) => (/^[A-Za-z0-9 ._-]*$/.test(s) ? `"${s}"` : /^[\x20-\x7e]*$/.test(s) ? `"${s.replace(/["\\]/g, '\\$&')}"` : word(s));
function serverFrom(store) {
  const c = store.setting('contact_email', '');
  return c && v.RE.email.test(c) ? c : `root@${os.hostname()}`;
}
async function deliver(envelopeFrom, to, raw) {
  if (!v.RE.email.test(to) || (envelopeFrom && !/^[^\s@<>]+@[^\s@<>]+$/.test(envelopeFrom))) return { ok: false, error: 'Invalid address' };
  const r = await run('/usr/sbin/sendmail', ['-i', '-f', envelopeFrom || '<>', '--', to], { input: raw, timeout: 60000 });
  return { ok: r.ok, error: r.ok ? null : (r.stderr || r.stdout).trim().split('\n').slice(-1)[0] };
}
async function send({ from, fromName, to, subject, text, replyTo, headers = {} }) {
  const lines = [
    `From: ${fromName ? `${phrase(fromName)} ` : ''}<${from}>`, `To: <${to}>`, `Subject: ${word(subject)}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`, `Message-ID: <${crypto.randomBytes(16).toString('hex')}@${os.hostname()}>`,
    ...(replyTo ? [`Reply-To: <${replyTo}>`] : []), 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64',
    'Auto-Submitted: auto-generated', ...Object.entries(headers).map(([k, x]) => `${k}: ${word(x)}`)];
  const body = Buffer.from(text).toString('base64').replace(/(.{76})/g, '$1\r\n');
  return deliver(from, to, `${lines.join('\r\n')}\r\n\r\n${body}\r\n`.replace(/\r\n/g, '\n'));
}
module.exports = { send, deliver, serverFrom, word, phrase };
