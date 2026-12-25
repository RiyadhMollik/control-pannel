'use strict';
// MySQL/MariaDB Upgrade: from Ubuntu's MySQL 8.0 to MySQL 8.4 LTS. The work is done by agent/helper/mysql-upgrade.sh.
const fs = require('fs');
const path = require('path');
const v = require('../../shared/validate');
const { run } = require('../../shared/exec');
const mysql = require('../lib/mysql');
const paths = require('../paths');
const DIR = path.join(paths.data, 'mysql-upgrade'); const UNIT = 'cp-mysql-upgrade'; const read = (f) => { try { return fs.readFileSync(path.join(DIR, f), 'utf8'); } catch { return ''; } };
const running = async () => /^(active|activating)$/.test((await run('systemctl', ['is-active', `${UNIT}.service`])).stdout.trim());
const ops = {
  'sqlupgrade.status': {
    role: 'root', read: true, schema: v.obj({}),
    async handler() {
      const active = await running(); let last = null; try { last = JSON.parse(read('status.json')); } catch { /* never */ } if (last && last.state === 'running' && !active) last.state = 'failed';
      const one = async (q) => { const r = await mysql.sql(q, { allowFail: true }); return r && r[0] ? r[0][0] : null; }; const version = await one('SELECT VERSION()'); const release = (fs.readFileSync('/etc/os-release', 'utf8').match(/^VERSION_CODENAME=(.*)$/m) || [])[1];
      return { version, target: '8.4 LTS', possible: !!version && /^8\.0\./.test(version) && release === 'noble', running: active, last, log: read('log').slice(-60000), oldPasswords: Number(await one("SELECT COUNT(*) FROM mysql.user WHERE plugin = 'mysql_native_password'")) || 0, size: Number(await one('SELECT SUM(data_length + index_length) FROM information_schema.tables')) || 0 };
    },
  },
  'sqlupgrade.run': {
    role: 'root', schema: v.obj({ confirm: v.oneOf(['8.4']) }),
    async handler(_, { store, httpError }) {
      if (await running()) throw httpError(409, 'An upgrade is already running'); const s = await ops['sqlupgrade.status'].handler(); if (!s.possible) throw httpError(409, 'This is only possible from MySQL 8.0 on Ubuntu 24.04');
      if (store.get('SELECT 1 FROM backup_runs WHERE finished IS NULL AND started > ?', Date.now() - 12 * 3600000)) throw httpError(409, 'A backup is running. Try again when it has finished.');
      fs.mkdirSync(DIR, { recursive: true, mode: 0o700 }); if (fs.existsSync(path.join(DIR, 'data'))) throw httpError(409, `${DIR}/data still holds a copy of the databases from an upgrade that failed. Check it and move it away first.`);
      fs.writeFileSync(path.join(DIR, 'log'), '', { mode: 0o600 }); fs.writeFileSync(path.join(DIR, 'mysql-upgrade.sh'), fs.readFileSync(path.join(__dirname, '..', 'helper', 'mysql-upgrade.sh')), { mode: 0o700 });
      await run('systemctl', ['reset-failed', `${UNIT}.service`]); const r = await run('systemd-run', ['--quiet', '--collect', `--unit=${UNIT}`, '--', '/bin/bash', '-p', path.join(DIR, 'mysql-upgrade.sh')]); if (!r.ok) throw httpError(500, `The upgrade could not be started: ${r.stderr.trim().slice(0, 200)}`);
    },
  },
};
module.exports = { ops };
