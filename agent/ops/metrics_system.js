'use strict';
// Server metrics: resource use per account (sampled from /proc), Daily Process Log, Background Process Killer,
// Apache Status, Task Queue Monitor, disk usage and log rotation.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const v = require('../../shared/validate');
const { run, which } = require('../../shared/exec');
const webconf = require('../lib/webconf');

const schema = `
CREATE TABLE IF NOT EXISTS resource_samples (account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE ON UPDATE CASCADE,
  time INTEGER NOT NULL, cpu_ms INTEGER NOT NULL, mem_max INTEGER NOT NULL, procs_max INTEGER NOT NULL, PRIMARY KEY (account, time));
CREATE TABLE IF NOT EXISTS process_daily (day TEXT NOT NULL, user TEXT NOT NULL, cpu_ms INTEGER NOT NULL DEFAULT 0,
  mem_sum INTEGER NOT NULL DEFAULT 0, samples INTEGER NOT NULL DEFAULT 0, procs_max INTEGER NOT NULL DEFAULT 0, top TEXT NOT NULL DEFAULT '{}', PRIMARY KEY (day, user));
CREATE TABLE IF NOT EXISTS process_day (day TEXT PRIMARY KEY, samples INTEGER NOT NULL DEFAULT 0, ms INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS process_kills (id INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, user TEXT NOT NULL, pid INTEGER NOT NULL,
  command TEXT NOT NULL, reason TEXT NOT NULL);`;

const TICK = 100; // USER_HZ: clock ticks per second, fixed at 100 for user space on Linux
const SAMPLE = 10000; const BUCKET = 5 * 60000;
const bootTime = () => Number((fs.readFileSync('/proc/stat', 'utf8').match(/^btime (\d+)/m) || [])[1]) * 1000;
const dayOf = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// ---------- /proc ----------
// One process: owner uid (real, from status: the owner of the /proc entry is root for some daemons), CPU ms, memory without shared segments.
function readProc(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'latin1');
    const end = stat.lastIndexOf(')');
    const f = stat.slice(end + 2).split(' ');
    const status = fs.readFileSync(`/proc/${pid}/status`, 'latin1');
    const kb = (k) => Number((status.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm')) || [])[1] || 0);
    return { pid: Number(pid), comm: stat.slice(stat.indexOf('(') + 1, end), state: f[0], cpu: (Number(f[11]) + Number(f[12])) * 1000 / TICK, start: Number(f[19]),
      uid: Number(status.match(/^Uid:\s+(\d+)/m)[1]), mem: Math.max(0, kb('VmRSS') - kb('RssShmem')) * 1024 };
  } catch { return null; }
}
const allProcs = () => fs.readdirSync('/proc').filter((x) => /^\d+$/.test(x)).map(readProc).filter(Boolean);
function cmdline(pid) { try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean); } catch { return []; } }
const link = (pid, name) => { try { return fs.readlinkSync(`/proc/${pid}/${name}`); } catch { return ''; } };
function userNames() { const m = new Map(); for (const l of fs.readFileSync('/etc/passwd', 'utf8').split('\n')) { const p = l.split(':'); if (p.length > 3 && !m.has(Number(p[2]))) m.set(Number(p[2]), p[0]); } return m; }

// ---------- sampler ----------
let prev = null; let prevAt = 0;
let acc = new Map(); // account -> open five-minute bucket
let day = { users: new Map(), samples: 0, ms: 0, date: dayOf() };

function sample(store) {
  const now = Date.now(); const list = allProcs(); const names = userNames();
  const cur = new Map(); const users = new Map();
  for (const p of list) {
    const key = `${p.pid}:${p.start}`; cur.set(key, p.cpu);
    // A process seen for the first time started after the last sample, except on the first run.
    const delta = prev ? Math.max(0, p.cpu - (prev.get(key) || 0)) : 0;
    let u = users.get(p.uid); if (!u) users.set(p.uid, u = { cpu: 0, mem: 0, n: 0, top: {} });
    u.cpu += delta; u.mem += p.mem; u.n++;
    if (delta) { const c = p.comm === 'MainThread' ? 'node' : p.comm; u.top[c] = (u.top[c] || 0) + delta; } // Node.js names its threads, not the process
  }
  const elapsed = prev ? now - prevAt : 0; prev = cur; prevAt = now;
  const today = dayOf(); if (today !== day.date) flushDay(store, today);
  day.samples++; day.ms += elapsed;
  for (const [uid, u] of users) {
    const name = names.get(uid) || String(uid);
    let d = day.users.get(name); if (!d) day.users.set(name, d = { cpu: 0, mem: 0, n: 0, procs: 0, top: {} });
    d.cpu += u.cpu; d.mem += u.mem; d.n++; d.procs = Math.max(d.procs, u.n);
    for (const [c, ms] of Object.entries(u.top)) d.top[c] = (d.top[c] || 0) + ms;
  }
  const bucket = Math.floor(now / BUCKET) * BUCKET;
  for (const a of store.all('SELECT username, uid FROM accounts')) {
    const u = users.get(a.uid) || { cpu: 0, mem: 0, n: 0 };
    const b = acc.get(a.username);
    if (b && b.time === bucket) { b.cpu += u.cpu; b.mem = Math.max(b.mem, u.mem); b.n = Math.max(b.n, u.n); } else {
      if (b) writeBucket(store, a.username, b);
      acc.set(a.username, { time: bucket, cpu: u.cpu, mem: u.mem, n: u.n });
    }
  }
}
function writeBucket(store, user, b) {
  store.run(`INSERT INTO resource_samples (account, time, cpu_ms, mem_max, procs_max) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM accounts WHERE username = ?)
    ON CONFLICT(account, time) DO UPDATE SET cpu_ms = cpu_ms + excluded.cpu_ms, mem_max = MAX(mem_max, excluded.mem_max), procs_max = MAX(procs_max, excluded.procs_max)`,
  user, b.time, Math.round(b.cpu), b.mem, b.n, user);
}
function flushDay(store, next = dayOf()) {
  const d = day; day = { users: new Map(), samples: 0, ms: 0, date: next };
  if (!d.samples) return;
  store.tx(() => {
    store.run('INSERT INTO process_day (day, samples, ms) VALUES (?,?,?) ON CONFLICT(day) DO UPDATE SET samples = samples + excluded.samples, ms = ms + excluded.ms', d.date, d.samples, d.ms);
    for (const [user, u] of d.users) {
      const old = store.get('SELECT top FROM process_daily WHERE day = ? AND user = ?', d.date, user);
      const top = old ? JSON.parse(old.top) : {};
      for (const [c, ms] of Object.entries(u.top)) top[c] = (Object.hasOwn(top, c) ? top[c] : 0) + ms;
      const best = JSON.stringify(Object.fromEntries(Object.entries(top).sort((a, b) => b[1] - a[1]).slice(0, 10)));
      store.run(`INSERT INTO process_daily (day, user, cpu_ms, mem_sum, samples, procs_max, top) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(day, user) DO UPDATE SET cpu_ms = cpu_ms + excluded.cpu_ms, mem_sum = mem_sum + excluded.mem_sum, samples = samples + excluded.samples,
          procs_max = MAX(procs_max, excluded.procs_max), top = excluded.top`, d.date, user, Math.round(u.cpu), u.mem, u.n, u.procs, best);
    }
  });
}
// What was sampled since the last write goes to the database (every minute, before a read, and on shutdown).
function flush(store) {
  flushDay(store);
  for (const [user, b] of acc) writeBucket(store, user, b);
  acc = new Map();
}
function prune(store) {
  store.run('DELETE FROM resource_samples WHERE time < ?', Date.now() - 31 * 86400000);
  const old = dayOf(new Date(Date.now() - 90 * 86400000));
  store.run('DELETE FROM process_daily WHERE day < ?', old); store.run('DELETE FROM process_day WHERE day < ?', old);
  store.run('DELETE FROM process_kills WHERE time < ?', Date.now() - 90 * 86400000);
}

// ---------- Background Process Killer ----------
const KNOWN_BAD = {
  xmrig: 'Cryptocurrency miner', minerd: 'Cryptocurrency miner', cpuminer: 'Cryptocurrency miner', cgminer: 'Cryptocurrency miner', kinsing: 'Malware', kdevtmpfsi: 'Malware',
  psybnc: 'IRC bouncer', bnc: 'IRC bouncer', znc: 'IRC bouncer', eggdrop: 'IRC bot', ircd: 'IRC server', masscan: 'Port scanner', zmap: 'Port scanner',
};
const killerConfig = (store) => ({ enabled: false, names: [], maxHours: null, trusted: [], ...store.setting('process_killer', {}) });
const serviceOf = (pid) => { try { return (fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8').match(/([^/\n]+\.service)\s*$/m) || [])[1] || ''; } catch { return ''; } };

// Processes that break a rule. Only hosting accounts are looked at: never root, system users or trusted accounts.
function findBad(store, cfg) {
  const accounts = new Map(store.all('SELECT username, uid FROM accounts').filter((a) => a.uid >= 1000).map((a) => [a.uid, a.username]));
  const trusted = new Set(cfg.trusted); const bad = new Set(cfg.names); const boot = bootTime(); const out = [];
  for (const p of allProcs()) {
    const user = accounts.get(p.uid);
    if (!user || trusted.has(user) || p.state === 'Z') continue;
    const exe = path.basename(link(p.pid, 'exe').replace(/ \(deleted\)$/, ''));
    const args = cmdline(p.pid);
    const names = [exe, path.basename(args[0] || ''), args[1] && !args[1].startsWith('-') ? path.basename(args[1]) : ''].map((x) => x.toLowerCase());
    const hit = names.find((n) => bad.has(n)) || [...bad].find((n) => p.comm.toLowerCase() === n.slice(0, 15));
    const age = Date.now() - (boot + p.start * 1000 / TICK);
    let reason = null;
    if (hit) reason = `name: ${hit}`;
    else if (cfg.maxHours && age > cfg.maxHours * 3600000) {
      // Mail sessions, PHP workers and applications started by the panel run for long on purpose.
      const svc = serviceOf(p.pid);
      if (!/^(php\d\.\d-fpm|dovecot|postfix.*|cp-.*|cp@.*)\.service$/.test(svc)) reason = `running for more than ${cfg.maxHours} h`;
    }
    if (reason) out.push({ pid: p.pid, start: p.start, uid: p.uid, user, command: (args.join(' ') || p.comm).slice(0, 300), age: Math.round(age / 1000), reason });
  }
  return out;
}
const same = (b) => { const p = readProc(b.pid); return !!p && p.start === b.start && p.uid === b.uid && p.state !== 'Z'; };
function sendSignal(b, sig) { if (same(b)) { try { process.kill(b.pid, sig); return true; } catch { /* just ended */ } } return false; }
async function killBad(store, cfg) {
  const list = findBad(store, cfg).filter((b) => sendSignal(b, 'SIGTERM'));
  if (!list.length) return [];
  await new Promise((r) => setTimeout(r, 3000));
  for (const b of list) {
    sendSignal(b, 'SIGKILL');
    store.run('INSERT INTO process_kills (time, user, pid, command, reason) VALUES (?,?,?,?,?)', Date.now(), b.user, b.pid, b.command, b.reason);
  }
  return list;
}

// ---------- Apache Status ----------
// The distribution's status.conf answers /server-status on every site, and "Require local" also accepts requests
// that nginx passes on from outside. It is replaced by a listener of our own on loopback. Account .htaccess files
// can still select the status handler, so extended data (addresses and URLs of all sites) stays off.
const STATUS_PORT = 2092;
const STATUS_CONF = `# Managed by the control panel: worker status, on loopback only.
<IfModule mod_status.c>
    ExtendedStatus Off
    Listen 127.0.0.1:${STATUS_PORT}
    <VirtualHost 127.0.0.1:${STATUS_PORT}>
        ServerName cp-status.localhost
        <Location "/">
            SetHandler server-status
            Require local
        </Location>
    </VirtualHost>
</IfModule>
`;
const STATUS_FILE = '/etc/apache2/conf-enabled/cp-status.conf'; const DISTRO_STATUS = '/etc/apache2/mods-enabled/status.conf';
async function setupStatus() {
  if (!fs.existsSync('/etc/apache2/conf-enabled')) return;
  let now = null; try { now = fs.readFileSync(STATUS_FILE, 'utf8'); } catch { /* first run */ }
  if (now === STATUS_CONF && !fs.existsSync(DISTRO_STATUS)) return;
  await webconf.apply([{ file: STATUS_FILE, content: STATUS_CONF }, { file: DISTRO_STATUS, content: null }], new Set(['apache']));
}
function fetchStatus() {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: STATUS_PORT, path: '/?auto', timeout: 5000 }, (r) => {
      let t = ''; r.setEncoding('utf8'); r.on('data', (d) => { if (t.length < 1e6) t += d; });
      r.on('end', () => (r.statusCode === 200 ? resolve(t) : reject(new Error(`HTTP ${r.statusCode}`))));
    });
    req.on('timeout', () => req.destroy(new Error('no answer'))); req.on('error', reject);
  });
}

// ---------- Task Queue ----------
// Modules record background work in tables named <kind>_runs with started and finished columns.
function runTables(store) {
  return store.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB '[a-z]*_runs' ORDER BY name").map((t) => ({ name: t.name, cols: new Set(store.all(`PRAGMA table_info("${t.name}")`).map((c) => c.name)) }))
    .filter((t) => /^[a-z_]+$/.test(t.name) && ['id', 'started', 'finished'].every((c) => t.cols.has(c)));
}
const KIND_LABEL = { backup_runs: 'Backup', autossl_runs: 'AutoSSL' };
const labelOf = (name) => KIND_LABEL[name] || name.replace(/_runs$/, '').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
const agentStart = Date.now() - process.uptime() * 1000;

// ---------- disks ----------
async function diskInfo() {
  const skip = ['tmpfs', 'devtmpfs', 'squashfs', 'efivarfs'].flatMap((t) => ['-x', t]);
  const parse = (r) => r.stdout.trim().split('\n').slice(1).map((l) => l.match(/^(.*?)\s+(\d+|-)\s+(\d+|-)\s+(\d+|-)\s+(\S+)\s+(\/.*)$/)).filter(Boolean);
  const [bytes, inodes] = [await run('df', ['-P', '-B1', ...skip]), await run('df', ['-P', '-i', ...skip])];
  const ino = new Map(parse(inodes).map((m) => [m[6], { total: Number(m[2]) || 0, used: Number(m[3]) || 0 }]));
  const seen = new Set();
  return parse(bytes).filter((m) => Number(m[2]) > 0).map((m) => ({ device: m[1], size: Number(m[2]), used: Number(m[3]), avail: Number(m[4]), mount: m[6], inodes: ino.get(m[6]) || { total: 0, used: 0 } }))
    .filter((d) => { try { return fs.statSync(d.mount).isDirectory(); } catch { return false; } }) // containers mount single files
    // Bind mounts show the same device several times: keep the first (shortest) mount point.
    .sort((a, b) => a.mount.length - b.mount.length).filter((d) => { const k = `${d.device}|${d.size}`; if (d.device.startsWith('/dev/') && seen.has(k)) return false; seen.add(k); return true; });
}
function readIo() {
  const m = new Map();
  let text = ''; try { text = fs.readFileSync('/proc/diskstats', 'utf8'); } catch { return m; }
  for (const l of text.trim().split('\n')) {
    const p = l.trim().split(/\s+/);
    if (/^(loop|ram|zram|sr|fd)\d/.test(p[2])) continue;
    m.set(p[2], { reads: +p[3], readBytes: +p[5] * 512, writes: +p[7], writeBytes: +p[9] * 512, busy: +p[12] });
  }
  return m;
}
async function ioRates(ms = 1000) {
  const a = readIo(); const t = process.hrtime.bigint();
  await new Promise((r) => setTimeout(r, ms));
  const b = readIo(); const s = Number(process.hrtime.bigint() - t) / 1e9;
  return [...b].filter(([k, x]) => a.has(k) && (x.reads || x.writes)).map(([device, x]) => {
    const o = a.get(device);
    return { device, readRate: Math.round((x.readBytes - o.readBytes) / s), writeRate: Math.round((x.writeBytes - o.writeBytes) / s), ops: +((x.reads - o.reads + x.writes - o.writes) / s).toFixed(1),
      busy: Math.min(100, +((x.busy - o.busy) / (s * 10)).toFixed(1)), readTotal: x.readBytes, writeTotal: x.writeBytes };
  });
}

// ---------- log rotation ----------
const ROTATE_FILE = '/etc/logrotate.d/cp-panel';
const ROTATE_DEFAULT = { frequency: 'daily', keep: 30, maxSizeMb: 200, panelKeep: 14 };
const rotateConfig = (store) => ({ ...ROTATE_DEFAULT, ...store.setting('log_rotation', {}) });
// delaycompress keeps the newest old log readable while nginx still writes to it, and the collector run before
// each rotation makes sure no line is compressed away uncounted, even when the panel is stopped. logrotate.service
// forbids memory that is both writable and executable, hence --jitless.
function rotateText(c) {
  const size = c.maxSizeMb ? `    maxsize ${c.maxSizeMb}M\n` : '';
  return `# Managed by the control panel (Log Rotation Configuration). Changes are overwritten.
/var/log/cp/domlogs/*.log {
    su root adm
    ${c.frequency}
    rotate ${c.keep}
${size}    missingok
    notifempty
    compress
    delaycompress
    create 0640 www-data adm
    sharedscripts
    prerotate
        NODE_OPTIONS=--jitless /usr/local/sbin/cpd call metrics.collect '{"countOnly":true}' >/dev/null 2>&1 || true
    endscript
    postrotate
        [ ! -s /run/nginx.pid ] || kill -USR1 "$(cat /run/nginx.pid)" || true
        systemctl reload apache2 >/dev/null 2>&1 || true
    endscript
}
/var/log/cp/*.log {
    ${c.frequency}
    rotate ${c.panelKeep}
${size}    missingok
    notifempty
    compress
    copytruncate
}
`;
}
async function checkRotate(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-rotate-'));
  try {
    const file = path.join(dir, 'conf'); fs.writeFileSync(file, text, { mode: 0o644 });
    const r = await run('logrotate', ['-d', '-s', path.join(dir, 'state'), file], { timeout: 30000 });
    const errors = `${r.stdout}\n${r.stderr}`.split('\n').filter((l) => /^error:/i.test(l.trim()));
    if (!r.ok || errors.length) throw Object.assign(new Error(`logrotate refused the configuration: ${errors.slice(0, 3).join(' ') || r.stderr.trim().slice(-300)}`), { status: 400 });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
async function writeRotate(cfg) {
  const text = rotateText(cfg);
  await checkRotate(text);
  const tmp = `/etc/logrotate.d/.cp-panel.${process.pid}`; // logrotate ignores names that start with a dot
  fs.writeFileSync(tmp, text, { mode: 0o644 }); fs.renameSync(tmp, ROTATE_FILE);
}
async function setupRotate(store) {
  if (!await which('logrotate')) return;
  let now = null; try { now = fs.readFileSync(ROTATE_FILE, 'utf8'); } catch { /* first run */ }
  if (now !== rotateText(rotateConfig(store))) await writeRotate(rotateConfig(store));
}
function lastRotations() {
  try {
    return fs.readFileSync('/var/lib/logrotate/status', 'utf8').split('\n').map((l) => l.match(/^"(\/var\/log\/cp\/.+)" (\d+)-(\d+)-(\d+)-(\d+):(\d+):(\d+)$/)).filter(Boolean)
      .map((m) => ({ file: m[1], time: new Date(+m[2], m[3] - 1, +m[4], +m[5], +m[6], +m[7]).getTime() }));
  } catch { return []; }
}

const userName = v.str({ re: v.RE.username });
const progName = v.str({ re: /^[a-z0-9][a-z0-9._+-]{1,62}$/, lower: true });
const HOSTING_UNITS = /^(systemd|init|bash|sh|php|php-fpm.*|node|python.*|perl|nginx|apache2|sshd|sftp-server|git|cron|imap|pop3|lmtp|managesieve)$/;

const ops = {
  'metrics.resources': {
    role: 'account', feature: 'resource_usage', read: true,
    schema: v.obj({ hours: v.optional(v.oneOf([1, 24, 168, 720]), 24) }),
    handler({ hours }, { store, actor }) {
      flush(store);
      const now = Date.now(); const step = hours <= 24 ? BUCKET : hours <= 168 ? 3600000 : 6 * 3600000;
      const uid = store.get('SELECT uid FROM accounts WHERE username = ?', actor.name).uid;
      const boot = bootTime();
      return {
        step, cpus: os.cpus().length, memTotal: os.totalmem(),
        points: store.all(`SELECT time / ? * ? AS t, SUM(cpu_ms) AS cpu, MAX(mem_max) AS mem, MAX(procs_max) AS procs FROM resource_samples
          WHERE account = ? AND time >= ? GROUP BY 1 ORDER BY 1`, step, step, actor.name, now - hours * 3600000)
          .map((r) => ({ t: r.t, cpu: +(r.cpu / Math.min(step, Math.max(SAMPLE, now - r.t)) * 100).toFixed(2), mem: r.mem, procs: r.procs })),
        processes: allProcs().filter((p) => p.uid === uid).map((p) => ({ pid: p.pid, command: (cmdline(p.pid).join(' ') || p.comm).slice(0, 300), cpuTime: Math.round(p.cpu / 1000), mem: p.mem, age: Math.round((now - boot) / 1000 - p.start / TICK) })),
      };
    },
  },

  'metrics.processLog': {
    role: 'root', read: true,
    schema: v.obj({ day: v.optional(v.str({ re: /^\d{4}-\d\d-\d\d$/ })) }),
    handler({ day: d = dayOf() }, { store }) {
      flush(store);
      const total = store.get('SELECT * FROM process_day WHERE day = ?', d); const mem = os.totalmem(); const cpus = os.cpus().length;
      const owner = new Map(store.all('SELECT username, domain FROM accounts').map((a) => [a.username, a.domain]));
      return {
        day: d, days: store.all('SELECT day FROM process_day ORDER BY day DESC').map((x) => x.day), cpus, measured: total ? total.ms : 0,
        users: total ? store.all('SELECT * FROM process_daily WHERE day = ? ORDER BY cpu_ms DESC, mem_sum DESC', d).map((u) => ({
          user: u.user, domain: owner.get(u.user) || '', cpuSeconds: +(u.cpu_ms / 1000).toFixed(1), cpu: total.ms ? +(u.cpu_ms / total.ms / cpus * 100).toFixed(2) : 0,
          mem: +(u.mem_sum / total.samples / mem * 100).toFixed(2), procs: u.procs_max,
          top: Object.entries(JSON.parse(u.top)).slice(0, 5).map(([command, ms]) => ({ command, seconds: +(ms / 1000).toFixed(1) })),
        })) : [],
      };
    },
  },

  'metrics.killer': {
    role: 'root', read: true,
    schema: v.obj({}),
    handler(_, { store }) {
      return { config: killerConfig(store), known: KNOWN_BAD, accounts: store.all('SELECT username FROM accounts ORDER BY username').map((a) => a.username),
        kills: store.all('SELECT time, user, pid, command, reason FROM process_kills ORDER BY id DESC LIMIT 200') };
    },
  },
  'metrics.killerSave': {
    role: 'root',
    schema: v.obj({ enabled: v.bool(), names: v.arr(progName, { max: 200 }), maxHours: v.optional(v.int({ min: 1, max: 8760 }), null), trusted: v.arr(userName, { max: 1000 }) }),
    handler(cfg, { store, httpError }) {
      const wrong = cfg.names.find((n) => HOSTING_UNITS.test(n));
      if (wrong) throw Object.assign(httpError(400, `"${wrong}" is used by normal hosting and cannot be on the list`), { field: 'names' });
      store.setSetting('process_killer', { ...cfg, names: [...new Set(cfg.names)], trusted: [...new Set(cfg.trusted)] });
    },
  },
  // Shows what the given rules match now, without stopping anything.
  'metrics.killerTest': {
    role: 'root', read: true,
    schema: v.obj({ names: v.arr(progName, { max: 200 }), maxHours: v.optional(v.int({ min: 1, max: 8760 }), null), trusted: v.arr(userName, { max: 1000 }) }),
    handler(cfg, { store }) { return findBad(store, cfg).map(({ pid, user, command, age, reason }) => ({ pid, user, command, age, reason })); },
  },

  'metrics.apacheStatus': {
    role: 'root', read: true,
    schema: v.obj({}),
    async handler(_, { httpError }) {
      let text; try { text = await fetchStatus(); } catch (e) { throw httpError(503, `Apache did not answer the status request (${e.message})`); }
      const kv = {}; for (const l of text.split('\n')) { const i = l.indexOf(': '); if (i > 0) kv[l.slice(0, i)] = l.slice(i + 2).trim(); }
      return {
        version: kv.ServerVersion || '', mpm: kv.ServerMPM || '', built: kv['Server Built'] || '', uptime: Number(kv.ServerUptimeSeconds) || 0, load: [kv.Load1, kv.Load5, kv.Load15].map(Number),
        busy: Number(kv.BusyWorkers) || 0, idle: Number(kv.IdleWorkers) || 0, processes: Number(kv.Processes) || 0, connections: Number(kv.ConnsTotal) || 0, scoreboard: (kv.Scoreboard || '').slice(0, 20000),
      };
    },
  },

  'metrics.tasks': {
    role: 'root', read: true,
    schema: v.obj({}),
    handler(_, { store }) {
      const rows = [];
      for (const t of runTables(store)) {
        const has = (c) => (t.cols.has(c) ? `"${c}"` : 'NULL');
        for (const r of store.all(`SELECT id, started, finished, ${has('ok')} AS ok, ${has('account')} AS account FROM "${t.name}" ORDER BY id DESC LIMIT 100`)) {
          const state = r.finished ? (r.ok === 0 ? 'failed' : 'finished') : (r.started < agentStart ? 'interrupted' : 'running');
          rows.push({ kind: t.name, label: labelOf(t.name), id: r.id, started: r.started, finished: r.finished, account: r.account || '', state, log: t.cols.has('log') });
        }
      }
      return rows.sort((a, b) => b.started - a.started).slice(0, 300);
    },
  },
  'metrics.taskLog': {
    role: 'root', read: true,
    schema: v.obj({ kind: v.str({ re: /^[a-z_]{1,64}$/ }), id: v.int({ min: 1 }) }),
    handler({ kind, id }, { store, httpError }) {
      const t = runTables(store).find((x) => x.name === kind && x.cols.has('log'));
      const r = t && store.get(`SELECT log FROM "${t.name}" WHERE id = ?`, id);
      if (!r) throw httpError(404, 'No such task');
      return { log: String(r.log || '').slice(-500000) };
    },
  },

  'metrics.disks': {
    role: 'root', read: true,
    schema: v.obj({}),
    async handler() { const [partitions, io] = await Promise.all([diskInfo(), ioRates()]); return { partitions, io }; },
  },

  'metrics.rotation': {
    role: 'root', read: true,
    schema: v.obj({}),
    async handler(_, { store }) {
      const cfg = rotateConfig(store); const timer = await run('systemctl', ['show', 'logrotate.timer', '-p', 'ActiveState,UnitFileState,NextElapseUSecRealtime']);
      const kv = Object.fromEntries(timer.stdout.trim().split('\n').map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)]; }));
      const cron = fs.existsSync('/etc/cron.daily/logrotate') && !fs.existsSync('/run/systemd/system');
      const last = lastRotations();
      return { config: cfg, installed: !!await which('logrotate'), written: fs.existsSync(ROTATE_FILE) && fs.readFileSync(ROTATE_FILE, 'utf8') === rotateText(cfg), text: rotateText(cfg),
        schedule: { active: kv.ActiveState === 'active' || cron, next: kv.NextElapseUSecRealtime || '' }, last: last.length ? Math.max(...last.map((l) => l.time)) : null, files: last.length };
    },
  },
  'metrics.rotationSave': {
    role: 'root',
    schema: v.obj({ frequency: v.oneOf(['daily', 'weekly', 'monthly']), keep: v.int({ min: 1, max: 3650 }), maxSizeMb: v.optional(v.int({ min: 1, max: 100000 }), null), panelKeep: v.int({ min: 1, max: 3650 }) }),
    async handler(cfg, { store, httpError }) {
      if (!await which('logrotate')) throw httpError(409, 'logrotate is not installed on this server');
      await writeRotate(cfg); store.setSetting('log_rotation', cfg);
    },
  },
  'metrics.rotationTimer': { // the system timer that runs logrotate once a day
    role: 'root',
    schema: v.obj({}),
    async handler(_, { httpError }) {
      const r = await run('systemctl', ['enable', '--now', 'logrotate.timer']);
      if (!r.ok) throw httpError(500, r.stderr.trim() || 'The logrotate timer could not be started');
    },
  },
  'metrics.rotateNow': {
    role: 'root',
    schema: v.obj({}),
    async handler(_, { httpError }) {
      if (!fs.existsSync(ROTATE_FILE)) throw httpError(409, 'Save the log rotation settings first');
      const r = await run('logrotate', ['-f', ROTATE_FILE], { timeout: 300000 });
      if (!r.ok) throw httpError(500, `logrotate failed: ${r.stderr.trim().slice(-300)}`);
    },
  },
};

function start({ store }) {
  const guard = (name, fn) => async () => { try { await fn(); } catch (e) { console.error(`[cpd] ${name}: ${e.message}`); } };
  guard('sampler', () => sample(store))();
  setInterval(guard('sampler', () => sample(store)), SAMPLE).unref();
  setInterval(guard('sampler', () => flush(store)), 60000).unref();
  setInterval(guard('sampler', () => prune(store)), 6 * 3600000).unref();
  process.on('exit', () => { try { flush(store); } catch { /* the database is busy or closed */ } });
  let busy = false;
  setInterval(guard('process killer', async () => {
    const cfg = killerConfig(store);
    if (!cfg.enabled || busy) return;
    busy = true; try { await killBad(store, cfg); } finally { busy = false; }
  }), 60000).unref();
  setTimeout(guard('Apache status', setupStatus), 3000).unref();
  setTimeout(guard('log rotation', () => setupRotate(store)), 5000).unref();
}

module.exports = { ops, schema, start };
