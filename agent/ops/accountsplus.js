'use strict';
// Admin panel account tools beyond the basics: parked domains, subdomains, accounts over quota, messages to
// users, forced password changes, bandwidth limits, demo mode and shell access.
const v = require('../../shared/validate');
const linux = require('../lib/linux');
const mailer = require('../lib/mailer');
const accounts = require('./accounts');
const { getPackage } = require('./packages');
const { verifyPassword } = require('./auth');

const schema = `
CREATE TABLE IF NOT EXISTS demo_accounts (username TEXT PRIMARY KEY REFERENCES accounts(username) ON DELETE CASCADE, since INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS password_expired (username TEXT PRIMARY KEY REFERENCES accounts(username) ON DELETE CASCADE, hash TEXT NOT NULL, since INTEGER NOT NULL);`;

const MB = 1024 * 1024;
const userS = v.str({ re: v.RE.username, lower: true });
const usersS = v.arr(userS, { min: 1, max: 5000 });
const own = (ctx) => (ctx.actor.role === 'root' ? ['1=1', []] : ['a.owner = ?', [ctx.actor.name]]);
const uniq = (l) => [...new Set(l)];

const isDemo = (store, username) => !!store.get('SELECT 1 FROM demo_accounts WHERE username = ?', username);
// The mark holds the password hash it was set on, so any new password lifts it.
function mustChange(store, a) {
  const r = store.get('SELECT hash FROM password_expired WHERE username = ?', a.username);
  return !!r && r.hash === a.password_hash;
}
const flags = (store, a) => ({ demo: isDemo(store, a.username), mustChangePassword: mustChange(store, a) });

// What an account may still do before it has set the new password.
const PASSWORD_OPS = new Set(['auth.check', 'auth.changePassword', 'account.summary', 'settings.branding', 'twofactor.status', 'twofactor.begin', 'twofactor.enable']);

// Runs before every operation (agent/cpd.js), so neither rule depends on the browser.
function guard(def, actor, args, { store, op, httpError }) {
  if (!actor || actor.kind !== 'account') return;
  if ((!def.read || (def.stream && def.stream !== 'out')) && isDemo(store, actor.name)) throw httpError(403, 'This account is in demo mode, so nothing can be changed.');
  if (actor.via) return; // an administrator signed in for the account
  const a = store.get('SELECT username, password_hash FROM accounts WHERE username = ?', actor.name);
  if (!a || !mustChange(store, a)) return;
  if (!PASSWORD_OPS.has(op)) throw httpError(403, 'Set a new password before you continue.');
  if (op === 'auth.changePassword' && verifyPassword(args.password, a.password_hash)) throw Object.assign(httpError(400, 'Choose a password that is different from the current one.'), { field: 'password' });
}

// The first day of next month (server time): when a bandwidth extension ends.
const metrics = () => { try { return require('./metrics'); } catch (e) { if (e.code === 'MODULE_NOT_FOUND') return {}; throw e; } };
const bwState = (store, u) => (store.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bandwidth_state'") ? store.get('SELECT exceeded, extra_until FROM bandwidth_state WHERE account = ?', u) : null) || { exceeded: 0, extra_until: null };
async function recheckBandwidth(store, username) { const m = metrics(); if (m.recheckBandwidth) await m.recheckBandwidth(store, username); }

const ops = {
  // ---------------------------------------------------------------- Account Information
  'acct.domains': {
    role: 'admin', read: true,
    schema: v.obj({ kind: v.oneOf(['alias', 'sub']) }),
    handler({ kind }, ctx) {
      const [w, p] = own(ctx);
      return ctx.store.all(`SELECT d.domain, d.type, d.parent, d.docroot, d.ssl, d.created, d.account, a.domain main, a.owner, a.ip, a.suspended
        FROM domains d JOIN accounts a ON a.username = d.account WHERE d.type IN (${kind === 'alias' ? "'alias'" : "'sub','addon'"}) AND ${w} ORDER BY d.domain`, ...p)
        .map((d) => ({ ...d, ssl: !!d.ssl, suspended: !!d.suspended, docroot: d.docroot ? d.docroot.replace(linux.homeOf(d.account), '~') : null }));
    },
  },
  'acct.overQuota': {
    role: 'admin', read: true,
    schema: v.obj({}),
    handler(_, ctx) {
      const [w, p] = own(ctx);
      return ctx.store.all(`SELECT a.* FROM accounts a WHERE ${w} ORDER BY a.username`, ...p).map((a) => {
        const l = accounts.limitsOf(ctx.store, a);
        const diskOver = l.disk_mb !== null && a.disk_used > l.disk_mb * MB; const bwOver = l.bw_mb !== null && a.bw_used > l.bw_mb * MB;
        return { username: a.username, domain: a.domain, owner: a.owner, package: a.package, email: a.email, diskUsed: a.disk_used, diskMb: l.disk_mb, bwUsed: a.bw_used, bwMb: l.bw_mb, diskOver, bwOver };
      }).filter((a) => a.diskOver || a.bwOver);
    },
  },

  // Suspend or unsuspend several accounts at once.
  'acct.bulkStatus': {
    role: 'admin',
    schema: v.obj({ usernames: usersS, suspend: v.bool(), reason: v.optional(v.str({ max: 200 }), '') }),
    target: (a) => a.usernames.join(', ').slice(0, 200),
    async handler({ usernames, suspend, reason }, ctx) {
      const list = uniq(usernames); for (const u of list) accounts.mine(ctx, u);
      const results = [];
      for (const username of list) {
        try { await accounts.ops[suspend ? 'accounts.suspend' : 'accounts.unsuspend'].handler(suspend ? { username, reason } : { username }, ctx); results.push({ username, ok: true }); } catch (e) { results.push({ username, ok: false, error: e.message }); }
      }
      return { results };
    },
  },

  // ---------------------------------------------------------------- Email All Users
  'acct.emailUsers': {
    role: 'root',
    schema: v.obj({ from: v.optional(v.str({ re: v.RE.email })), fromName: v.optional(v.str({ max: 100 }), ''), subject: v.str({ min: 1, max: 200 }), body: v.str({ min: 1, max: 50000, trim: false, oneLine: false }),
      usernames: v.optional(usersS), skipSuspended: v.optional(v.bool(), true), test: v.optional(v.bool(), false) }),
    target: (a) => a.subject,
    async handler(a, ctx) {
      let rows = ctx.store.all('SELECT username, domain, email, suspended FROM accounts ORDER BY username');
      if (a.usernames) { const want = new Set(a.usernames); rows = rows.filter((r) => want.has(r.username)); }
      if (a.skipSuspended) rows = rows.filter((r) => !r.suspended);
      return sendAll(ctx, a, rows.map((r) => ({ name: r.username, domain: r.domain, email: r.email })));
    },
  },

  // ---------------------------------------------------------------- Force Password Change
  'acct.passwordFlags': {
    role: 'admin', read: true,
    schema: v.obj({}),
    handler(_, ctx) {
      const [w, p] = own(ctx);
      return ctx.store.all(`SELECT a.*, e.since FROM accounts a LEFT JOIN password_expired e ON e.username = a.username WHERE ${w} ORDER BY a.username`, ...p)
        .map((a) => { const on = mustChange(ctx.store, a); return { username: a.username, domain: a.domain, owner: a.owner, lastLogin: a.last_login, force: on, since: on ? a.since : null }; });
    },
  },
  'acct.forcePassword': {
    role: 'admin',
    schema: v.obj({ usernames: usersS, force: v.bool() }),
    target: (a) => a.usernames.join(', ').slice(0, 200),
    handler({ usernames, force }, ctx) {
      const list = uniq(usernames).map((u) => accounts.mine(ctx, u));
      ctx.store.tx(() => {
        for (const a of list) {
          ctx.store.run('DELETE FROM password_expired WHERE username = ?', a.username);
          if (force) ctx.store.run('INSERT INTO password_expired (username, hash, since) VALUES (?,?,?)', a.username, a.password_hash, Date.now());
        }
      });
      return { count: list.length };
    },
  },

  // ---------------------------------------------------------------- Bandwidth
  'acct.setBandwidth': {
    role: 'admin',
    schema: v.obj({ username: userS, mode: v.oneOf(['limit', 'unlimited', 'package']), bw_mb: v.optional(v.int({ min: 1, max: 1e9 }), null) }),
    target: (a) => a.username,
    async handler({ username, mode, bw_mb }, ctx) {
      const a = accounts.mine(ctx, username); const o = JSON.parse(a.overrides || '{}');
      if (mode === 'limit' && bw_mb === null) throw Object.assign(ctx.httpError(400, 'Enter a limit in MB'), { field: 'bw_mb' });
      if (mode === 'package') delete o.bw_mb; else o.bw_mb = mode === 'unlimited' ? null : bw_mb;
      const save = (x) => ctx.store.run('UPDATE accounts SET overrides = ? WHERE username = ?', x, username);
      require('./resellers').withinTotals(ctx.store, ctx.actor, () => save(JSON.stringify(o)), () => save(a.overrides));
      await recheckBandwidth(ctx.store, username);
      const b = accounts.row(ctx.store, username);
      return { bwMb: accounts.limitsOf(ctx.store, b).bw_mb, bwUsed: b.bw_used, exceeded: !!bwState(ctx.store, username).exceeded };
    },
  },
  'acct.bandwidth': {
    role: 'admin', read: true,
    schema: v.obj({ exceeded: v.optional(v.bool(), false) }),
    handler({ exceeded }, ctx) {
      const [w, p] = own(ctx);
      return ctx.store.all(`SELECT a.* FROM accounts a WHERE ${w} ORDER BY a.username`, ...p).map((a) => {
        const s = bwState(ctx.store, a.username); const pkg = getPackage(ctx.store, a.package);
        return { username: a.username, domain: a.domain, owner: a.owner, package: a.package, packageMb: pkg ? pkg.limits.bw_mb : null, custom: 'bw_mb' in JSON.parse(a.overrides || '{}'),
          bwMb: accounts.limitsOf(ctx.store, a).bw_mb, bwUsed: a.bw_used, exceeded: !!s.exceeded, extraUntil: s.extra_until && s.extra_until > Date.now() ? s.extra_until : null };
      }).filter((a) => !exceeded || a.exceeded || a.extraUntil);
    },
  },

  // ---------------------------------------------------------------- Demo Mode and Shell Access
  'acct.flags': {
    role: 'root', read: true,
    schema: v.obj({}),
    handler(_, { store }) {
      return store.all('SELECT * FROM accounts ORDER BY username').map((a) => { const pkg = getPackage(store, a.package); return { username: a.username, domain: a.domain, owner: a.owner, package: a.package, packageShell: linux.shellMode(pkg && pkg.limits), shell: a.shell, jailReady: linux.jailReady(), demo: isDemo(store, a.username), suspended: !!a.suspended }; });
    },
  },
  'acct.setDemo': {
    role: 'root',
    schema: v.obj({ usernames: usersS, enabled: v.bool() }),
    target: (a) => `${a.usernames.join(', ').slice(0, 200)} ${a.enabled ? 'on' : 'off'}`,
    async handler({ usernames, enabled }, ctx) {
      const list = uniq(usernames).map((u) => accounts.mine(ctx, u));
      for (const a of list) {
        if (enabled) ctx.store.run('INSERT OR IGNORE INTO demo_accounts (username, since) VALUES (?,?)', a.username, Date.now());
        else ctx.store.run('DELETE FROM demo_accounts WHERE username = ?', a.username);
        // SSH, FTP and cron would get around the panel, so system logins are closed as well.
        if (!a.suspended) await linux.setLoginAllowed(a.username, !enabled);
        if (enabled) await require('./databases').endPmaSessions(ctx.store, a.username).catch(() => {});
      }
      await require('./ftp').rebuild(ctx.store);
      return { count: list.length };
    },
  },
  'acct.setShell': {
    role: 'root',
    schema: v.obj({ usernames: usersS, enabled: v.bool(), jail: v.optional(v.bool(), true) }),
    target: (a) => `${a.usernames.join(', ').slice(0, 200)} ${a.enabled ? (a.jail ? 'jailed' : 'normal') : 'off'}`,
    async handler({ usernames, enabled, jail }, ctx) {
      const list = uniq(usernames).map((u) => accounts.mine(ctx, u)); const mode = enabled ? (jail ? 2 : 1) : 0;
      for (const a of list) {
        await linux.setShell(a.username, mode);
        ctx.store.run('UPDATE accounts SET shell = ? WHERE username = ?', mode, a.username);
      }
      return { count: list.length };
    },
  },
};

// Sends one message to many people, one at a time. %username%, %domain% are filled in for each.
async function sendAll(ctx, { from, fromName, subject, body, test }, people) {
  const sender = from || mailer.serverFrom(ctx.store);
  if (test) { const c = ctx.store.setting('contact_email', ''); if (!c) throw ctx.httpError(400, 'Set a contact email in Basic Setup first'); people = [{ name: 'root', domain: require('os').hostname(), email: c }]; }
  const out = { sent: 0, skipped: [], failed: [] };
  for (const p of people) {
    if (!p.email) { out.skipped.push(p.name); continue; }
    const fill = (s) => s.replace(/%username%/g, p.name).replace(/%domain%/g, p.domain || '');
    const r = await mailer.send({ from: sender, fromName, to: p.email, subject: fill(subject), text: fill(body) });
    if (r.ok) out.sent++; else out.failed.push({ name: p.name, error: r.error });
  }
  return out;
}

module.exports = { ops, schema, guard, isDemo, mustChange, flags, sendAll, recheckBandwidth };
