'use strict';
// Certificates, keys and CSRs: parsing and checks with node:crypto, creation with openssl.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { must } = require('../../shared/exec');
const paths = require('../paths');

const httpError = (status, msg, field) => Object.assign(new Error(msg), { status, field });
const PEM_CERT = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+?-----END CERTIFICATE-----/g;
const PEM_KEY = /-----BEGIN (RSA |EC |)PRIVATE KEY-----[A-Za-z0-9+/=\s]+?-----END (RSA |EC |)PRIVATE KEY-----/;
const PEM_CSR = /-----BEGIN CERTIFICATE REQUEST-----[A-Za-z0-9+/=\s]+?-----END CERTIFICATE REQUEST-----/;
const SSL_DIR = path.join(paths.etc, 'ssl', 'domains');

function certsIn(text) { return (String(text || '').match(PEM_CERT) || []).map((p) => p.replace(/\r/g, '').trim()); }
function parseCert(pem) {
  const list = certsIn(pem);
  if (!list.length) throw httpError(400, 'That is not a PEM certificate (-----BEGIN CERTIFICATE-----)', 'cert');
  let x;
  try { x = new crypto.X509Certificate(list[0]); } catch (e) { throw httpError(400, `The certificate cannot be read: ${e.message}`, 'cert'); }
  const sans = (x.subjectAltName || '').split(/,\s*/).filter((s) => s.startsWith('DNS:')).map((s) => s.slice(4).toLowerCase());
  const cn = ((x.subject || '').match(/(?:^|\n)CN=([^\n]+)/) || [])[1];
  const names = sans.length ? sans : cn ? [cn.toLowerCase()] : [];
  return {
    x509: x, pem: list[0], chain: list.slice(1), names,
    issuer: ((x.issuer || '').match(/(?:^|\n)(?:O|CN)=([^\n]+)/) || [])[1] || x.issuer,
    notBefore: Date.parse(x.validFrom), notAfter: Date.parse(x.validTo),
    selfSigned: x.issuer === x.subject && (() => { try { return x.verify(x.publicKey); } catch { return false; } })(),
    fingerprint: x.fingerprint256,
  };
}
function parseKey(pem) {
  const m = String(pem || '').replace(/\r/g, '').match(PEM_KEY);
  if (!m) throw httpError(400, 'That is not a PEM private key (-----BEGIN PRIVATE KEY-----)', 'key');
  try {
    const k = crypto.createPrivateKey(m[0]);
    const d = k.asymmetricKeyDetails || {};
    return { keyObject: k, pem: k.export({ type: 'pkcs8', format: 'pem' }).trim(), type: k.asymmetricKeyType === 'rsa' ? `RSA ${d.modulusLength}` : `EC ${d.namedCurve || ''}`.trim() };
  } catch (e) { throw httpError(400, `The private key cannot be read: ${e.message}`, 'key'); }
}
const keyMatches = (cert, key) => { try { return cert.x509.checkPrivateKey(key.keyObject); } catch { return false; } };
const covers = (cert, name) => !!cert.x509.checkHost(name, { subject: 'never' }) || cert.names.includes(name);

function generateKey(type = 'rsa2048') {
  const opts = type === 'ecdsa' ? ['ec', { namedCurve: 'prime256v1' }] : ['rsa', { modulusLength: type === 'rsa4096' ? 4096 : 2048 }];
  const { privateKey } = crypto.generateKeyPairSync(opts[0], opts[1]);
  return parseKey(privateKey.export({ type: 'pkcs8', format: 'pem' }));
}

// Subject fields for CSRs and self-signed certificates.
const FIELD = /^[A-Za-z0-9 .,'&()@_-]{0,64}$/;
function subject({ cn, o = '', ou = '', l = '', st = '', c = '', email = '' }) {
  for (const [k, val] of Object.entries({ o, ou, l, st })) if (!FIELD.test(val)) throw httpError(400, `Invalid characters in ${k.toUpperCase()}`, k);
  if (c && !/^[A-Z]{2}$/.test(c)) throw httpError(400, 'The country must be a two-letter code', 'c');
  if (email && !/^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+$/.test(email)) throw httpError(400, 'Invalid email', 'email');
  const parts = [['C', c], ['ST', st], ['L', l], ['O', o], ['OU', ou], ['CN', cn], ['emailAddress', email]].filter(([, x]) => x);
  return `/${parts.map(([k, x]) => `${k}=${x.replace(/([/=])/g, '\\$1')}`).join('/')}`;
}
async function withKeyFile(keyPem, fn) {
  const dir = path.join(paths.data, 'tmp', `ssl-${crypto.randomBytes(6).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { const f = path.join(dir, 'key.pem'); fs.writeFileSync(f, keyPem, { mode: 0o600 }); return await fn(f, dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const sanArg = (names) => `subjectAltName=${names.map((n) => `DNS:${n}`).join(',')}`;
function checkNames(names) {
  if (!names.length || names.length > 100) throw httpError(400, 'Enter 1–100 domains', 'names');
  for (const n of names) if (!/^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(n)) throw httpError(400, `Invalid domain: ${n}`, 'names');
}
async function makeCsr(keyPem, names, fields) {
  checkNames(names);
  return withKeyFile(keyPem, async (kf) => (await must('openssl', ['req', '-new', '-key', kf, '-subj', subject({ ...fields, cn: names[0] }), '-addext', sanArg(names)])).stdout.trim());
}
async function selfSign(keyPem, names, fields = {}, days = 365) {
  checkNames(names);
  return withKeyFile(keyPem, async (kf) => (await must('openssl', ['req', '-x509', '-new', '-key', kf, '-days', String(days), '-subj', subject({ ...fields, cn: names[0] }), '-addext', sanArg(names)])).stdout.trim());
}
function parseCsr(pem) {
  const m = String(pem || '').match(PEM_CSR);
  if (!m) throw httpError(400, 'That is not a certificate signing request', 'csr');
  return m[0].trim();
}

// Installed certificate files for a domain (read by nginx, which runs its master as root).
function domainDir(domain) {
  if (!/^[a-z0-9.-]{3,253}$/.test(domain)) throw httpError(400, 'Invalid domain');
  return path.join(SSL_DIR, domain);
}
function writeFiles(domain, certPem, chain, keyPem) {
  const dir = domainDir(domain);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = (n) => path.join(dir, `.${n}.new`);
  fs.writeFileSync(tmp('cert.pem'), `${[certPem, ...chain].join('\n')}\n`, { mode: 0o644 });
  fs.writeFileSync(tmp('key.pem'), `${keyPem}\n`, { mode: 0o600 });
  const backup = {};
  for (const n of ['cert.pem', 'key.pem']) { const f = path.join(dir, n); backup[n] = fs.existsSync(f) ? fs.readFileSync(f) : null; fs.renameSync(tmp(n), f); }
  return () => { for (const [n, b] of Object.entries(backup)) { const f = path.join(dir, n); if (b === null) fs.rmSync(f, { force: true }); else fs.writeFileSync(f, b); } };
}
function removeFiles(domain) { fs.rmSync(domainDir(domain), { recursive: true, force: true }); }

module.exports = { parseCert, parseKey, keyMatches, covers, generateKey, makeCsr, selfSign, parseCsr, certsIn, writeFiles, removeFiles, domainDir, SSL_DIR };
