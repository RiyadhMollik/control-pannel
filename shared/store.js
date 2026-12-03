'use strict';
// SQLite store (Node's built-in node:sqlite). Opened only by the root agent.
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const MIGRATIONS = [
  // 1: core
  `CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE admins (            -- WHM logins: root and resellers
     username TEXT PRIMARY KEY, password_hash TEXT NOT NULL,
     role TEXT NOT NULL CHECK (role IN ('root','reseller')),
     email TEXT, limits TEXT NOT NULL DEFAULT '{}', totp_secret TEXT,
     created INTEGER NOT NULL, last_login INTEGER, last_ip TEXT);
   CREATE TABLE packages (
     name TEXT PRIMARY KEY, owner TEXT NOT NULL DEFAULT 'root',
     limits TEXT NOT NULL, feature_list TEXT NOT NULL DEFAULT 'default', created INTEGER NOT NULL);
   CREATE TABLE feature_lists (name TEXT PRIMARY KEY, disabled TEXT NOT NULL DEFAULT '[]');
   CREATE TABLE accounts (
     username TEXT PRIMARY KEY, domain TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
     email TEXT, package TEXT NOT NULL, owner TEXT NOT NULL DEFAULT 'root',
     uid INTEGER, ip TEXT, php_version TEXT,
     suspended INTEGER NOT NULL DEFAULT 0, suspend_reason TEXT,
     disk_used INTEGER NOT NULL DEFAULT 0, bw_used INTEGER NOT NULL DEFAULT 0,
     totp_secret TEXT, theme TEXT NOT NULL DEFAULT 'light',
     created INTEGER NOT NULL, last_login INTEGER, last_ip TEXT);
   CREATE TABLE domains (           -- every domain of an account (main, addon, sub, alias)
     domain TEXT PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE,
     type TEXT NOT NULL CHECK (type IN ('main','addon','sub','alias')),
     docroot TEXT, php_version TEXT, ssl INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
   CREATE TABLE audit (
     id INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, actor TEXT NOT NULL,
     panel TEXT NOT NULL, ip TEXT, op TEXT NOT NULL, target TEXT, detail TEXT, ok INTEGER NOT NULL);
   CREATE INDEX audit_time ON audit(time);
   CREATE TABLE sso_tokens (token TEXT PRIMARY KEY, account TEXT NOT NULL, issued_by TEXT NOT NULL, expires INTEGER NOT NULL);
   CREATE TABLE login_failures (ip TEXT PRIMARY KEY, count INTEGER NOT NULL, first INTEGER NOT NULL, blocked_until INTEGER NOT NULL DEFAULT 0);`,
  // 2: per-account limit overrides (WHM Quota Modification), shell flag
  `ALTER TABLE accounts ADD COLUMN overrides TEXT NOT NULL DEFAULT '{}';
   ALTER TABLE accounts ADD COLUMN shell INTEGER NOT NULL DEFAULT 0;`,
  // 3: Phase 2 — FTP, remote MySQL hosts, phpMyAdmin sessions, Git repositories, backups
  `CREATE TABLE ftp_accounts (
     login TEXT PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE,
     dir TEXT NOT NULL, quota_mb INTEGER, hash TEXT NOT NULL, created INTEGER NOT NULL);
   CREATE TABLE remote_mysql (account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE, host TEXT NOT NULL,
     comment TEXT, PRIMARY KEY (account, host));
   CREATE TABLE pma_sessions (dbuser TEXT PRIMARY KEY, account TEXT, expires INTEGER NOT NULL);
   CREATE TABLE git_repos (account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE, path TEXT NOT NULL,
     name TEXT NOT NULL, clone_url TEXT, created INTEGER NOT NULL, PRIMARY KEY (account, path));
   CREATE TABLE backup_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, started INTEGER NOT NULL, finished INTEGER,
     ok INTEGER, accounts INTEGER, log TEXT);`,
];

class Store {
  constructor(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    try { fs.chmodSync(file, 0o600); } catch { /* new */ }
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.migrate();
  }
  migrate() {
    this.db.exec('CREATE TABLE IF NOT EXISTS schema_version (v INTEGER NOT NULL)');
    const row = this.db.prepare('SELECT v FROM schema_version').get();
    let v = row ? row.v : 0;
    if (!row) this.db.prepare('INSERT INTO schema_version (v) VALUES (0)').run();
    while (v < MIGRATIONS.length) {
      this.tx(() => { this.db.exec(MIGRATIONS[v]); v += 1; this.db.prepare('UPDATE schema_version SET v = ?').run(v); });
    }
  }
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  all(sql, ...p) { return this.db.prepare(sql).all(...p); }
  get(sql, ...p) { return this.db.prepare(sql).get(...p); }
  run(sql, ...p) { return this.db.prepare(sql).run(...p); }

  // settings: JSON values
  setting(key, dflt = null) {
    const r = this.get('SELECT value FROM settings WHERE key = ?', key);
    return r ? JSON.parse(r.value) : dflt;
  }
  setSetting(key, value) {
    this.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
  }
}

module.exports = { Store };
