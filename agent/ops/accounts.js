'use strict';
// Hosting accounts: each one is a Linux user with its own home, PHP-FPM pool, vhosts and MySQL user.
const v = require('../../shared/validate');
const linux = require('../lib/linux');
const webconf = require('../lib/webconf');
const mysql = require('../lib/mysql');
const dnsLib = require('../lib/dns');
const mailLib = require('../lib/mail');
const quota = require('../lib/quota');
const { hashPassword, checkStrength } = require('./auth');
const { getPackage, disabledFeatures, fill } = require('./packages');
const { primaryIp } = require('./system');

const MB = 1024 * 1024;

function row(store, username) { return store.get('SELECT * FROM accounts WHERE username = ?', username); }
function domainsOf(store, username) { return store.all('SELECT * FROM domains WHERE account = ? ORDER BY type, domain', username); }
function defaultPhp(store) { return store.setting('default_php', null) || webconf.phpVersions()[0] || null; }

// Effective limits = package limits, with per-account overrides (Quota Modification) on top.
function limitsOf(store, a) {
  const pkg = getPackage(store, a.package);
  return { ...fill(pkg ? pkg.limits : {}), ...JSON.parse(a.overrides || '{}') };
}

function publicAccount(store, a) {
  const limits = limitsOf(store, a);
  return {
    username: a.username, domain: a.domain, email: a.email, package: a.package, owner: a.owner, ip: a.ip,
    php: a.php_version, suspended: !!a.suspended, suspendReason: a.suspend_reason, theme: a.theme,
    diskUsed: a.disk_used, bwUsed: a.bw_used, limits, overrides: JSON.parse(a.overrides || '{}'),
    shell: !!a.shell, jailed: a.shell === 2, created: a.created, lastLogin: a.last_login, lastIp: a.last_ip, twoFactor: !!a.totp_secret,
    home: linux.homeOf(a.username),
  };
}

// Owner check: resellers only see and touch their own accounts.
function mine(ctx, username) {
  const a = row(ctx.store, username);
  if (!a) throw ctx.httpError(404, `No account named ${username}`);
  if (ctx.actor.kind === 'admin' && ctx.actor.role !== 'root' && a.owner !== ctx.actor.name) throw ctx.httpError(403, 'That account belongs to another reseller');
  return a;
}

// Rewrites every web config file of an account from the database.
async function syncWeb(store, username, gone = []) {
  const a = row(store, username);
  if (!a) return;
  const { changes, reload } = webconf.accountChanges({ username: a.username, suspended: !!a.suspended }, domainsOf(store, username), a.php_version, { gone });
  await webconf.apply(changes, reload);
}

async function mysqlUsersOf(username) {
  const rows = await mysql.sql(`SELECT User, Host FROM mysql.user WHERE User = ${mysql.lit(username)} OR User LIKE ${mysql.lit(`${username}\\_%`)}`, { allowFail: true });
  return rows || [];
}
async function setSystemPassword(username, password) {
  await linux.setPassword(username, password);
  if (await mysql.available()) {
    for (const [u, h] of await mysqlUsersOf(username)) {
      if (u === username) await mysql.sql(`ALTER USER ${mysql.lit(u)}@${mysql.lit(h)} IDENTIFIED BY ${mysql.lit(password)}`);
    }
  }
}

const accountName = v.str({ re: v.RE.username, lower: true });

const ops = {
  'accounts.list': {
    role: 'admin', read: true,
    schema: v.obj({ search: v.optional(v.str({ max: 100 })), suspended: v.optional(v.bool()) }),
    handler({ search, suspended }, { store, actor }) {
      const where = []; const p = [];
      if (actor.role !== 'root') { where.push('owner = ?'); p.push(actor.name); }
      if (search) { where.push('(username LIKE ? OR domain LIKE ? OR email LIKE ? OR ip LIKE ?)'); p.push(...Array(4).fill(`%${search}%`)); }
      if (suspended) where.push('suspended = 1');
      return store.all(`SELECT * FROM accounts ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY domain`, ...p).map((a) => publicAccount(store, a));
    },
  },
  'accounts.get': {
    role: 'admin', read: true,
    schema: v.obj({ username: accountName }),
    handler({ username }, ctx) {
      const a = mine(ctx, username);
      return { ...publicAccount(ctx.store, a), domains: domainsOf(ctx.store, username) };
    },
  },

  'accounts.create': {
    role: 'admin',
    schema: v.obj({
      domain: v.str({ re: v.RE.domain, lower: true }),
      username: accountName,
      password: v.password(),
      email: v.optional(v.str({ re: v.RE.email }), ''),
      package: v.str({ re: v.RE.packageName }),
      owner: v.optional(v.str({ re: v.RE.username })),
    }),
    target: (a) => a.username,
    async handler(args, ctx) {
      const { store, actor, httpError } = ctx;
      const { domain, username, password, email } = args;
      // ----- checks (all before touching the system) -----
      if (linux.RESERVED.has(username) || username.startsWith('cp')) throw Object.assign(httpError(400, 'That username is reserved'), { field: 'username' });
      if (row(store, username) || linux.systemUserExists(username) || linux.groupExists(username)) throw Object.assign(httpError(409, 'That username is already taken'), { field: 'username' });
      if (store.get('SELECT username FROM admins WHERE username = ?', username)) throw Object.assign(httpError(409, 'That username is an admin panel login'), { field: 'username' });
      if (store.get('SELECT domain FROM domains WHERE domain = ? OR domain = ?', domain, domain.replace(/^www\./, ''))) throw Object.assign(httpError(409, 'That domain already exists on this server'), { field: 'domain' });
      if (domain.startsWith('www.')) throw Object.assign(httpError(400, 'Enter the domain without "www."'), { field: 'domain' });
      checkStrength(store, password);
      const pkg = getPackage(store, args.package);
      if (!pkg) throw Object.assign(httpError(400, 'No such package'), { field: 'package' });
      if (actor.role !== 'root' && pkg.owner !== 'root' && pkg.owner !== actor.name) throw httpError(403, 'You cannot use that package');
      let owner = actor.role === 'root' ? (args.owner || 'root') : actor.name;
      if (owner !== 'root' && !store.get("SELECT username FROM admins WHERE username = ? AND role = 'reseller'", owner)) throw httpError(400, 'No such reseller');
      if (owner !== 'root') {
        const r = store.get('SELECT limits FROM admins WHERE username = ?', owner);
        const max = JSON.parse(r.limits).max_accounts;
        if (max !== null && max !== undefined && store.get('SELECT COUNT(*) n FROM accounts WHERE owner = ?', owner).n >= max) {
          throw httpError(403, `Reseller account limit reached (${max})`);
        }
      }

      require('./resellers').checkNew(store, actor, pkg.limits);

      // ----- create, undoing every step on failure -----
      const undo = [];
      const log = [];
      try {
        await linux.createUser(username); await linux.setShell(username, linux.shellMode(pkg.limits));
        undo.push(() => linux.removeUser(username));
        log.push('Created system user and home directory');
        await linux.setPassword(username, password);
        const q = await quota.set(username, pkg.limits.disk_mb || 0);
        log.push(q.mode === 'hard' ? 'Set disk quota' : 'Disk quota will be enforced by the panel (filesystem quotas are off)');

        const php = defaultPhp(store);
        const home = linux.homeOf(username);
        const ip = require('./ipaccess').sharedFor(store, owner);
        store.tx(() => {
          store.run(`INSERT INTO accounts (username, domain, password_hash, email, package, owner, uid, ip, php_version, shell, created)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)`, username, domain, hashPassword(password), email, pkg.name, owner,
          linux.ids(username).uid, ip, php, linux.shellMode(pkg.limits), Date.now());
          store.run("INSERT INTO domains (domain, account, type, docroot, php_version, created) VALUES (?,?,'main',?,?,?)", domain, username, `${home}/public_html`, php, Date.now());
        });
        undo.push(() => store.run('DELETE FROM accounts WHERE username = ?', username));

        if (await mysql.available()) {
          await mysql.sql(`CREATE USER ${mysql.lit(username)}@'localhost' IDENTIFIED BY ${mysql.lit(password)}`);
          undo.push(() => mysql.sql(`DROP USER IF EXISTS ${mysql.lit(username)}@'localhost'`, { allowFail: true }));
          await mysql.sql(`GRANT ALL PRIVILEGES ON ${mysql.prefixPattern(username)}.* TO ${mysql.lit(username)}@'localhost'`);
          log.push('Created MySQL user');
        } else log.push('MySQL is not running; skipped database user');

        if (php) { await syncWeb(store, username); log.push(`Wrote web server configuration (PHP ${php})`); } else {
          await syncWeb(store, username); log.push('Wrote web server configuration (no PHP-FPM installed)');
        }
        if (await dnsLib.available()) {
          try {
            if (!store.get('SELECT 1 FROM dns_zones WHERE zone = ?', domain)) { await dnsLib.createZone(store, domain, username, ip); await require('./resellers').applyNameservers(store, domain, owner); log.push('Created the DNS zone'); }
          } catch (e) { log.push(`DNS zone not created: ${e.message}`); }
        }
        if (mailLib.available()) {
          try { await mailLib.rebuild(store); log.push('Enabled email for the domain (with a DKIM key)'); } catch (e) { log.push(`Email not set up: ${e.message}`); }
        }
        return { account: publicAccount(store, row(store, username)), log };
      } catch (e) {
        for (const fn of undo.reverse()) { try { await fn(); } catch { /* best effort */ } }
        // Remove any web files written before the failure.
        try { await webconf.apply(webconf.accountChanges({ username }, [{ domain, type: 'main', docroot: `${linux.homeOf(username)}/public_html` }], null, { remove: true }).changes, new Set(['nginx', 'apache'])); } catch { /* ignore */ }
        throw e;
      }
    },
  },

  'accounts.modify': {
    role: 'admin',
    schema: v.obj({
      username: accountName,
      domain: v.optional(v.str({ re: v.RE.domain, lower: true })),
      email: v.optional(v.str({ re: v.RE.email }), ''),
      package: v.optional(v.str({ re: v.RE.packageName })),
      owner: v.optional(v.str({ re: v.RE.username })),
    }),
    target: (a) => a.username,
    async handler(args, ctx) {
      const { store, actor, httpError } = ctx;
      const a = mine(ctx, args.username);
      const changes = [];
      if (args.package && args.package !== a.package) {
        const pkg = getPackage(store, args.package);
        if (!pkg) throw httpError(400, 'No such package');
        if (actor.role !== 'root' && pkg.owner !== 'root' && pkg.owner !== actor.name) throw httpError(403, 'You cannot use that package');
        require('./resellers').withinTotals(store, actor, () => store.run('UPDATE accounts SET package = ?, shell = ? WHERE username = ?', pkg.name, linux.shellMode(pkg.limits), a.username), () => store.run('UPDATE accounts SET package = ?, shell = ? WHERE username = ?', a.package, a.shell, a.username));
        await linux.setShell(a.username, linux.shellMode(pkg.limits));
        const o = JSON.parse(a.overrides || '{}');
        await quota.set(a.username, (o.disk_mb !== undefined ? o.disk_mb : pkg.limits.disk_mb) || 0);
        changes.push(`package ${a.package} → ${pkg.name}`);
      }
      if (args.owner && args.owner !== a.owner) {
        if (actor.role !== 'root') throw httpError(403, 'Only root can change the owner');
        if (args.owner !== 'root' && !store.get("SELECT username FROM admins WHERE username = ? AND role = 'reseller'", args.owner)) throw httpError(400, 'No such reseller');
        store.run('UPDATE accounts SET owner = ? WHERE username = ?', args.owner, a.username);
        changes.push(`owner → ${args.owner}`);
      }
      if (args.email !== (a.email || '')) { store.run('UPDATE accounts SET email = ? WHERE username = ?', args.email, a.username); changes.push('contact email'); }
      if (args.domain && args.domain !== a.domain) {
        if (args.domain.startsWith('www.')) throw httpError(400, 'Enter the domain without "www."');
        if (store.get('SELECT domain FROM domains WHERE domain = ?', args.domain)) throw httpError(409, 'That domain already exists on this server');
        if (store.get('SELECT 1 FROM email_accounts WHERE domain = ? UNION SELECT 1 FROM email_forwarders WHERE domain = ? UNION SELECT 1 FROM mail_lists WHERE domain = ?', a.domain, a.domain, a.domain)) throw httpError(409, `${a.domain} has email accounts, forwarders or mailing lists. Remove them before changing the main domain.`);
        const zoneOwner = store.get('SELECT account FROM dns_zones WHERE zone = ?', args.domain);
        if (zoneOwner && zoneOwner.account !== a.username) throw httpError(409, 'A DNS zone for that domain belongs to another account');
        // The old domain's certificate cannot cover the new name: remove it first.
        if (store.get('SELECT 1 FROM ssl_installed WHERE domain = ?', a.domain)) {
          await require('./ssl').uninstall(store, a.username, a.domain);
          changes.push(`removed the SSL certificate of ${a.domain}`);
        }
        const old = domainsOf(store, a.username);
        // Remove the old files first, then write new ones (rolled back as a whole if the test fails).
        const before = webconf.accountChanges({ username: a.username }, old, a.php_version, { remove: true });
        store.tx(() => {
          store.run('UPDATE domains SET domain = ? WHERE domain = ?', args.domain, a.domain);
          store.run('UPDATE accounts SET domain = ? WHERE username = ?', args.domain, a.username);
        });
        const after = webconf.accountChanges({ username: a.username, suspended: !!a.suspended }, domainsOf(store, a.username), a.php_version);
        const files = new Map(before.changes.map((c) => [c.file, c]));
        for (const c of after.changes) files.set(c.file, c);
        try { await webconf.apply([...files.values()], after.reload); } catch (e) {
          store.tx(() => {
            store.run('UPDATE domains SET domain = ? WHERE domain = ?', a.domain, args.domain);
            store.run('UPDATE accounts SET domain = ? WHERE username = ?', a.domain, a.username);
          });
          throw e;
        }
        changes.push(`domain ${a.domain} → ${args.domain}`);
        // DNS: a zone for the new domain (if none), and the old zone goes when the account owned it.
        if (await dnsLib.available()) {
          try {
            if (!zoneOwner) await dnsLib.createZone(store, args.domain, a.username, a.ip || store.setting('shared_ip', primaryIp()));
            if (store.get('SELECT 1 FROM dns_zones WHERE zone = ? AND account = ?', a.domain, a.username)) await dnsLib.deleteZone(store, a.domain);
            changes.push('DNS zone updated');
          } catch (e) { changes.push(`DNS was not updated: ${e.message}`); }
        }
      }
      return { changes, account: publicAccount(store, row(store, a.username)) };
    },
  },

  'accounts.setPassword': {
    role: 'admin',
    schema: v.obj({ username: accountName, password: v.password() }),
    target: (a) => a.username,
    async handler({ username, password }, ctx) {
      mine(ctx, username);
      checkStrength(ctx.store, password);
      await setSystemPassword(username, password);
      ctx.store.run('UPDATE accounts SET password_hash = ? WHERE username = ?', hashPassword(password), username);
    },
  },

  'accounts.setLimits': { // Admin panel Quota Modification: per-account disk/bandwidth overrides
    role: 'admin',
    schema: v.obj({
      username: accountName,
      disk_mb: v.optional(v.int({ min: 0, max: 1e9 }), null),
      bw_mb: v.optional(v.int({ min: 0, max: 1e9 }), null),
    }),
    target: (a) => a.username,
    async handler({ username, disk_mb, bw_mb }, ctx) {
      const a = mine(ctx, username);
      const o = { ...JSON.parse(a.overrides || '{}'), disk_mb, bw_mb };
      require('./resellers').withinTotals(ctx.store, ctx.actor, () => ctx.store.run('UPDATE accounts SET overrides = ? WHERE username = ?', JSON.stringify(o), username), () => ctx.store.run('UPDATE accounts SET overrides = ? WHERE username = ?', a.overrides, username));
      const q = await quota.set(username, disk_mb || 0);
      return { mode: q.mode };
    },
  },

  'accounts.suspend': {
    role: 'admin',
    schema: v.obj({ username: accountName, reason: v.optional(v.str({ max: 200 }), '') }),
    target: (a) => a.username,
    async handler({ username, reason }, ctx) {
      const a = mine(ctx, username);
      if (a.suspended) return;
      ctx.store.run('UPDATE accounts SET suspended = 1, suspend_reason = ? WHERE username = ?', reason, username);
      try {
        await require('./apps').stopAccount(ctx.store, username);
        await linux.lock(username);
        if (await mysql.available()) for (const [u, h] of await mysqlUsersOf(username)) await mysql.sql(`ALTER USER ${mysql.lit(u)}@${mysql.lit(h)} ACCOUNT LOCK`);
        await syncWeb(ctx.store, username);
        await require('./databases').endPmaSessions(ctx.store, username).catch(() => {}); await require('./ftp').rebuild(ctx.store);
        await mailLib.rebuild(ctx.store).catch(() => {});
      } catch (e) {
        ctx.store.run('UPDATE accounts SET suspended = 0, suspend_reason = NULL WHERE username = ?', username);
        await linux.unlock(username).catch(() => {});
        throw e;
      }
    },
  },
  'accounts.unsuspend': {
    role: 'admin',
    schema: v.obj({ username: accountName }),
    target: (a) => a.username,
    async handler({ username }, ctx) {
      const a = mine(ctx, username);
      if (!a.suspended) return;
      ctx.store.run('UPDATE accounts SET suspended = 0, suspend_reason = NULL WHERE username = ?', username);
      await linux.unlock(username);
      require('./apps').reconcile(ctx.store).catch(() => {}); // start its applications again
      if (require('./accountsplus').isDemo(ctx.store, username)) await linux.setLoginAllowed(username, false);
      if (await mysql.available()) for (const [u, h] of await mysqlUsersOf(username)) await mysql.sql(`ALTER USER ${mysql.lit(u)}@${mysql.lit(h)} ACCOUNT UNLOCK`);
      await syncWeb(ctx.store, username);
      await require('./ftp').rebuild(ctx.store);
      await mailLib.rebuild(ctx.store).catch(() => {});
    },
  },

  'accounts.terminate': {
    role: 'admin',
    schema: v.obj({ username: accountName, confirm: v.str({ re: v.RE.username }) }),
    target: (a) => a.username,
    async handler({ username, confirm }, ctx) {
      if (confirm !== username) throw ctx.httpError(400, 'Type the username to confirm');
      const a = mine(ctx, username);
      const log = [];
      const { changes, reload } = webconf.accountChanges({ username }, domainsOf(ctx.store, username), a.php_version, { remove: true });
      await webconf.apply(changes, reload);
      log.push('Removed web server configuration');
      if (await mysql.available()) {
        const dbs = await mysql.sql(`SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE ${mysql.lit(`${username}\\_%`)}`);
        for (const [db] of dbs) await mysql.sql(`DROP DATABASE ${mysql.ident(db)}`);
        const definers = await mysql.sql(`SELECT User, Host FROM mysql.user WHERE User LIKE ${mysql.lit(`cp\\_def\\_${username}\\_%`)}`, { allowFail: true }) || []; // see lib/acctbackup.js
        for (const [u, h] of [...await mysqlUsersOf(username), ...definers]) await mysql.sql(`DROP USER ${mysql.lit(u)}@${mysql.lit(h)}`);
        log.push(`Removed ${dbs.length} database(s) and the MySQL users`);
      }
      await require('./apps').stopAccount(ctx.store, username);
      await linux.removeUser(username);
      log.push('Removed system user and home directory');
      for (const d of domainsOf(ctx.store, username)) require('../lib/certs').removeFiles(d.domain);
      if (await dnsLib.available()) {
        const zones = ctx.store.all('SELECT zone FROM dns_zones WHERE account = ?', username);
        for (const z of zones) await dnsLib.deleteZone(ctx.store, z.zone).catch(() => {});
        if (zones.length) log.push(`Removed ${zones.length} DNS zone(s)`);
      }
      const mailDomains = domainsOf(ctx.store, username).map((d) => d.domain);
      ctx.store.run('DELETE FROM accounts WHERE username = ?', username);
      await require('./databases').endPmaSessions(ctx.store, username).catch(() => {}); await require('./ftp').rebuild(ctx.store).catch(() => {});
      if (mailLib.available()) {
        await mailLib.rebuild(ctx.store).catch(() => {});
        for (const d of mailDomains) mailLib.removeDomain(d);
        mailLib.resetSending(username);
        log.push('Removed email accounts and DKIM keys');
      }
      return { log };
    },
  },

  // ---------- the account's own view (hosting panel) ----------
  'account.summary': {
    role: 'account', read: true,
    schema: v.obj({}),
    async handler(_, { store, actor }) {
      const a = row(store, actor.name);
      const doms = domainsOf(store, actor.name);
      const dbCount = await mysql.available() ? (await require('./databases').accountDbs(actor.name)).length : 0;
      const ftpCount = store.get('SELECT COUNT(*) n FROM ftp_accounts WHERE account = ?', actor.name).n;
      const pub = publicAccount(store, a);
      const count = (t) => doms.filter((d) => d.type === t).length;
      const rows = (table) => store.get(`SELECT COUNT(*) n FROM ${table} WHERE account = ?`, actor.name).n; // table names below are fixed
      return {
        ...pub,
        disabledFeatures: [...disabledFeatures(store, a.package, a.username)],
        ...require('./accountsplus').flags(store, a),
        usage: {
          disk: { used: a.disk_used, limit: pub.limits.disk_mb === null ? null : pub.limits.disk_mb * MB },
          bandwidth: { used: a.bw_used, limit: pub.limits.bw_mb === null ? null : pub.limits.bw_mb * MB },
          addon_domains: { used: count('addon'), limit: pub.limits.addon_domains },
          sub_domains: { used: count('sub'), limit: pub.limits.sub_domains },
          alias_domains: { used: count('alias'), limit: pub.limits.alias_domains },
          email_accounts: { used: rows('email_accounts'), limit: pub.limits.email_accounts },
          forwarders: { used: rows('email_forwarders'), limit: pub.limits.forwarders },
          autoresponders: { used: rows('autoresponders'), limit: pub.limits.autoresponders },
          databases: { used: dbCount, limit: pub.limits.databases },
          ftp_accounts: { used: ftpCount, limit: pub.limits.ftp_accounts },
        },
        shell: !!a.shell,
      };
    },
  },
  'account.setContact': {
    role: 'account',
    schema: v.obj({ email: v.optional(v.str({ re: v.RE.email }), '') }),
    handler({ email }, { store, actor }) { store.run('UPDATE accounts SET email = ? WHERE username = ?', email, actor.name); },
  },
  'account.setTheme': {
    role: 'account', audit: false,
    schema: v.obj({ theme: v.str({ re: /^[a-z][a-z0-9-]{1,29}$/ }) }),
    handler({ theme }, { store, actor, httpError }) { if (require('./plugins').look(store, theme).id !== theme) throw httpError(404, 'No such theme'); store.run('UPDATE accounts SET theme = ? WHERE username = ?', theme, actor.name); },
  },
};

// Disk usage is measured every 30 minutes (and at start-up).
function start({ store }) {
  const measure = async () => {
    for (const { username } of store.all('SELECT username FROM accounts')) {
      const used = await linux.diskUsage(username);
      store.run('UPDATE accounts SET disk_used = ? WHERE username = ?', used, username);
    }
  };
  setTimeout(() => measure().catch(() => {}), 5000).unref();
  require('../lib/jobs').register({ id: 'disk_usage', title: 'Measure account disk usage', schedule: '*/30 * * * *', fn: () => measure() });
}

module.exports = { ops, start, setSystemPassword, syncWeb, limitsOf, row, mine, publicAccount, domainsOf };
