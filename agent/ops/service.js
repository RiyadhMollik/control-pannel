'use strict';
// Service Manager: start at boot, monitoring, and automatic restart of services that crash.
const v = require('../../shared/validate');
const { run } = require('../../shared/exec');
const jobs = require('../lib/jobs');
const { notify } = require('../lib/notify');
const { waitActive } = require('../lib/safeconf');

const system = () => require('./system');
const NEVER_OFF = new Set(['cp-web']); // switching it off would lock the administrator out
// Watched unless root says otherwise.
const WATCHED = new Set(['nginx', 'apache2', 'mysql', 'postfix', 'dovecot', 'opendkim', 'named', 'pure-ftpd', 'cron', 'cp-web']);
const row = (store, unit) => store.get('SELECT * FROM service_monitor WHERE unit = ?', unit) || {};
const monitored = (store, unit) => { const r = row(store, unit); return r.monitored === undefined || r.monitored === null ? WATCHED.has(unit) || /^php\d\.\d-fpm$/.test(unit) : !!r.monitored; };

async function watch(store) {
  const max = store.setting('monitor_retries', 3); const out = [];
  for (const s of await system().listServices()) {
    // "failed" means it crashed or could not start. A service that somebody stopped is "inactive" and is left alone.
    if (!s.installed || s.active !== 'failed' || !monitored(store, s.unit)) continue;
    const r = row(store, s.unit); const now = Date.now();
    const fresh = !r.window || now - r.window > 3600000;
    const tries = fresh ? 0 : r.tries;
    if (tries >= max) { out.push(`${s.unit}: still down, not retried`); continue; }
    store.run('INSERT INTO service_monitor (unit, tries, window, last_restart) VALUES (?,?,?,?) ON CONFLICT(unit) DO UPDATE SET tries = excluded.tries, window = excluded.window, last_restart = excluded.last_restart', s.unit, tries + 1, fresh ? now : r.window, now);
    await run('systemctl', ['reset-failed', s.unit]);
    const res = await run('systemctl', ['restart', s.unit], { timeout: 120000 });
    let up = res.ok; if (up) await waitActive(s.unit, 1000).catch(() => { up = false; });
    if (up) await notify(store, 'service_recovered', { subject: `${s.label} had failed and was restarted`, body: `Unit: ${s.unit}` });
    else {
      const log = await run('journalctl', ['-u', s.unit, '-n', '20', '--no-pager', '-o', 'cat']);
      await notify(store, 'service_down', { subject: `${s.label} is down and could not be restarted`, body: `Attempt ${tries + 1} of ${max}.\n\n${log.stdout.slice(-4000)}` });
    }
    out.push(`${s.unit}: ${up ? 'restarted' : 'restart failed'}`);
  }
  return out.join('; ') || 'All monitored services are fine';
}

const ops = {
  'services.manager': {
    role: 'root', read: true, schema: v.obj({}),
    async handler(_, { store }) {
      return (await system().listServices()).map((s) => ({ ...s, monitored: monitored(store, s.unit), locked: NEVER_OFF.has(s.unit), lastRestart: row(store, s.unit).last_restart || null }));
    },
  },
  'services.set': {
    role: 'root',
    schema: v.obj({ unit: v.str({ re: /^[a-z0-9.@-]{1,64}$/ }), enabled: v.optional(v.bool()), monitored: v.optional(v.bool()) }), target: (a) => a.unit,
    async handler({ unit, enabled, monitored: mon }, { store, httpError }) {
      const s = (await system().listServices()).find((x) => x.unit === unit && x.installed);
      if (!s) throw httpError(400, 'That service is not managed by the panel');
      if (enabled === false && NEVER_OFF.has(unit)) throw httpError(400, 'Stopping the panel would lock you out');
      if (enabled !== undefined) {
        const r = await run('systemctl', [enabled ? 'enable' : 'disable', '--now', unit], { timeout: 120000 });
        if (!r.ok) throw httpError(500, (r.stderr || r.stdout).trim().split('\n').pop());
      }
      if (mon !== undefined) store.run('INSERT INTO service_monitor (unit, monitored) VALUES (?,?) ON CONFLICT(unit) DO UPDATE SET monitored = excluded.monitored', unit, mon ? 1 : 0);
      if (enabled) store.run('UPDATE service_monitor SET tries = 0, window = NULL WHERE unit = ?', unit);
      return { ...await system().unitState(unit), monitored: monitored(store, unit) };
    },
  },
};
function start() {
  jobs.register({ id: 'service_monitor', title: 'Restart failed services', schedule: '* * * * *', help: 'Watches the services marked in Service Manager.', fn: watch });
}
const schema = `CREATE TABLE IF NOT EXISTS service_monitor (unit TEXT PRIMARY KEY, monitored INTEGER, tries INTEGER NOT NULL DEFAULT 0, window INTEGER, last_restart INTEGER);`;

module.exports = { ops, start, schema };
