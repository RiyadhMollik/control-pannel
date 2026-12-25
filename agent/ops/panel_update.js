'use strict';
// Upgrade the panel itself from its public repository. Only a commit that builds on the installed one is
// accepted, and only the exact commit the administrator was shown.
const fs = require('fs');
const path = require('path');
const v = require('../../shared/validate');
const { run } = require('../../shared/exec');
const paths = require('../paths');

const REPO = process.env.CP_UPDATE_REPO || 'https://github.com/RiyadhMollik/control-pannel.git'; // the variable is for tests; only root can set it
const DIR = path.join(paths.data, 'update'); const GIT = path.join(DIR, 'repo.git');
const APP = path.join(__dirname, '..', '..'); const UNIT = 'cp-panel-update';
const SHA = /^[0-9a-f]{40}$/;
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const installed = () => { const c = read(path.join(APP, 'COMMIT')).trim(); return SHA.test(c) ? c : null; };
const branch = (store) => store.setting('panel_update_branch', 'main');
const git = (args, timeout = 30000) => run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=', `--git-dir=${GIT}`, ...args],
  { timeout, env: { HOME: DIR, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: process.env.CP_UPDATE_REPO ? 'file:https' : 'https' } });
const running = async () => (await run('systemctl', ['is-active', `${UNIT}.service`])).stdout.trim() === 'active';

// What the branch offers compared with the installed version.
async function look(store, httpError) {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 }); const b = branch(store);
  if (!fs.existsSync(path.join(GIT, 'HEAD'))) { const i = await run('git', ['init', '-q', '--bare', GIT]); if (!i.ok) throw httpError(500, 'The update folder could not be prepared'); }
  const f = await git(['fetch', '-q', '--no-tags', '--prune', REPO, `+refs/heads/${b}:refs/heads/update`], 120000);
  if (!f.ok) throw httpError(502, /couldn't find remote ref/i.test(f.stderr) ? `There is no branch called ${b}` : `The repository could not be reached: ${f.stderr.trim().split('\n').pop().slice(0, 200)}`);
  const head = (await git(['rev-parse', 'refs/heads/update'])).stdout.trim(); const have = installed();
  if (!SHA.test(head)) throw httpError(502, 'The repository gave no usable answer');
  const out = { branch: b, latest: head, changes: [], state: 'new' };
  const has = await git(['cat-file', '-e', `${head}:agent/ops/panel_update.js`]);
  if (head === have) out.state = 'current';
  else if (!has.ok) out.state = 'older';
  else if (have) {
    if (!(await git(['cat-file', '-e', `${have}^{commit}`])).ok) out.state = 'unknown';
    else if (!(await git(['merge-base', '--is-ancestor', have, head])).ok) out.state = 'older';
  } else out.state = 'unknown';
  const range = out.state === 'new' ? `${have}..${head}` : head;
  out.changes = (await git(['log', '--max-count=50', '--format=%H%x1f%ct%x1f%s', range])).stdout.trim().split('\n').filter(Boolean)
    .map((l) => { const [id, t, subject] = l.split('\x1f'); return { id, time: Number(t) * 1000, subject }; });
  return out;
}

const ops = {
  'panelupdate.status': {
    role: 'root', read: true, schema: v.obj({}),
    async handler(_, { store }) {
      let last = null; try { last = JSON.parse(read(path.join(DIR, 'status.json'))); } catch { /* never updated */ }
      const active = await running();
      if (last && last.state === 'running' && !active) last.state = 'failed'; // the server went down in the middle
      return { version: require('../../shared/features').VERSION, commit: installed(), branch: branch(store), running: active, last, log: read(path.join(DIR, 'log')).slice(-60000) };
    },
  },
  'panelupdate.check': { role: 'root', read: true, schema: v.obj({}), handler: (_, { store, httpError }) => look(store, httpError) },
  'panelupdate.setBranch': {
    role: 'root', schema: v.obj({ branch: v.str({ re: /^(?!.*(\.\.|\/\/|\.lock$))[A-Za-z0-9][A-Za-z0-9._/-]{0,99}(?<![./])$/ }) }), target: (a) => a.branch,
    handler({ branch: b }, { store }) { store.setSetting('panel_update_branch', b); },
  },
  'panelupdate.run': {
    role: 'root', schema: v.obj({ commit: v.str({ re: SHA }), force: v.optional(v.bool(), false) }), target: (a) => a.commit.slice(0, 10),
    async handler({ commit, force }, { store, httpError }) {
      if (await running()) throw httpError(409, 'An update is already running');
      const busy = store.get('SELECT 1 FROM backup_runs WHERE finished IS NULL AND started > ?', Date.now() - 12 * 3600000);
      if (busy) throw httpError(409, 'A backup is running. Try again when it has finished.');
      const now = await look(store, httpError);
      if (now.latest !== commit) throw httpError(409, 'A newer version was published meanwhile. Check for updates again.');
      if (now.state === 'current') throw httpError(409, 'This version is already installed');
      if (now.state === 'older') throw httpError(409, 'The installed version is newer than this one, or not part of it. Going back could damage the panel\'s data.');
      if (now.state === 'unknown' && !force) throw httpError(409, 'It is not known which version is installed. Confirm that you want to replace it.');
      const free = fs.statfsSync(DIR); if (free.bavail * free.bsize < 1024 ** 3) throw httpError(409, 'At least 1 GB of free disk space is needed');
      fs.writeFileSync(path.join(DIR, 'log'), '', { mode: 0o600 }); fs.writeFileSync(path.join(DIR, 'panel-update.sh'), fs.readFileSync(path.join(__dirname, '..', 'helper', 'panel-update.sh')), { mode: 0o700 });
      await run('systemctl', ['reset-failed', `${UNIT}.service`]);
      const r = await run('systemd-run', ['--quiet', '--collect', `--unit=${UNIT}`, '--property=RuntimeMaxSec=3600', '--', '/bin/bash', '-p', path.join(DIR, 'panel-update.sh'), commit]);
      if (!r.ok) throw httpError(500, `The update could not be started: ${r.stderr.trim().slice(0, 200)}`);
    },
  },
};
module.exports = { ops };
