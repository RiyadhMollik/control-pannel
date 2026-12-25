'use strict';
// Runs programs as a hosting account inside a transient systemd unit: own cgroup (so everything it
// starts can be limited and killed as one), no way to gain privileges, only the account's own groups.
const { spawn } = require('child_process');
const crypto = require('crypto');
const { run, runLogged } = require('../../shared/exec');
const linux = require('./linux');

const PATH = '/usr/local/bin:/usr/bin:/bin';
const unitName = (kind) => `cp-${kind}-${crypto.randomBytes(8).toString('hex')}`;

// account null = root (admin terminal only).
function args(account, unit, argv, { cwd, env = {}, props = {}, memoryMb = 1024, tasks = 200, jail = false } = {}) {
  const out = ['--quiet', '--pipe', '--wait', '--collect', `--unit=${unit}`, '--property=KillMode=control-group', '--property=TimeoutStopSec=5'];
  const e = { LANG: 'C.UTF-8', ...env };
  if (account) {
    const id = linux.ids(account);
    if (!id || id.uid < 1000) throw Object.assign(new Error('No such account'), { status: 404 });
    const home = linux.homeOf(account);
    out.push(`--uid=${id.uid}`, `--gid=${id.gid}`, `--working-directory=${cwd || home}`,
      // The jail is built by bwrap, which is setuid root and then takes these rights away itself.
      ...(jail ? [] : ['--property=NoNewPrivileges=yes', '--property=CapabilityBoundingSet=', '--property=RestrictSUIDSGID=yes']), '--property=UMask=0022',
      `--property=MemoryMax=${memoryMb}M`, `--property=MemorySwapMax=0`, `--property=TasksMax=${tasks}`, '--property=CPUQuota=100%');
    Object.assign(e, { HOME: home, USER: account, LOGNAME: account, PATH, ...env });
  } else {
    out.push(`--working-directory=${cwd || '/root'}`);
    Object.assign(e, { HOME: '/root', USER: 'root', LOGNAME: 'root', PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', ...env });
  }
  for (const [k, v] of Object.entries(props)) out.push(`--property=${k}=${v}`);
  for (const [k, v] of Object.entries(e)) out.push(`--setenv=${k}=${v}`);
  return [...out, '--', ...argv];
}
const ENV = { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' };

function spawnConfined(account, kind, argv, opts) {
  const unit = unitName(kind);
  const child = spawn('systemd-run', args(account, unit, argv, opts), { env: ENV, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stop = async () => { await run('systemctl', ['kill', '--signal=SIGKILL', `${unit}.service`]); await run('systemctl', ['stop', `${unit}.service`], { timeout: 15000 }); };
  return child;
}
// Output line by line; resolves true on exit code 0.
function logConfined(account, kind, argv, opts, onLine) {
  return runLogged('systemd-run', args(account, unitName(kind), argv, { ...opts, props: { RuntimeMaxSec: 1200, ...(opts && opts.props) } }), {}, onLine);
}
async function runConfined(account, kind, argv, opts = {}) {
  return run('systemd-run', args(account, unitName(kind), argv, { ...opts, props: { RuntimeMaxSec: 600, ...opts.props } }), { timeout: 610000, input: opts.input });
}

module.exports = { spawnConfined, logConfined, runConfined };
