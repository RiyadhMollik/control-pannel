'use strict';
// Long jobs started from a page (installing dependencies, for example). The page gets an id and reads
// the output while the job runs. Kept in memory only: a finished job is dropped after an hour.
const crypto = require('crypto');

const tasks = new Map();
const MAX_LINES = 2000;

// fn(log) does the work and returns true/false; a throw is logged and counts as failure.
function start(owner, title, fn) {
  if ([...tasks.values()].some((t) => t.owner === owner && t.running)) throw Object.assign(new Error('Another job of yours is still running. Wait for it to finish.'), { status: 409 });
  for (const [id, t] of tasks) if (!t.running && Date.now() - t.ended > 3600000) tasks.delete(id);
  const t = { id: crypto.randomBytes(12).toString('hex'), owner, title, lines: [], dropped: 0, running: true, ok: null, started: Date.now(), ended: null };
  tasks.set(t.id, t);
  const log = (l) => { t.lines.push(String(l).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').slice(0, 1000)); if (t.lines.length > MAX_LINES) { t.lines.shift(); t.dropped++; } };
  Promise.resolve().then(() => fn(log)).then((ok) => { t.ok = ok !== false; }, (e) => { log(`Error: ${e.message}`); t.ok = false; })
    .finally(() => { t.running = false; t.ended = Date.now(); });
  return { task: t.id };
}
function get(owner, id) {
  const t = tasks.get(id);
  if (!t || t.owner !== owner) throw Object.assign(new Error('No such job'), { status: 404 });
  return { title: t.title, running: t.running, ok: t.ok, started: t.started, ended: t.ended, log: (t.dropped ? `… ${t.dropped} earlier lines …\n` : '') + t.lines.join('\n') };
}
module.exports = { start, get };
