'use strict';
const { run } = require('../lib/exec');
const { httpError } = require('../lib/safePath');

const FIELD = /^[\d*\/,\-A-Za-z]+$/;
const SPECIAL = /^@(reboot|yearly|annually|monthly|weekly|daily|midnight|hourly)$/;

// Parse the user's crontab, keeping comments and env lines so we write them back untouched.
async function readTab() {
  const r = await run('crontab', ['-l']);
  if (!r.ok && /no crontab/i.test(r.stderr)) return [];
  if (!r.ok) throw httpError(500, r.stderr || 'crontab -l failed');
  return r.stdout.replace(/\n$/, '').split('\n');
}
function parse(lines) {
  const jobs = [];
  lines.forEach((line, idx) => {
    const t = line.trim();
    if (!t || t.startsWith('#') || /^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(t)) return;
    let schedule, command;
    if (t.startsWith('@')) { [schedule] = t.split(/\s+/); command = t.slice(schedule.length).trim(); }
    else { const p = t.split(/\s+/); schedule = p.slice(0, 5).join(' '); command = p.slice(5).join(' '); }
    const prev = lines[idx - 1] || '';
    jobs.push({ line: idx, schedule, command, comment: prev.startsWith('# cp:') ? prev.slice(5).trim() : '' });
  });
  return jobs;
}
function validate(schedule, command) {
  schedule = String(schedule || '').trim();
  command = String(command || '').trim();
  if (!command || /[\r\n]/.test(command)) throw httpError(400, 'Command is required and must be a single line');
  if (/[\r\n]/.test(schedule)) throw httpError(400, 'Invalid schedule');
  if (!SPECIAL.test(schedule)) {
    const f = schedule.split(/\s+/);
    if (f.length !== 5 || !f.every((x) => FIELD.test(x))) throw httpError(400, 'Schedule must be 5 fields (min hour day month weekday) or @daily etc.');
  }
  return `${schedule} ${command}`;
}
async function writeTab(lines) {
  if (lines.every((l) => !l.trim())) { await run('crontab', ['-r']); return; } // last job gone: no empty crontab left behind
  const text = lines.join('\n').replace(/\n*$/, '\n');
  const r = await run('crontab', ['-'], { input: text });
  if (!r.ok) throw httpError(400, r.stderr || 'crontab rejected the change');
}

async function list() { return { jobs: parse(await readTab()) }; }

async function add({ body }) {
  const lines = await readTab();
  const comment = String(body.comment || '').replace(/[\r\n]/g, ' ').trim();
  if (comment) lines.push(`# cp: ${comment}`);
  lines.push(validate(body.schedule, body.command));
  await writeTab(lines);
  return { ok: true };
}

// Edits are addressed by line number plus the original text, so a crontab edited
// elsewhere in the meantime is not overwritten blindly.
function locate(lines, body) {
  const job = parse(lines).find((j) => j.line === Number(body.line));
  if (!job || `${job.schedule} ${job.command}` !== `${body.origSchedule} ${body.origCommand}`) throw httpError(409, 'The crontab changed since you loaded it. Refresh and try again.');
  return job;
}
async function update({ body }) {
  const lines = await readTab();
  const job = locate(lines, body);
  lines[job.line] = validate(body.schedule, body.command);
  const comment = String(body.comment || '').replace(/[\r\n]/g, ' ').trim();
  const hasComment = (lines[job.line - 1] || '').startsWith('# cp:');
  if (hasComment && comment) lines[job.line - 1] = `# cp: ${comment}`;
  else if (hasComment && !comment) lines.splice(job.line - 1, 1);
  else if (!hasComment && comment) lines.splice(job.line, 0, `# cp: ${comment}`);
  await writeTab(lines);
  return { ok: true };
}
async function remove({ body }) {
  const lines = await readTab();
  const job = locate(lines, body);
  const start = (lines[job.line - 1] || '').startsWith('# cp:') ? job.line - 1 : job.line;
  lines.splice(start, job.line - start + 1);
  await writeTab(lines);
  return { ok: true };
}

module.exports = {
  readTab, writeTab,
  routes: [
    ['GET', '/api/cron/list', list],
    ['POST', '/api/cron/add', add],
    ['POST', '/api/cron/update', update],
    ['POST', '/api/cron/delete', remove],
  ],
};
