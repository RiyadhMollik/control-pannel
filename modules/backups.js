'use strict';
const fs = require('fs');
const path = require('path');
const config = require('../lib/config');
const backup = require('../lib/backup');
const cron = require('./cron');
const { startTask } = require('../lib/tasks');
const { httpError } = require('../lib/safePath');

const MARK = '# cp-backup (managed by control panel)';
const CLI = path.join(__dirname, '..', 'scripts', 'backup.js');
const SCHEDULES = { daily: '0 3 * * *', weekly: '0 3 * * 0', monthly: '0 3 1 * *' };

async function getSchedule() {
  const lines = await cron.readTab();
  const i = lines.indexOf(MARK);
  if (i < 0 || !lines[i + 1]) return { schedule: 'off' };
  const expr = lines[i + 1].split(/\s+/).slice(0, 5).join(' ');
  return { schedule: Object.keys(SCHEDULES).find((k) => SCHEDULES[k] === expr) || 'custom', expr };
}

async function setSchedule({ body }) {
  const lines = await cron.readTab();
  const i = lines.indexOf(MARK);
  if (i >= 0) lines.splice(i, 2);
  if (body.schedule !== 'off') {
    const expr = SCHEDULES[body.schedule];
    if (!expr) throw httpError(400, 'Schedule must be off, daily, weekly or monthly');
    const logFile = path.join(config.DATA_DIR, 'backup.log');
    lines.push(MARK, `${expr} ${process.execPath} ${CLI} >> ${logFile} 2>&1`);
  }
  if (body.keep !== undefined) {
    const keep = Number(body.keep);
    if (!Number.isInteger(keep) || keep < 1 || keep > 365) throw httpError(400, 'Keep must be 1-365');
    config.save({ backupKeep: keep });
  }
  await cron.writeTab(lines);
  return getSchedule();
}

async function create({ body, session }) {
  const what = body.what;
  if (what === 'all') return startTask('Full backup', (log) => backup.backupAll(log), session.username);
  if (what === 'files') return startTask(`Back up ${body.folder || 'all sites'}`, (log) => backup.backupFiles(body.folder || '', log), session.username);
  if (what === 'db') return startTask(`Back up database ${body.db}`, (log) => backup.backupDatabase(body.db, log), session.username);
  throw httpError(400, 'Choose what to back up');
}

function download({ res, query }) {
  const file = backup.fileOf(query.name);
  if (!fs.existsSync(file)) throw httpError(404, 'Backup not found');
  const st = fs.statSync(file);
  res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': st.size, 'Content-Disposition': `attachment; filename="${query.name}"`, 'X-Content-Type-Options': 'nosniff' });
  fs.createReadStream(file).pipe(res);
  return undefined;
}

module.exports = {
  routes: [
    ['GET', '/api/backups/list', async () => ({
      dir: backup.dir(), backups: await backup.list(), keep: Number(config.get().backupKeep) || 7,
      ...(await getSchedule().catch(() => ({ schedule: 'off' }))),
    })],
    ['POST', '/api/backups/create', create],
    ['POST', '/api/backups/restore', ({ body, session }) => { backup.fileOf(body.name); return startTask(`Restore ${body.name}`, (log) => backup.restore(body.name, log), session.username); }],
    ['POST', '/api/backups/delete', async ({ body }) => { await fs.promises.rm(backup.fileOf(body.name), { force: true }); return { ok: true }; }],
    ['GET', '/api/backups/download', download],
    ['POST', '/api/backups/schedule', setSchedule],
  ],
};
