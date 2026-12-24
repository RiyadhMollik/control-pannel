'use strict';
// User Manager: one person's login (name@domain) with email and FTP access and a single password. The mailbox
// and the FTP account are the ordinary ones, made by their own tools' operations, so limits, password rules
// and later changes there all apply; only the person's name is kept here.
const v = require('../../shared/validate');
const { needFeatures } = require('./sitesoftware');

const schema = 'CREATE TABLE IF NOT EXISTS subusers (login TEXT PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE, name TEXT NOT NULL DEFAULT \'\', created INTEGER NOT NULL);';
const loginS = v.str({ max: 254, re: v.RE.email, lower: true });
const quotaS = v.optional(v.int({ min: 1, max: 1e7 }), null);
const emailS = v.optional(v.obj({ quota_mb: quotaS }), null); // null = this service is off
const ftpS = v.optional(v.obj({ dir: v.str({ min: 1, max: 1024 }), quota_mb: quotaS }), null);

const mailOp = (ctx, op, a) => { needFeatures(ctx, ['email_accounts']); return require('./mail').ops[op].handler(a, ctx); };
const ftpOp = (ctx, op, a) => { needFeatures(ctx, ['ftp_accounts']); return require('./ftp').ops[op].handler(a, ctx); };
const box = (ctx, l) => ctx.store.get('SELECT * FROM email_accounts WHERE address = ? AND account = ?', l, ctx.actor.name);
const ftp = (ctx, l) => ctx.store.get('SELECT * FROM ftp_accounts WHERE login = ? AND account = ?', l, ctx.actor.name);
const person = (ctx, l) => ctx.store.get('SELECT * FROM subusers WHERE login = ? AND account = ?', l, ctx.actor.name);
function known(ctx, l) { if (!person(ctx, l) && !box(ctx, l) && !ftp(ctx, l)) throw ctx.httpError(404, `${l} is not on your account`); }
const split = (l) => { const i = l.lastIndexOf('@'); return [l.slice(0, i), l.slice(i + 1)]; };
async function addServices(ctx, l, password, email, ftpAccess) {
  const [local, domain] = split(l);
  if (email) await mailOp(ctx, 'email.create', { local, domain, password, quota_mb: email.quota_mb });
  if (ftpAccess) {
    try { await ftpOp(ctx, 'ftp.create', { user: local, domain, password, dir: ftpAccess.dir, quota_mb: ftpAccess.quota_mb }); } catch (e) { if (email) await mailOp(ctx, 'email.delete', { address: l }).catch(() => {}); throw e; }
  }
}

const ops = {
  'subusers.list': {
    role: 'account', feature: 'user_manager', read: true,
    schema: v.obj({}),
    handler(_, ctx) {
      const { store } = ctx; const u = ctx.actor.name; const all = new Map();
      const get = (l) => { if (!all.has(l)) all.set(l, { login: l, name: '', email: null, ftp: null }); return all.get(l); };
      for (const p of store.all('SELECT * FROM subusers WHERE account = ?', u)) get(p.login).name = p.name;
      for (const b of store.all('SELECT * FROM email_accounts WHERE account = ?', u)) get(b.address).email = { quota_mb: b.quota_mb };
      for (const f of store.all('SELECT * FROM ftp_accounts WHERE account = ?', u)) get(f.login).ftp = { dir: f.dir, quota_mb: f.quota_mb };
      const a = store.get('SELECT * FROM accounts WHERE username = ?', u);
      const off = require('./packages').disabledFeatures(store, a.package, u);
      return { users: [...all.values()].sort((x, y) => x.login.localeCompare(y.login)), main: { login: u, email: a.email || '' }, services: { email: !off.has('email_accounts'), ftp: !off.has('ftp_accounts') },
        domains: store.all('SELECT domain FROM domains WHERE account = ? ORDER BY type != \'main\', domain', u).map((d) => d.domain) };
    },
  },
  'subusers.create': {
    role: 'account', feature: 'user_manager',
    schema: v.obj({ login: loginS, name: v.optional(v.str({ max: 100 }), ''), password: v.password(), email: emailS, ftp: ftpS }),
    target: (a) => a.login,
    async handler(a, ctx) {
      const [, domain] = split(a.login);
      if (!ctx.store.get('SELECT 1 FROM domains WHERE domain = ? AND account = ?', domain, ctx.actor.name)) throw Object.assign(ctx.httpError(404, `${domain} is not on your account`), { field: 'domain' });
      if (!a.email && !a.ftp) throw ctx.httpError(400, 'Choose at least one service for this user');
      if (person(ctx, a.login) || box(ctx, a.login) || ftp(ctx, a.login)) throw Object.assign(ctx.httpError(409, `${a.login} already exists`), { field: 'user' });
      await addServices(ctx, a.login, a.password, a.email, a.ftp);
      ctx.store.run('INSERT INTO subusers (login, account, name, created) VALUES (?,?,?,?)', a.login, ctx.actor.name, a.name, Date.now());
    },
  },
  // A service that is switched on needs a password: it is hashed differently for each, so the old one cannot be copied.
  'subusers.update': {
    role: 'account', feature: 'user_manager',
    schema: v.obj({ login: loginS, name: v.optional(v.str({ max: 100 }), ''), password: v.optional(v.password()), email: emailS, ftp: ftpS }),
    target: (a) => a.login,
    async handler(a, ctx) {
      known(ctx, a.login);
      const b = box(ctx, a.login); const f = ftp(ctx, a.login);
      const newMail = a.email && !b; const newFtp = a.ftp && !f;
      if ((newMail || newFtp) && !a.password) throw Object.assign(ctx.httpError(400, 'Set a password to switch on another service. It becomes the password of all of this user\'s services.'), { field: 'password' });
      if (newMail || newFtp) await addServices(ctx, a.login, a.password, newMail ? a.email : null, newFtp ? a.ftp : null);
      if (b && a.email) await mailOp(ctx, 'email.update', { address: a.login, quota_mb: a.email.quota_mb || 0, ...(a.password ? { password: a.password } : {}) });
      if (f && a.ftp) await ftpOp(ctx, 'ftp.update', { login: a.login, dir: a.ftp.dir, quota_mb: a.ftp.quota_mb || 0, ...(a.password ? { password: a.password } : {}) });
      if (b && !a.email) await mailOp(ctx, 'email.delete', { address: a.login });
      if (f && !a.ftp) await ftpOp(ctx, 'ftp.delete', { login: a.login, deleteFiles: false });
      ctx.store.run('INSERT INTO subusers (login, account, name, created) VALUES (?,?,?,?) ON CONFLICT(login) DO UPDATE SET name = excluded.name', a.login, ctx.actor.name, a.name, Date.now());
    },
  },
  'subusers.delete': {
    role: 'account', feature: 'user_manager',
    schema: v.obj({ login: loginS, deleteFiles: v.optional(v.bool(), false) }),
    target: (a) => a.login,
    async handler({ login, deleteFiles }, ctx) {
      known(ctx, login);
      if (box(ctx, login)) await mailOp(ctx, 'email.delete', { address: login });
      if (ftp(ctx, login)) await ftpOp(ctx, 'ftp.delete', { login, deleteFiles });
      ctx.store.run('DELETE FROM subusers WHERE login = ? AND account = ?', login, ctx.actor.name);
    },
  },
};

module.exports = { ops, schema };
