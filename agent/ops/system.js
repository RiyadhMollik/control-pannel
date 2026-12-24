'use strict';
const os = require('os');
const fs = require('fs');
const v = require('../../shared/validate');
const { run } = require('../../shared/exec');

// ---------- CPU sampling ----------
let last = null; let cpuPercent = 0; const history = [];
function readCpu() {
  try {
    const n = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
    return { idle: n[3] + (n[4] || 0), total: n.reduce((a, b) => a + b, 0) };
  } catch { return null; }
}
function memInfo() {
  try {
    const t = fs.readFileSync('/proc/meminfo', 'utf8');
    const kb = (k) => Number((t.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm')) || [])[1] || 0) * 1024;
    const total = kb('MemTotal'); const avail = kb('MemAvailable');
    return { total, used: total - avail, available: avail, swapTotal: kb('SwapTotal'), swapUsed: kb('SwapTotal') - kb('SwapFree') };
  } catch { return { total: os.totalmem(), used: os.totalmem() - os.freemem(), available: os.freemem(), swapTotal: 0, swapUsed: 0 }; }
}
function sample() {
  const c = readCpu();
  if (c && last) { const dt = c.total - last.total; cpuPercent = dt > 0 ? Math.max(0, Math.min(100, (1 - (c.idle - last.idle) / dt) * 100)) : 0; }
  last = c;
  const m = memInfo();
  history.push({ t: Date.now(), cpu: +cpuPercent.toFixed(1), mem: +(m.used / m.total * 100).toFixed(1) });
  if (history.length > 120) history.shift();
}

// Containers mount single files such as /etc/hosts; those are not disks.
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
async function disks() {
  const r = await run('df', ['-P', '-B1', '-x', 'tmpfs', '-x', 'devtmpfs', '-x', 'squashfs', '-x', 'overlay', '-x', 'efivarfs']);
  const out = r.stdout.trim().split('\n').slice(1).map((l) => { const p = l.split(/\s+/); return { fs: p[0], size: +p[1], used: +p[2], avail: +p[3], mount: p.slice(5).join(' ') }; }).filter((d) => d.size > 0 && isDir(d.mount));
  if (out.length) return out;
  // Containers: df may only show overlay; fall back to /.
  const s = fs.statfsSync('/');
  return [{ fs: 'rootfs', size: s.blocks * s.bsize, used: (s.blocks - s.bfree) * s.bsize, avail: s.bavail * s.bsize, mount: '/' }];
}
function distro() { try { return (fs.readFileSync('/etc/os-release', 'utf8').match(/^PRETTY_NAME="?([^"\n]+)/m) || [])[1] || ''; } catch { return ''; } }
function primaryIp() {
  for (const addrs of Object.values(os.networkInterfaces())) for (const a of addrs) if (a.family === 'IPv4' && !a.internal) return a.address;
  return '127.0.0.1';
}

// ---------- services ----------
// The fixed set of services the admin panel can show and restart. Never a free-form unit name.
const SERVICES = {
  nginx: { label: 'nginx (web front end)', unit: 'nginx' },
  apache: { label: 'Apache (PHP back end)', unit: 'apache2' },
  'php-fpm': { label: 'PHP-FPM', unit: null }, // expanded to every installed php*-fpm
  mysql: { label: 'MySQL', unit: 'mysql' },
  postfix: { label: 'Mail transfer (Postfix)', unit: 'postfix' },
  dovecot: { label: 'IMAP/POP3 (Dovecot)', unit: 'dovecot' },
  opendkim: { label: 'DKIM signing (OpenDKIM)', unit: 'opendkim' },
  spamd: { label: 'Spam filter (SpamAssassin)', unit: 'spamd' },
  named: { label: 'DNS (BIND)', unit: 'named' },
  ftpd: { label: 'FTP (Pure-FTPd)', unit: 'pure-ftpd' },
  sshd: { label: 'SSH', unit: 'ssh' },
  cron: { label: 'Cron', unit: 'cron' },
  clamav: { label: 'Antivirus (ClamAV)', unit: 'clamav-daemon' },
  'cp-web': { label: 'Panel web service', unit: 'cp-web' },
};
async function phpFpmUnits() {
  const r = await run('systemctl', ['list-unit-files', '--type=service', '--no-legend', 'php*-fpm.service']);
  return r.stdout.split('\n').map((l) => l.split(/\s+/)[0]).filter((u) => /^php\d\.\d-fpm\.service$/.test(u)).map((u) => u.replace('.service', ''));
}
async function unitState(unit) {
  const r = await run('systemctl', ['show', unit, '--no-pager', '-p', 'LoadState,ActiveState,SubState,UnitFileState,ActiveEnterTimestamp,MainPID']);
  const kv = Object.fromEntries(r.stdout.trim().split('\n').map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)]; }));
  return { installed: kv.LoadState === 'loaded', active: kv.ActiveState, sub: kv.SubState, enabled: kv.UnitFileState, since: kv.ActiveEnterTimestamp || '', pid: Number(kv.MainPID) || 0 };
}
async function listServices() {
  const out = [];
  for (const [key, s] of Object.entries(SERVICES)) {
    if (key === 'php-fpm') {
      for (const u of await phpFpmUnits()) out.push({ key: u, label: `PHP-FPM ${u.match(/\d\.\d/)[0]}`, unit: u, ...await unitState(u) });
    } else out.push({ key, label: s.label, unit: s.unit, ...await unitState(s.unit) });
  }
  return out;
}

const ops = {
  'system.overview': {
    role: 'admin', read: true,
    schema: v.obj({}),
    async handler(_, { store, actor }) {
      const m = memInfo();
      const all = actor.role === 'root'; const mine = all ? [] : [actor.name]; // a reseller sees the totals of their own accounts
      const count = (sql, own) => store.get(`${sql}${all ? '' : ` ${own}`}`, ...mine).n;
      return {
        hostname: os.hostname(), distro: distro(), kernel: `${os.type()} ${os.release()}`, arch: os.arch(),
        uptime: os.uptime(), loadavg: os.loadavg(), cpus: os.cpus().length, cpuModel: (os.cpus()[0] || {}).model,
        cpuPercent: +cpuPercent.toFixed(1), memory: m, disks: await disks(), ip: store.setting('shared_ip', primaryIp()),
        history,
        counts: {
          accounts: count('SELECT COUNT(*) n FROM accounts', 'WHERE owner = ?'),
          suspended: count('SELECT COUNT(*) n FROM accounts WHERE suspended = 1', 'AND owner = ?'),
          domains: count('SELECT COUNT(*) n FROM domains', 'WHERE account IN (SELECT username FROM accounts WHERE owner = ?)'),
          packages: count('SELECT COUNT(*) n FROM packages', 'WHERE owner = ?'),
        },
      };
    },
  },
  'system.stats': {
    role: 'any', read: true,
    schema: v.obj({}),
    handler() { return { cpuPercent: +cpuPercent.toFixed(1), memory: memInfo(), loadavg: os.loadavg(), uptime: os.uptime(), point: history[history.length - 1] }; },
  },
  'system.services': {
    role: 'admin', read: true,
    schema: v.obj({}),
    handler: listServices,
  },
  'system.service': {
    role: 'root',
    schema: v.obj({ unit: v.str({ re: /^[a-z0-9.@-]{1,64}$/ }), action: v.oneOf(['start', 'stop', 'restart', 'reload', 'enable', 'disable']) }),
    target: (a) => a.unit,
    async handler({ unit, action }, { httpError }) {
      // Only units from the fixed list (or php*-fpm) can be touched.
      const allowed = Object.values(SERVICES).map((s) => s.unit).filter(Boolean);
      if (!allowed.includes(unit) && !/^php\d\.\d-fpm$/.test(unit)) throw httpError(400, 'That service is not managed by the panel');
      if (unit === 'cp-web' && action === 'stop') throw httpError(400, 'Stopping the panel would lock you out');
      const r = await run('systemctl', [action, unit], { timeout: 60000 });
      if (!r.ok) throw httpError(500, (r.stderr || r.stdout).trim() || `systemctl ${action} ${unit} failed`);
      return unitState(unit);
    },
  },
  'system.processes': {
    role: 'root', read: true,
    schema: v.obj({}),
    async handler() {
      const r = await run('ps', ['-eo', 'pid=,ppid=,user:32=,pcpu=,pmem=,rss=,etimes=,stat=,args=', '--sort=-pcpu']);
      return r.stdout.split('\n').filter(Boolean).slice(0, 400).map((l) => {
        const m = l.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
        return m && { pid: +m[1], ppid: +m[2], user: m[3], cpu: +m[4], mem: +m[5], rss: +m[6] * 1024, elapsed: +m[7], stat: m[8], cmd: m[9] };
      }).filter(Boolean);
    },
  },
  'system.kill': {
    role: 'root',
    schema: v.obj({ pid: v.int({ min: 2, max: 4194304 }), signal: v.optional(v.oneOf(['SIGTERM', 'SIGKILL']), 'SIGTERM') }),
    target: (a) => String(a.pid),
    handler({ pid, signal }, { httpError }) {
      if (pid === process.pid) throw httpError(400, 'That is the panel agent');
      try { process.kill(pid, signal); } catch (e) { throw httpError(e.code === 'ESRCH' ? 404 : 500, e.code === 'ESRCH' ? 'No such process' : e.message); }
    },
  },
};

function start() { sample(); setInterval(sample, 3000).unref(); }

module.exports = { ops, start, primaryIp, memInfo, disks, listServices, unitState };
