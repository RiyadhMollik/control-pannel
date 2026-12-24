'use strict';
// Disk quotas. Uses real filesystem quotas (setquota) when the filesystem holding /home has them
// enabled; otherwise quotas are "soft": usage is measured periodically and enforced by the panel.
const { run } = require('../../shared/exec');
const paths = require('../paths');

let cached = null;
async function supported() {
  if (cached !== null) return cached;
  const r = await run('quotaon', ['-p', '-u', paths.homeBase]);
  cached = /is on/.test(r.stdout + r.stderr);
  return cached;
}
// mb = 0 means unlimited.
async function set(user, mb) {
  if (!(await supported())) return { mode: 'soft' };
  const kb = mb > 0 ? mb * 1024 : 0;
  const r = await run('setquota', ['-u', user, String(kb), String(kb), '0', '0', paths.homeBase]);
  return { mode: r.ok ? 'hard' : 'soft' };
}

module.exports = { supported, set, recheck: () => { cached = null; } };
