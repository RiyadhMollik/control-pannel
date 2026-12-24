'use strict';
// Server Configuration: Server Time, Configure Cron Jobs (the panel's own jobs), Initial Quota Setup, and Graceful
// Server Reboot.
const fs = require('fs');
const os = require('os');
const path = require('path');
const v = require('../../shared/validate');
const { run, must } = require('../../shared/exec');
const jobs = require('../lib/jobs');
const quota = require('../lib/quota');
const { writeFile, serialize } = require('../lib/safeconf');
const { notify } = require('../lib/notify');
const paths = require('../paths');

const ZONEINFO = '/usr/share/zoneinfo';
const bad = (msg, field) => Object.assign(new Error(msg), { status: 400, field });

// ---------------------------------------------------------------- time
function zones() {
  try {
    return fs.readFileSync(path.join(ZONEINFO, 'tzdata.zi'), 'utf8').split('\n')
      .map((l) => l.split(' ')).map((p) => (p[0] === 'Z' ? p[1] : p[0] === 'L' ? p[2] : null)).filter((z) => z && /^[A-Z]\w*(\/[\w+-]+){0,2}$/.test(z)).sort();
  } catch { return Intl.supportedValuesOf('timeZone'); }
}
function currentZone() {
  try { return fs.realpathSync('/etc/localtime').replace(`${ZONEINFO}/`, ''); } catch { return 'Etc/UTC'; }
}
async function ntp() {
  const r = await run('timedatectl', ['show']);
  const kv = Object.fromEntries(r.stdout.trim().split('\n').map((l) => l.split('=')));
  return { supported: kv.CanNTP === 'yes', enabled: kv.NTP === 'yes', synchronized: kv.NTPSynchronized === 'yes' };
}

// ---------------------------------------------------------------- quotas
async function quotaStatus() {
  const f = await run('findmnt', ['-J', '-T', paths.homeBase, '-o', 'SOURCE,TARGET,FSTYPE,OPTIONS']);
  let m = {}; try { [m] = JSON.parse(f.stdout).filesystems; } catch { /* unknown */ }
  quota.recheck();
  const on = await quota.supported();
  const tools = fs.existsSync('/usr/sbin/setquota') || fs.existsSync('/sbin/setquota');
  const opts = (m.options || '').split(',');
  const st = { mount: m.target || '?', device: m.source || '?', fstype: m.fstype || '?', options: m.options || '', tools, active: on, canEnable: false, reason: '' };
  if (on) st.reason = 'Filesystem quotas are on. Every account limit is enforced by the kernel.';
  else if (!tools) st.reason = 'The "quota" package is not installed.';
  else if (/^ext[234]$/.test(st.fstype)) {
    if (!/^\/dev\//.test(st.device)) st.reason = 'The filesystem is not on a normal disk device.';
    else if (!fstabWith(readFstab(), st.mount)) st.reason = `${st.mount} has no line in /etc/fstab, so the setting could not survive a restart.`;
    else { st.canEnable = true; st.reason = 'This filesystem supports quotas and they can be switched on now, without a restart.'; }
  } else if (st.fstype === 'xfs') {
    st.reason = `XFS only accepts quota options while it is being mounted. Add "uquota" to the options of ${st.mount} in /etc/fstab${st.mount === '/' ? ' and "rootflags=uquota" to the kernel command line' : ''}, then restart the server.`;
  } else st.reason = `The filesystem type "${st.fstype}" does not support user quotas.`;
  if (opts.includes('usrquota') && !on && st.canEnable) st.reason = 'The mount options are in place but quotas are not running yet.';
  return st;
}
function readFstab() { try { return fs.readFileSync('/etc/fstab', 'utf8'); } catch { return ''; } }
// Adds usrquota,grpquota to one mount point's options. Returns null if the mount point is not listed.
function fstabWith(text, mount) {
  let found = false;
  const out = text.split('\n').map((l) => {
    const m = l.match(/^(\s*[^#\s]\S*\s+)(\S+)(\s+\S+\s+)(\S+)(.*)$/);
    if (!m || m[2] !== mount) return l;
    found = true;
    const o = m[4].split(',').filter((x) => !/^(usrquota|grpquota|usrjquota=.*|grpjquota=.*|jqfmt=.*)$/.test(x));
    return `${m[1]}${m[2]}${m[3]}${[...o, 'usrquota', 'grpquota'].join(',')}${m[5]}`;
  }).join('\n');
  return found ? out : null;
}
async function enableQuota(store) {
  const st = await quotaStatus();
  if (st.active) return { log: ['Quotas are already on.'] };
  if (!st.canEnable) throw bad(st.reason);
  return serialize(async () => {
    const log = [];
    const before = readFstab();
    writeFile('/etc/fstab', fstabWith(before, st.mount));
    try {
      const check = await run('findmnt', ['--verify', '--tab-file', '/etc/fstab']);
      if (!check.ok) throw new Error(`the new /etc/fstab was not accepted: ${check.stdout.trim().split('\n').pop()}`);
      await must('mount', ['-o', 'remount,usrquota,grpquota', st.mount], { timeout: 60000 });
      log.push(`Added usrquota,grpquota to ${st.mount}`);
      await must('quotacheck', ['-cugm', st.mount], { timeout: 540000 });
      log.push('Measured the disk usage of every user');
      await must('quotaon', ['-ug', st.mount], { timeout: 60000 });
      log.push('Switched quotas on');
    } catch (e) {
      writeFile('/etc/fstab', before);
      await run('mount', ['-o', 'remount', st.mount]);
      throw bad(`Quotas were not enabled and /etc/fstab was put back: ${e.message}`);
    }
    quota.recheck();
    const { limitsOf } = require('./accounts');
    let n = 0;
    for (const a of store.all('SELECT * FROM accounts')) { if ((await quota.set(a.username, limitsOf(store, a).disk_mb || 0)).mode === 'hard') n++; }
    log.push(`Applied the disk limit of ${n} account(s)`);
    return { log };
  });
}

const ops = {
  'server.time': {
    role: 'root', read: true, schema: v.obj({}),
    async handler() { return { now: Date.now(), local: new Date().toString(), zone: currentZone(), zones: zones(), ntp: await ntp() }; },
  },
  'server.setTimezone': {
    role: 'root', schema: v.obj({ zone: v.str({ max: 64 }) }), target: (a) => a.zone,
    async handler({ zone }) {
      const file = path.join(ZONEINFO, zone);
      if (!zones().includes(zone) || !fs.existsSync(file)) throw bad('Choose a time zone from the list', 'zone');
      const r = await run('timedatectl', ['set-timezone', zone]);
      if (!r.ok) { fs.rmSync('/etc/localtime.cp-new', { force: true }); fs.symlinkSync(file, '/etc/localtime.cp-new'); fs.renameSync('/etc/localtime.cp-new', '/etc/localtime'); }
      if (fs.existsSync('/etc/timezone')) writeFile('/etc/timezone', `${zone}\n`);
      if (currentZone() !== fs.realpathSync(file).replace(`${ZONEINFO}/`, '')) throw new Error('The time zone could not be changed');
      process.env.TZ = zone; // Node reads the zone once; without this the panel's own schedule keeps the old one
      await run('systemctl', ['try-restart', 'cron']);
      return { zone, local: new Date().toString() };
    },
  },
  'server.setNtp': {
    role: 'root', schema: v.obj({ enabled: v.bool() }),
    async handler({ enabled }) {
      if (!(await ntp()).supported) throw bad('This server has no time synchronization service (containers use the clock of their host)');
      await must('timedatectl', ['set-ntp', enabled ? 'true' : 'false']);
      return ntp();
    },
  },
  'server.syncTime': {
    role: 'root', schema: v.obj({}),
    async handler() {
      if (!(await ntp()).supported) throw bad('This server has no time synchronization service (containers use the clock of their host)');
      for (const u of ['chrony', 'systemd-timesyncd']) {
        if ((await run('systemctl', ['is-enabled', u])).ok) { await must('systemctl', ['restart', u]); return { unit: u }; }
      }
      throw bad('No time synchronization service is enabled');
    },
  },

  'server.jobs': { role: 'root', read: true, schema: v.obj({}), handler() { return { jobs: jobs.list(), zone: currentZone() }; } },
  'server.setJob': {
    role: 'root', schema: v.obj({ id: v.str({ re: /^[a-z_]{1,40}$/ }), schedule: v.str({ min: 9, max: 100 }), enabled: v.bool() }), target: (a) => a.id,
    handler({ id, schedule, enabled }) { return jobs.configure(id, { schedule, enabled }); },
  },
  'server.runJob': {
    role: 'root', schema: v.obj({ id: v.str({ re: /^[a-z_]{1,40}$/ }) }), target: (a) => a.id,
    handler({ id }) { return jobs.runNow(id); },
  },

  'server.quota': { role: 'root', read: true, schema: v.obj({}), async handler(_, { store }) { return { ...await quotaStatus(), accounts: store.get('SELECT COUNT(*) n FROM accounts').n }; } },
  'server.enableQuota': { role: 'root', schema: v.obj({}), handler(_, { store }) { return enableQuota(store); } },

  'server.rebootInfo': {
    role: 'root', read: true, schema: v.obj({}),
    async handler() {
      const who = await run('who', []);
      let required = false; try { required = fs.existsSync('/run/reboot-required'); } catch { /* no */ }
      return { hostname: os.hostname(), uptime: os.uptime(), users: who.stdout.trim().split('\n').filter(Boolean), required, busy: jobs.list().filter((j) => j.running).map((j) => j.title) };
    },
  },
  'server.reboot': {
    role: 'root', schema: v.obj({ confirm: v.str({ max: 253 }) }),
    async handler({ confirm }, { store, actor }) {
      if (confirm !== os.hostname()) throw bad('Type the server hostname exactly to confirm', 'confirm');
      await notify(store, 'reboot', { subject: 'The server is restarting', body: `Requested by ${actor.name} from ${actor.ip || 'the command line'}.` });
      // Give the reply time to reach the browser. systemctl stops every service in order, so nothing is cut off.
      setTimeout(() => { run('systemctl', ['reboot']).then((r) => { if (!r.ok) console.error('[cpd] reboot:', r.stderr); }); }, 2000);
      return { seconds: 2 };
    },
  },
};

function start({ store }) {
  jobs.register({
    id: 'prune_logs', title: 'Remove old audit log entries', schedule: '15 4 * * *', help: 'Keeps the number of days set in Tweak Settings.',
    fn: (st) => {
      const days = st.setting('audit_days', 365);
      const n = days ? st.run('DELETE FROM audit WHERE time < ?', Date.now() - days * 86400000).changes : 0;
      return `Removed ${n} entries`;
    },
  });
  jobs.register({
    id: 'disk_check', title: 'Check for full disks', schedule: '10 * * * *', help: 'Sends the "disk is almost full" notification.',
    fn: async (st) => {
      const limit = st.setting('disk_alert_percent', 90);
      const full = (await require('./system').disks()).filter((d) => d.used / (d.used + d.avail) * 100 >= limit);
      for (const d of full) await notify(st, 'disk_full', { subject: `${d.mount} is ${Math.floor(d.used / (d.used + d.avail) * 100)}% full`, body: `Free space: ${Math.floor(d.avail / 1048576)} MB of ${Math.floor(d.size / 1048576)} MB.`, repeatAfter: 86400000 });
      return full.length ? `Above ${limit}%: ${full.map((d) => d.mount).join(', ')}` : `All disks are below ${limit}%`;
    },
  });
  jobs.start(store);
}

module.exports = { ops, start, schema: jobs.schema, fstabWith, currentZone };
