'use strict';
const os = require('os');
const fs = require('fs');
const { run, which } = require('../lib/exec');

// Sample /proc/stat in the background to compute CPU usage, and keep a short history.
let last = null;
let cpuPercent = 0;
const history = []; // { t, cpu, mem }
function readCpu() {
  try {
    const line = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0];
    const n = line.trim().split(/\s+/).slice(1).map(Number);
    const idle = n[3] + (n[4] || 0);
    const total = n.reduce((a, b) => a + b, 0);
    return { idle, total };
  } catch { return null; }
}
function memInfo() {
  // MemAvailable is more honest than os.freemem() (which ignores cache).
  try {
    const txt = fs.readFileSync('/proc/meminfo', 'utf8');
    const kb = (k) => Number((txt.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm')) || [])[1] || 0) * 1024;
    const total = kb('MemTotal'); const available = kb('MemAvailable');
    return { total, used: total - available, available, swapTotal: kb('SwapTotal'), swapUsed: kb('SwapTotal') - kb('SwapFree') };
  } catch {
    return { total: os.totalmem(), used: os.totalmem() - os.freemem(), available: os.freemem(), swapTotal: 0, swapUsed: 0 };
  }
}
function sample() {
  const cur = readCpu();
  if (cur && last) {
    const dt = cur.total - last.total; const di = cur.idle - last.idle;
    cpuPercent = dt > 0 ? Math.max(0, Math.min(100, (1 - di / dt) * 100)) : 0;
  }
  last = cur;
  const m = memInfo();
  history.push({ t: Date.now(), cpu: +cpuPercent.toFixed(1), mem: +(m.used / m.total * 100).toFixed(1) });
  if (history.length > 100) history.shift();
}
sample();
setInterval(sample, 3000).unref();

async function disks() {
  const r = await run('df', ['-P', '-B1', '-x', 'tmpfs', '-x', 'devtmpfs', '-x', 'squashfs', '-x', 'overlay', '-x', 'efivarfs']);
  return r.stdout.trim().split('\n').slice(1).map((l) => {
    const p = l.split(/\s+/);
    return { fs: p[0], size: +p[1], used: +p[2], avail: +p[3], mount: p.slice(5).join(' ') };
  }).filter((d) => d.size > 0);
}

async function services() {
  const check = async (name, cmd, args) => {
    const bin = await which(cmd);
    if (!bin) return { name, installed: false };
    const v = await run(cmd, args);
    return { name, installed: true, version: (v.stdout || v.stderr).split('\n')[0].trim().slice(0, 80) };
  };
  return Promise.all([
    check('Node.js', 'node', ['-v']),
    check('Python', 'python3', ['--version']),
    check('PHP', 'php', ['-v']),
    check('MySQL client', 'mysql', ['--version']),
    check('nginx', 'nginx', ['-v']),
    check('Composer', 'composer', ['--version']),
  ]);
}

async function overview() {
  const m = memInfo();
  const nets = Object.entries(os.networkInterfaces())
    .flatMap(([name, addrs]) => addrs.filter((a) => !a.internal).map((a) => ({ name, family: a.family, address: a.address })));
  return {
    hostname: os.hostname(),
    platform: `${os.type()} ${os.release()}`,
    distro: distro(),
    arch: os.arch(),
    uptime: os.uptime(),
    loadavg: os.loadavg(),
    cpus: os.cpus().length,
    cpuModel: (os.cpus()[0] || {}).model,
    cpuPercent: +cpuPercent.toFixed(1),
    memory: m,
    disks: await disks(),
    network: nets,
    history,
  };
}
function distro() {
  try { return (fs.readFileSync('/etc/os-release', 'utf8').match(/^PRETTY_NAME="?([^"\n]+)/m) || [])[1] || ''; } catch { return ''; }
}

module.exports = {
  routes: [
    ['GET', '/api/system/overview', overview],
    ['GET', '/api/system/stats', () => ({ cpuPercent: +cpuPercent.toFixed(1), memory: memInfo(), loadavg: os.loadavg(), uptime: os.uptime(), point: history[history.length - 1] })],
    ['GET', '/api/system/software', services],
  ],
};
