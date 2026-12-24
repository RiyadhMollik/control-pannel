'use strict';
// Manage Service SSL Certificates: the certificates of the panel itself, the mail server and the FTP server.
const fs = require('fs');
const os = require('os');
const path = require('path');
const tls = require('tls');
const v = require('../../shared/validate');
const { run, must } = require('../../shared/exec');
const certs = require('../lib/certs');
const { applyFiles, waitActive } = require('../lib/safeconf');
const paths = require('../paths');

const file = (n) => path.join(paths.ssl, n);
const FTP_PEM = '/etc/ssl/private/pure-ftpd.pem';
// The panel comes last: its restart cuts the connection that waits for the answer.
const panelLast = (ids) => [...new Set(ids)].sort((a, b) => (a === 'panel') - (b === 'panel'));
const delayed = (fn) => { setTimeout(() => fn().catch(() => {}), 1500); };
// port: where the certificate can be seen in use. starttls services are checked with openssl.
const SERVICES = {
  panel: { label: 'Control panel (admin, hosting and webmail)', cert: file('panel.crt'), key: file('panel.key'), installed: () => true,
    files: (c, k) => [{ file: file('panel.crt'), content: c, mode: 0o644 }, { file: file('panel.key'), content: k, mode: 0o640 }] },
  mail: { label: 'Mail server (SMTP, IMAP, POP3)', cert: file('mail.crt'), key: file('mail.key'), installed: () => fs.existsSync('/usr/sbin/dovecot'),
    files: (c, k) => [{ file: file('mail.crt'), content: c, mode: 0o644 }, { file: file('mail.key'), content: k, mode: 0o600 }],
    test: () => run('doveconf', ['-n']),
    activate: async () => { await must('systemctl', ['reload-or-restart', 'dovecot'], { timeout: 60000 }); await must('systemctl', ['reload-or-restart', 'postfix'], { timeout: 60000 }); },
    verify: async (fp) => { await waitActive('dovecot'); await waitActive('postfix', 200); await presents(993, fp); await presents(465, fp); } },
  ftp: { label: 'FTP server', cert: FTP_PEM, key: FTP_PEM, installed: () => fs.existsSync('/etc/pure-ftpd/conf'),
    files: (c, k) => [{ file: FTP_PEM, content: `${k}${c}`, mode: 0o600 }],
    activate: () => must('systemctl', ['restart', 'pure-ftpd'], { timeout: 60000 }), verify: () => waitActive('pure-ftpd') },
};
function presents(port, fingerprint) {
  return new Promise((ok, no) => {
    const s = tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false, timeout: 8000 }, () => {
      const got = s.getPeerCertificate().fingerprint256; s.destroy();
      if (got === fingerprint) ok(); else no(new Error(`port ${port} still shows the old certificate`));
    });
    s.on('timeout', () => { s.destroy(); no(new Error(`port ${port} does not answer`)); });
    s.on('error', (e) => no(new Error(`port ${port}: ${e.message}`)));
  });
}
function info(id) {
  const s = SERVICES[id];
  const out = { id, label: s.label, installed: s.installed(), names: [], problem: null };
  if (!out.installed) return out;
  try {
    const c = certs.parseCert(fs.readFileSync(s.cert, 'utf8'));
    const host = os.hostname();
    Object.assign(out, { names: c.names, issuer: c.issuer, notBefore: c.notBefore, notAfter: c.notAfter, selfSigned: c.selfSigned, daysLeft: Math.floor((c.notAfter - Date.now()) / 86400000), fingerprint: c.fingerprint });
    if (c.notAfter < Date.now()) out.problem = 'The certificate has expired';
    else if (!certs.covers(c, host)) out.problem = `It does not cover this server's hostname (${host})`;
  } catch (e) { out.problem = e.message; }
  return out;
}

async function installFor(id, certPem, keyPem, chainPem = '') {
  const s = SERVICES[id];
  if (!s.installed()) throw Object.assign(new Error('That service is not installed'), { status: 503 });
  const c = certs.parseCert(`${certPem}\n${chainPem}`); const k = certs.parseKey(keyPem);
  if (!certs.keyMatches(c, k)) throw Object.assign(new Error('The private key does not match the certificate'), { status: 400, field: 'key' });
  if (c.notAfter < Date.now()) throw Object.assign(new Error('The certificate has expired'), { status: 400, field: 'cert' });
  await applyFiles(s.files(`${[c.pem, ...c.chain].join('\n')}\n`, `${k.pem}\n`), { test: s.test, activate: s.activate, verify: s.verify && (() => s.verify(c.fingerprint)) });
  // The panel reads its certificate at start. Restart it after the reply has been sent.
  if (id === 'panel') delayed(() => run('systemctl', ['restart', 'cp-web'], { timeout: 60000 }));
}
async function selfSignFor(ids) {
  const k = certs.generateKey('rsa2048');
  const pem = await certs.selfSign(k.pem, [os.hostname()], {}, 3650);
  for (const id of panelLast(ids)) await installFor(id, pem, k.pem);
}
// After a hostname change: certificates the panel made itself get the new name, bought ones are left alone.
async function renameSelfSigned() {
  const log = []; const own = [];
  for (const id of Object.keys(SERVICES)) {
    const i = info(id);
    if (!i.installed) continue;
    if (i.selfSigned) own.push(id); else if (i.problem) log.push(`The certificate of "${i.label}" was not made by the panel and does not cover the new name: install another one`);
  }
  if (own.length) { await selfSignFor(own); log.push(`Made a new self-signed certificate for: ${own.join(', ')}`); }
  return log;
}

const idS = v.oneOf(Object.keys(SERVICES));
const pemS = v.str({ max: 256 * 1024, trim: false, oneLine: false });
const ops = {
  'servicessl.list': { role: 'root', read: true, schema: v.obj({}), handler() { return { hostname: os.hostname(), services: Object.keys(SERVICES).map(info) }; } },
  'servicessl.install': {
    role: 'root', schema: v.obj({ services: v.arr(idS, { min: 1, max: 3 }), certContent: pemS, key: v.optional(pemS, ''), chainContent: v.optional(pemS, '') }), target: (a) => a.services.join(' '),
    async handler({ services, certContent, key, chainContent }, { store }) {
      let k = key;
      if (!k.trim()) k = require('./ssladmin').findKey(store, certContent);
      if (!k) throw Object.assign(new Error('No stored key matches this certificate. Paste the private key.'), { status: 400, field: 'key' });
      for (const id of panelLast(services)) await installFor(id, certContent, k, chainContent);
      return { services: Object.keys(SERVICES).map(info) };
    },
  },
  'servicessl.reset': {
    role: 'root', schema: v.obj({ service: idS }), target: (a) => a.service,
    async handler({ service }) { await selfSignFor([service]); return info(service); },
  },
};

module.exports = { ops, info, renameSelfSigned, SERVICES };
