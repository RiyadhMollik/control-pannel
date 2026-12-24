'use strict';
// Update Preferences: which system package updates are installed automatically, and when.
const v = require('../../shared/validate');
const { run } = require('../../shared/exec');
const jobs = require('../lib/jobs');
const { notify } = require('../lib/notify');

const PKG = /^[a-z0-9][a-z0-9+.-]{0,99}$/;
const APT = ['-q', '-o', 'DPkg::Lock::Timeout=300'];
const config = (store) => ({ mode: 'notify', exclude: [], ...store.setting('updates', {}) });

// apt runs in its own systemd unit: an update that restarts the agent must not kill dpkg half way.
async function apt(args) {
  return run('systemd-run', ['--quiet', '--wait', '--collect', '--pipe', '--service-type=exec', '-E', 'DEBIAN_FRONTEND=noninteractive', '-E', 'LC_ALL=C', 'apt-get', ...APT, ...args], { timeout: 3600000 });
}
// Lines look like: Inst libssl3 [3.0.13-0ubuntu3] (3.0.13-0ubuntu3.4 Ubuntu:24.04/noble-security [amd64])
function parseInst(text) {
  return text.split('\n').map((l) => l.match(/^Inst (\S+) \[([^\]]+)\] \((\S+) ([^[)]*)/)).filter(Boolean)
    .map((m) => ({ name: m[1], from: m[2], to: m[3], security: /-security\b/.test(m[4]) }));
}
async function available() {
  const r = await run('apt-get', ['-s', '-q', 'upgrade'], { timeout: 120000 });
  if (!r.ok) throw new Error(r.stderr.trim().split('\n')[0] || 'apt-get failed');
  return parseInst(r.stdout);
}

async function runUpdates(store) {
  const c = config(store);
  if (c.mode === 'never') return 'Automatic updates are off';
  const u = await apt(['update']);
  if (!u.ok) throw new Error(`The package lists could not be refreshed: ${(u.stderr || u.stdout).trim().split('\n').pop()}`);
  const all = (await available()).filter((p) => !c.exclude.includes(p.name));
  if (!all.length) return 'The system is up to date';
  const chosen = c.mode === 'all' ? all : c.mode === 'security' ? all.filter((p) => p.security) : [];
  const line = (p) => `${p.name} ${p.from} -> ${p.to}${p.security ? ' (security)' : ''}`;
  if (chosen.length) {
    const r = await apt(['-y', '--only-upgrade', '-o', 'Dpkg::Options::=--force-confdef', '-o', 'Dpkg::Options::=--force-confold', 'install', ...chosen.map((p) => p.name)]);
    if (!r.ok) {
      await notify(store, 'updates', { subject: 'Automatic updates failed', body: (r.stderr || r.stdout).trim().split('\n').slice(-20).join('\n') });
      throw new Error(`Installing updates failed: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
    }
    await notify(store, 'updates', { subject: `${chosen.length} system update(s) installed`, body: chosen.map(line).join('\n') });
  }
  const left = all.filter((p) => !chosen.includes(p));
  if (left.length) await notify(store, 'updates', { subject: `${left.length} system update(s) available`, body: left.map(line).join('\n'), repeatAfter: 6 * 86400000 });
  return `Installed ${chosen.length}, waiting ${left.length}`;
}

const ops = {
  'updates.prefs': {
    role: 'root', read: true, schema: v.obj({}),
    async handler(_, { store }) {
      const pending = await available().catch(() => null);
      return { ...config(store), pending, job: jobs.list().find((j) => j.id === 'system_updates') };
    },
  },
  'updates.setPrefs': {
    role: 'root',
    schema: v.obj({ mode: v.oneOf(['never', 'notify', 'security', 'all']), exclude: v.optional(v.arr(v.str({ re: PKG }), { max: 200 }), []), schedule: v.str({ min: 9, max: 100 }) }),
    handler({ mode, exclude, schedule }, { store }) {
      jobs.configure('system_updates', { schedule, enabled: mode !== 'never' });
      store.setSetting('updates', { mode, exclude });
    },
  },
};
function start() {
  jobs.register({ id: 'system_updates', title: 'Check for and install system updates', schedule: '20 5 * * *', help: 'What it installs is set in Update Preferences.', fn: runUpdates });
}

module.exports = { ops, start, parseInst };
