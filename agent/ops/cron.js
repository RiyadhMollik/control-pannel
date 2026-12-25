'use strict';
// Cron Jobs: the account's own crontab. Jobs are edited line by line; lines the panel does not
// understand (comments, variables) are kept as they are.
const v = require('../../shared/validate');
const { run, must } = require('../../shared/exec');

const FIELD = [['minute', 0, 59], ['hour', 0, 23], ['day', 1, 31], ['month', 1, 12, ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']],
  ['weekday', 0, 7, ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']]];
const NICK = /^@(reboot|yearly|annually|monthly|weekly|daily|midnight|hourly)$/;
const MAX_JOBS = 200;

function validField([name, lo, hi, names], text) {
  const num = (s) => { const n = names ? names.indexOf(s.toLowerCase()) : -1; return n >= 0 ? n + lo : /^\d{1,2}$/.test(s) ? Number(s) : NaN; };
  for (const part of text.split(',')) {
    const m = part.match(/^(\*|[A-Za-z0-9]{1,3}(?:-[A-Za-z0-9]{1,3})?)(?:\/(\d{1,2}))?$/);
    if (!m) return false;
    if (m[2] !== undefined && (Number(m[2]) < 1 || Number(m[2]) > hi)) return false;
    if (m[1] === '*') continue;
    const [a, b] = m[1].split('-').map(num);
    if (!(a >= lo && a <= hi)) return false;
    if (m[1].includes('-') ? !(b >= a && b <= hi) : m[2] !== undefined) return false;
  }
  return !!name;
}
function parse(text) {
  const jobs = []; let mailto = null; let other = 0;
  const lines = text.split('\n'); if (lines[lines.length - 1] === '') lines.pop();
  lines.forEach((l, i) => {
    const mail = l.match(/^\s*MAILTO\s*=\s*"?([^"]*)"?\s*$/);
    if (mail) { mailto = mail[1].trim(); return; }
    if (!l.trim() || /^\s*#/.test(l) || /^\s*[A-Za-z_]\w*\s*=/.test(l)) { if (l.trim()) other++; return; }
    const n = l.match(/^\s*(@\w+)\s+(.+)$/);
    if (n && NICK.test(n[1])) { jobs.push({ line: i, raw: l, special: n[1], command: n[2] }); return; }
    const m = l.match(/^\s*(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.+)$/);
    if (m) jobs.push({ line: i, raw: l, minute: m[1], hour: m[2], day: m[3], month: m[4], weekday: m[5], command: m[6] });
  });
  return { lines, jobs, mailto, other };
}
async function read(user) {
  const r = await run('crontab', ['-u', user, '-l']);
  if (!r.ok && !/no crontab for/.test(r.stderr)) throw Object.assign(new Error(`The crontab could not be read: ${r.stderr.trim()}`), { status: 500 });
  return r.ok ? r.stdout : '';
}
// One change at a time per account, so two tabs cannot overwrite each other's jobs.
const locks = new Map();
function change(user, fn) {
  const p = (locks.get(user) || Promise.resolve()).then(async () => {
    const cur = parse(await read(user)); const lines = fn(cur);
    if (lines.length) await must('crontab', ['-u', user, '-'], { input: `${lines.join('\n')}\n` });
    else await run('crontab', ['-u', user, '-r']);
  });
  const tail = p.catch(() => {}); locks.set(user, tail);
  tail.then(() => { if (locks.get(user) === tail) locks.delete(user); });
  return p;
}
const fieldS = v.optional(v.str({ min: 1, max: 100, re: /^[A-Za-z0-9*,/-]+$/ }));
const jobShape = { minute: fieldS, hour: fieldS, day: fieldS, month: fieldS, weekday: fieldS, special: v.optional(v.str({ re: NICK })), command: v.str({ min: 1, max: 900 }) };
function jobLine(ctx, a) {
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(a.command)) throw Object.assign(ctx.httpError(400, 'The command contains control characters'), { field: 'command' });
  if (a.special) return `${a.special} ${a.command}`;
  for (const f of FIELD) if (!a[f[0]] || !validField(f, a[f[0]])) throw Object.assign(ctx.httpError(400, `The ${f[0]} field is not valid`), { field: f[0] });
  return `${FIELD.map((f) => a[f[0]]).join(' ')} ${a.command}`;
}
const find = (ctx, cur, line, raw) => { const j = cur.jobs.find((x) => x.line === line && x.raw === raw); if (!j) throw ctx.httpError(409, 'The cron jobs changed meanwhile. Reload the page.'); return j; };
const refS = { line: v.int({ min: 0, max: 10000 }), raw: v.str({ max: 2000, trim: false }) };

const ops = {
  'cron.list': {
    role: 'account', feature: 'cron_jobs', read: true,
    schema: v.obj({}),
    async handler(_, ctx) {
      const c = parse(await read(ctx.actor.name));
      const a = ctx.store.get('SELECT email FROM accounts WHERE username = ?', ctx.actor.name);
      return { jobs: c.jobs, mailto: c.mailto, other: c.other, contact: a.email || '', home: require('../lib/linux').homeOf(ctx.actor.name), time: new Date().toString() };
    },
  },
  'cron.add': {
    role: 'account', feature: 'cron_jobs',
    schema: v.obj(jobShape),
    target: (a) => a.command,
    handler(a, ctx) {
      const l = jobLine(ctx, a);
      return change(ctx.actor.name, (c) => { if (c.jobs.length >= MAX_JOBS) throw ctx.httpError(403, `Up to ${MAX_JOBS} cron jobs are allowed`); return [...c.lines, l]; });
    },
  },
  'cron.edit': {
    role: 'account', feature: 'cron_jobs',
    schema: v.obj({ ...refS, ...jobShape }),
    target: (a) => a.command,
    handler(a, ctx) { const l = jobLine(ctx, a); return change(ctx.actor.name, (c) => { const j = find(ctx, c, a.line, a.raw); const out = [...c.lines]; out[j.line] = l; return out; }); },
  },
  'cron.delete': {
    role: 'account', feature: 'cron_jobs',
    schema: v.obj(refS),
    target: (a) => a.raw,
    handler(a, ctx) { return change(ctx.actor.name, (c) => { const j = find(ctx, c, a.line, a.raw); return c.lines.filter((_, i) => i !== j.line); }); },
  },
  'cron.setEmail': { // empty = send no mail
    role: 'account', feature: 'cron_jobs',
    schema: v.obj({ email: v.optional(v.str({ re: v.RE.email }), '') }),
    handler({ email }, ctx) { return change(ctx.actor.name, (c) => [`MAILTO="${email}"`, ...c.lines.filter((l) => !/^\s*MAILTO\s*=/.test(l))]); },
  },
};

// Jobs of an account with a jailed shell run inside the jail. The panel owns this line of the crontab.
const SHELL_LINE = /^\s*SHELL\s*=/;
async function useShell(user, shell) {
  if (!shell && !(await read(user)).split('\n').some((l) => l.trim() === `SHELL=${require('../lib/linux').JAIL}`)) return;
  await change(user, (c) => { const rest = c.lines.filter((l) => !SHELL_LINE.test(l)); return shell ? [`SHELL=${shell}`, ...rest] : rest; });
}

module.exports = { ops, useShell };
