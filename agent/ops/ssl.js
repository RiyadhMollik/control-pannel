'use strict';
// SSL/TLS (keys, CSRs, certificates, install), SSL/TLS Status and AutoSSL (hosting panel); Manage AutoSSL and
// Manage SSL Hosts (admin panel). AutoSSL uses certbot against Let's Encrypt (or another ACME server).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const v = require('../../shared/validate');
const { run } = require('../../shared/exec');
const certs = require('../lib/certs');
const paths = require('../paths');
const jobs = require('../lib/jobs');
const { notify } = require('../lib/notify');

const ACME_WEBROOT = '/var/www/cp-acme';
const LE_DIR = path.join(paths.data, 'letsencrypt');
const renewDays = (store) => store.setting('autossl_renew_days', 30); // set in Tweak Settings
const DAY = 86400000;
const PROVIDERS = {
  letsencrypt: 'https://acme-v02.api.letsencrypt.org/directory',
  'letsencrypt-staging': 'https://acme-staging-v02.api.letsencrypt.org/directory',
};
const domainS = v.str({ re: v.RE.domain, lower: true });
const pemS = (max = 64 * 1024) => v.str({ max, trim: false, oneLine: false });
const fieldsS = { o: v.optional(v.str({ max: 64 }), ''), ou: v.optional(v.str({ max: 64 }), ''), l: v.optional(v.str({ max: 64 }), ''),
  st: v.optional(v.str({ max: 64 }), ''), c: v.optional(v.str({ max: 2 }), ''), email: v.optional(v.str({ max: 120 }), '') };

const accounts = () => require('./accounts');
const config = (store) => ({ enabled: true, provider: 'letsencrypt', server: '', insecure: false, ...store.setting('autossl', {}) });
function myDomain(ctx, domain) {
  const d = ctx.store.get('SELECT * FROM domains WHERE domain = ? AND account = ?', domain, ctx.actor.name);
  if (!d) throw ctx.httpError(404, `${domain} is not on your account`);
  if (d.type === 'alias') throw ctx.httpError(400, `${domain} is an alias: install the certificate on the main domain, listing the alias in it`);
  return d;
}
// Names served by a domain's vhost (aliases ride on the main domain).
function vhostNames(store, d) {
  const names = [d.domain];
  if (d.type !== 'sub') names.push(`www.${d.domain}`);
  if (d.type === 'main') for (const a of store.all("SELECT domain FROM domains WHERE account = ? AND type = 'alias'", d.account)) names.push(a.domain, `www.${a.domain}`);
  return names;
}
// AutoSSL also covers the names mail programs ask for settings, when mail for the domain is handled here.
function autosslNames(store, d) {
  const names = vhostNames(store, d); if (d.type === 'sub' || !require('../lib/mail').available()) return names;
  const aliases = d.type === 'main' ? store.all("SELECT domain FROM domains WHERE account = ? AND type = 'alias'", d.account).map((a) => a.domain) : [];
  const remote = (n) => { const m = n.replace(/^auto(config|discover)\./, ''); const r = store.get('SELECT routing FROM mail_domains WHERE domain = ?', m); return r && r.routing === 'remote'; };
  return [...names, ...require('../lib/webconf').mailSetupNames({ ...d, aliases }).filter((n) => !remote(n))];
}
const daysLeft = (t) => Math.floor((t - Date.now()) / DAY);

// Installs a certificate (validated) on a domain and reloads the web server; rolls back on failure.
async function install(store, account, domain, certPem, keyPem, chainPem, source) {
  const cert = certs.parseCert(`${certPem}\n${chainPem || ''}`);
  const key = certs.parseKey(keyPem);
  if (!certs.keyMatches(cert, key)) throw Object.assign(new Error('The private key does not match the certificate'), { status: 400, field: 'key' });
  if (cert.notAfter < Date.now()) throw Object.assign(new Error('The certificate has expired'), { status: 400, field: 'cert' });
  if (!certs.covers(cert, domain)) throw Object.assign(new Error(`The certificate does not cover ${domain} (it covers ${cert.names.join(', ')})`), { status: 400, field: 'cert' });
  const prev = store.get('SELECT ssl FROM domains WHERE domain = ?', domain);
  const undoFiles = certs.writeFiles(domain, cert.pem, cert.chain, key.pem);
  store.run('UPDATE domains SET ssl = 1 WHERE domain = ?', domain);
  try { await accounts().syncWeb(store, account); } catch (e) {
    undoFiles(); store.run('UPDATE domains SET ssl = ? WHERE domain = ?', prev.ssl, domain); await accounts().syncWeb(store, account).catch(() => {}); throw e;
  }
  store.run(`INSERT INTO ssl_installed (domain, account, source, names, issuer, not_after, installed) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(domain) DO UPDATE SET source = excluded.source, names = excluded.names, issuer = excluded.issuer, not_after = excluded.not_after, installed = excluded.installed`,
  domain, account, cert.selfSigned ? 'self-signed' : source, JSON.stringify(cert.names), cert.issuer, cert.notAfter, Date.now());
  return { domain, names: cert.names, issuer: cert.issuer, notAfter: cert.notAfter, selfSigned: cert.selfSigned };
}
async function uninstall(store, account, domain) {
  store.run('UPDATE domains SET ssl = 0, force_https = 0 WHERE domain = ?', domain);
  store.run('DELETE FROM ssl_installed WHERE domain = ?', domain);
  await accounts().syncWeb(store, account);
  certs.removeFiles(domain);
}

// ---------------------------------------------------------------- AutoSSL
// Domain control check: can each name be reached over HTTP on this server?
async function dcvCheck(name) {
  const token = crypto.randomBytes(16).toString('hex');
  const dir = path.join(ACME_WEBROOT, '.well-known', 'acme-challenge');
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  const f = path.join(dir, `cp-dcv-${token}`);
  fs.writeFileSync(f, token, { mode: 0o644 });
  try {
    const body = await new Promise((ok, bad) => {
      const req = http.get({ host: name, port: 80, path: `/.well-known/acme-challenge/cp-dcv-${token}`, timeout: 10000, headers: { 'User-Agent': 'cp-autossl-dcv' } }, (res) => {
        let b = ''; res.setEncoding('utf8');
        res.on('data', (c) => { if (b.length < 200) b += c; });
        res.on('end', () => ok({ status: res.statusCode, body: b }));
      });
      req.on('timeout', () => req.destroy(new Error('timed out')));
      req.on('error', bad);
    });
    if (body.status === 200 && body.body.trim() === token) return { ok: true };
    return { ok: false, why: `HTTP ${body.status}: the name does not point to this server` };
  } catch (e) { return { ok: false, why: e.code === 'ENOTFOUND' ? 'the name does not resolve in DNS' : e.message }; } finally { fs.rmSync(f, { force: true }); }
}

async function certbot(store, names, contact) {
  const c = config(store);
  const server = c.provider === 'custom' ? c.server : PROVIDERS[c.provider];
  if (!server) throw new Error('No ACME server is configured');
  const certName = names[0];
  const args = ['certonly', '--webroot', '-w', ACME_WEBROOT, '--cert-name', certName, '--non-interactive', '--agree-tos', '--force-renewal',
    '--config-dir', LE_DIR, '--work-dir', path.join(LE_DIR, 'work'), '--logs-dir', path.join(LE_DIR, 'logs'), '--server', server,
    ...(contact ? ['-m', contact] : ['--register-unsafely-without-email']), ...(c.insecure ? ['--no-verify-ssl'] : []), ...names.flatMap((n) => ['-d', n])];
  const r = await run('certbot', args, { timeout: 15 * 60 * 1000 });
  if (!r.ok) throw new Error((r.stderr || r.stdout).trim().split('\n').filter((l) => /error|detail|problem|fail/i.test(l)).slice(-3).join(' ') || 'certbot failed');
  const live = path.join(LE_DIR, 'live', certName);
  return { cert: fs.readFileSync(path.join(live, 'cert.pem'), 'utf8'), chain: fs.readFileSync(path.join(live, 'chain.pem'), 'utf8'), key: fs.readFileSync(path.join(live, 'privkey.pem'), 'utf8') };
}

// Does a domain need a (new) certificate from AutoSSL? Valid CA-issued certificates are left alone.
function needsCert(store, d, names) {
  const inst = store.get('SELECT * FROM ssl_installed WHERE domain = ?', d.domain);
  if (!inst) return 'no certificate';
  if (inst.source === 'self-signed') return 'self-signed certificate';
  if (daysLeft(inst.not_after) < renewDays(store)) return `expires in ${daysLeft(inst.not_after)} days`;
  if (inst.source === 'autossl') { const have = JSON.parse(inst.names); const missing = names.filter((n) => !have.includes(n)); if (missing.length) return `does not cover ${missing.join(', ')}`; }
  return null;
}

const runningFor = new Set();
async function autosslAccount(store, account, log) {
  if (runningFor.has(account)) { log(`${account}: already running`); return; }
  runningFor.add(account);
  try {
    const a = store.get('SELECT * FROM accounts WHERE username = ?', account);
    if (!a || a.suspended) { log(`${account}: skipped (suspended)`); return; }
    if (require('./packages').disabledFeatures(store, a.package).has('ssl_status')) { log(`${account}: skipped (AutoSSL is not in the package)`); return; }
    for (const d of store.all("SELECT * FROM domains WHERE account = ? AND type != 'alias' ORDER BY type, domain", account)) {
      const wanted = autosslNames(store, d);
      const why = needsCert(store, d, wanted);
      if (!why) { log(`${d.domain}: certificate is valid, nothing to do`); continue; }
      const ok = [];
      for (const n of wanted) {
        const c = await dcvCheck(n);
        if (c.ok) ok.push(n); else log(`${d.domain}: excluded ${n} (${c.why})`);
      }
      if (!ok.includes(d.domain)) { log(`${d.domain}: cannot issue (${why}); the domain itself failed the check`); continue; }
      // Asking again for the same names would only use up the certificate authority's limits.
      const inst = store.get('SELECT * FROM ssl_installed WHERE domain = ?', d.domain);
      if (inst && inst.source === 'autossl' && daysLeft(inst.not_after) >= renewDays(store) && ok.every((n) => JSON.parse(inst.names).includes(n))) { log(`${d.domain}: certificate is valid for every name that points to this server`); continue; }
      try {
        const got = await certbot(store, ok, a.email || store.setting('contact_email', ''));
        await install(store, account, d.domain, got.cert, got.key, got.chain, 'autossl');
        log(`${d.domain}: installed a new certificate for ${ok.join(', ')} (${why})`);
      } catch (e) { log(`${d.domain}: FAILED ${e.message}`); }
    }
  } finally { runningFor.delete(account); }
}
async function autosslRun(store, accountsList, label) {
  const id = store.run('INSERT INTO autossl_runs (started, account, log) VALUES (?,?,?)', Date.now(), label, '').lastInsertRowid;
  const failed = [];
  const log = (l) => { if (/: (FAILED|cannot issue) /.test(l)) failed.push(l); store.run('UPDATE autossl_runs SET log = log || ? WHERE id = ?', `${new Date().toISOString().slice(11, 19)} ${l}\n`, id); };
  (async () => {
    for (const acc of accountsList) await autosslAccount(store, acc, log).catch((e) => log(`${acc}: FAILED ${e.message}`));
    store.run('UPDATE autossl_runs SET finished = ? WHERE id = ?', Date.now(), id);
    if (failed.length) await notify(store, 'autossl_failed', { subject: `AutoSSL could not issue ${failed.length} certificate(s)`, body: failed.join('\n'), repeatAfter: 3 * DAY });
  })();
  return Number(id);
}

const ops = {
  // ---------------------------------------------------------------- Hosting panel SSL/TLS
  'ssl.overview': {
    role: 'account', feature: 'ssl_tls', read: true,
    schema: v.obj({}),
    handler(_, ctx) {
      const me = ctx.actor.name;
      return {
        keys: ctx.store.all('SELECT id, label, type, created FROM ssl_keys WHERE account = ? ORDER BY id DESC', me),
        csrs: ctx.store.all('SELECT id, key_id, names, created FROM ssl_csrs WHERE account = ? ORDER BY id DESC', me).map((r) => ({ ...r, names: JSON.parse(r.names) })),
        certs: ctx.store.all('SELECT id, names, issuer, not_after, self_signed, created FROM ssl_certs WHERE account = ? ORDER BY id DESC', me).map((r) => ({ ...r, names: JSON.parse(r.names), selfSigned: !!r.self_signed })),
        installed: ctx.store.all("SELECT d.domain, d.type, i.source, i.names, i.issuer, i.not_after FROM domains d LEFT JOIN ssl_installed i ON i.domain = d.domain WHERE d.account = ? AND d.type != 'alias' ORDER BY d.type, d.domain", me)
          .map((r) => ({ ...r, names: r.names ? JSON.parse(r.names) : [] })),
      };
    },
  },
  'ssl.genKey': {
    role: 'account', feature: 'ssl_tls',
    schema: v.obj({ type: v.optional(v.oneOf(['rsa2048', 'rsa4096', 'ecdsa']), 'rsa2048'), label: v.optional(v.str({ max: 100 }), '') }),
    handler({ type, label }, ctx) {
      const k = certs.generateKey(type);
      const id = ctx.store.run('INSERT INTO ssl_keys (account, label, type, pem, created) VALUES (?,?,?,?,?)', ctx.actor.name, label, k.type, k.pem, Date.now()).lastInsertRowid;
      return { id: Number(id), type: k.type };
    },
  },
  'ssl.saveKey': {
    role: 'account', feature: 'ssl_tls',
    schema: v.obj({ pem: pemS(), label: v.optional(v.str({ max: 100 }), '') }),
    handler({ pem, label }, ctx) {
      const k = certs.parseKey(pem);
      return { id: Number(ctx.store.run('INSERT INTO ssl_keys (account, label, type, pem, created) VALUES (?,?,?,?,?)', ctx.actor.name, label, k.type, k.pem, Date.now()).lastInsertRowid) };
    },
  },
  'ssl.getItem': {
    role: 'account', feature: 'ssl_tls', read: true, audit: true,
    schema: v.obj({ kind: v.oneOf(['key', 'csr', 'cert']), id: v.int({ min: 1 }) }),
    target: (a) => `${a.kind} ${a.id}`,
    handler({ kind, id }, ctx) {
      const r = ctx.store.get(`SELECT pem FROM ${{ key: 'ssl_keys', csr: 'ssl_csrs', cert: 'ssl_certs' }[kind]} WHERE id = ? AND account = ?`, id, ctx.actor.name);
      if (!r) throw ctx.httpError(404, 'Not found');
      return { pem: r.pem };
    },
  },
  'ssl.deleteItem': {
    role: 'account', feature: 'ssl_tls',
    schema: v.obj({ kind: v.oneOf(['key', 'csr', 'cert']), id: v.int({ min: 1 }) }),
    target: (a) => `${a.kind} ${a.id}`,
    handler({ kind, id }, ctx) {
      if (!ctx.store.run(`DELETE FROM ${{ key: 'ssl_keys', csr: 'ssl_csrs', cert: 'ssl_certs' }[kind]} WHERE id = ? AND account = ?`, id, ctx.actor.name).changes) throw ctx.httpError(404, 'Not found');
    },
  },
  'ssl.genCsr': {
    role: 'account', feature: 'ssl_tls',
    schema: v.obj({ keyId: v.int({ min: 1 }), names: v.arr(v.str({ max: 253, lower: true }), { min: 1, max: 100 }), ...fieldsS }),
    async handler({ keyId, names, ...fields }, ctx) {
      const k = ctx.store.get('SELECT pem FROM ssl_keys WHERE id = ? AND account = ?', keyId, ctx.actor.name);
      if (!k) throw ctx.httpError(404, 'No such key');
      const pem = await certs.makeCsr(k.pem, names, fields);
      const id = ctx.store.run('INSERT INTO ssl_csrs (account, key_id, names, pem, created) VALUES (?,?,?,?,?)', ctx.actor.name, keyId, JSON.stringify(names), pem, Date.now()).lastInsertRowid;
      return { id: Number(id), pem };
    },
  },
  'ssl.selfSigned': {
    role: 'account', feature: 'ssl_tls',
    schema: v.obj({ keyId: v.optional(v.int({ min: 1 })), names: v.arr(v.str({ max: 253, lower: true }), { min: 1, max: 100 }), ...fieldsS }),
    async handler({ keyId, names, ...fields }, ctx) {
      let keyPem;
      if (keyId) { const k = ctx.store.get('SELECT pem FROM ssl_keys WHERE id = ? AND account = ?', keyId, ctx.actor.name); if (!k) throw ctx.httpError(404, 'No such key'); keyPem = k.pem; } else {
        const k = certs.generateKey('rsa2048'); keyPem = k.pem;
        ctx.store.run('INSERT INTO ssl_keys (account, label, type, pem, created) VALUES (?,?,?,?,?)', ctx.actor.name, `Self-signed: ${names[0]}`, k.type, k.pem, Date.now());
      }
      const pem = await certs.selfSign(keyPem, names, fields);
      const c = certs.parseCert(pem);
      const id = ctx.store.run('INSERT INTO ssl_certs (account, pem, names, issuer, not_after, self_signed, created) VALUES (?,?,?,?,?,1,?)', ctx.actor.name, c.pem, JSON.stringify(c.names), c.issuer, c.notAfter, Date.now()).lastInsertRowid;
      return { id: Number(id), names: c.names, notAfter: c.notAfter };
    },
  },
  'ssl.saveCert': {
    role: 'account', feature: 'ssl_tls',
    schema: v.obj({ pem: pemS() }),
    handler({ pem }, ctx) {
      const c = certs.parseCert(pem);
      const id = ctx.store.run('INSERT INTO ssl_certs (account, pem, names, issuer, not_after, self_signed, created) VALUES (?,?,?,?,?,?,?)', ctx.actor.name, c.pem, JSON.stringify(c.names), c.issuer, c.notAfter, c.selfSigned ? 1 : 0, Date.now()).lastInsertRowid;
      return { id: Number(id), names: c.names, issuer: c.issuer, notAfter: c.notAfter };
    },
  },
  // Install: certificate (pasted or from the library) + key (pasted, or the matching key from the library).
  'ssl.install': {
    role: 'account', feature: 'ssl_tls',
    schema: v.obj({ domain: domainS, cert: v.optional(pemS()), certId: v.optional(v.int({ min: 1 })), key: v.optional(pemS()), cabundle: v.optional(pemS(256 * 1024), '') }),
    target: (a) => a.domain,
    async handler({ domain, cert, certId, key, cabundle }, ctx) {
      myDomain(ctx, domain);
      let certPem = cert;
      if (certId) { const r = ctx.store.get('SELECT pem FROM ssl_certs WHERE id = ? AND account = ?', certId, ctx.actor.name); if (!r) throw ctx.httpError(404, 'No such certificate'); certPem = r.pem; }
      if (!certPem) throw Object.assign(ctx.httpError(400, 'Paste a certificate or choose one'), { field: 'cert' });
      let keyPem = key;
      if (!keyPem || !keyPem.trim()) {
        const c = certs.parseCert(certPem);
        const match = ctx.store.all('SELECT pem FROM ssl_keys WHERE account = ?', ctx.actor.name).find((k) => certs.keyMatches(c, certs.parseKey(k.pem)));
        if (!match) throw Object.assign(ctx.httpError(400, 'No key in your library matches this certificate. Paste the private key.'), { field: 'key' });
        keyPem = match.pem;
      }
      return install(ctx.store, ctx.actor.name, domain, certPem, keyPem, cabundle, 'manual');
    },
  },
  'ssl.uninstall': {
    role: 'account', feature: 'ssl_tls',
    schema: v.obj({ domain: domainS }),
    target: (a) => a.domain,
    async handler({ domain }, ctx) { myDomain(ctx, domain); await uninstall(ctx.store, ctx.actor.name, domain); },
  },

  // ---------------------------------------------------------------- Hosting panel SSL/TLS Status (AutoSSL)
  'ssl.status': {
    role: 'account', feature: 'ssl_status', read: true,
    schema: v.obj({}),
    handler(_, ctx) {
      const me = ctx.actor.name;
      const rows = [];
      for (const d of ctx.store.all("SELECT * FROM domains WHERE account = ? AND type != 'alias' ORDER BY type, domain", me)) {
        const inst = ctx.store.get('SELECT * FROM ssl_installed WHERE domain = ?', d.domain);
        const have = inst ? JSON.parse(inst.names) : [];
        for (const n of vhostNames(ctx.store, d)) {
          const covered = inst && (have.includes(n) || have.some((h) => h.startsWith('*.') && n.endsWith(h.slice(1)) && n.split('.').length === h.split('.').length));
          rows.push({ name: n, vhost: d.domain, status: !inst || !covered ? 'none' : inst.source === 'self-signed' ? 'self-signed' : daysLeft(inst.not_after) < 0 ? 'expired' : daysLeft(inst.not_after) < renewDays(ctx.store) ? 'expiring' : 'valid',
            issuer: covered ? inst.issuer : null, notAfter: covered ? inst.not_after : null, source: covered ? inst.source : null });
        }
      }
      const last = ctx.store.get('SELECT id, started, finished, log FROM autossl_runs WHERE account = ? ORDER BY id DESC LIMIT 1', me);
      return { names: rows, lastRun: last || null, enabled: config(ctx.store).enabled, running: runningFor.has(me) };
    },
  },
  'ssl.autosslRun': {
    role: 'account', feature: 'ssl_status',
    schema: v.obj({}),
    async handler(_, ctx) {
      if (!config(ctx.store).enabled) throw ctx.httpError(403, 'AutoSSL is turned off on this server');
      if (runningFor.has(ctx.actor.name)) throw ctx.httpError(409, 'AutoSSL is already running for your account');
      return { id: await autosslRun(ctx.store, [ctx.actor.name], ctx.actor.name) };
    },
  },
  'ssl.autosslLog': {
    role: 'any', read: true,
    schema: v.obj({ id: v.int({ min: 1 }) }),
    handler({ id }, ctx) {
      const r = ctx.store.get('SELECT * FROM autossl_runs WHERE id = ?', id);
      if (!r) throw ctx.httpError(404, 'No such run');
      if (ctx.actor.kind === 'account' ? r.account !== ctx.actor.name : ctx.actor.role !== 'root') throw ctx.httpError(403, 'Not allowed');
      return r;
    },
  },

  // ---------------------------------------------------------------- Admin panel
  'autossl.config': {
    role: 'root', read: true,
    schema: v.obj({}),
    handler(_, { store }) {
      return { config: config(store), certbot: fs.existsSync('/usr/bin/certbot'), providers: Object.keys(PROVIDERS),
        runs: store.all('SELECT id, started, finished, account FROM autossl_runs ORDER BY id DESC LIMIT 20') };
    },
  },
  'autossl.setConfig': {
    role: 'root',
    schema: v.obj({ enabled: v.bool(), provider: v.oneOf(['letsencrypt', 'letsencrypt-staging', 'custom']), server: v.optional(v.str({ max: 300, re: /^(|https:\/\/[^\s"'<>]+)$/ }), ''), insecure: v.optional(v.bool(), false) }),
    handler(a, { store, httpError }) {
      if (a.provider === 'custom' && !a.server) throw Object.assign(httpError(400, 'Enter the ACME directory URL'), { field: 'server' });
      store.setSetting('autossl', a);
    },
  },
  'autossl.runAll': {
    role: 'root',
    schema: v.obj({ account: v.optional(v.str({ re: v.RE.username })) }),
    async handler({ account }, { store }) {
      const list = account ? [account] : store.all('SELECT username FROM accounts WHERE suspended = 0 ORDER BY username').map((r) => r.username);
      return { id: await autosslRun(store, list, account || null) };
    },
  },
  'ssl.hosts': {
    role: 'root', read: true,
    schema: v.obj({}),
    handler(_, { store }) {
      return store.all('SELECT i.*, d.type FROM ssl_installed i JOIN domains d ON d.domain = i.domain ORDER BY i.not_after')
        .map((r) => ({ ...r, names: JSON.parse(r.names), daysLeft: daysLeft(r.not_after) }));
    },
  },
  'ssl.hostUninstall': {
    role: 'root',
    schema: v.obj({ domain: domainS }),
    target: (a) => a.domain,
    async handler({ domain }, { store, httpError }) {
      const d = store.get('SELECT account FROM domains WHERE domain = ?', domain);
      if (!d) throw httpError(404, 'No such domain');
      await uninstall(store, d.account, domain);
    },
  },
};

// Warns about installed certificates (sites and the server's own services) that are about to expire.
async function checkExpiry(store) {
  const limit = store.setting('cert_warn_days', 14);
  const list = [...store.all('SELECT domain AS name, not_after FROM ssl_installed'), ...Object.keys(require('./service_ssl').SERVICES).map((id) => { const i = require('./service_ssl').info(id); return { name: i.label, not_after: i.notAfter }; })]
    .filter((c) => c.not_after && daysLeft(c.not_after) < limit);
  if (list.length) await notify(store, 'cert_expiring', { subject: `${list.length} certificate(s) expire soon`, body: list.map((c) => `${c.name}: ${daysLeft(c.not_after) < 0 ? 'expired' : `${daysLeft(c.not_after)} days left`}`).join('\n'), repeatAfter: 3 * DAY });
  return list.length ? `${list.length} below ${limit} days` : `All certificates have ${limit} days or more left`;
}

function start({ store }) {
  fs.mkdirSync(path.join(ACME_WEBROOT, '.well-known', 'acme-challenge'), { recursive: true, mode: 0o755 });
  // Every server gets its own minute, so they do not all reach the certificate authority at once.
  const h = crypto.createHash('sha256').update(require('os').hostname()).digest();
  jobs.register({ id: 'autossl', title: 'AutoSSL: issue and renew certificates', schedule: `${h[0] % 60} ${1 + h[1] % 5} * * *`, fn: async () => {
    if (!config(store).enabled) return 'AutoSSL is switched off';
    if (!fs.existsSync('/usr/bin/certbot')) return 'certbot is not installed';
    const list = store.all('SELECT username FROM accounts WHERE suspended = 0').map((r) => r.username);
    if (!list.length) return 'No accounts';
    return `Started run #${await autosslRun(store, list, null)} (see Manage AutoSSL)`;
  } });
  jobs.register({ id: 'cert_expiry', title: 'Check for expiring certificates', schedule: '40 6 * * *', fn: checkExpiry });
}

module.exports = { ops, start, install, uninstall, removeFiles: async (d) => certs.removeFiles(d), autosslRun };
