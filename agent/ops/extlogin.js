'use strict';
// Manage External Authentications: log in with an OpenID Connect provider (Google, Microsoft, Keycloak, ...), and
// security questions for logins from addresses that were not seen before.
//
// A provider login never creates an account and is never matched by email address: a person first logs in with the
// password and links the provider there. Two-factor codes and security questions are asked after it as usual.
const crypto = require('crypto');
const v = require('../../shared/validate');
const auth = require('./auth');

const schema = `CREATE TABLE IF NOT EXISTS ext_logins (id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, subject TEXT NOT NULL, label TEXT NOT NULL DEFAULT '',
  admin TEXT REFERENCES admins(username) ON DELETE CASCADE ON UPDATE CASCADE, account TEXT REFERENCES accounts(username) ON DELETE CASCADE ON UPDATE CASCADE, created INTEGER NOT NULL, last_used INTEGER);
CREATE UNIQUE INDEX IF NOT EXISTS ext_logins_admin ON ext_logins(provider, subject) WHERE admin IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ext_logins_account ON ext_logins(provider, subject) WHERE account IS NOT NULL;
CREATE TABLE IF NOT EXISTS security_answers (id INTEGER PRIMARY KEY AUTOINCREMENT, admin TEXT UNIQUE REFERENCES admins(username) ON DELETE CASCADE ON UPDATE CASCADE,
  account TEXT UNIQUE REFERENCES accounts(username) ON DELETE CASCADE ON UPDATE CASCADE, answers TEXT NOT NULL, ips TEXT NOT NULL DEFAULT '[]');`;
const bad = (status, msg, field) => Object.assign(new Error(msg), { status, field });
const idS = v.str({ re: /^[a-z0-9-]{1,30}$/, lower: true }); const col = (kind) => (kind === 'admin' ? 'admin' : 'account');
const table = (kind) => (kind === 'admin' ? 'admins' : 'accounts');
const providers = (store) => store.setting('openid_providers', []);
const rowOf = (store, kind, name) => store.get(`SELECT * FROM ${table(kind)} WHERE username = ?`, name);
const kindOf = (panel) => (panel === 'whm' ? 'admin' : 'account');

// ---------------------------------------------------------------- OpenID Connect
const flows = new Map(); // state -> { panel, provider, nonce, verifier, redirect, link: actor | null, bind, expires, ready }
const b64 = (n) => crypto.randomBytes(n).toString('base64url'); const sha = (s) => crypto.createHash('sha256').update(s).digest('base64url');
const cache = new Map();
async function getJson(url, init = {}) {
  if (!/^https:\/\//.test(url) && !(process.env.CP_OPENID_HTTP === '1')) throw bad(502, 'The provider must use https');
  let r; try { r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000), ...init }); } catch (e) { throw bad(502, `The login provider does not answer: ${(e.cause && e.cause.message) || e.message}`); }
  const t = await r.text(); if (t.length > 512 * 1024) throw bad(502, 'The login provider sent too much data');
  let j; try { j = JSON.parse(t); } catch { throw bad(502, 'The login provider sent an unusable answer'); }
  if (!r.ok) throw bad(502, `The login provider refused: ${String(j.error_description || j.error || r.status).slice(0, 200)}`); return j;
}
async function discover(p, fresh) {
  const c = cache.get(p.issuer); if (c && !fresh && Date.now() - c.t < 3600000) return c;
  const conf = await getJson(`${p.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`);
  if (conf.issuer !== p.issuer && conf.issuer !== `${p.issuer}/`) throw bad(502, 'The provider names a different issuer');
  for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) if (typeof conf[k] !== 'string') throw bad(502, 'The provider configuration is not complete');
  const x = { t: Date.now(), conf, keys: (await getJson(conf.jwks_uri)).keys || [] }; cache.set(p.issuer, x); return x;
}
const ALG = { RS256: ['RSA', 'sha256'], RS384: ['RSA', 'sha384'], RS512: ['RSA', 'sha512'], ES256: ['EC', 'sha256'], ES384: ['EC', 'sha384'] };
async function checkIdToken(p, token, nonce) {
  const parts = String(token).split('.'); if (parts.length !== 3) throw bad(502, 'The provider sent no login proof');
  const dec = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8')); let head; let c; try { head = dec(parts[0]); c = dec(parts[1]); } catch { throw bad(502, 'The login proof is not readable'); }
  const alg = Object.hasOwn(ALG, head.alg) ? ALG[head.alg] : null; if (!alg) throw bad(502, 'The login proof uses an unsupported signature');
  const find = (d) => d.keys.filter((k) => k.kty === alg[0] && (!head.kid || k.kid === head.kid) && (!k.use || k.use === 'sig'));
  let d = await discover(p); let keys = find(d); if (!keys.length) { d = await discover(p, true); keys = find(d); }
  const good = keys.some((jwk) => { try { return crypto.verify(alg[1], Buffer.from(`${parts[0]}.${parts[1]}`), { key: crypto.createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(parts[2], 'base64url')); } catch { return false; } });
  const now = Date.now() / 1000; const aud = [].concat(c.aud || []);
  if (!good || c.iss !== d.conf.issuer || !aud.includes(p.clientId) || (aud.length > 1 && c.azp !== p.clientId) || !(c.exp > now - 60) || (c.nbf && c.nbf > now + 60) || c.nonce !== nonce || typeof c.sub !== 'string' || !c.sub || c.sub.length > 255) throw bad(401, 'The login proof of the provider is not valid');
  return { sub: c.sub, label: String(c.email || c.preferred_username || c.name || c.sub).slice(0, 200) };
}
function flowOf(state, bind) {
  for (const [k, f] of flows) if (f.expires < Date.now()) flows.delete(k);
  const f = flows.get(state); const h = sha(bind || '');
  if (!f || f.bind.length !== h.length || !crypto.timingSafeEqual(Buffer.from(f.bind), Buffer.from(h))) throw bad(401, 'This login has expired. Please start again.');
  return f;
}

// ---------------------------------------------------------------- security questions
const QUESTIONS = ['What was the name of your first teacher?', 'In which town did your parents meet?', 'What was the name of your first pet?', 'What was the first concert you went to?', 'What was the model of your first phone?', 'What is the last name of your childhood best friend?', 'What was the street of your first home?', 'What was your favourite book as a child?'];
const plain = (s) => s.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
const policyOn = (store, kind) => !!{ ...auth.DEFAULT_POLICY, ...store.setting('security_policy', {}) }[kind === 'admin' ? 'questionsAdmins' : 'questionsAccounts'];
const answersOf = (store, kind, name) => { const r = store.get(`SELECT * FROM security_answers WHERE ${col(kind)} = ?`, name); return r ? { ...r, answers: JSON.parse(r.answers), ips: JSON.parse(r.ips) } : null; };
// null: nothing to ask. Otherwise the one question for this address; the same one until it is answered.
function question(store, kind, name, ip) {
  if (!policyOn(store, kind)) return null; const a = answersOf(store, kind, name); if (!a || a.ips.includes(ip)) return null;
  const x = a.answers[crypto.createHash('sha256').update(`${name}|${ip}`).digest()[0] % a.answers.length]; return { text: x.q, ok: (s) => auth.verifyPassword(plain(String(s || '')), x.h) };
}
function remember(store, kind, name, ip) { const a = ip && answersOf(store, kind, name); if (a && !a.ips.includes(ip)) store.run('UPDATE security_answers SET ips = ? WHERE id = ?', JSON.stringify([...a.ips, ip].slice(-50)), a.id); }

const own = (ctx) => { if (ctx.actor.via) throw bad(403, 'Only the account holder can do this'); return [ctx.actor.kind === 'admin' ? 'admin' : 'account', ctx.actor.name]; };
function withPassword(ctx, password) {
  const [kind, name] = own(ctx); const { store, actor } = ctx; if (auth.blockedUntil(store, actor.ip)) throw bad(429, 'Too many failed attempts from your IP. Try again later.');
  const row = rowOf(store, kind, name); if (!row || !auth.verifyPassword(password, row.password_hash)) { auth.recordFailure(store, actor.ip); throw bad(400, 'The password is wrong.', 'password'); } return [kind, name];
}
const pwS = v.str({ min: 1, max: 256, trim: false }); const ipS = v.optional(v.str({ max: 64 })); const stateS = v.str({ re: /^[\w-]{20,100}$/ });
const redirectS = v.str({ max: 300, re: /^https?:\/\/[A-Za-z0-9.:[\]-]+\/openid\/callback$/ });
function begin(store, { panel, provider, redirect, bind }, link) {
  const p = providers(store).find((x) => x.id === provider && x.enabled); if (!p) throw bad(404, 'No such login provider');
  if (flows.size > 5000) throw bad(503, 'Too many logins at the moment'); const state = b64(24); const f = { panel, provider, redirect, link, bind: sha(bind), nonce: b64(24), verifier: b64(48), expires: Date.now() + 600000 };
  return discover(p).then((d) => {
    flows.set(state, f); const u = new URL(d.conf.authorization_endpoint);
    for (const [k, x] of Object.entries({ response_type: 'code', client_id: p.clientId, redirect_uri: redirect, scope: 'openid email profile', state, nonce: f.nonce, code_challenge: sha(f.verifier), code_challenge_method: 'S256' })) u.searchParams.set(k, x);
    return { url: u.toString(), state };
  });
}
function complete(store, f, ip, { otp, answer }) {
  const kind = kindOf(f.panel); if (auth.blockedUntil(store, ip)) throw bad(429, 'Too many failed logins from your IP. Try again later.');
  const l = store.get(`SELECT * FROM ext_logins WHERE provider = ? AND subject = ? AND ${col(kind)} IS NOT NULL`, f.provider, f.ready.sub);
  if (!l) throw bad(403, 'This login is not linked to an account here. Log in with your password first and link it under Two-Factor Authentication.');
  const row = rowOf(store, kind, l[col(kind)]); const r = auth.finish(store, f.panel, row, ip, { otp, answer }, `openid:${f.provider}`);
  if (r.actor) store.run('UPDATE ext_logins SET last_used = ? WHERE id = ?', Date.now(), l.id); return r;
}

const ops = {
  'extlogin.providers': { role: 'public', read: true, schema: v.obj({}), handler: (_, { store }) => providers(store).filter((p) => p.enabled).map((p) => ({ id: p.id, name: p.name })) },
  'extlogin.config': { role: 'root', read: true, schema: v.obj({}), handler: (_, { store }) => ({ providers: providers(store).map(({ secret, ...p }) => ({ ...p, hasSecret: !!secret })), links: store.all('SELECT id, provider, label, admin, account, created, last_used FROM ext_logins ORDER BY id DESC') }) },
  'extlogin.save': {
    role: 'root', target: (a) => a.id,
    schema: v.obj({ id: idS, name: v.str({ min: 1, max: 40, re: /^[^<>"]+$/ }), issuer: v.str({ min: 8, max: 300, re: /^https?:\/\/[^\s?#]+$/ }), clientId: v.str({ min: 1, max: 300 }), secret: v.optional(v.str({ max: 500 }), ''), enabled: v.bool() }),
    async handler(a, { store }) {
      const list = providers(store); const old = list.find((p) => p.id === a.id); const secret = a.secret || (old && old.issuer === a.issuer ? old.secret : ''); if (!secret) throw bad(400, 'Enter the client secret', 'secret');
      if (a.enabled) { try { await discover(a, true); } catch (e) { throw bad(400, e.message, 'issuer'); } }
      if (old && old.issuer !== a.issuer) store.run('DELETE FROM ext_logins WHERE provider = ?', a.id); // the same number means another person there
      store.setSetting('openid_providers', [...list.filter((p) => p.id !== a.id), { ...a, secret }].slice(0, 20));
    },
  },
  'extlogin.delete': { role: 'root', schema: v.obj({ id: idS }), target: (a) => a.id, handler({ id }, { store }) { store.setSetting('openid_providers', providers(store).filter((p) => p.id !== id)); store.run('DELETE FROM ext_logins WHERE provider = ?', id); } },
  'extlogin.unlinkAny': { role: 'root', schema: v.obj({ id: v.int({ min: 1 }) }), target: (a) => `#${a.id}`, handler({ id }, { store }) { store.run('DELETE FROM ext_logins WHERE id = ?', id); } },
  'extlogin.mine': {
    role: 'any', read: true, schema: v.obj({}),
    handler(_, { store, actor }) { const c = col(actor.kind); return { providers: providers(store).filter((p) => p.enabled).map((p) => ({ id: p.id, name: p.name })), viaAdmin: !!actor.via, links: store.all(`SELECT id, provider, label, created, last_used FROM ext_logins WHERE ${c} = ?`, actor.name) }; },
  },
  'extlogin.unlink': { role: 'any', schema: v.obj({ id: v.int({ min: 1 }) }), target: (a) => `#${a.id}`, handler({ id }, ctx) { const [kind, name] = own(ctx); store1(ctx, id, kind, name); } },
  // The next four are only called by the web service, with the cookie that belongs to the browser.
  'extlogin.start': { role: 'public', audit: false, schema: v.obj({ panel: v.oneOf(['whm', 'cpanel']), provider: idS, redirect: redirectS, bind: stateS }), handler: (a, { store }) => begin(store, a, null) },
  'extlogin.startLink': {
    role: 'any', schema: v.obj({ panel: v.oneOf(['whm', 'cpanel']), provider: idS, redirect: redirectS, bind: stateS, password: pwS }), target: (a) => a.provider,
    handler(a, ctx) { const [kind, name] = withPassword(ctx, a.password); return begin(ctx.store, a, { kind, name }); },
  },
  'extlogin.callback': {
    role: 'public', audit: false, schema: v.obj({ panel: v.oneOf(['whm', 'cpanel']), state: stateS, code: v.str({ min: 1, max: 4000 }), bind: v.str({ max: 100 }), ip: ipS }),
    async handler({ panel, state, code, bind, ip }, { store }) {
      const f = flowOf(state, bind); if (f.panel !== panel || f.ready || f.used) throw bad(401, 'This login has expired. Please start again.'); f.used = true;
      const p = providers(store).find((x) => x.id === f.provider && x.enabled); if (!p) throw bad(404, 'No such login provider');
      const d = await discover(p);
      const t = await getJson(d.conf.token_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: f.redirect, client_id: p.clientId, client_secret: p.secret, code_verifier: f.verifier }) });
      f.ready = await checkIdToken(p, t.id_token, f.nonce);
      if (f.link) {
        flows.delete(state); const { kind, name } = f.link; if (!rowOf(store, kind, name)) throw bad(401, 'Account removed');
        const taken = store.get(`SELECT * FROM ext_logins WHERE provider = ? AND subject = ? AND ${col(kind)} IS NOT NULL`, f.provider, f.ready.sub);
        if (taken && taken[col(kind)] !== name) throw bad(409, 'That login is already linked to another account here');
        if (!taken) store.run(`INSERT INTO ext_logins (provider, subject, label, ${col(kind)}, created) VALUES (?,?,?,?,?)`, f.provider, f.ready.sub, f.ready.label, name, Date.now());
        store.run("INSERT INTO audit (time, actor, panel, ip, op, target, ok) VALUES (?,?,?,?,'extlogin.linked',?,1)", Date.now(), `${kind}:${name}`, panel, ip || null, f.provider); return { linked: true };
      }
      const r = complete(store, f, ip, {}); if (r.actor) flows.delete(state); return r;
    },
  },
  'extlogin.finish': {
    role: 'public', audit: false, schema: v.obj({ panel: v.oneOf(['whm', 'cpanel']), state: stateS, bind: v.str({ max: 100 }), ip: ipS, otp: v.optional(v.str({ re: /^\d{6}$/ })), answer: v.optional(v.str({ max: 200 })) }),
    handler({ panel, state, bind, ip, otp, answer }, { store }) { const f = flowOf(state, bind); if (f.panel !== panel || !f.ready || f.link) throw bad(401, 'This login has expired. Please start again.'); const r = complete(store, f, ip, { otp, answer }); if (r.actor) flows.delete(state); return r; },
  },

  'secquestions.get': { role: 'any', read: true, schema: v.obj({}), handler(_, { store, actor }) { const a = answersOf(store, actor.kind, actor.name); return { on: policyOn(store, actor.kind), viaAdmin: !!actor.via, suggestions: QUESTIONS, set: a ? a.answers.map((x) => x.q) : [], addresses: a && !actor.via ? a.ips : [] }; } },
  'secquestions.set': {
    role: 'any', schema: v.obj({ password: pwS, answers: v.arr(v.obj({ question: v.str({ min: 5, max: 200 }), answer: v.str({ min: 3, max: 200 }) }), { min: 3, max: 5 }) }),
    handler({ password, answers }, ctx) {
      const [kind, name] = withPassword(ctx, password); const { store, actor } = ctx;
      if (new Set(answers.map((x) => plain(x.question))).size < answers.length) throw bad(400, 'Choose different questions'); if (new Set(answers.map((x) => plain(x.answer))).size < answers.length) throw bad(400, 'Give a different answer to each question');
      const data = JSON.stringify(answers.map((x) => ({ q: x.question, h: auth.hashPassword(plain(x.answer)) })));
      store.run(`INSERT INTO security_answers (${col(kind)}, answers, ips) VALUES (?,?,?) ON CONFLICT(${col(kind)}) DO UPDATE SET answers = excluded.answers, ips = excluded.ips`, name, data, JSON.stringify(actor.ip ? [actor.ip] : []));
    },
  },
  'secquestions.forget': { role: 'any', schema: v.obj({}), handler(_, ctx) { const [kind, name] = own(ctx); ctx.store.run(`UPDATE security_answers SET ips = '[]' WHERE ${col(kind)} = ?`, name); } },
  'secquestions.reset': { role: 'root', schema: v.obj({ kind: v.oneOf(['admin', 'account']), name: v.str({ max: 64, min: 1 }) }), target: (a) => a.name, handler({ kind, name }, { store }) { store.run(`DELETE FROM security_answers WHERE ${col(kind)} = ?`, name); } },
};
function store1({ store }, id, kind, name) { if (!store.run(`DELETE FROM ext_logins WHERE id = ? AND ${col(kind)} = ?`, id, name).changes) throw bad(404, 'No such link'); }
const missing = (store, kind, name) => policyOn(store, kind) && !answersOf(store, kind, name);
module.exports = { ops, schema, question, remember, missing };
