#!/usr/bin/env node
'use strict';
// Scheduled backups (run from cron by the panel): sites folder + all databases, then prune.
const config = require('../lib/config');
config.load();
const backup = require('../lib/backup');

const log = (l) => console.log(`[${new Date().toISOString()}] ${l}`);
backup.backupAll(log).then((made) => { log(`Backup finished: ${made.join(', ')}`); })
  .catch((e) => { log(`Backup FAILED: ${e.message}`); process.exitCode = 1; });
