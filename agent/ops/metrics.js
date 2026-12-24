'use strict';
// Web traffic: bandwidth accounting and limits, visitors, errors, raw logs and visitor statistics.
// Everything is read from the per-domain logs (agent/lib/logs.js).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const v = require('../../shared/validate');
const { run } = require('../../shared/exec');
const logs = require('../lib/logs');
const linux = require('../lib/linux');
const webconf = require('../lib/webconf');
const paths = require('../paths');

const MB = 1024 * 1024;
const REMOVED = '/var/log/cp/removed'; // logs of domains that no longer exist, kept for 30 days
const BLOCK_DIR = path.join(paths.etc, 'nginx', 'bandwidth');

const schema = `
CREATE TABLE IF NOT EXISTS bandwidth_daily (domain TEXT NOT NULL,
  account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE ON UPDATE CASCADE,
  day TEXT NOT NULL, bytes INTEGER NOT NULL DEFAULT 0, hits INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (domain, account, day));
CREATE INDEX IF NOT EXISTS bandwidth_daily_account ON bandwidth_daily(account, day);
CREATE TABLE IF NOT EXISTS bandwidth_state (account TEXT PRIMARY KEY REFERENCES accounts(username) ON DELETE CASCADE ON UPDATE CASCADE,
  exceeded INTEGER NOT NULL DEFAULT 0, extra_until INTEGER);
CREATE TABLE IF NOT EXISTS log_offsets (file TEXT NOT NULL, inode INTEGER NOT NULL, head TEXT NOT NULL, pos INTEGER NOT NULL, PRIMARY KEY (file, inode));
CREATE TABLE IF NOT EXISTS metrics_prefs (domain TEXT PRIMARY KEY REFERENCES domains(domain) ON DELETE CASCADE ON UPDATE CASCADE,
  visitors INTEGER NOT NULL DEFAULT 1, stats INTEGER NOT NULL DEFAULT 1);`;

const pad = (n) => String(n).padStart(2, '0');
const monthOf = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
const sinceOf = (d) => Math.floor(d.created / 1000) * 1000; // log times have whole seconds
const webDomains = (store) => store.all("SELECT domain, account, created FROM domains WHERE type <> 'alias'");

// ---------- counting ----------
// Every uncompressed log file is followed by inode, so a file keeps being read after logrotate renamed it
// (nginx goes on writing to it until it reopens its logs). Position and totals change in one transaction,
// and only if nobody else moved the position: logrotate runs a second collector just before it rotates.
async function countFile(store, d, key, name) {
  const { fh, st } = await logs.open(name);
  try {
    const first = Buffer.alloc(4096);
    const got = (await fh.read(first, 0, first.length, 0)).bytesRead;
    const nl = first.subarray(0, got).indexOf(10);
    if (nl < 0 && got < first.length) return st.ino; // no complete line yet
    const head = crypto.createHash('sha1').update(first.subarray(0, nl < 0 ? got : nl)).digest('hex');
    const row = store.get('SELECT head, pos FROM log_offsets WHERE file = ? AND inode = ?', key, st.ino);
    let pos = row ? row.pos : 0; let known = !!row;
    if (row && (row.head !== head || st.size < pos)) { // inode used again, or the file was truncated
      store.run('DELETE FROM log_offsets WHERE file = ? AND inode = ? AND pos = ?', key, st.ino, pos); pos = 0; known = false;
    }
    const buf = Buffer.alloc(2 * MB);
    while (pos < st.size) {
      const n = (await fh.read(buf, 0, Math.min(buf.length, st.size - pos), pos)).bytesRead;
      if (!n) break;
      let end = buf.subarray(0, n).lastIndexOf(10) + 1;
      if (!end) { if (n < buf.length) break; end = n; } // unfinished last line: wait; absurdly long line: skip
      const days = new Map();
      for (const line of buf.toString('utf8', 0, end).split('\n')) {
        const r = line && logs.access(line);
        if (!r || r.time < sinceOf(d)) continue; // older lines belong to a previous owner of the domain
        const e = days.get(r.day) || { bytes: 0, hits: 0 }; e.bytes += r.bytes; e.hits++; days.set(r.day, e);
      }
      const at = pos; const seen = known;
      const done = store.tx(() => {
        const c = seen ? store.run('UPDATE log_offsets SET pos = ? WHERE file = ? AND inode = ? AND pos = ?', at + end, key, st.ino, at)
          : store.run('INSERT OR IGNORE INTO log_offsets (file, inode, head, pos) VALUES (?,?,?,?)', key, st.ino, head, end);
        if (!Number(c.changes)) return false;
        for (const [day, e] of days) {
          store.run(`INSERT INTO bandwidth_daily (domain, account, day, bytes, hits) VALUES (?,?,?,?,?)
            ON CONFLICT(domain, account, day) DO UPDATE SET bytes = bytes + excluded.bytes, hits = hits + excluded.hits`, d.domain, d.account, day, e.bytes, e.hits);
        }
        return true;
      });
      if (!done) break; // another collector is ahead; the next run continues from there
      pos += end; known = true;
    }
    return st.ino;
  } finally { await fh.close(); }
}

async function collect(store) {
  let names; try { names = fs.readdirSync(logs.DOMLOGS); } catch { return; }
  const byDomain = new Map();
  for (const n of names) { const p = logs.parseName(n); if (p && (p.kind === 'access' || p.kind === 'ssl')) { const l = byDomain.get(p.domain) || []; l.push(n); byDomain.set(p.domain, l); } }
  for (const d of webDomains(store)) {
    for (const kind of ['access', 'ssl']) {
      const key = `${d.domain}|${kind}`; const alive = []; let complete = true;
      for (const f of logs.filesOf(d.domain, [kind], byDomain.get(d.domain) || []).filter((x) => !x.gz).reverse()) {
        try { alive.push(await countFile(store, d, key, f.name)); } catch (e) {
          complete = false;
          if (e.code !== 'ENOENT') console.error(`[cpd] bandwidth ${f.name}: ${e.message}`);
        }
      }
      if (complete && alive.length) store.run(`DELETE FROM log_offsets WHERE file = ? AND inode NOT IN (${alive.map(() => '?').join(',')})`, key, ...alive);
    }
  }
  updateUsed(store);
}
function updateUsed(store) {
  const m = monthOf();
  store.run(`UPDATE accounts SET bw_used = COALESCE((SELECT SUM(bytes) FROM bandwidth_daily b WHERE b.account = accounts.username AND b.day BETWEEN ? AND ?), 0)`, `${m}-01`, `${m}-31`);
}

// Logs of domains that are gone move away, so a later owner of the same domain never sees them.
let orphans = new Set();
function sweep(store) {
  const known = new Set(store.all('SELECT domain FROM domains').map((d) => d.domain));
  const now = new Set();
  let names; try { names = fs.readdirSync(logs.DOMLOGS); } catch { return; }
  for (const n of names) {
    const p = logs.parseName(n);
    if (!p || !v.RE.domain.test(p.domain) || known.has(p.domain) || known.has(`${p.domain}.error`)) continue;
    now.add(n);
    if (!orphans.has(n)) continue; // seen twice in a row: not a change that is still in progress
    fs.mkdirSync(REMOVED, { recursive: true, mode: 0o700 });
    fs.renameSync(path.join(logs.DOMLOGS, n), path.join(REMOVED, `${Date.now()}-${n}`));
    now.delete(n);
  }
  orphans = now;
  const gone = store.all('SELECT DISTINCT file FROM log_offsets').filter((r) => !known.has(r.file.split('|')[0]));
  for (const r of gone) store.run('DELETE FROM log_offsets WHERE file = ?', r.file);
  try {
    for (const n of fs.readdirSync(REMOVED)) if (Number(n.split('-')[0]) < Date.now() - 30 * 86400000) fs.rmSync(path.join(REMOVED, n), { force: true });
  } catch { /* nothing removed yet */ }
}

// ---------- limits ----------
// Over the limit, the account's sites answer 509 from nginx. The block is one include file per account that
// every vhost template reads, so later vhost rewrites (new domain, new certificate) keep it. ACME stays open.
const blockFile = (user) => path.join(BLOCK_DIR, `${user}.conf`);
const BLOCK = `# Managed by the control panel: bandwidth limit reached.
if ($uri !~ "^/\\.well-known/acme-challenge/") { return 509; }
error_page 509 @cp_bandwidth;
location @cp_bandwidth {
    default_type text/html;
    return 509 "<!doctype html><title>509 Bandwidth Limit Exceeded</title><h1>Bandwidth Limit Exceeded</h1><p>This site has used its monthly traffic allowance. Please try again later.</p>";
}
`;
async function setBlocked(store, username, on) {
  const file = blockFile(username);
  if (fs.existsSync(file) === on) return;
  const a = store.get('SELECT * FROM accounts WHERE username = ?', username);
  // The vhosts are written again too: those made by an older panel version do not have the include line.
  const vhosts = !on || !a ? [] : webconf.accountChanges({ username, suspended: !!a.suspended }, store.all('SELECT * FROM domains WHERE account = ?', username), a.php_version)
    .changes.filter((c) => c.file.startsWith('/etc/nginx/'));
  await webconf.apply([...vhosts, { file, content: on ? BLOCK : null }], new Set(['nginx']));
}

function limitBytes(store, a) {
  const mb = require('./accounts').limitsOf(store, a).bw_mb;
  return mb ? mb * MB : null; // null and 0: no limit
}
const stateOf = (store, user) => store.get('SELECT exceeded, extra_until FROM bandwidth_state WHERE account = ?', user) || { exceeded: 0, extra_until: null };
function setState(store, user, exceeded, until) {
  store.run(`INSERT INTO bandwidth_state (account, exceeded, extra_until) VALUES (?,?,?)
    ON CONFLICT(account) DO UPDATE SET exceeded = excluded.exceeded, extra_until = excluded.extra_until`, user, exceeded ? 1 : 0, until);
}
async function enforceOne(store, a) {
  const limit = limitBytes(store, a); const s = stateOf(store, a.username);
  const over = limit !== null && a.bw_used > limit && !(s.extra_until > Date.now());
  if (over !== !!s.exceeded) {
    setState(store, a.username, over, s.extra_until);
    store.run('INSERT INTO audit (time, actor, panel, op, target, detail, ok) VALUES (?,?,?,?,?,?,1)', Date.now(), 'system', '-', over ? 'bandwidth.block' : 'bandwidth.unblock', a.username, `${a.bw_used} of ${limit === null ? 'unlimited' : limit} bytes`);
  }
  await setBlocked(store, a.username, over);
}
async function enforce(store) {
  const accounts = store.all('SELECT * FROM accounts');
  for (const a of accounts) await enforceOne(store, a).catch((e) => console.error(`[cpd] bandwidth limit of ${a.username}: ${e.message}`));
  const known = new Set(accounts.map((a) => a.username));
  let files = []; try { files = fs.readdirSync(BLOCK_DIR); } catch { /* none yet */ }
  for (const f of files) { const u = f.replace(/\.conf$/, ''); if (!known.has(u)) await setBlocked(store, u, false); }
}
// Lifts the block of one account. It is not blocked again before `until` (default: the end of this month).
async function unsuspendBandwidth(store, username, until = null) {
  const a = store.get('SELECT * FROM accounts WHERE username = ?', username);
  if (!a) throw Object.assign(new Error(`No account named ${username}`), { status: 404 });
  const d = new Date();
  setState(store, username, 0, until || new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime());
  await setBlocked(store, username, false);
}
// Applies a changed limit at once instead of at the next run.
async function recheckBandwidth(store, username) {
  const a = store.get('SELECT * FROM accounts WHERE username = ?', username);
  if (a) await enforceOne(store, a);
}

// Collect, sweep and enforce never overlap in this process.
let queue = Promise.resolve();
function cycle(store) {
  const p = queue.then(async () => { await collect(store); sweep(store); await enforce(store); });
  queue = p.catch(() => {});
  return p;
}

// ---------- access checks ----------
function ownDomain(ctx, domain) {
  const d = ctx.store.get("SELECT * FROM domains WHERE domain = ? AND account = ? AND type <> 'alias'", domain, ctx.actor.name);
  if (!d) throw ctx.httpError(404, 'That domain is not on your account');
  return d;
}
function adminDomain(ctx, domain) {
  const d = ctx.store.get("SELECT d.*, a.owner FROM domains d JOIN accounts a ON a.username = d.account WHERE d.domain = ? AND d.type <> 'alias'", domain);
  if (!d) throw ctx.httpError(404, 'No such domain');
  if (ctx.actor.role !== 'root' && d.owner !== ctx.actor.name) throw ctx.httpError(403, 'That domain belongs to another reseller');
  return d;
}
const prefsOf = (store, domain) => { const p = store.get('SELECT visitors, stats FROM metrics_prefs WHERE domain = ?', domain); return { visitors: !p || !!p.visitors, stats: !p || !!p.stats }; };
const accountDomains = (ctx) => ctx.store.all("SELECT * FROM domains WHERE account = ? AND type <> 'alias' ORDER BY type = 'main' DESC, domain", ctx.actor.name);

// ---------- raw logs ----------
const ALL_KINDS = ['access', 'ssl', 'error', 'apache'];
const listFiles = (d) => logs.filesOf(d.domain, ALL_KINDS).filter((f) => f.mtime >= sinceOf(d))
  .map(({ name, kind, n, gz, size, mtime }) => ({ name, kind, n, gz, size, mtime }));
const PARSE = { access: logs.access, ssl: logs.access, error: logs.nginxError, apache: logs.apacheError };
const lineTime = (kind, line) => { const r = PARSE[kind](line); return r ? r.time : null; };

async function sendLog(ctx, d, name) {
  const f = listFiles(d).find((x) => x.name === name);
  if (!f) throw ctx.httpError(404, 'No such log file');
  const { sock, reply } = ctx.stream;
  const write = async (chunk) => {
    if (sock.destroyed) throw new Error('closed');
    if (!sock.write(chunk)) await new Promise((ok) => { const go = () => { sock.off('drain', go); sock.off('close', go); ok(); }; sock.on('drain', go); sock.on('close', go); });
  };
  // Lines from before the domain was added here belong to its previous owner and are left out.
  let old = false;
  for await (const list of logs.lines(name)) { const t = list.map((l) => lineTime(f.kind, l)).find((x) => x !== null); old = t !== undefined && t < sinceOf(d); break; }
  if (old) {
    reply({ ok: true, header: { name: name.replace(/\.gz$/, ''), mime: 'text/plain' } });
    let pass = false;
    for await (const list of logs.lines(name)) {
      const out = list.filter((l) => { const t = lineTime(f.kind, l); if (t !== null) pass = t >= sinceOf(d); return pass; });
      if (out.length) await write(`${out.join('\n')}\n`);
    }
    return undefined;
  }
  const { size, data } = await logs.stream(name, { raw: true });
  reply({ ok: true, header: { name, size, mime: f.gz ? 'application/gzip' : 'text/plain' } });
  if (data) for await (const chunk of data) await write(chunk);
  return undefined;
}

// ---------- errors ----------
async function phpErrors(user, since) {
  const id = linux.ids(user);
  if (!id || id.uid < 1000) return [];
  // Read as the account: the file is in its home and may be a link to anything.
  const r = await run('tail', ['-c', '262144', '--', path.join(linux.homeOf(user), 'logs', 'php-error.log')], { uid: id.uid, gid: id.gid, cwd: '/', timeout: 5000 });
  if (!r.ok) return [];
  const out = [];
  for (const line of r.stdout.split('\n')) {
    const e = logs.phpError(line);
    if (e) out.push({ ...e, source: 'PHP', domain: '' });
    else if (out.length && line && out[out.length - 1].message.length < 4000) out[out.length - 1].message += `\n${line}`;
  }
  return out.filter((e) => e.time >= since);
}
async function domainErrors(d) {
  const out = [];
  for (const [kind, source] of [['error', 'nginx'], ['apache', 'Apache']]) {
    for (const f of logs.filesOf(d.domain, [kind]).filter((x) => !x.gz && x.n <= 1)) {
      for (const line of await logs.tail(f.name, 262144).catch(() => [])) {
        const e = PARSE[kind](line);
        if (e && e.time >= sinceOf(d)) out.push({ ...e, source, domain: d.domain });
      }
    }
  }
  return out;
}

const domain = v.str({ re: v.RE.domain, lower: true });
const month = v.str({ re: /^\d{4}-(0[1-9]|1[0-2])$/ });
const fileName = v.str({ re: /^[a-z0-9.-]{1,300}$/ });

let analysing = 0;
const ops = {
  // ---------- hosting panel ----------
  'metrics.domains': {
    role: 'account', read: true,
    schema: v.obj({}),
    handler(_, ctx) { return accountDomains(ctx).map((d) => ({ domain: d.domain, type: d.type, ...prefsOf(ctx.store, d.domain) })); },
  },
  'metrics.visitors': {
    role: 'account', feature: 'visitors', read: true,
    schema: v.obj({ domain, search: v.optional(v.str({ max: 200 }), ''), status: v.optional(v.oneOf(['2', '3', '4', '5'])), page: v.optional(v.int({ min: 1, max: 10000 }), 1), per: v.optional(v.int({ min: 10, max: 200 }), 50) }),
    async handler({ domain: name, search, status, page, per }, ctx) {
      const d = ownDomain(ctx, name);
      if (!prefsOf(ctx.store, name).visitors) throw ctx.httpError(409, 'Visitors is switched off for this domain in the Metrics Editor');
      const q = search.toLowerCase(); const rows = []; let truncated = false;
      for (const f of logs.filesOf(name).filter((x) => !x.gz && x.n <= 1)) {
        const max = 8 * MB; if (f.size > max) truncated = true;
        for (const line of await logs.tail(f.name, max).catch(() => [])) {
          if (q && !line.toLowerCase().includes(q)) continue;
          const r = logs.access(line);
          if (!r || r.time < sinceOf(d) || (status && String(r.status)[0] !== status)) continue;
          rows.push({ time: r.time, ip: r.ip, method: r.method, url: r.url, status: r.status, bytes: r.bytes, referrer: r.referrer, agent: r.agent, ssl: f.kind === 'ssl' });
        }
      }
      rows.sort((a, b) => b.time - a.time);
      return { total: rows.length, page, per, truncated, rows: rows.slice((page - 1) * per, page * per) };
    },
  },
  'metrics.errors': {
    role: 'account', feature: 'errors', read: true,
    schema: v.obj({ domain: v.optional(domain), limit: v.optional(v.int({ min: 10, max: 1000 }), 300) }),
    async handler({ domain: name, limit }, ctx) {
      const list = name ? [ownDomain(ctx, name)] : accountDomains(ctx);
      const rows = [];
      for (const d of list) rows.push(...await domainErrors(d));
      if (!name) rows.push(...await phpErrors(ctx.actor.name, 0));
      return rows.sort((a, b) => b.time - a.time).slice(0, limit);
    },
  },
  'metrics.bandwidth': {
    role: 'account', feature: 'bandwidth', read: true,
    schema: v.obj({ month: v.optional(month) }),
    handler({ month: m = monthOf() }, { store, actor }) {
      const a = store.get('SELECT * FROM accounts WHERE username = ?', actor.name); const s = stateOf(store, actor.name);
      return {
        month: m, current: monthOf(), limit: limitBytes(store, a), blocked: !!s.exceeded,
        days: store.all('SELECT domain, day, bytes, hits FROM bandwidth_daily WHERE account = ? AND day BETWEEN ? AND ? ORDER BY day', actor.name, `${m}-01`, `${m}-31`),
        months: store.all('SELECT substr(day, 1, 7) AS month, SUM(bytes) AS bytes, SUM(hits) AS hits FROM bandwidth_daily WHERE account = ? GROUP BY 1 ORDER BY 1 DESC LIMIT 24', actor.name),
      };
    },
  },
  'metrics.rawList': {
    role: 'account', feature: 'raw_access', read: true,
    schema: v.obj({}),
    handler(_, ctx) { return accountDomains(ctx).map((d) => ({ domain: d.domain, files: listFiles(d) })); },
  },
  'metrics.rawDownload': {
    role: 'account', feature: 'raw_access', stream: 'out', read: true,
    schema: v.obj({ domain, file: fileName }),
    handler({ domain: name, file }, ctx) { return sendLog(ctx, ownDomain(ctx, name), file); },
  },
  'metrics.stats': {
    role: 'account', feature: 'visitor_stats', read: true,
    schema: v.obj({ domain, days: v.optional(v.int({ min: 1, max: 366 }), 30) }),
    async handler({ domain: name, days }, ctx) {
      const d = ownDomain(ctx, name);
      if (!prefsOf(ctx.store, name).stats) throw ctx.httpError(409, 'Visitor Statistics is switched off for this domain in the Metrics Editor');
      if (analysing >= 2) throw ctx.httpError(429, 'Other reports are being made. Please try again in a moment.');
      const from = new Date(); from.setHours(0, 0, 0, 0); from.setDate(from.getDate() - days + 1);
      analysing++;
      try { return await logs.analyse(name, { since: Math.max(from.getTime(), sinceOf(d)), own: logs.usable(name) ? webconf.serverNames({ ...d, aliases: d.type === 'main' ? ctx.store.all("SELECT domain FROM domains WHERE account = ? AND type = 'alias'", ctx.actor.name).map((x) => x.domain) : [] }) : [] }); } finally { analysing--; }
    },
  },
  'metrics.setPrefs': {
    role: 'account', feature: 'metrics_editor',
    schema: v.obj({ prefs: v.arr(v.obj({ domain, visitors: v.bool(), stats: v.bool() }), { min: 1 }) }),
    target: (a) => a.prefs.map((p) => p.domain).join(', ').slice(0, 200),
    handler({ prefs }, ctx) {
      for (const p of prefs) ownDomain(ctx, p.domain);
      ctx.store.tx(() => {
        for (const p of prefs) ctx.store.run('INSERT INTO metrics_prefs (domain, visitors, stats) VALUES (?,?,?) ON CONFLICT(domain) DO UPDATE SET visitors = excluded.visitors, stats = excluded.stats', p.domain, p.visitors ? 1 : 0, p.stats ? 1 : 0);
      });
    },
  },

  // ---------- admin panel ----------
  'metrics.bwUsage': {
    role: 'admin', read: true,
    schema: v.obj({ month: v.optional(month) }),
    handler({ month: m = monthOf() }, { store, actor }) {
      const [w, p] = actor.role === 'root' ? ['1 = 1', []] : ['a.owner = ?', [actor.name]];
      const domains = store.all(`SELECT b.account, b.domain, SUM(b.bytes) AS bytes, SUM(b.hits) AS hits FROM bandwidth_daily b JOIN accounts a ON a.username = b.account
        WHERE ${w} AND b.day BETWEEN ? AND ? GROUP BY b.account, b.domain ORDER BY bytes DESC`, ...p, `${m}-01`, `${m}-31`);
      const by = new Map(); for (const d of domains) by.set(d.account, [...(by.get(d.account) || []), { domain: d.domain, bytes: d.bytes, hits: d.hits }]);
      return {
        month: m, current: monthOf(),
        months: store.all(`SELECT DISTINCT substr(b.day, 1, 7) AS month FROM bandwidth_daily b JOIN accounts a ON a.username = b.account WHERE ${w} ORDER BY 1 DESC LIMIT 60`, ...p).map((r) => r.month),
        days: store.all(`SELECT b.day, SUM(b.bytes) AS bytes FROM bandwidth_daily b JOIN accounts a ON a.username = b.account WHERE ${w} AND b.day BETWEEN ? AND ? GROUP BY b.day ORDER BY b.day`, ...p, `${m}-01`, `${m}-31`),
        accounts: store.all(`SELECT a.* FROM accounts a WHERE ${w} ORDER BY a.domain`, ...p).map((a) => {
          const list = by.get(a.username) || []; const s = stateOf(store, a.username);
          return { username: a.username, domain: a.domain, owner: a.owner, limit: limitBytes(store, a), bytes: list.reduce((n, d) => n + d.bytes, 0), hits: list.reduce((n, d) => n + d.hits, 0), blocked: !!s.exceeded, extraUntil: s.extra_until, domains: list };
        }),
      };
    },
  },
  'metrics.bwUnsuspend': {
    role: 'admin',
    schema: v.obj({ username: v.str({ re: v.RE.username, lower: true }), until: v.optional(v.int({ min: 0, max: 4102444800000 })) }),
    target: (a) => a.username,
    handler({ username, until }, ctx) {
      const a = ctx.store.get('SELECT owner FROM accounts WHERE username = ?', username);
      if (!a) throw ctx.httpError(404, `No account named ${username}`);
      if (ctx.actor.role !== 'root' && a.owner !== ctx.actor.name) throw ctx.httpError(403, 'That account belongs to another reseller');
      return unsuspendBandwidth(ctx.store, username, until);
    },
  },
  // Counts new log lines and applies the limits now (also run by logrotate just before it rotates).
  'metrics.collect': {
    role: 'root', audit: false,
    schema: v.obj({ countOnly: v.optional(v.bool(), false) }),
    async handler({ countOnly }, { store }) { if (countOnly) await collect(store); else await cycle(store); },
  },
  'metrics.logDomains': {
    role: 'admin', read: true,
    schema: v.obj({}),
    handler(_, { store, actor }) {
      const [w, p] = actor.role === 'root' ? ['', []] : ['AND a.owner = ?', [actor.name]];
      return store.all(`SELECT d.domain, d.account, a.owner, d.created FROM domains d JOIN accounts a ON a.username = d.account WHERE d.type <> 'alias' ${w} ORDER BY d.domain`, ...p)
        .map((d) => { const f = listFiles(d); return { domain: d.domain, account: d.account, owner: d.owner, files: f.length, size: f.reduce((n, x) => n + x.size, 0) }; });
    },
  },
  'metrics.logFiles': {
    role: 'admin', read: true,
    schema: v.obj({ domain }),
    handler({ domain: name }, ctx) { return listFiles(adminDomain(ctx, name)); },
  },
  'metrics.logDownload': {
    role: 'admin', stream: 'out', // audited: the logs hold visitors' addresses
    schema: v.obj({ domain, file: fileName }),
    target: (a) => a.file,
    handler({ domain: name, file }, ctx) { return sendLog(ctx, adminDomain(ctx, name), file); },
  },
};

function start({ store }) {
  const tick = () => cycle(store).catch((e) => console.error('[cpd] bandwidth:', e.message));
  setTimeout(tick, 4000).unref();
  setInterval(tick, 60000).unref();
}

module.exports = { ops, schema, start, unsuspendBandwidth, recheckBandwidth };
