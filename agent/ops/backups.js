'use strict';
// Hosting panel Backup / Backup Wizard and Admin panel Backup Configuration / Backup Restoration.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { PassThrough } = require('stream');
const v = require('../../shared/validate');
const mysql = require('../lib/mysql');
const linux = require('../lib/linux');
const { runAs, spawnAs } = require('../lib/runas');
const bk = require('../lib/acctbackup');

const DEFAULTS = { enabled: false, schedule: 'daily', weekday: 0, monthday: 1, hour: 2, retention: 7, destination: '/backup', databases: true };
const config = (store) => ({ ...DEFAULTS, ...store.setting('backup_config', {}) });
const stamp = (t = new Date()) => t.toISOString().slice(0, 19).replace('T', '_').replace(/:/g, '-');
const dbName = v.str({ re: /^[a-z0-9_]{1,64}$/ });

// Body of a stream-in connection (leftover bytes + the rest of the socket) as one readable.
function streamBody(ctx) {
  const { sock, leftover } = ctx.stream;
  const p = new PassThrough();
  if (leftover.length) p.write(leftover);
  sock.pipe(p); sock.resume();
  return p;
}
function ownDb(ctx, db) { if (!db.startsWith(`${ctx.actor.name}_`)) throw ctx.httpError(403, `${db} does not belong to your account`); return db; }

// Recreates a missing account from backup metadata (used by Admin panel restore).
async function recreate(ctx, meta) {
  const a = meta.account;
  const pkg = ctx.store.get('SELECT name FROM packages WHERE name = ?', a.package) ? a.package : 'default';
  const tmpPw = `R${require('crypto').randomBytes(18).toString('base64url')}!9a`;
  await require('./accounts').ops['accounts.create'].handler({ domain: a.domain, username: a.username, password: tmpPw, email: a.email || '', package: pkg, owner: undefined }, ctx);
  // Put back the original panel password, settings and FTP accounts.
  ctx.store.run('UPDATE accounts SET password_hash = ?, theme = ?, overrides = ?, owner = ? WHERE username = ?', a.password_hash, a.theme || 'light', a.overrides || '{}',
    ctx.store.get('SELECT 1 FROM admins WHERE username = ?', a.owner) ? a.owner : 'root', a.username);
  for (const f of meta.ftp || []) {
    ctx.store.run('INSERT OR IGNORE INTO ftp_accounts (login, account, dir, quota_mb, hash, created) VALUES (?,?,?,?,?,?)', f.login, a.username, f.dir, f.quota_mb, f.hash, f.created);
  }
  for (const g of meta.git || []) ctx.store.run('INSERT OR IGNORE INTO git_repos (account, path, name, clone_url, created) VALUES (?,?,?,?,?)', a.username, g.path, g.name, g.clone_url, g.created);
  for (const r of meta.remoteMysql || []) ctx.store.run('INSERT OR IGNORE INTO remote_mysql (account, host, comment) VALUES (?,?,?)', a.username, r.host, r.comment);
  await restoreConfig(ctx, a.username, meta);
}

// Phase 3 settings: other domains, DNS, redirects, .htaccess tool settings, SSL. Every value goes back
// through the same checks as when it was first entered; anything that no longer fits is skipped.
async function restoreConfig(ctx, user, meta) {
  const { store } = ctx;
  const home = linux.homeOf(user);
  const okDocroot = (d) => d === `${home}/public_html` || (typeof d === 'string' && d.startsWith(`${home}/public_html/`) && !d.split('/').includes('..'));
  for (const d of (meta.domains || []).filter((x) => x.type !== 'main')) {
    if (!v.RE.domain.test(d.domain) || store.get('SELECT 1 FROM domains WHERE domain = ?', d.domain)) continue;
    if (d.type !== 'alias' && !okDocroot(d.docroot)) continue;
    store.run('INSERT INTO domains (domain, account, type, docroot, php_version, parent, created) VALUES (?,?,?,?,?,?,?)',
      d.domain, user, d.type, d.type === 'alias' ? null : d.docroot, d.php_version, d.parent || null, d.created || Date.now());
  }
  const dns = require('../lib/dns');
  if (await dns.available()) {
    for (const z of meta.dnsZones || []) {
      if (!dns.ZONE.test(z.zone)) continue;
      const cur = store.get('SELECT account FROM dns_zones WHERE zone = ?', z.zone);
      if (cur && cur.account !== user) continue;
      if (!store.get('SELECT 1 FROM domains WHERE domain = ? AND account = ?', z.zone, user)) continue;
      store.tx(() => {
        if (!cur) store.run('INSERT INTO dns_zones (zone, account, serial, created) VALUES (?,?,0,?)', z.zone, user, Date.now());
        store.run('DELETE FROM dns_records WHERE zone = ?', z.zone);
        const done = [];
        for (const r of z.records) {
          try {
            const rec = { name: dns.relName(z.zone, r.name), type: r.type, ttl: Number(r.ttl) || dns.DEFAULT_TTL, value: dns.normalize(r.type, r.value) };
            dns.checkRecord(z.zone, rec, done); done.push(rec);
            store.run('INSERT INTO dns_records (zone, name, ttl, type, value) VALUES (?,?,?,?,?)', z.zone, rec.name, rec.ttl, rec.type, rec.value);
          } catch { /* skip invalid */ }
        }
      });
      await dns.writeZone(store, z.zone).catch(() => {});
    }
  }
  for (const r of meta.redirects || []) {
    store.run('INSERT INTO redirects (account, domain, path, code, target, www, wildcard) VALUES (?,?,?,?,?,?,?)', user, r.domain, r.path, r.code, r.target, r.www, r.wildcard);
  }
  for (const w of meta.webSettings || []) store.run('INSERT OR REPLACE INTO web_settings (account, key, value) VALUES (?,?,?)', user, w.key, w.value);
  const lib = meta.sslLibrary || {};
  for (const k of lib.keys || []) store.run('INSERT INTO ssl_keys (account, label, type, pem, created) VALUES (?,?,?,?,?)', user, k.label, k.type, k.pem, k.created);
  for (const c of lib.certs || []) store.run('INSERT INTO ssl_certs (account, pem, names, issuer, not_after, self_signed, created) VALUES (?,?,?,?,?,?,?)', user, c.pem, c.names, c.issuer, c.not_after, c.self_signed, c.created);
  await require('./accounts').syncWeb(store, user);
  for (const s of meta.sslInstalled || []) {
    if (!store.get("SELECT 1 FROM domains WHERE domain = ? AND account = ? AND type != 'alias'", s.domain, user)) continue;
    await require('./ssl').install(store, user, s.domain, s.cert, s.key, '', s.source).catch(() => {});
  }
  // Email: mailbox passwords stay hashed; the mail itself came back with the home directory.
  const em = meta.email || {};
  const mine = (d) => !!store.get('SELECT 1 FROM domains WHERE domain = ? AND account = ?', d, user);
  const addrOk = (x) => typeof x === 'string' && v.RE.email.test(x);
  for (const m of em.domains || []) if (mine(m.domain) && ['local', 'remote', 'auto'].includes(m.routing) && ['fail', 'blackhole', 'forward'].includes(m.default_action)) {
    store.run('INSERT OR REPLACE INTO mail_domains (domain, routing, default_action, default_target) VALUES (?,?,?,?)', m.domain, m.routing, m.default_action, addrOk(m.default_target) ? m.default_target : null);
  }
  for (const b of em.accounts || []) {
    if (!addrOk(b.address) || !mine(b.domain) || b.address !== `${b.local}@${b.domain}` || !/^\{SHA512-CRYPT\}\$6\$[./A-Za-z0-9$]+$/.test(b.password_hash)) continue;
    if (store.get('SELECT 1 FROM email_accounts WHERE address = ?', b.address)) continue;
    store.run('INSERT INTO email_accounts (address, account, domain, local, password_hash, quota_mb, suspend_login, suspend_incoming, suspend_outgoing, created) VALUES (?,?,?,?,?,?,?,?,?,?)',
      b.address, user, b.domain, b.local, b.password_hash, Number.isInteger(b.quota_mb) ? b.quota_mb : null, b.suspend_login ? 1 : 0, b.suspend_incoming ? 1 : 0, b.suspend_outgoing ? 1 : 0, b.created || Date.now());
  }
  for (const f of em.forwarders || []) {
    if (!mine(f.domain) || /[\r\n]/.test(`${f.source}${f.dest}`)) continue;
    // The source must be an address at the forwarder's own domain, so a backup cannot take over another domain's mail.
    const fine = f.kind === 'domain' ? f.source === `@${f.domain}` && typeof f.dest === 'string' && v.RE.domain.test(f.dest.slice(1)) && f.dest[0] === '@'
      : ['address', 'fail', 'blackhole'].includes(f.kind) && addrOk(f.source) && f.source.endsWith(`@${f.domain}`) && (f.kind !== 'address' || addrOk(f.dest));
    if (!fine) continue;
    store.run('INSERT INTO email_forwarders (account, domain, source, kind, dest, created) VALUES (?,?,?,?,?,?)', user, f.domain, f.source, f.kind, f.dest, f.created || Date.now());
  }
  for (const r of em.autoresponders || []) {
    if (!store.get('SELECT 1 FROM email_accounts WHERE address = ? AND account = ?', r.address, user)) continue;
    store.run('INSERT OR REPLACE INTO autoresponders (address, account, from_name, subject, body, html, interval_hours, start, stop, created) VALUES (?,?,?,?,?,?,?,?,?,?)',
      r.address, user, r.from_name, r.subject, r.body, r.html ? 1 : 0, r.interval_hours, r.start, r.stop, r.created || Date.now());
  }
  for (const f of em.filters || []) {
    if (f.scope !== '*' && !store.get('SELECT 1 FROM email_accounts WHERE address = ? AND account = ?', f.scope, user)) continue;
    store.run('INSERT INTO mail_filters (account, scope, name, match, rules, actions, enabled, position, created) VALUES (?,?,?,?,?,?,?,?,?)',
      user, f.scope, f.name, f.match, f.rules, f.actions, f.enabled, f.position, f.created || Date.now());
  }
  const mailLib = require('../lib/mail');
  if (mailLib.available()) {
    for (const k of em.dkim || []) if (mine(k.domain)) mailLib.restoreDkimKey(k.domain, k.key);
    await mailLib.rebuild(store).catch(() => {});
    await mailLib.writeAllSieve(store, user).catch(() => {});
    // Zones restored above may hold an older public key; publish the key in use now (no-op if they match).
    for (const { domain } of store.all('SELECT domain FROM domains WHERE account = ?', user)) await mailLib.publishDkim(store, domain).catch(() => {});
  }

  const dom = require('./domains');
  const actx = { ...ctx, actor: { kind: 'account', name: user } };
  for (const fn of [dom.writeRedirects, dom.writeHotlink, dom.writeMime]) await fn(actx).catch(() => {});
}

// ---------- scheduled server backups ----------
let running = null;
async function runAll(store, { reason = 'scheduled' } = {}) {
  if (running) return running;
  const cfg = config(store);
  const day = new Date().toISOString().slice(0, 10);
  const dest = path.join(cfg.destination, day, 'accounts');
  const id = store.run('INSERT INTO backup_runs (started, accounts, log) VALUES (?, 0, ?)', Date.now(), `${reason} backup started\n`).lastInsertRowid;
  const log = (line) => store.run("UPDATE backup_runs SET log = log || ? WHERE id = ?", `${new Date().toISOString().slice(11, 19)} ${line}\n`, id);
  running = (async () => {
    let ok = true; let n = 0;
    try {
      fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
      fs.chmodSync(cfg.destination, 0o700);
      for (const { username } of store.all('SELECT username FROM accounts ORDER BY username')) {
        try {
          const r = await bk.createBackup(store, username, path.join(dest, `${username}.tar.gz`), (l) => log(`${username}: ${l}`));
          log(`${username}: done (${(r.size / 1048576).toFixed(1)} MB)`); n++;
        } catch (e) { ok = false; log(`${username}: FAILED ${e.message}`); }
      }
      // Retention: keep the newest N dated folders.
      const dated = fs.readdirSync(cfg.destination).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().reverse();
      for (const old of dated.slice(cfg.retention)) { fs.rmSync(path.join(cfg.destination, old), { recursive: true, force: true }); log(`Removed old backup ${old}`); }
    } catch (e) { ok = false; log(`FAILED: ${e.message}`); }
    store.run('UPDATE backup_runs SET finished = ?, ok = ?, accounts = ? WHERE id = ?', Date.now(), ok ? 1 : 0, n, id);
    store.setSetting('backup_last_day', day);
  })().finally(() => { running = null; });
  return id;
}

const ops = {
  // ---------- Hosting panel ----------
  'backup.summary': {
    role: 'account', feature: 'backup', read: true,
    schema: v.obj({}),
    async handler(_, ctx) {
      const home = await runAs(ctx.actor.name, 'list', { path: '/', hidden: false });
      return {
        full: home.items.filter((i) => i.type === 'file' && /^backup-.*\.tar\.gz$/.test(i.name)),
        databases: await mysql.available() ? (await require('./databases').accountDbs(ctx.actor.name)) : [],
      };
    },
  },
  'backup.generateFull': {
    role: 'account', feature: 'backup',
    schema: v.obj({}),
    async handler(_, ctx) {
      require('./files').assertQuota(ctx);
      const tmp = path.join(bk.tmpDir('full'), 'b.tar.gz');
      try {
        await bk.createBackup(ctx.store, ctx.actor.name, tmp);
        // Hand the file to the account (written as the account, so it owns it and quota applies).
        const name = `backup-${stamp()}_${ctx.actor.name}.tar.gz`;
        const child = spawnAs(ctx.actor.name, 'upload', { dir: '/', name });
        const out = []; child.stdout.on('data', (d) => out.push(d));
        child.stdin.on('error', () => {});
        fs.createReadStream(tmp).on('error', () => child.kill()).pipe(child.stdin);
        await child.done;
        return JSON.parse(Buffer.concat(out).toString()).result;
      } finally { fs.rmSync(path.dirname(tmp), { recursive: true, force: true }); }
    },
  },
  'backup.dbDownload': {
    role: 'account', feature: 'backup', stream: 'out', read: true,
    schema: v.obj({ db: dbName }),
    async handler({ db }, ctx) {
      ownDb(ctx, db);
      if (!(await mysql.sql(`SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${mysql.lit(db)}`)).length) throw ctx.httpError(404, 'No such database');
      ctx.stream.reply({ ok: true, header: { name: `${db}.sql.gz`, mime: 'application/gzip' } });
      const gz = zlib.createGzip();
      gz.on('error', () => ctx.stream.sock.destroy());
      gz.pipe(ctx.stream.sock, { end: false });
      try { await bk.dumpDatabase(db, gz); } catch { ctx.stream.sock.destroy(); return undefined; }
      await new Promise((r) => (gz.readableEnded ? r() : gz.once('end', r)));
      return undefined;
    },
  },
  'backup.dbRestore': {
    role: 'account', feature: 'backup', stream: 'in',
    schema: v.obj({ db: dbName }),
    target: (a) => a.db,
    async handler({ db }, ctx) {
      ownDb(ctx, db);
      if (!(await mysql.sql(`SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${mysql.lit(db)}`)).length) {
        await require('./databases').ops['mysql.createDb'].handler({ name: db.slice(ctx.actor.name.length + 1) }, ctx);
      }
      await bk.importSql(db, streamBody(ctx));
      return { ok: true, db };
    },
  },

  // ---------- Admin panel ----------
  'backups.config': {
    role: 'root', read: true,
    schema: v.obj({}),
    handler(_, { store }) {
      return { config: config(store), running: !!running, runs: store.all('SELECT id, started, finished, ok, accounts FROM backup_runs ORDER BY id DESC LIMIT 20') };
    },
  },
  'backups.setConfig': {
    role: 'root',
    schema: v.obj({
      enabled: v.bool(), schedule: v.oneOf(['daily', 'weekly', 'monthly']),
      weekday: v.int({ min: 0, max: 6 }), monthday: v.int({ min: 1, max: 28 }), hour: v.int({ min: 0, max: 23 }),
      retention: v.int({ min: 1, max: 365 }), destination: v.str({ re: /^\/[A-Za-z0-9._/-]{1,200}$/ }), databases: v.bool(),
    }),
    handler(args, { store, httpError }) {
      const d = path.normalize(args.destination);
      if (['/', '/home', '/etc', '/var', '/usr', '/root', '/tmp', '/var/lib/cp'].includes(d) || d.startsWith('/home/') || d.startsWith('/proc') || d.startsWith('/sys')) {
        throw httpError(400, 'Choose a dedicated folder for backups, such as /backup');
      }
      store.setSetting('backup_config', { ...args, destination: d });
    },
  },
  'backups.runNow': {
    role: 'root',
    schema: v.obj({}),
    async handler(_, { store, httpError }) {
      if (running) throw httpError(409, 'A backup is already running');
      return { id: await runAll(store, { reason: 'manual' }) };
    },
  },
  'backups.run': {
    role: 'root', read: true,
    schema: v.obj({ id: v.int({ min: 1 }) }),
    handler({ id }, { store }) { return store.get('SELECT * FROM backup_runs WHERE id = ?', id) || null; },
  },
  'backups.list': {
    role: 'root', read: true,
    schema: v.obj({}),
    handler(_, { store }) {
      const dest = config(store).destination;
      if (!fs.existsSync(dest)) return [];
      return fs.readdirSync(dest).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().reverse().map((date) => {
        const dir = path.join(dest, date, 'accounts');
        const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^[a-z][a-z0-9]{0,15}\.tar\.gz$/.test(f)) : [];
        return { date, accounts: files.map((f) => ({ account: f.replace('.tar.gz', ''), size: fs.statSync(path.join(dir, f)).size, exists: !!store.get('SELECT 1 FROM accounts WHERE username = ?', f.replace('.tar.gz', '')) })) };
      });
    },
  },
  'backups.restore': {
    role: 'root',
    schema: v.obj({ date: v.str({ re: /^\d{4}-\d{2}-\d{2}$/ }), account: v.str({ re: v.RE.username }) }),
    target: (a) => `${a.account} from ${a.date}`,
    async handler({ date, account }, ctx) {
      const file = path.join(config(ctx.store).destination, date, 'accounts', `${account}.tar.gz`);
      if (!fs.existsSync(file)) throw ctx.httpError(404, 'No such backup');
      const log = [];
      await bk.restoreBackup(ctx.store, file, (l) => log.push(l), { recreate: (meta) => recreate(ctx, meta) });
      await require('./ftp').rebuild(ctx.store);
      return { log };
    },
  },
};

function start({ store }) {
  setInterval(() => {
    const cfg = config(store);
    if (!cfg.enabled || running) return;
    const now = new Date();
    if (now.getHours() !== cfg.hour) return;
    if (cfg.schedule === 'weekly' && now.getDay() !== cfg.weekday) return;
    if (cfg.schedule === 'monthly' && now.getDate() !== cfg.monthday) return;
    if (store.setting('backup_last_day', '') === now.toISOString().slice(0, 10)) return;
    runAll(store).catch((e) => console.error('[cpd] backup:', e.message));
  }, 60 * 1000).unref();
}

module.exports = { ops, start, runAll };
