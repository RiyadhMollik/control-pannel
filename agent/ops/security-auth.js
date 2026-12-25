'use strict';
// Two-factor authentication, API tokens and security policies, for both panels.
const crypto = require('crypto');
const v = require('../../shared/validate');
const totp = require('../../shared/totp');
const cidr = require('../lib/cidr');
const { encode } = require('../lib/qr');
const auth = require('./auth');

const TABLE = { admin: 'admins', account: 'accounts' };
const OTP = v.str({ re: /^\d{6}$/ });
const loginName = v.str({ re: v.RE.panelUser, lower: true });
const DAY = 86400000;

function self(ctx) {
  const row = ctx.store.get(`SELECT * FROM ${TABLE[ctx.actor.kind]} WHERE username = ?`, ctx.actor.name);
  if (!row) throw ctx.httpError(401, 'Account removed');
  return row;
}
// Changing how a login is protected needs its password again, so an open or stolen session is not enough.
// Someone who came in through "Log in to Hosting Panel" is not the account holder.
function confirmPassword(ctx, password) {
  if (ctx.actor.via) throw ctx.httpError(403, 'Only the account holder can change this. Admins can reset it in the admin panel.');
  if (auth.blockedUntil(ctx.store, ctx.actor.ip)) throw ctx.httpError(429, 'Too many failed attempts from your IP. Try again later.');
  const row = self(ctx);
  if (!auth.verifyPassword(password, row.password_hash)) { auth.recordFailure(ctx.store, ctx.actor.ip); throw Object.assign(ctx.httpError(400, 'The password is wrong.'), { field: 'password' }); }
  return row;
}
function checkFeature(ctx, id) {
  if (ctx.actor.kind !== 'account') return;
  const a = self(ctx);
  if (require('./packages').disabledFeatures(ctx.store, a.package).has(id)) throw ctx.httpError(403, 'This feature is not enabled for your account');
}

// ---------------------------------------------------------------- API tokens
// A token can never do these, whatever its scope says: change how logins and tokens work, open other sessions,
// or give itself lasting root access (SSH keys, sudo, firewall, root password, terminals, hooks run as root).
const NEVER = [/^(auth|twofactor|apitokens|secpolicy|extlogin|secquestions)\./, /^(rootssh|sudousers|sshauth|hostaccess|ssh|terminal|term|hooks?|devel|shell)\./,
  /root_?pass/i, /sso|pmaSession|pmaEnd/i, /^webmail\./, /^settings\.setSecurity$/,
  /^resellers\.(save|setPrivileges)$/, /^conf\.setApacheInclude$/, /^php\.saveServerIni$/, /^offsite\.save$/, /^panelupdate\.(run|setBranch)$/, /^plugins\.install$/, /^configcluster\./, /^sqlprofile\./, /^dnscluster\.link$/]; // new admin logins; free-form Apache and PHP configuration read as root
const never = (op) => NEVER.some((re) => re.test(op));
const allOps = () => require('../cpd').OPS;
function usableBy(def, actor) {
  if (def.stream) return false;
  if (def.role === 'any' || def.role === 'public') return true;
  if (actor.kind === 'account') return def.role === 'account';
  return def.role === 'admin' || (def.role === 'root' && actor.role === 'root');
}
function scopeOps(ctx) {
  const off = ctx.actor.kind === 'account' ? require('./packages').disabledFeatures(ctx.store, self(ctx).package) : new Set();
  return Object.entries(allOps()).filter(([n, d]) => !never(n) && d.role !== 'public' && usableBy(d, ctx.actor) && !(d.feature && off.has(d.feature)))
    .map(([name, d]) => ({ name, read: !!d.read })).sort((a, b) => a.name.localeCompare(b.name));
}
const inScope = (scope, op) => scope.some((s) => s === op || (s.endsWith('.*') && op.startsWith(s.slice(0, -1))));
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const ownerSql = (ctx) => (ctx.actor.kind === 'account' ? ['account = ?', ctx.actor.name] : ['admin = ?', ctx.actor.name]);
const publicToken = (t) => ({ id: t.id, name: t.name, owner: t.account || t.admin, kind: t.account ? 'account' : 'admin', scope: JSON.parse(t.scope), ips: JSON.parse(t.ips),
  created: t.created, expires: t.expires, lastUsed: t.last_used, lastIp: t.last_ip });

const schema = `
CREATE TABLE IF NOT EXISTS totp_pending (kind TEXT NOT NULL, name TEXT NOT NULL, secret TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY (kind, name));
CREATE TABLE IF NOT EXISTS api_tokens (id TEXT PRIMARY KEY, account TEXT REFERENCES accounts(username) ON DELETE CASCADE,
  admin TEXT REFERENCES admins(username) ON DELETE CASCADE, name TEXT NOT NULL, hash TEXT NOT NULL, scope TEXT NOT NULL, ips TEXT NOT NULL DEFAULT '[]',
  created INTEGER NOT NULL, expires INTEGER, last_used INTEGER, last_ip TEXT, CHECK ((account IS NULL) <> (admin IS NULL)));
CREATE UNIQUE INDEX IF NOT EXISTS api_tokens_name ON api_tokens(ifnull(account, ''), ifnull(admin, ''), name);`;

const ops = {
  // ---------------------------------------------------------------- Two-factor
  'twofactor.status': {
    role: 'any', read: true,
    schema: v.obj({}),
    handler(_, ctx) {
      const p = { ...auth.DEFAULT_POLICY, ...ctx.store.setting('security_policy', {}) };
      return { enabled: !!self(ctx).totp_secret, viaAdmin: !!ctx.actor.via, required: ctx.actor.kind === 'admin' ? p.twoFactorAdmins : p.twoFactorAccounts };
    },
  },
  'twofactor.begin': { // makes a new secret; nothing changes until twofactor.enable proves the app has it
    role: 'any',
    schema: v.obj({ password: v.str({ min: 1, max: 256, trim: false }) }),
    handler({ password }, ctx) {
      const row = confirmPassword(ctx, password);
      if (row.totp_secret) throw ctx.httpError(409, 'Two-factor authentication is already on. Turn it off first to use a new device.');
      const secret = totp.generateSecret();
      ctx.store.run('DELETE FROM totp_pending WHERE expires < ?', Date.now());
      ctx.store.run('INSERT INTO totp_pending (kind, name, secret, expires) VALUES (?,?,?,?) ON CONFLICT(kind, name) DO UPDATE SET secret = excluded.secret, expires = excluded.expires',
        ctx.actor.kind, ctx.actor.name, secret, Date.now() + 10 * 60000);
      const brand = ctx.store.setting('branding', {}).name || 'DPanel';
      const uri = totp.uri(secret, `${ctx.actor.name}@${require('os').hostname()}`, `${brand} ${ctx.actor.kind === 'admin' ? 'Admin' : 'Hosting'}`.replace(/:/g, ' '));
      return { secret, uri, qr: encode(uri) };
    },
  },
  'twofactor.enable': {
    role: 'any',
    schema: v.obj({ code: OTP }),
    handler({ code }, ctx) {
      if (ctx.actor.via) throw ctx.httpError(403, 'Only the account holder can change this');
      const p = ctx.store.get('SELECT * FROM totp_pending WHERE kind = ? AND name = ? AND expires > ?', ctx.actor.kind, ctx.actor.name, Date.now());
      if (!p) throw ctx.httpError(400, 'The setup has expired. Start again.');
      if (!totp.verify(p.secret, code)) throw Object.assign(ctx.httpError(400, 'The code is wrong. Check the clock on your phone and enter the newest code.'), { field: 'code' });
      if (self(ctx).totp_secret) throw ctx.httpError(409, 'Two-factor authentication is already on');
      ctx.store.tx(() => {
        ctx.store.run(`UPDATE ${TABLE[ctx.actor.kind]} SET totp_secret = ? WHERE username = ?`, p.secret, ctx.actor.name);
        ctx.store.run('DELETE FROM totp_pending WHERE kind = ? AND name = ?', ctx.actor.kind, ctx.actor.name);
      });
    },
  },
  'twofactor.disable': {
    role: 'any',
    schema: v.obj({ password: v.str({ min: 1, max: 256, trim: false }), code: OTP }),
    handler({ password, code }, ctx) {
      const row = confirmPassword(ctx, password);
      if (!row.totp_secret) return;
      if (!auth.checkCode(`${ctx.actor.kind === 'admin' ? 'whm' : 'cpanel'}:${ctx.actor.name}`, row.totp_secret, code, ctx)) {
        auth.recordFailure(ctx.store, ctx.actor.ip);
        throw Object.assign(ctx.httpError(400, 'The code is wrong or was already used. Wait for the next one.'), { field: 'code' });
      }
      ctx.store.run(`UPDATE ${TABLE[ctx.actor.kind]} SET totp_secret = NULL WHERE username = ?`, ctx.actor.name);
    },
  },
  'twofactor.users': {
    role: 'admin', read: true,
    schema: v.obj({}),
    handler(_, { store, actor }) {
      const root = actor.role === 'root';
      return {
        accounts: store.all(`SELECT username, domain, owner, totp_secret IS NOT NULL AS enabled FROM accounts ${root ? '' : 'WHERE owner = ?'} ORDER BY username`, ...(root ? [] : [actor.name])).map((r) => ({ ...r, enabled: !!r.enabled })),
        admins: root ? store.all('SELECT username, role, totp_secret IS NOT NULL AS enabled FROM admins ORDER BY username').map((r) => ({ ...r, enabled: !!r.enabled })) : [],
      };
    },
  },
  'twofactor.reset': {
    role: 'admin',
    schema: v.obj({ kind: v.oneOf(['account', 'admin']), username: loginName }),
    target: (a) => `${a.kind}:${a.username}`,
    handler({ kind, username }, { store, actor, httpError }) {
      if (kind === 'admin') {
        if (actor.role !== 'root') throw httpError(403, 'Root access required');
        if (username === actor.name) throw httpError(400, 'Turn off your own two-factor authentication with your password and a code');
      }
      const row = store.get(`SELECT * FROM ${TABLE[kind]} WHERE username = ?`, username);
      if (!row) throw httpError(404, 'No such login');
      if (kind === 'account' && actor.role !== 'root' && row.owner !== actor.name) throw httpError(403, 'That account belongs to another reseller');
      store.run(`UPDATE ${TABLE[kind]} SET totp_secret = NULL WHERE username = ?`, username);
    },
  },

  // ---------------------------------------------------------------- API tokens
  'apitokens.list': {
    role: 'any', read: true,
    schema: v.obj({ all: v.optional(v.bool(), false) }),
    handler({ all }, ctx) {
      checkFeature(ctx, 'api_tokens');
      if (all && ctx.actor.role !== 'root') throw ctx.httpError(403, 'Root access required');
      const [w, p] = ownerSql(ctx);
      const rows = all ? ctx.store.all('SELECT * FROM api_tokens ORDER BY created DESC') : ctx.store.all(`SELECT * FROM api_tokens WHERE ${w} ORDER BY created DESC`, p);
      return { tokens: rows.map(publicToken), ops: scopeOps(ctx) };
    },
  },
  'apitokens.create': {
    role: 'any',
    schema: v.obj({
      name: v.str({ re: /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,49}$/ }),
      scope: v.arr(v.str({ re: /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*(\.\*)?$/, max: 80 }), { min: 1, max: 500 }),
      days: v.optional(v.int({ min: 1, max: 3650 }), null),
      ips: v.optional(v.arr(v.str({ max: 64 }), { max: 50 }), []),
      password: v.str({ min: 1, max: 256, trim: false }),
    }),
    target: (a) => a.name,
    handler({ name, scope, days, ips, password }, ctx) {
      checkFeature(ctx, 'api_tokens');
      confirmPassword(ctx, password);
      const names = scopeOps(ctx).map((o) => o.name);
      const bad = scope.find((s) => (s.endsWith('.*') ? !names.some((n) => n.startsWith(s.slice(0, -1))) : !names.includes(s)));
      if (bad) throw Object.assign(ctx.httpError(400, `A token of yours cannot use ${bad}`), { field: 'scope' });
      const nets = ips.flatMap((i) => { const c = cidr.parse(i); if (!c) throw Object.assign(ctx.httpError(400, `${i} is not an IP address or range`), { field: 'ips' }); return c; });
      const [w, p] = ownerSql(ctx);
      if (ctx.store.get(`SELECT COUNT(*) n FROM api_tokens WHERE ${w}`, p).n >= 50) throw ctx.httpError(409, 'You can have at most 50 tokens. Revoke one first.');
      if (ctx.store.get(`SELECT 1 FROM api_tokens WHERE ${w} AND name = ?`, p, name)) throw Object.assign(ctx.httpError(409, 'You already have a token with that name'), { field: 'name' });
      const id = crypto.randomBytes(8).toString('hex'); const secret = crypto.randomBytes(32).toString('base64url');
      ctx.store.run('INSERT INTO api_tokens (id, account, admin, name, hash, scope, ips, created, expires) VALUES (?,?,?,?,?,?,?,?,?)',
        id, ctx.actor.kind === 'account' ? ctx.actor.name : null, ctx.actor.kind === 'admin' ? ctx.actor.name : null, name, sha(secret),
        JSON.stringify([...new Set(scope)]), JSON.stringify(nets), Date.now(), days ? Date.now() + days * DAY : null);
      return { id, token: `cpt_${id}_${secret}` };
    },
  },
  'apitokens.revoke': {
    role: 'any',
    schema: v.obj({ id: v.str({ re: /^[a-f0-9]{16}$/ }) }),
    target: (a) => a.id,
    handler({ id }, ctx) {
      const [w, p] = ownerSql(ctx);
      const r = ctx.actor.role === 'root' ? ctx.store.run('DELETE FROM api_tokens WHERE id = ?', id) : ctx.store.run(`DELETE FROM api_tokens WHERE id = ? AND ${w}`, id, p);
      if (!r.changes) throw ctx.httpError(404, 'No such token');
    },
  },
  // Called by the web service for a request with "Authorization: Bearer cpt_…"; the browser cannot call it.
  // Returns the actor to run `op` as. The role and the account's state are read fresh every time.
  'apitokens.authenticate': {
    role: 'public', audit: false,
    schema: v.obj({ panel: v.oneOf(['whm', 'cpanel']), token: v.str({ max: 200 }), op: v.str({ max: 80 }), ip: v.optional(v.str({ max: 64 }), '') }),
    handler({ panel, token, op, ip }, { store, httpError }) {
      if (auth.blockedUntil(store, ip)) throw httpError(429, 'Too many failed attempts from your IP. Try again later.');
      const m = token.match(/^cpt_([a-f0-9]{16})_([A-Za-z0-9_-]{43})$/);
      const t = m && store.get('SELECT * FROM api_tokens WHERE id = ?', m[1]);
      const good = crypto.timingSafeEqual(Buffer.from(sha(m ? m[2] : ''), 'hex'), Buffer.from(t ? t.hash : sha('-'), 'hex')) && !!t;
      const kind = t && t.account ? 'account' : 'admin';
      if (!good || (kind === 'account') !== (panel === 'cpanel')) { auth.recordFailure(store, ip); throw httpError(401, 'The API token is invalid.'); }
      if (t.expires && t.expires < Date.now()) throw httpError(401, 'The API token has expired.');
      const ips = JSON.parse(t.ips);
      if (ips.length && !ips.some((c) => cidr.contains(c, ip))) throw httpError(403, 'This API token cannot be used from your address.');
      let actor;
      if (kind === 'account') {
        const a = store.get('SELECT * FROM accounts WHERE username = ?', t.account);
        if (a.suspended) throw httpError(403, 'Account suspended');
        if (require('./packages').disabledFeatures(store, a.package).has('api_tokens')) throw httpError(403, 'API tokens are not enabled for this account');
        actor = { kind, name: a.username, role: 'account', domain: a.domain };
      } else { const a = store.get('SELECT username, role FROM admins WHERE username = ?', t.admin); actor = { kind, name: a.username, role: a.role }; }
      const def = allOps()[op];
      if (!def || never(op) || !usableBy(def, actor) || !inScope(JSON.parse(t.scope), op)) throw httpError(403, `This API token may not call ${op}`);
      store.run('UPDATE api_tokens SET last_used = ?, last_ip = ? WHERE id = ?', Date.now(), ip, t.id);
      return { id: t.id, actor: { ...actor, panel: `api:${t.name}`, tokenId: t.id } }; // the audit log shows which token was used
    },
  },

  // ---------------------------------------------------------------- Configure Security Policies
  'secpolicy.get': {
    role: 'root', read: true,
    schema: v.obj({}),
    handler(_, { store }) { return { ...auth.DEFAULT_POLICY, ...store.setting('security_policy', {}) }; },
  },
  'secpolicy.set': {
    role: 'root',
    schema: v.obj({ passwordDays: v.int({ min: 0, max: 3650 }), passwordAdmins: v.bool(), passwordAccounts: v.bool(), twoFactorAdmins: v.bool(), twoFactorAccounts: v.bool(), questionsAdmins: v.optional(v.bool(), false), questionsAccounts: v.optional(v.bool(), false) }),
    handler(args, { store }) {
      // Start counting now for logins whose current password was never seen.
      const before = store.setting('security_policy', {});
      if (!before.passwordDays && args.passwordDays) store.run('DELETE FROM password_seen');
      store.setSetting('security_policy', args);
      return args;
    },
  },
};

module.exports = { ops, schema, never };
