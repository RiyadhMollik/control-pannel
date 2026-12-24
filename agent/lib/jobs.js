'use strict';
// The panel's own scheduled jobs. A module registers a job once; root can change its schedule, switch
// it off or run it now (Configure Cron Jobs). Schedules are normal five-field cron expressions.
const JOBS = new Map();
const running = new Set();
let store = null;

const FIELDS = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
function parseField(text, [lo, hi]) {
  const out = new Set();
  for (const part of text.split(',')) {
    const m = part.match(/^(\*|\d{1,2}(?:-\d{1,2})?)(?:\/(\d{1,2}))?$/);
    if (!m) return null;
    const step = m[2] === undefined ? 1 : Number(m[2]);
    let a = lo; let b = hi;
    if (m[1] !== '*') { const [x, y] = m[1].split('-').map(Number); a = x; b = y === undefined ? (m[2] === undefined ? x : hi) : y; }
    if (!step || a < lo || b > hi || a > b) return null;
    for (let i = a; i <= b; i += step) out.add(i);
  }
  return out;
}
function parse(expr) {
  const f = String(expr).trim().split(/\s+/);
  if (f.length !== 5) return null;
  const sets = f.map((x, i) => parseField(x, FIELDS[i]));
  if (sets.some((s) => !s)) return null;
  if (sets[4].has(7)) sets[4].add(0);
  return { sets, domAny: f[2].startsWith('*'), dowAny: f[4].startsWith('*') };
}
function matches(p, d) {
  const [mi, h, dom, mon, dow] = p.sets;
  if (!mi.has(d.getMinutes()) || !h.has(d.getHours()) || !mon.has(d.getMonth() + 1)) return false;
  const a = dom.has(d.getDate()); const b = dow.has(d.getDay());
  return p.domAny || p.dowAny ? a && b : a || b; // classic cron: both given means either
}
function next(expr, from = Date.now()) {
  const p = parse(expr); if (!p) return null;
  const d = new Date(from); d.setSeconds(0, 0);
  for (let i = 0; i < 60 * 24 * 62; i++) { d.setMinutes(d.getMinutes() + 1); if (matches(p, d)) return d.getTime(); }
  return null;
}

function register(job) { JOBS.set(job.id, job); }
function state(id) { return (store && store.get('SELECT * FROM panel_jobs WHERE id = ?', id)) || {}; }
function view(job) {
  const s = state(job.id);
  const schedule = s.schedule || job.schedule; const enabled = s.enabled === undefined || s.enabled === null ? true : !!s.enabled;
  return { id: job.id, title: job.title, help: job.help || '', schedule, defaultSchedule: job.schedule, enabled, running: running.has(job.id),
    lastStart: s.last_start || null, lastEnd: s.last_end || null, lastOk: s.last_ok === null || s.last_ok === undefined ? null : !!s.last_ok, lastMessage: s.last_message || '',
    next: enabled ? next(schedule) : null };
}
const list = () => [...JOBS.values()].map(view);

async function runNow(id) {
  const job = JOBS.get(id);
  if (!job) throw Object.assign(new Error('No such job'), { status: 404 });
  if (running.has(id)) throw Object.assign(new Error('That job is already running'), { status: 409 });
  running.add(id);
  const t = Date.now();
  store.run('INSERT INTO panel_jobs (id, last_start) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET last_start = excluded.last_start, last_end = NULL', id, t);
  let ok = 1; let msg = '';
  try { const r = await job.fn(store); msg = typeof r === 'string' ? r : ''; } catch (e) { ok = 0; msg = e.message; }
  running.delete(id);
  store.run('UPDATE panel_jobs SET last_end = ?, last_ok = ?, last_message = ? WHERE id = ?', Date.now(), ok, msg.slice(0, 2000), id);
  return view(job);
}
function configure(id, { schedule, enabled }) {
  const job = JOBS.get(id);
  if (!job) throw Object.assign(new Error('No such job'), { status: 404 });
  if (!parse(schedule) || !next(schedule)) throw Object.assign(new Error('Enter a schedule like "30 3 * * *" (minute hour day month weekday)'), { status: 400, field: 'schedule' });
  store.run('INSERT INTO panel_jobs (id, schedule, enabled) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET schedule = excluded.schedule, enabled = excluded.enabled', id, schedule.trim().replace(/\s+/g, ' '), enabled ? 1 : 0);
  return view(job);
}

let last = 0;
function start(st) {
  if (store) return;
  store = st;
  setInterval(() => {
    const minute = Math.floor(Date.now() / 60000);
    if (minute === last) return;
    last = minute;
    const now = new Date();
    for (const job of JOBS.values()) {
      const s = state(job.id);
      if (s.enabled === 0 || running.has(job.id)) continue;
      const p = parse(s.schedule || job.schedule);
      if (p && matches(p, now)) runNow(job.id).catch((e) => console.error(`[cpd] job ${job.id}:`, e.message));
    }
  }, 5000).unref();
}

const schema = `CREATE TABLE IF NOT EXISTS panel_jobs (id TEXT PRIMARY KEY, schedule TEXT, enabled INTEGER,
  last_start INTEGER, last_end INTEGER, last_ok INTEGER, last_message TEXT);`;

module.exports = { register, list, runNow, configure, start, parse, next, schema };
