'use strict';
// Filesystem locations. Overridable with env vars for development and tests.
const path = require('path');

const data = process.env.CP_DATA || '/var/lib/cp';
const etc = process.env.CP_ETC || '/etc/cp';

module.exports = {
  data,
  etc,
  db: path.join(data, 'cp.db'),
  socket: process.env.CP_SOCKET || '/run/cp/agent.sock',
  ssl: path.join(etc, 'ssl'),
  homeBase: process.env.CP_HOME || '/home',
  templates: path.join(__dirname, '..', 'templates'),
};
