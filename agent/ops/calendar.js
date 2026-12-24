'use strict';
// Calendars and contacts (CalDAV and CardDAV) for mailboxes. web/calendar.js takes the connections on port 2080,
// the login is checked here on every request, and Radicale stores the data as the user cp-calendar.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const v = require('../../shared/validate');
const jobs = require('../lib/jobs');
const { run } = require('../../shared/exec');

const SECRET = '/var/lib/cp-calendar/secret'; const F = 'calendars_contacts'; const MAX = 200 * 1024 * 1024;
const available = () => fs.existsSync(SECRET);
const ids = () => { const l = fs.readFileSync('/etc/passwd', 'utf8').split('\n').find((x) => x.startsWith('cp-calendar:')); if (!l) throw new Error('Calendars are not installed'); return l.split(':').slice(2, 4).map(Number); };
function files(op, args = {}) {
  return new Promise((ok, bad) => {
    const [uid, gid] = ids(); const c = spawn(process.execPath, [path.join(__dirname, '..', 'helper', 'calstore.js')], { uid, gid, cwd: '/', env: { PATH: '/usr/bin:/bin' }, stdio: ['pipe', 'pipe', 'pipe'], timeout: 120000 });
    const out = []; let err = ''; c.stdout.on('data', (d) => out.push(d)); c.stderr.on('data', (d) => { err += d; }); c.stdin.on('error', () => {}); c.on('error', bad);
    c.on('close', (code) => { if (code !== 0) return bad(new Error(`Calendar files: ${err.trim().slice(0, 200) || 'failed'}`)); return ok(JSON.parse(Buffer.concat(out).toString('utf8')).result); });
    c.stdin.end(JSON.stringify({ op, ...args }));
  });
}
const addresses = (store, account) => store.all('SELECT address FROM email_accounts WHERE account = ? ORDER BY address', account).map((r) => r.address);
const markOf = (b) => crypto.createHash('sha256').update(`calendar:${b.password_hash}`).digest('hex');
function usable(store, login, httpError) {
  const b = store.get('SELECT b.*, a.suspended, a.package FROM email_accounts b JOIN accounts a ON a.username = b.account WHERE b.address = ?', login);
  if (!b || b.suspend_login || b.suspended || !available() || require('./packages').disabledFeatures(store, b.package, b.account).has(F)) throw httpError(401, 'This login cannot be used');
  return b;
}
async function right(password, stored) {
  const m = String(stored).match(/^\{SHA512-CRYPT\}\$6\$([./A-Za-z0-9]{1,16})\$/); if (!m || /[\r\n\0]/.test(password)) return false;
  const r = await run('openssl', ['passwd', '-6', '-salt', m[1], '-stdin'], { input: `${password}\n` }); const a = Buffer.from(`{SHA512-CRYPT}${r.stdout.trim()}`); const b = Buffer.from(stored);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const DUMMY = `{SHA512-CRYPT}$6$abcdefghabcdefgh$${'x'.repeat(86)}`;

const ops = {
  'calendar.list': {
    role: 'account', feature: F, read: true, schema: v.obj({}),
    async handler(_, { store, actor }) {
      const all = addresses(store, actor.name); const st = available() && all.length ? await files('list', { addresses: all }) : {};
      return { available: available(), host: require('os').hostname(), port: 2080, accounts: all.map((address) => ({ address, ...(st[address] || { events: 0, contacts: 0, bytes: 0 }) })) };
    },
  },
  'calendar.login': { // for cp-web only
    role: 'public', internal: true, audit: false, schema: v.obj({ login: v.str({ max: 320 }), password: v.str({ max: 1000, trim: false }), ip: v.str({ max: 45 }) }),
    async handler({ login, password, ip }, { store, httpError, audit }) {
      const auth = require('./auth'); const l = login.toLowerCase(); if (auth.blockedUntil(store, ip)) throw httpError(429, 'Too many failed attempts from your IP. Try again later.');
      const row = store.get('SELECT password_hash FROM email_accounts WHERE address = ?', l); const ok = await right(password, row ? row.password_hash : DUMMY);
      if (!row || !ok) { auth.recordFailure(store, ip); audit(l.slice(0, 100), 'Calendar login failed', false); throw httpError(401, 'Wrong email address or password'); }
      usable(store, l, httpError); const { bytes } = await files('open', { address: l });
      return { login: l, mark: markOf(row), full: bytes > MAX };
    },
  },
  'calendar.open': {
    role: 'public', internal: true, audit: false, schema: v.obj({ login: v.str({ max: 320, re: v.RE.email }), mark: v.str({ re: /^[0-9a-f]{64}$/ }) }),
    handler({ login, mark }, { store, httpError }) { if (markOf(usable(store, login, httpError)) !== mark) throw httpError(401, 'Log in again'); return { secret: fs.readFileSync(SECRET, 'utf8').trim() }; },
  },
};
// After mailboxes were added or removed (lib/mail.js).
const sync = async (store) => { if (available()) await files('retire', { keep: store.all('SELECT address FROM email_accounts').map((r) => r.address) }); };
const exportAll = async (store, account) => { const a = addresses(store, account); return available() && a.length ? files('export', { addresses: a }) : []; };
async function importAll(store, account, list) {
  const own = new Set(addresses(store, account)); const c = (list || []).filter((x) => x && own.has(x.address) && Array.isArray(x.items)); if (available() && c.length) await files('import', { collections: c });
}
function start() { jobs.register({ id: 'calendar_cleanup', title: 'Remove calendars of deleted mailboxes', schedule: '40 3 * * *', help: 'They are kept for 14 days after the mailbox was deleted.', fn: async () => (available() ? `Removed ${await files('purge', { days: 14 })}` : 'Not installed') }); }
module.exports = { ops, start, sync, exportAll, importAll };
