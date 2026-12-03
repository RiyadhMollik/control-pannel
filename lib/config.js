'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const DATA_DIR = path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'config.json');

const defaults = {
  host: '127.0.0.1',
  port: 2083,
  fileRoot: path.join(os.homedir(), 'sites'),
  passwordHash: null,
  mysql: { host: '127.0.0.1', port: 3306, user: '', password: '' },
  phpFpmSocket: `/run/php/cp-${os.userInfo().username}.sock`,
};

let cfg;
function load() {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { /* first run */ }
  cfg = { ...defaults, ...saved, mysql: { ...defaults.mysql, ...(saved.mysql || {}) } };
  fs.mkdirSync(cfg.fileRoot, { recursive: true });
  return cfg;
}
// CP_PORT / CP_HOST override for this run only; they are never written to config.json.
function get() {
  const c = cfg || load();
  return {
    ...c,
    ...(process.env.CP_PORT ? { port: Number(process.env.CP_PORT) } : {}),
    ...(process.env.CP_HOST ? { host: process.env.CP_HOST } : {}),
  };
}
function save(patch) {
  cfg = { ...(cfg || load()), ...patch };
  fs.writeFileSync(FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  fs.chmodSync(FILE, 0o600);
  return cfg;
}

module.exports = { get, save, load, DATA_DIR };
