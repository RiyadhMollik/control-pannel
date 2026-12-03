'use strict';
// Background jobs (installs, backups, restores) with a live log the UI polls.
const crypto = require('crypto');
const path = require('path');
const { runLogged } = require('./exec');
const { httpError } = require('./safePath');

const tasks = new Map();
function startTask(label, fn, owner) {
  const id = crypto.randomBytes(8).toString('hex');
  const t = { id, label, owner, lines: [], done: false, ok: null, started: Date.now() };
  tasks.set(id, t);
  const log = (l) => { t.lines.push(String(l)); if (t.lines.length > 2000) t.lines.shift(); };
  Promise.resolve().then(() => fn(log)).then(() => { t.ok = true; log('✔ Done'); })
    .catch((e) => { t.ok = false; log(`✘ ${e.message}`); })
    .finally(() => { t.done = true; setTimeout(() => tasks.delete(id), 30 * 60 * 1000).unref(); });
  return { task: id };
}
async function step(log, cmd, args, opts) {
  log(`$ ${[cmd, ...args].join(' ')}`);
  const ok = await runLogged(cmd, args, opts, log);
  if (!ok) throw new Error(`${path.basename(cmd)} failed`);
}
function running(owner) { return [...tasks.values()].filter((t) => !t.done && (!owner || t.owner === owner)).map((t) => ({ id: t.id, label: t.label })); }

module.exports = {
  startTask, step, running,
  routes: [
    ['GET', '/api/tasks/get', ({ query, session }) => {
      const t = tasks.get(query.id);
      if (!t || (t.owner && t.owner !== session.username && session.user.role !== 'admin')) throw httpError(404, 'Task not found');
      return { ...t, lines: t.lines.slice(Number(query.from) || 0), total: t.lines.length };
    }],
  ],
};
