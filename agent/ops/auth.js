'use strict';
const crypto = require('crypto');
const v = require('../../shared/validate');
const totp = require('../../shared/totp');

// ---------- passwords ----------
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
function verifyPassword(pw, stored) {
  if (!stored || typeof pw !== 'string') return false;
  const [kind, saltHex, hashHex] = stored.split('$');
  if (kind !== 'scrypt') return false;
  const hash = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 64, { N: 16384, r: 8, p: 1 });
  const expected = Buffer.from(hashHex, 'hex');
  return expected.length === hash.length && crypto.timingSafeEqual(hash, expected);
}
const DUMMY = hashPassword(crypto.randomBytes(12).toString('hex'));

// Password strength rule (Admin panel "Password Strength Configuration"): length + character classes.
function checkStrength(store, pw) {
  const minScore = store.setting('password_strength', 50);
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(pw)).length;
  const score = Math.min(100, pw.length * 4 + classes * 10 + (pw.length >= 12 ? 10 : 0));
  if (pw.length < 8 || score < minScore) {
    const e = new Error(`Password is too weak (strength ${score}, required ${minScore}). Use 12+ characters with upper and lower case, digits and symbols.`);
    e.status = 400; e.field = 'password'; throw e;
  }
  return score;
}

// ---------- brute force protection (per IP) ----------
const WINDOW = 15 * 60 * 1000;
function blockedUntil(store, ip) {
  if (!ip) return 0;
  const r = store.get('SELECT blocked_until FROM login_failures WHERE ip = ?', ip);
  return r && r.blocked_until > Date.now() ? r.blocked_until : 0;
}
function recordFailure(store, ip) {
  if (!ip) return;
  const now = Date.now();
  const r = store.get('SELECT * FROM login_failures WHERE ip = ?', ip);
  const max = store.setting('bruteforce_max_failures', 5);
  if (!r || now - r.first > WINDOW) {
    store.run('INSERT INTO login_failures (ip, count, first, blocked_until) VALUES (?,1,?,0) ON CONFLICT(ip) DO UPDATE SET count=1, first=excluded.first, blocked_until=0', ip, now);
    return;
  }
  const count = r.count + 1;
  // Exponential back-off once over the limit: 15 min, 30, 60… capped at 24 h.
  const blocked = count >= max ? now + Math.min(WINDOW * 2 ** (count - max), 24 * 3600 * 1000) : 0;
  store.run('UPDATE login_failures SET count = ?, blocked_until = ? WHERE ip = ?', count, blocked, ip);
}
function clearFailures(store, ip) { if (ip) store.run('DELETE FROM login_failures WHERE ip = ?', ip); }

// ---------- two-factor codes ----------
// A code works once, and ten wrong codes for one login lock codes for that login for 15 minutes, so spreading
// guesses over many addresses does not help. Kept in memory: a restart only forgets very recent codes.
const usedCodes = new Map(); const codeFails = new Map();
function checkCode(who, secret, code, ctx) {
  const now = Date.now();
  const f = codeFails.get(who);
  if (f && now - f.first > WINDOW) codeFails.delete(who);
  else if (f && f.count >= 10) throw ctx.httpError(429, 'Too many wrong security codes for this login. Try again in 15 minutes.');
  for (const [k, t] of usedCodes) if (now - t > 120000) usedCodes.delete(k);
  if (usedCodes.has(`${who}:${code}`)) return false;
  if (totp.verify(secret, code)) { usedCodes.set(`${who}:${code}`, now); codeFails.delete(who); return true; }
  const c = codeFails.get(who) || { count: 0, first: now }; c.count++; codeFails.set(who, c);
  return false;
}

// ---------- security policies (Configure Security Policies) ----------
// What this login must do before it may use the panel: 'password' (too old) or 'two_factor' (required, not set up).
// The age is counted from when this password hash was first seen, so every way of changing a password resets it.
const DEFAULT_POLICY = { passwordDays: 0, passwordAdmins: true, passwordAccounts: true, twoFactorAdmins: false, twoFactorAccounts: false, questionsAdmins: false, questionsAccounts: false };
function mustDo(store, kind, row) {
  const p = { ...DEFAULT_POLICY, ...store.setting('security_policy', {}) };
  const must = [];
  if (p.passwordDays && (kind === 'admin' ? p.passwordAdmins : p.passwordAccounts)) {
    const mark = crypto.createHash('sha256').update(row.password_hash).digest('hex');
    const seen = store.get('SELECT mark, since FROM password_seen WHERE kind = ? AND name = ?', kind, row.username);
    if (!seen || seen.mark !== mark) {
      store.run('INSERT INTO password_seen (kind, name, mark, since) VALUES (?,?,?,?) ON CONFLICT(kind, name) DO UPDATE SET mark = excluded.mark, since = excluded.since', kind, row.username, mark, Date.now());
    } else if (Date.now() - seen.since > p.passwordDays * 86400000) must.push('password');
  }
  if (kind === 'account' && !must.includes('password') && require('./accountsplus').mustChange(store, row)) must.push('password'); // Force Password Change
  if ((kind === 'admin' ? p.twoFactorAdmins : p.twoFactorAccounts) && !row.totp_secret) must.push('two_factor');
  if (require('./extlogin').missing(store, kind, row.username)) must.push('questions');
  return must.length ? must : undefined;
}

// Changes with the password; the web service keeps it with each session (see auth.check).
const markOf = (row) => crypto.createHash('sha256').update(`session:${row.password_hash}`).digest('hex');
function adminActor(a) { return { kind: 'admin', name: a.username, role: a.role }; }
function accountActor(a) { return { kind: 'account', name: a.username, role: 'account', domain: a.domain }; }

// The part of a login after the password (or the external provider): security question, code, suspension, bookkeeping.
function finish(store, panel, row, ip, { otp, answer }, how) {
  const ext = require('./extlogin'); const kind = panel === 'whm' ? 'admin' : 'account'; const actor = kind === 'admin' ? adminActor(row) : accountActor(row);
  const fail = (status, msg) => Object.assign(new Error(msg), { status });
  const ask = ext.question(store, kind, row.username, ip);
  // Asked together, because a code works only once.
  if ((row.totp_secret && !otp) || (ask && !answer)) return { needOtp: !!row.totp_secret, needAnswer: ask ? ask.text : null };
  if (ask && !ask.ok(answer)) { recordFailure(store, ip); throw fail(401, 'The answer is wrong.'); }
  if (row.totp_secret && !checkCode(`${panel}:${row.username}`, row.totp_secret, otp, { httpError: fail })) { recordFailure(store, ip); throw fail(401, 'The security code is invalid.'); }
  if (kind === 'account' && row.suspended) throw fail(403, `This account is suspended${row.suspend_reason ? `: ${row.suspend_reason}` : ''}.`);
  clearFailures(store, ip); ext.remember(store, kind, row.username, ip);
  store.run(`UPDATE ${kind === 'admin' ? 'admins' : 'accounts'} SET last_login = ?, last_ip = ? WHERE username = ?`, Date.now(), ip || null, row.username);
  store.run('INSERT INTO audit (time, actor, panel, ip, op, target, detail, ok) VALUES (?,?,?,?,?,?,?,1)', Date.now(), `${kind}:${row.username}`, panel, ip || null, 'auth.login', row.username, how === 'auth.login' ? null : how);
  const must = mustDo(store, kind, row);
  return { actor: must ? { ...actor, must } : actor, mark: markOf(row), lastLogin: row.last_login, lastIp: row.last_ip };
}

const ops = {
  // Install-time only (called by `cpd set-root-password` as root).
  'auth.bootstrapRoot': {
    role: 'root',
    schema: v.obj({ password: v.password({ min: 8 }) }),
    handler({ password }, { store }) {
      const exists = store.get('SELECT username FROM admins WHERE username = ?', 'root');
      if (exists) store.run('UPDATE admins SET password_hash = ? WHERE username = ?', hashPassword(password), 'root');
      else store.run("INSERT INTO admins (username, password_hash, role, created) VALUES ('root', ?, 'root', ?)", hashPassword(password), Date.now());
    },
  },

  'auth.login': {
    role: 'public',
    audit: false, // logged explicitly below
    schema: v.obj({
      panel: v.oneOf(['whm', 'cpanel']),
      username: v.str({ min: 1, max: 64, lower: true }),
      password: v.str({ min: 1, max: 256, trim: false }),
      otp: v.optional(v.str({ re: /^\d{6}$/ })),
      answer: v.optional(v.str({ max: 200 })),
      ip: v.optional(v.str({ max: 64 })),
    }),
    handler({ panel, username, password, otp, answer, ip }, { store, httpError }) {
      const until = blockedUntil(store, ip);
      if (until) throw httpError(429, `Too many failed logins from your IP. Try again after ${new Date(until).toUTCString()}.`);
      let row;
      if (panel === 'whm') {
        row = store.get('SELECT * FROM admins WHERE username = ?', username);
      } else {
        row = store.get('SELECT * FROM accounts WHERE username = ?', username);
      }
      const ok = verifyPassword(password, row ? row.password_hash : DUMMY) && !!row;
      if (!ok) {
        recordFailure(store, ip);
        store.run('INSERT INTO audit (time, actor, panel, ip, op, target, ok) VALUES (?,?,?,?,?,?,0)', Date.now(), `${panel}:${username}`, panel, ip || null, 'auth.login', username);
        throw httpError(401, 'The login is invalid.');
      }
      return finish(store, panel, row, ip, { otp, answer }, 'auth.login');
    },
  },

  // Admin panel "Log in to Hosting Panel": a 60-second single-use token.
  'auth.sso.create': {
    role: 'admin',
    schema: v.obj({ account: v.str({ re: v.RE.username }) }),
    target: (a) => a.account,
    handler({ account }, { store, actor, httpError }) {
      const acct = store.get('SELECT username, owner FROM accounts WHERE username = ?', account);
      if (!acct) throw httpError(404, 'No such account');
      if (actor.role !== 'root' && acct.owner !== actor.name) throw httpError(403, 'Not your account');
      const token = crypto.randomBytes(32).toString('hex');
      store.run('DELETE FROM sso_tokens WHERE expires < ?', Date.now());
      store.run('INSERT INTO sso_tokens (token, account, issued_by, expires) VALUES (?,?,?,?)', token, account, actor.name, Date.now() + 60 * 1000);
      return { token };
    },
  },
  'auth.sso.redeem': {
    role: 'public',
    audit: false,
    schema: v.obj({ token: v.str({ re: /^[a-f0-9]{64}$/ }), ip: v.optional(v.str({ max: 64 })) }),
    handler({ token, ip }, { store, httpError }) {
      const t = store.get('SELECT * FROM sso_tokens WHERE token = ?', token);
      store.run('DELETE FROM sso_tokens WHERE token = ?', token);
      if (!t || t.expires < Date.now()) throw httpError(401, 'This login link has expired.');
      const a = store.get('SELECT * FROM accounts WHERE username = ?', t.account);
      if (!a) throw httpError(404, 'No such account');
      store.run('INSERT INTO audit (time, actor, panel, ip, op, target, ok) VALUES (?,?,?,?,?,?,1)', Date.now(), `admin:${t.issued_by}`, 'cpanel', ip || null, 'auth.sso.redeem', a.username);
      return { actor: { ...accountActor(a), via: t.issued_by } };
    },
  },

  // Re-check a session's actor still exists and is allowed (called on every web request, cached briefly).
  'auth.check': {
    role: 'any', read: true,
    schema: v.obj({ mark: v.optional(v.str({ re: /^[a-f0-9]{64}$/ })) }),
    handler({ mark }, { store, actor, httpError }) {
      const same = (row) => { if (mark && mark !== markOf(row)) throw httpError(401, 'The password was changed. Please log in again.'); return markOf(row); };
      if (actor.kind === 'admin') {
        const a = store.get('SELECT username, role, password_hash, totp_secret FROM admins WHERE username = ?', actor.name);
        if (!a) throw httpError(401, 'Account removed');
        return { ...adminActor(a), mark: same(a), must: mustDo(store, 'admin', a) || null };
      }
      const a = store.get('SELECT username, domain, owner, suspended, password_hash, totp_secret FROM accounts WHERE username = ?', actor.name);
      if (!a) throw httpError(401, 'Account removed');
      if (a.suspended && !actor.via) throw httpError(403, 'Account suspended');
      if (actor.via) { // opened from the admin panel: ends when that admin may no longer open it
        const by = store.get('SELECT username, role FROM admins WHERE username = ?', actor.via);
        if (!by || (by.role !== 'root' && a.owner !== by.username)) throw httpError(401, 'This login is no longer allowed');
        require('./resellers').guard({ role: 'admin' }, { ...adminActor(by) }, {}, { store, op: 'auth.sso.create', httpError });
      }
      return { ...accountActor(a), via: actor.via, mark: actor.via ? null : same(a), must: (!actor.via && mustDo(store, 'account', a)) || null };
    },
  },

  'auth.changePassword': {
    role: 'any',
    schema: v.obj({ current: v.str({ min: 1, max: 256, trim: false }), password: v.password() }),
    async handler({ current, password }, ctx) {
      const { store, actor, httpError } = ctx;
      const table = actor.kind === 'admin' ? 'admins' : 'accounts';
      const row = store.get(`SELECT password_hash FROM ${table} WHERE username = ?`, actor.name);
      // Wrong guesses count as failed logins: a stolen session must not allow guessing the password.
      if (blockedUntil(store, actor.ip)) throw httpError(429, 'Too many failed attempts from your IP. Try again later.');
      if (!row || !verifyPassword(current, row.password_hash)) { recordFailure(store, actor.ip); throw httpError(400, 'The current password is wrong.'); }
      if (verifyPassword(password, row.password_hash)) throw httpError(400, 'Choose a password different from the current one.');
      checkStrength(store, password);
      store.run(`UPDATE ${table} SET password_hash = ? WHERE username = ?`, hashPassword(password), actor.name);
      if (actor.kind === 'account') await require('./accounts').setSystemPassword(actor.name, password, ctx);
    },
  },

  'auth.failures': {
    role: 'root', read: true,
    schema: v.obj({}),
    handler(_, { store }) {
      return { failures: store.all('SELECT * FROM login_failures ORDER BY first DESC LIMIT 500'), maxFailures: store.setting('bruteforce_max_failures', 5) };
    },
  },
  'auth.unblock': {
    role: 'root',
    schema: v.obj({ ip: v.str({ max: 64, min: 1 }) }),
    target: (a) => a.ip,
    handler({ ip }, { store }) { clearFailures(store, ip); },
  },
};

const schema = `CREATE TABLE IF NOT EXISTS password_seen (kind TEXT NOT NULL, name TEXT NOT NULL, mark TEXT NOT NULL, since INTEGER NOT NULL, PRIMARY KEY (kind, name));`;

// Earlier versions wrote the old password of auth.changePassword ("current") into the audit log: remove it.
function start({ store }) {
  // Older versions logged the start of saved private keys.
  store.run("UPDATE audit SET detail = NULL WHERE detail LIKE '%PRIVATE KEY%'");
  store.run("UPDATE audit SET detail = NULL WHERE op = 'auth.changePassword' AND detail LIKE '%\"current\"%' AND detail NOT LIKE '%\"current\":\"…\"%'");
}

module.exports = { ops, schema, start, hashPassword, verifyPassword, checkStrength, checkCode, blockedUntil, recordFailure, DEFAULT_POLICY, finish };
