'use strict';
// Web Disk: the account's files as a network drive (WebDAV, web/webdisk.js on port 2078). Each login is locked
// into one folder. cp-web only passes requests on: the login, its folder and its rights are checked here every
// time, and the file work itself runs as the hosting account.
const path = require('path');
const v = require('../../shared/validate');
const linux = require('../lib/linux');
const { runAs, spawnAs } = require('../lib/runas');

const schema = `CREATE TABLE IF NOT EXISTS webdisk_accounts (login TEXT PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE ON UPDATE CASCADE,
  dir TEXT NOT NULL, readonly INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1, hash TEXT NOT NULL, created INTEGER NOT NULL);`;
const F = 'web_disk'; const auth = () => require('./auth');
const LOGIN = /^[a-z0-9][a-z0-9._-]{0,31}@[a-z0-9.-]{3,253}$/;
const loginS = v.str({ re: LOGIN, lower: true }); const pathS = v.str({ min: 1, max: 4096, trim: false });
function cleanDir(d) {
  const p = path.posix.normalize(`/${d}`).replace(/\/+$/, '') || '/';
  if (p.split('/').includes('..') || /[\0-\x1f]/.test(p)) throw Object.assign(new Error('Invalid directory'), { status: 400, field: 'dir' });
  return p;
}
function mine(ctx, l) { const r = ctx.store.get('SELECT * FROM webdisk_accounts WHERE login = ? AND account = ?', l, ctx.actor.name); if (!r) throw ctx.httpError(404, 'No such Web Disk account'); return r; }

// The login behind a request, or an error when it may not be used (any more).
function usable(store, login, httpError) {
  const w = store.get('SELECT w.*, a.suspended, a.package FROM webdisk_accounts w JOIN accounts a ON a.username = w.account WHERE w.login = ?', login);
  if (!w || !w.enabled || w.suspended || require('./packages').disabledFeatures(store, w.package, w.account).has(F)) throw httpError(401, 'This Web Disk login cannot be used');
  return { ...w, readonly: !!w.readonly || require('./accountsplus').isDemo(store, w.account) };
}
// Called by cp-web only, for a login it has checked with webdisk.login; `mark` changes with the password.
const markOf = (w) => require('crypto').createHash('sha256').update(`webdisk:${w.hash}`).digest('hex');
function open(ctx, { login, mark }, write) {
  const w = usable(ctx.store, login, ctx.httpError);
  if (mark !== markOf(w)) throw ctx.httpError(401, 'Log in again');
  if (write && w.readonly) throw ctx.httpError(403, 'This Web Disk login can only read');
  return w;
}
const who = { login: loginS, mark: v.str({ re: /^[0-9a-f]{64}$/ }) };
const READS = ['davList', 'davStat']; const GROWS = ['davMkdir', 'davCopy'];
const quota = (ctx, account) => require('./files').assertQuota({ ...ctx, actor: { kind: 'account', name: account } });

const ops = {
  'webdisk.list': {
    role: 'account', feature: F, read: true, schema: v.obj({}),
    handler(_, ctx) {
      return { accounts: ctx.store.all('SELECT login, dir, readonly, enabled, created FROM webdisk_accounts WHERE account = ? ORDER BY login', ctx.actor.name).map((r) => ({ ...r, readonly: !!r.readonly, enabled: !!r.enabled })),
        domains: ctx.store.all("SELECT domain FROM domains WHERE account = ? AND type != 'alias' ORDER BY type != 'main', domain", ctx.actor.name).map((d) => d.domain), host: require('os').hostname(), port: 2078 };
    },
  },
  'webdisk.create': {
    role: 'account', feature: F,
    schema: v.obj({ user: v.str({ re: /^[a-z0-9][a-z0-9._-]{0,31}$/, lower: true }), domain: v.str({ re: v.RE.domain, lower: true }), password: v.password(), dir: v.str({ min: 1, max: 1024 }), readonly: v.optional(v.bool(), false) }),
    target: (a) => `${a.user}@${a.domain}`,
    async handler(a, ctx) {
      const { store } = ctx; const login = `${a.user}@${a.domain}`;
      if (!store.get("SELECT 1 FROM domains WHERE domain = ? AND account = ? AND type != 'alias'", a.domain, ctx.actor.name)) throw ctx.httpError(400, 'That domain is not on your account');
      if (store.get('SELECT 1 FROM webdisk_accounts WHERE login = ?', login)) throw Object.assign(ctx.httpError(409, `${login} already exists`), { field: 'user' });
      if (store.get('SELECT COUNT(*) n FROM webdisk_accounts WHERE account = ?', ctx.actor.name).n >= 100) throw ctx.httpError(403, 'Up to 100 Web Disk accounts are allowed');
      auth().checkStrength(store, a.password);
      const dir = cleanDir(a.dir); await runAs(ctx.actor.name, 'mkdirp', { path: dir });
      store.run('INSERT INTO webdisk_accounts (login, account, dir, readonly, enabled, hash, created) VALUES (?,?,?,?,1,?,?)', login, ctx.actor.name, dir, a.readonly ? 1 : 0, auth().hashPassword(a.password), Date.now());
      return { login, dir };
    },
  },
  'webdisk.update': {
    role: 'account', feature: F,
    schema: v.obj({ login: loginS, password: v.optional(v.password()), dir: v.optional(v.str({ min: 1, max: 1024 })), readonly: v.optional(v.bool()), enabled: v.optional(v.bool()) }),
    target: (a) => a.login,
    async handler(a, ctx) {
      const w = mine(ctx, a.login); let { hash, dir } = w;
      if (a.password) { auth().checkStrength(ctx.store, a.password); hash = auth().hashPassword(a.password); }
      if (a.dir) { dir = cleanDir(a.dir); await runAs(ctx.actor.name, 'mkdirp', { path: dir }); }
      const flag = (x, old) => (x === undefined ? old : x ? 1 : 0);
      ctx.store.run('UPDATE webdisk_accounts SET hash = ?, dir = ?, readonly = ?, enabled = ? WHERE login = ?', hash, dir, flag(a.readonly, w.readonly), flag(a.enabled, w.enabled), w.login);
    },
  },
  'webdisk.delete': { role: 'account', feature: F, schema: v.obj({ login: loginS }), target: (a) => a.login, handler({ login }, ctx) { mine(ctx, login); ctx.store.run('DELETE FROM webdisk_accounts WHERE login = ?', login); } },

  // ---------- for cp-web ----------
  'webdisk.login': {
    role: 'public', internal: true, audit: false, schema: v.obj({ login: v.str({ max: 320 }), password: v.str({ max: 1000, trim: false }), ip: v.str({ max: 45 }) }),
    handler({ login, password, ip }, ctx) {
      const { store, httpError } = ctx; const l = login.toLowerCase();
      if (auth().blockedUntil(store, ip)) throw httpError(429, 'Too many failed attempts from your IP. Try again later.');
      const row = LOGIN.test(l) ? store.get('SELECT * FROM webdisk_accounts WHERE login = ?', l) : null;
      const right = auth().verifyPassword(password, row ? row.hash : `scrypt$${'0'.repeat(32)}$${'0'.repeat(128)}`); // same work for unknown names
      if (!row || !right) { auth().recordFailure(store, ip); ctx.audit(l.slice(0, 100), 'Web Disk login failed', false); throw httpError(401, 'Wrong login or password'); }
      const w = usable(store, l, httpError);
      return { login: l, mark: markOf(row), readonly: w.readonly };
    },
  },
  'webdisk.do': {
    role: 'public', internal: true, audit: false, schema: v.obj({ ...who, op: v.oneOf(['davList', 'davStat', 'davMkdir', 'davDelete', 'davMove', 'davCopy']), path: pathS, to: v.optional(pathS), overwrite: v.optional(v.bool(), true) }),
    handler({ login, mark, op, path: p, to, overwrite }, ctx) {
      const w = open(ctx, { login, mark }, !READS.includes(op)); if (GROWS.includes(op)) quota(ctx, w.account);
      return runAs(w.account, op, { base: w.dir, path: p, to, overwrite });
    },
  },
  'webdisk.get': {
    role: 'public', internal: true, audit: false, stream: 'out', read: true, schema: v.obj({ ...who, path: pathS, start: v.optional(v.int({ min: 0 })), end: v.optional(v.int({ min: 0 })) }),
    async handler({ login, mark, path: p, start, end }, ctx) {
      const w = open(ctx, { login, mark }, false); const st = await runAs(w.account, 'davStat', { base: w.dir, path: p });
      if (st.type !== 'file') throw ctx.httpError(400, 'Not a file');
      return require('./files').streamOut(ctx, spawnAs(w.account, 'davGet', { base: w.dir, path: p, start, end }), { name: st.name, size: st.size, mime: st.mime });
    },
  },
  'webdisk.put': {
    role: 'public', internal: true, audit: false, stream: 'in', schema: v.obj({ ...who, path: pathS }),
    async handler({ login, mark, path: p }, ctx) {
      const w = open(ctx, { login, mark }, true); quota(ctx, w.account);
      const { sock, leftover } = ctx.stream; const child = spawnAs(w.account, 'davPut', { base: w.dir, path: p }); const out = [];
      child.stdout.on('data', (d) => out.push(d)); child.stdin.on('error', () => {});
      if (leftover.length) child.stdin.write(leftover);
      sock.pipe(child.stdin); sock.resume(); await child.done;
      return JSON.parse(Buffer.concat(out).toString('utf8')).result;
    },
  },
};
module.exports = { ops, schema };
