'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('./config');

const SESSION_TTL = 8 * 60 * 60 * 1000; // 8 hours
const sessions = new Map(); // id -> { csrf, expires, username }
const failures = new Map(); // ip -> { count, until }

// Sections a non-admin user can be given. The web terminal and user management are admin-only.
const SECTIONS = ['files', 'databases', 'apps', 'websites', 'cron', 'processes', 'backups', 'logs'];
const ADMIN_ONLY = ['terminal', 'users'];
const USERNAME_RE = /^[a-z][a-z0-9_.-]{1,31}$/;

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
function verifyPassword(pw, stored) {
  if (!stored || typeof pw !== 'string') return false;
  const [, saltHex, hashHex] = stored.split('$');
  const hash = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 64);
  const expected = Buffer.from(hashHex, 'hex');
  return expected.length === hash.length && crypto.timingSafeEqual(hash, expected);
}
// Spend the same time on unknown usernames as on wrong passwords.
const DUMMY_HASH = hashPassword(crypto.randomBytes(8).toString('hex'));

// ---------- users ----------
function migrate() {
  const c = config.get();
  if (!Array.isArray(c.users)) {
    const users = c.passwordHash ? [{ username: 'admin', passwordHash: c.passwordHash, role: 'admin', sections: [], created: Date.now() }] : [];
    config.save({ users, passwordHash: undefined });
  }
}
function users() { migrate(); return config.get().users; }
function findUser(username) { return users().find((u) => u.username === username) || null; }
function saveUsers(list) { config.save({ users: list }); }
function isSetup() { return users().length > 0; }
function publicUser(u) { return { username: u.username, role: u.role, sections: u.role === 'admin' ? [...SECTIONS, ...ADMIN_ONLY] : u.sections, created: u.created, lastLogin: u.lastLogin || null }; }

function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.length < 8) { const e = new Error('Password must be at least 8 characters'); e.status = 400; throw e; }
}
function createUser({ username, password, role = 'user', sections = [] }) {
  username = String(username || '').toLowerCase().trim();
  if (!USERNAME_RE.test(username)) { const e = new Error('Username: 2-32 chars, lowercase letters, numbers, . _ -, starting with a letter'); e.status = 400; throw e; }
  if (findUser(username)) { const e = new Error('That username is taken'); e.status = 409; throw e; }
  validatePassword(password);
  const u = { username, passwordHash: hashPassword(password), role: role === 'admin' ? 'admin' : 'user', sections: cleanSections(sections), created: Date.now() };
  saveUsers([...users(), u]);
  return u;
}
function cleanSections(s) { return Array.isArray(s) ? SECTIONS.filter((x) => s.includes(x)) : []; }
function updateUser(username, patch) {
  const list = users().slice(); // copy: never mutate the live config before validation passes
  const i = list.findIndex((u) => u.username === username);
  if (i < 0) { const e = new Error('User not found'); e.status = 404; throw e; }
  const u = { ...list[i] };
  if (patch.password !== undefined) { validatePassword(patch.password); u.passwordHash = hashPassword(patch.password); }
  if (patch.role !== undefined) u.role = patch.role === 'admin' ? 'admin' : 'user';
  if (patch.sections !== undefined) u.sections = cleanSections(patch.sections);
  if (patch.lastLogin !== undefined) u.lastLogin = patch.lastLogin;
  list[i] = u;
  if (!list.some((x) => x.role === 'admin')) { const e = new Error('There must be at least one admin'); e.status = 400; throw e; }
  saveUsers(list);
  if (patch.password !== undefined || patch.role !== undefined || patch.sections !== undefined) dropSessionsOf(username, patch.keepSession);
  return u;
}
function deleteUser(username) {
  const list = users().filter((u) => u.username !== username);
  if (!list.some((x) => x.role === 'admin')) { const e = new Error('Cannot delete the last admin'); e.status = 400; throw e; }
  saveUsers(list);
  dropSessionsOf(username);
}
function can(user, section) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (!section || section === 'dashboard' || section === 'account') return true;
  if (ADMIN_ONLY.includes(section)) return false;
  return (user.sections || []).includes(section);
}

// ---------- login rate limiting ----------
function rateLimited(ip) { const f = failures.get(ip); return f && f.until > Date.now(); }
function recordFailure(ip) {
  const f = failures.get(ip) || { count: 0, until: 0 };
  f.count += 1;
  if (f.count >= 5) f.until = Date.now() + 60 * 1000 * Math.min(2 ** (f.count - 5), 30);
  failures.set(ip, f);
}
function clearFailures(ip) { failures.delete(ip); }
function login(username, password) {
  const u = findUser(String(username || '').toLowerCase().trim());
  const ok = verifyPassword(password, u ? u.passwordHash : DUMMY_HASH);
  return ok && u ? u : null;
}

// ---------- sessions ----------
function createSession(username) {
  const id = crypto.randomBytes(32).toString('hex');
  const s = { csrf: crypto.randomBytes(24).toString('hex'), expires: Date.now() + SESSION_TTL, username };
  sessions.set(id, s);
  return { id, ...s };
}
function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
function getSession(req) {
  const id = parseCookies(req).cp_session;
  if (!id) return null;
  const s = sessions.get(id);
  if (!s) return null;
  if (s.expires < Date.now()) { sessions.delete(id); return null; }
  const user = findUser(s.username);
  if (!user) { sessions.delete(id); return null; }
  s.expires = Date.now() + SESSION_TTL; // sliding expiry
  return { id, ...s, user };
}
function dropSessionsOf(username, keepId) { for (const [id, s] of sessions) if (s.username === username && id !== keepId) sessions.delete(id); }
function destroySession(req) { const id = parseCookies(req).cp_session; if (id) sessions.delete(id); }
function sessionCookie(id, maxAgeSec) { return `cp_session=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}`; }

// ---------- audit log ----------
const AUDIT = path.join(config.DATA_DIR, 'audit.log');
function audit(user, action, detail = '') {
  const line = `${new Date().toISOString()}\t${user || '-'}\t${action}\t${String(detail).replace(/[\r\n\t]+/g, ' ').slice(0, 500)}\n`;
  fs.appendFile(AUDIT, line, { mode: 0o600 }, () => {});
}

module.exports = {
  SECTIONS, ADMIN_ONLY, SESSION_TTL, AUDIT,
  isSetup, users, findUser, publicUser, createUser, updateUser, deleteUser, can, login, verifyPassword,
  rateLimited, recordFailure, clearFailures,
  createSession, getSession, destroySession, sessionCookie, audit,
};
