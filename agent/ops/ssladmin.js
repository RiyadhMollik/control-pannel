'use strict';
// SSL/TLS tools of the admin panel: keys, CSRs and certificates of the server itself, installing on any domain,
// the storage manager, and the TLS versions and ciphers of the web server.
const fs = require('fs');
const tls = require('tls');
const v = require('../../shared/validate');
const { run, must } = require('../../shared/exec');
const certs = require('../lib/certs');
const { applyFiles, waitActive } = require('../lib/safeconf');

const pemS = v.str({ max: 256 * 1024, trim: false, oneLine: false });
const nameS = v.str({ max: 253, lower: true });
const TABLES = { key: 'ssl_keys', csr: 'ssl_csrs', cert: 'ssl_certs' }; // of the hosting accounts (agent/ops/ssl.js)
const SERVER = { key: 'srv_ssl_keys', csr: 'srv_ssl_csrs', cert: 'srv_ssl_certs' };
const bad = (msg, field, status = 400) => Object.assign(new Error(msg), { status, field });

const addKey = (store, k, label) => Number(store.run('INSERT INTO srv_ssl_keys (label, type, pem, created) VALUES (?,?,?,?)', label, k.type, k.pem, Date.now()).lastInsertRowid);
const addCert = (store, c) => Number(store.run('INSERT INTO srv_ssl_certs (names, issuer, not_after, self_signed, pem, created) VALUES (?,?,?,?,?,?)', JSON.stringify(c.names), c.issuer, c.notAfter, c.selfSigned ? 1 : 0, [c.pem, ...c.chain].join('\n'), Date.now()).lastInsertRowid);

// The stored private key that belongs to a certificate. For the agent only; it is never sent to the browser.
function findKey(store, certPem, account) {
  const c = certs.parseCert(certPem);
  const rows = [...store.all('SELECT pem FROM srv_ssl_keys ORDER BY id DESC'), ...(account ? store.all('SELECT pem FROM ssl_keys WHERE account = ? ORDER BY id DESC', account) : [])];
  const hit = rows.find((r) => { try { return certs.keyMatches(c, certs.parseKey(r.pem)); } catch { return false; } });
  return hit ? hit.pem : null;
}

// ---------------------------------------------------------------- TLS settings of nginx
const NGINX_CONF = '/etc/nginx/nginx.conf';
const TLS_FILE = '/etc/nginx/conf.d/cp-ssl.conf';
const MARK = '# cp-ssl: ';
const FORWARD = 'ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305';
const PRESETS = {
  system: { label: 'System default', help: 'Whatever the nginx package ships with. Old TLS versions may be listed there, but this system\'s OpenSSL refuses them.' },
  modern: { label: 'Modern', help: 'TLS 1.3 only. Browsers from 2019 on.', protocols: ['TLSv1.3'], ciphers: FORWARD },
  balanced: { label: 'Balanced (recommended)', help: 'TLS 1.2 and 1.3 with forward secrecy. Works with every browser in use.', protocols: ['TLSv1.2', 'TLSv1.3'], ciphers: FORWARD },
  broad: { label: 'Broad', help: 'TLS 1.2 and 1.3, also with older ciphers, for old devices and programs.', protocols: ['TLSv1.2', 'TLSv1.3'], ciphers: `${FORWARD}:ECDHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA384:AES128-GCM-SHA256:AES256-GCM-SHA384:AES128-SHA256` },
};
// The lines of nginx.conf that would clash with ours are commented out, and come back with "System default".
function nginxConf(text, managed) {
  const clean = text.split('\n').map((l) => l.replace(MARK, ''));
  return clean.map((l) => (managed && /^\s*ssl_(protocols|ciphers|prefer_server_ciphers|session_tickets)\s/.test(l) ? l.replace(/^(\s*)/, `$1${MARK}`) : l)).join('\n');
}
async function handshake(store) {
  const site = store.get('SELECT domain FROM ssl_installed ORDER BY domain LIMIT 1');
  if (!site) return; // nothing is served over HTTPS yet
  await new Promise((ok, no) => {
    const s = tls.connect({ host: '127.0.0.1', port: 443, servername: site.domain, rejectUnauthorized: false, timeout: 8000 }, () => { s.destroy(); ok(); });
    s.on('timeout', () => { s.destroy(); no(new Error('port 443 does not answer')); });
    s.on('error', (e) => no(new Error(`a test connection to ${site.domain} failed: ${e.message}`)));
  });
}
async function cipherNames(list) {
  const r = await run('openssl', ['ciphers', list]);
  if (!r.ok || !r.stdout.trim()) throw bad('OpenSSL does not know these ciphers', 'ciphers');
  return r.stdout.trim().split(':');
}

const fields = { o: v.optional(v.str({ max: 64 }), ''), ou: v.optional(v.str({ max: 64 }), ''), l: v.optional(v.str({ max: 64 }), ''), st: v.optional(v.str({ max: 64 }), ''), c: v.optional(v.str({ max: 2 }), ''), email: v.optional(v.str({ max: 120 }), '') };
const kindS = v.oneOf(['key', 'csr', 'cert']);
const refS = { scope: v.oneOf(['server', 'account']), kind: kindS, id: v.int({ min: 1 }) };
const tableOf = ({ scope, kind }) => (scope === 'server' ? SERVER : TABLES)[kind];

const ops = {
  'ssladmin.generate': {
    role: 'root', schema: v.obj({ names: v.arr(nameS, { min: 1, max: 100 }), keyType: v.optional(v.oneOf(['rsa2048', 'rsa4096', 'ecdsa']), 'rsa2048'), days: v.optional(v.int({ min: 1, max: 3650 }), 365), ...fields }), target: (a) => a.names[0],
    async handler({ names, keyType, days, ...f }, { store }) {
      const k = certs.generateKey(keyType); const list = [...new Set(names)];
      const csr = await certs.makeCsr(k.pem, list, f);
      const c = certs.parseCert(await certs.selfSign(k.pem, list, f, days));
      const keyId = addKey(store, k, list[0]);
      const csrId = Number(store.run('INSERT INTO srv_ssl_csrs (key_id, names, pem, created) VALUES (?,?,?,?)', keyId, JSON.stringify(list), csr, Date.now()).lastInsertRowid);
      return { keyId, csrId, certId: addCert(store, c), csr, cert: c.pem };
    },
  },
  'ssladmin.saveCert': {
    role: 'root', schema: v.obj({ certContent: pemS, key: v.optional(pemS, ''), label: v.optional(v.str({ max: 100 }), '') }),
    handler({ certContent, key, label }, { store }) {
      const c = certs.parseCert(certContent);
      if (key.trim()) {
        const k = certs.parseKey(key);
        if (!certs.keyMatches(c, k)) throw bad('The private key does not match the certificate', 'key');
        addKey(store, k, label || c.names[0] || '');
      }
      return { id: addCert(store, c), names: c.names, notAfter: c.notAfter };
    },
  },
  'ssladmin.storage': {
    role: 'root', read: true, schema: v.obj({}),
    handler(_, { store }) {
      const names = (r) => ({ ...r, names: JSON.parse(r.names) });
      return {
        items: [
          ...store.all('SELECT id, label, type, created FROM srv_ssl_keys').map((r) => ({ scope: 'server', kind: 'key', names: [r.label], ...r })),
          ...store.all('SELECT id, names, created FROM srv_ssl_csrs').map((r) => ({ scope: 'server', kind: 'csr', ...names(r) })),
          ...store.all('SELECT id, names, issuer, not_after, self_signed, created FROM srv_ssl_certs').map((r) => ({ scope: 'server', kind: 'cert', ...names(r) })),
          ...store.all('SELECT id, account, label, type, created FROM ssl_keys').map((r) => ({ scope: 'account', kind: 'key', names: [r.label], ...r })),
          ...store.all('SELECT id, account, names, created FROM ssl_csrs').map((r) => ({ scope: 'account', kind: 'csr', ...names(r) })),
          ...store.all('SELECT id, account, names, issuer, not_after, self_signed, created FROM ssl_certs').map((r) => ({ scope: 'account', kind: 'cert', ...names(r) })),
        ].sort((a, b) => b.created - a.created),
      };
    },
  },
  // Not marked "read": every download, above all of a private key, belongs in the audit log.
  'ssladmin.download': {
    role: 'root', schema: v.obj(refS), target: (a) => `${a.scope} ${a.kind} ${a.id}`,
    handler(a, { store, httpError }) { const r = store.get(`SELECT pem FROM ${tableOf(a)} WHERE id = ?`, a.id); if (!r) throw httpError(404, 'Not found'); return { pem: r.pem }; },
  },
  'ssladmin.delete': {
    role: 'root', schema: v.obj(refS), target: (a) => `${a.scope} ${a.kind} ${a.id}`,
    handler(a, { store, httpError }) { if (!store.run(`DELETE FROM ${tableOf(a)} WHERE id = ?`, a.id).changes) throw httpError(404, 'Not found'); },
  },

  'ssladmin.domains': {
    role: 'root', read: true, schema: v.obj({}),
    handler(_, { store }) { return store.all("SELECT d.domain, d.account, i.issuer, i.not_after, i.source FROM domains d LEFT JOIN ssl_installed i ON i.domain = d.domain WHERE d.type != 'alias' ORDER BY d.domain"); },
  },
  // The newest stored certificate that covers a domain, to fill in the form. Says whether its key is stored too.
  'ssladmin.lookup': {
    role: 'root', read: true, schema: v.obj({ domain: v.str({ re: v.RE.domain, lower: true }) }),
    handler({ domain }, { store, httpError }) {
      const d = store.get('SELECT account FROM domains WHERE domain = ?', domain);
      if (!d) throw httpError(404, `${domain} is not on this server`);
      const rows = [...store.all('SELECT pem, not_after, self_signed FROM srv_ssl_certs WHERE not_after > ?', Date.now()), ...store.all('SELECT pem, not_after, self_signed FROM ssl_certs WHERE account = ? AND not_after > ?', d.account, Date.now())]
        .filter((r) => certs.covers(certs.parseCert(r.pem), domain)).sort((a, b) => a.self_signed - b.self_signed || b.not_after - a.not_after);
      if (!rows.length) return { found: false };
      const c = certs.parseCert(rows[0].pem);
      return { found: true, cert: c.pem, chain: c.chain.join('\n'), hasKey: !!findKey(store, rows[0].pem, d.account) };
    },
  },
  'ssladmin.install': {
    role: 'root', schema: v.obj({ domain: v.str({ re: v.RE.domain, lower: true }), certContent: pemS, key: v.optional(pemS, ''), chainContent: v.optional(pemS, '') }), target: (a) => a.domain,
    handler({ domain, certContent, key, chainContent }, { store, httpError }) {
      const d = store.get('SELECT account, type FROM domains WHERE domain = ?', domain);
      if (!d) throw httpError(404, `${domain} is not on this server`);
      if (d.type === 'alias') throw httpError(400, `${domain} is an alias: install the certificate on the main domain, with the alias listed in it`);
      const k = key.trim() ? key : findKey(store, certContent, d.account);
      if (!k) throw bad('No stored key matches this certificate. Paste the private key.', 'key');
      return require('./ssl').install(store, d.account, domain, certContent, k, chainContent, 'manual');
    },
  },

  'ssladmin.tls': {
    role: 'root', read: true, schema: v.obj({}),
    async handler(_, { store }) {
      const eff = (await run('nginx', ['-T'])).stdout; const get = (k) => ((eff.match(new RegExp(`^\\s*${k}\\s+([^;]+);`, 'm')) || [])[1] || null);
      return { config: { preset: 'system', protocols: [], ciphers: '', tickets: true, ...store.setting('nginx_tls', {}) }, presets: Object.entries(PRESETS).map(([id, p]) => ({ id, ...p })), effective: { protocols: get('ssl_protocols'), ciphers: get('ssl_ciphers') } };
    },
  },
  'ssladmin.setTls': {
    role: 'root',
    schema: v.obj({ preset: v.oneOf([...Object.keys(PRESETS), 'custom']), protocols: v.optional(v.arr(v.oneOf(['TLSv1.2', 'TLSv1.3']), { max: 2 }), []), ciphers: v.optional(v.str({ max: 4000, re: /^[A-Za-z0-9+:!@=_-]*$/ }), ''), tickets: v.optional(v.bool(), true) }), target: (a) => a.preset,
    async handler({ preset, protocols, ciphers, tickets }, { store }) {
      const p = preset === 'custom' ? { protocols, ciphers } : PRESETS[preset];
      if (preset === 'custom') {
        if (!protocols.length) throw bad('Choose at least one TLS version', 'protocols');
        const names = await cipherNames(ciphers);
        const weak = names.filter((n) => /NULL|^ADH|^AECDH|EXP|RC4|DES-|MD5/.test(n));
        if (weak.length) throw bad(`These ciphers do not protect visitors: ${weak.slice(0, 5).join(', ')}`, 'ciphers');
      }
      const managed = preset !== 'system';
      const text = managed ? `# Managed by the control panel (SSL Configuration).\nssl_protocols ${p.protocols.join(' ')};\nssl_ciphers ${p.ciphers};\nssl_prefer_server_ciphers off;\nssl_session_tickets ${tickets ? 'on' : 'off'};\n` : null;
      await applyFiles([{ file: NGINX_CONF, content: nginxConf(fs.readFileSync(NGINX_CONF, 'utf8'), managed) }, { file: TLS_FILE, content: text }], {
        test: () => run('nginx', ['-t']), activate: () => must('systemctl', ['reload', 'nginx'], { timeout: 60000 }),
        verify: async () => { await waitActive('nginx', 800); await handshake(store); },
      });
      store.setSetting('nginx_tls', { preset, protocols: p.protocols || [], ciphers: p.ciphers || '', tickets });
    },
  },
};
const schema = `CREATE TABLE IF NOT EXISTS srv_ssl_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL DEFAULT '', type TEXT NOT NULL, pem TEXT NOT NULL, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS srv_ssl_csrs (id INTEGER PRIMARY KEY AUTOINCREMENT, key_id INTEGER, names TEXT NOT NULL, pem TEXT NOT NULL, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS srv_ssl_certs (id INTEGER PRIMARY KEY AUTOINCREMENT, names TEXT NOT NULL, issuer TEXT, not_after INTEGER, self_signed INTEGER NOT NULL DEFAULT 0, pem TEXT NOT NULL, created INTEGER NOT NULL);`;

// New servers get the recommended TLS versions; a choice made in SSL/TLS Configuration is never changed.
function start({ store }) {
  if (store.setting('nginx_tls')) return;
  setTimeout(() => ops['ssladmin.setTls'].handler({ preset: 'balanced', protocols: [], ciphers: '', tickets: true }, { store })
    .catch((e) => console.error('[ssl] default TLS settings:', e.message)), 4000).unref();
}
module.exports = { ops, schema, start, findKey, nginxConf };
