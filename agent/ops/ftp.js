'use strict';
// FTP Accounts and FTP Connections (Pure-FTPd). Each FTP account is a Pure-FTPd virtual user that
// maps onto the hosting account's own uid/gid and is locked into a folder of its home directory.
// The account's main login (its username + account password) uses system authentication.
const fs = require('fs');
const path = require('path');
const v = require('../../shared/validate');
const { run, must } = require('../../shared/exec');
const linux = require('../lib/linux');
const { runAs } = require('../lib/runas');

const PASSWD = '/etc/pure-ftpd/pureftpd.passwd';
const PDB = '/etc/pure-ftpd/pureftpd.pdb';
const local = v.str({ re: /^[a-z0-9][a-z0-9._-]{0,31}$/, lower: true });
const login = v.str({ re: /^[a-z0-9][a-z0-9._-]{0,31}@[a-z0-9.-]{3,253}$/, lower: true });

async function installed() { return fs.existsSync('/usr/sbin/pure-ftpd') && !!(await run('sh', ['-c', 'command -v pure-pw'])).stdout.trim(); }

// Regenerate the Pure-FTPd user database from the panel database. Suspended accounts are left out.
async function rebuild(store) {
  if (!(await installed())) return;
  const rows = store.all(`SELECT f.*, a.suspended FROM ftp_accounts f JOIN accounts a ON a.username = f.account ORDER BY f.login`);
  const lines = [];
  for (const f of rows) {
    if (f.suspended || require('./accountsplus').isDemo(store, f.account)) continue;
    const id = linux.ids(f.account); if (!id) continue;
    const home = path.join(linux.homeOf(f.account), f.dir);
    if (/[:\n]/.test(home) || /[:\n]/.test(f.hash)) continue;
    const quota = f.quota_mb ? String(f.quota_mb * 1024 * 1024) : '';
    // account:password:uid:gid:gecos:home:upbw:downbw:upratio:downratio:maxconn:filesquota:sizequota:4×IP rules:time
    lines.push([f.login, f.hash, id.uid, id.gid, '', `${home}/./`, '', '', '', '', '', '', quota, '', '', '', '', ''].join(':'));
  }
  const tmp = `${PASSWD}.tmp`;
  fs.writeFileSync(tmp, lines.length ? `${lines.join('\n')}\n` : '', { mode: 0o600 });
  fs.renameSync(tmp, PASSWD);
  await must('pure-pw', ['mkdb', PDB, '-f', PASSWD]);
}

async function hash(password) {
  if (/[\r\n]/.test(password)) throw Object.assign(new Error('Invalid password'), { status: 400 });
  return (await must('openssl', ['passwd', '-6', '-stdin'], { input: `${password}\n` })).stdout.trim();
}
function domainsOf(store, account) { return store.all("SELECT domain FROM domains WHERE account = ? AND type != 'alias'", account).map((d) => d.domain); }
function cleanDir(d) {
  const p = path.posix.normalize(`/${d}`).replace(/\/+$/, '') || '/';
  if (p.split('/').includes('..') || /[:\0\n]/.test(p)) throw Object.assign(new Error('Invalid directory'), { status: 400 });
  return p;
}
function mine(ctx, l) {
  const f = ctx.store.get('SELECT * FROM ftp_accounts WHERE login = ?', l);
  if (!f || f.account !== ctx.actor.name) throw ctx.httpError(404, 'No such FTP account');
  return f;
}

const ops = {
  'ftp.list': {
    role: 'account', feature: 'ftp_accounts', read: true,
    schema: v.obj({}),
    async handler(_, ctx) {
      const a = ctx.store.get('SELECT * FROM accounts WHERE username = ?', ctx.actor.name);
      const limits = require('./accounts').limitsOf(ctx.store, a);
      const accounts = ctx.store.all('SELECT login, dir, quota_mb, created FROM ftp_accounts WHERE account = ? ORDER BY login', ctx.actor.name);
      return {
        installed: await installed(), server: require('./system').primaryIp(), port: 21,
        main: { login: ctx.actor.name, dir: '/', note: 'Your main account login uses your account password.' },
        accounts, domains: domainsOf(ctx.store, ctx.actor.name), limit: limits.ftp_accounts,
      };
    },
  },
  'ftp.create': {
    role: 'account', feature: 'ftp_accounts',
    schema: v.obj({ user: local, domain: v.str({ re: v.RE.domain, lower: true }), password: v.password(), dir: v.str({ min: 1, max: 1024 }), quota_mb: v.optional(v.int({ min: 1, max: 1e7 }), null) }),
    target: (a) => `${a.user}@${a.domain}`,
    async handler(args, ctx) {
      if (!(await installed())) throw ctx.httpError(503, 'The FTP server is not installed');
      if (!domainsOf(ctx.store, ctx.actor.name).includes(args.domain)) throw ctx.httpError(400, 'That domain is not on your account');
      const full = `${args.user}@${args.domain}`;
      if (ctx.store.get('SELECT 1 FROM ftp_accounts WHERE login = ?', full)) throw Object.assign(ctx.httpError(409, `${full} already exists`), { field: 'user' });
      const a = ctx.store.get('SELECT * FROM accounts WHERE username = ?', ctx.actor.name);
      const lim = require('./accounts').limitsOf(ctx.store, a).ftp_accounts;
      if (lim !== null && ctx.store.get('SELECT COUNT(*) n FROM ftp_accounts WHERE account = ?', ctx.actor.name).n >= lim) throw ctx.httpError(403, `Your package allows ${lim} FTP account(s)`);
      require('./auth').checkStrength(ctx.store, args.password);
      const dir = cleanDir(args.dir);
      await runAs(ctx.actor.name, 'mkdirp', { path: dir });
      ctx.store.run('INSERT INTO ftp_accounts (login, account, dir, quota_mb, hash, created) VALUES (?,?,?,?,?,?)', full, ctx.actor.name, dir, args.quota_mb, await hash(args.password), Date.now());
      try { await rebuild(ctx.store); } catch (e) { ctx.store.run('DELETE FROM ftp_accounts WHERE login = ?', full); throw e; }
      return { login: full, dir };
    },
  },
  'ftp.update': {
    role: 'account', feature: 'ftp_accounts',
    schema: v.obj({ login, password: v.optional(v.password()), dir: v.optional(v.str({ min: 1, max: 1024 })), quota_mb: v.optional(v.int({ min: 0, max: 1e7 })) }),
    target: (a) => a.login,
    async handler(args, ctx) {
      const f = mine(ctx, args.login);
      if (args.password) { require('./auth').checkStrength(ctx.store, args.password); ctx.store.run('UPDATE ftp_accounts SET hash = ? WHERE login = ?', await hash(args.password), f.login); }
      if (args.dir) { const d = cleanDir(args.dir); await runAs(ctx.actor.name, 'mkdirp', { path: d }); ctx.store.run('UPDATE ftp_accounts SET dir = ? WHERE login = ?', d, f.login); }
      if (args.quota_mb !== undefined) ctx.store.run('UPDATE ftp_accounts SET quota_mb = ? WHERE login = ?', args.quota_mb || null, f.login);
      await rebuild(ctx.store);
    },
  },
  'ftp.delete': {
    role: 'account', feature: 'ftp_accounts',
    schema: v.obj({ login, deleteFiles: v.optional(v.bool(), false) }),
    target: (a) => a.login,
    async handler({ login: l, deleteFiles }, ctx) {
      const f = mine(ctx, l);
      ctx.store.run('DELETE FROM ftp_accounts WHERE login = ?', l);
      await rebuild(ctx.store);
      if (deleteFiles && f.dir !== '/' && f.dir !== '/public_html') await runAs(ctx.actor.name, 'trash', { paths: [f.dir], permanent: true }).catch(() => {});
    },
  },
  'ftp.sessions': {
    role: 'account', feature: 'ftp_connections', read: true,
    schema: v.obj({}),
    async handler(_, ctx) {
      const r = await run('pure-ftpwho', ['-s']);
      if (!r.ok) return [];
      const logins = new Set([ctx.actor.name, ...ctx.store.all('SELECT login FROM ftp_accounts WHERE account = ?', ctx.actor.name).map((x) => x.login)]);
      // pid|account|time|state|file|peer|local|port|current|total|percent|bandwidth
      return r.stdout.split('\n').filter(Boolean).map((l) => l.split('|')).filter((p) => logins.has(p[1]))
        .map((p) => ({ pid: Number(p[0]), login: p[1], time: Number(p[2]), state: p[3], file: p[4], from: p[5] }));
    },
  },
  'ftp.disconnect': {
    role: 'account', feature: 'ftp_connections',
    schema: v.obj({ pid: v.int({ min: 2 }) }),
    target: (a) => String(a.pid),
    async handler({ pid }, ctx) {
      const sessions = await ops['ftp.sessions'].handler({}, ctx);
      if (!sessions.some((s) => s.pid === pid)) throw ctx.httpError(404, 'No such FTP session on your account');
      try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
    },
  },
};

module.exports = { ops, rebuild };
