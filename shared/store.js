'use strict';
// SQLite store (Node's built-in node:sqlite). Opened only by the root agent.
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const MIGRATIONS = [
  // 1: core
  `CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE admins (            -- Admin panel logins: root and resellers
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
  // 2: per-account limit overrides (Admin panel Quota Modification), shell flag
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
  // 4: Phase 3 — domains, DNS, SSL, .htaccess tools
  `ALTER TABLE domains ADD COLUMN force_https INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE domains ADD COLUMN parent TEXT;
   CREATE TABLE dns_zones (zone TEXT PRIMARY KEY, account TEXT REFERENCES accounts(username) ON DELETE SET NULL,
     serial INTEGER NOT NULL, created INTEGER NOT NULL);
   CREATE TABLE dns_records (id INTEGER PRIMARY KEY AUTOINCREMENT, zone TEXT NOT NULL REFERENCES dns_zones(zone) ON DELETE CASCADE,
     name TEXT NOT NULL, ttl INTEGER NOT NULL, type TEXT NOT NULL, value TEXT NOT NULL);
   CREATE INDEX dns_records_zone ON dns_records(zone);
   CREATE TABLE redirects (id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE,
     domain TEXT NOT NULL, path TEXT NOT NULL, code INTEGER NOT NULL, target TEXT NOT NULL, www TEXT NOT NULL, wildcard INTEGER NOT NULL);
   CREATE TABLE web_settings (account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE, key TEXT NOT NULL,
     value TEXT NOT NULL, PRIMARY KEY (account, key));
   CREATE TABLE ssl_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE,
     label TEXT, type TEXT NOT NULL, pem TEXT NOT NULL, created INTEGER NOT NULL);
   CREATE TABLE ssl_csrs (id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE,
     key_id INTEGER, names TEXT NOT NULL, pem TEXT NOT NULL, created INTEGER NOT NULL);
   CREATE TABLE ssl_certs (id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE,
     pem TEXT NOT NULL, names TEXT NOT NULL, issuer TEXT, not_after INTEGER, self_signed INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
   CREATE TABLE ssl_installed (domain TEXT PRIMARY KEY REFERENCES domains(domain) ON DELETE CASCADE, account TEXT NOT NULL,
     source TEXT NOT NULL, names TEXT NOT NULL, issuer TEXT, not_after INTEGER, installed INTEGER NOT NULL);
   CREATE TABLE autossl_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, started INTEGER NOT NULL, finished INTEGER, account TEXT, log TEXT);`,
  // 5: Phase 4 — email
  `CREATE TABLE mail_domains (domain TEXT PRIMARY KEY REFERENCES domains(domain) ON DELETE CASCADE, routing TEXT NOT NULL DEFAULT 'local',
     default_action TEXT NOT NULL DEFAULT 'fail', default_target TEXT);
   CREATE TABLE email_accounts (address TEXT PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE,
     domain TEXT NOT NULL REFERENCES domains(domain) ON DELETE CASCADE, local TEXT NOT NULL, password_hash TEXT NOT NULL, quota_mb INTEGER,
     suspend_login INTEGER NOT NULL DEFAULT 0, suspend_incoming INTEGER NOT NULL DEFAULT 0, suspend_outgoing INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
   CREATE INDEX email_accounts_account ON email_accounts(account);
   CREATE TABLE email_forwarders (id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE,
     domain TEXT NOT NULL REFERENCES domains(domain) ON DELETE CASCADE, source TEXT NOT NULL, kind TEXT NOT NULL, dest TEXT NOT NULL, created INTEGER NOT NULL);
   CREATE TABLE autoresponders (address TEXT PRIMARY KEY REFERENCES email_accounts(address) ON DELETE CASCADE, account TEXT NOT NULL,
     from_name TEXT, subject TEXT NOT NULL, body TEXT NOT NULL, html INTEGER NOT NULL DEFAULT 0, interval_hours INTEGER NOT NULL DEFAULT 8,
     start INTEGER, stop INTEGER, created INTEGER NOT NULL);
   CREATE TABLE mail_filters (id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE,
     scope TEXT NOT NULL, name TEXT NOT NULL, match TEXT NOT NULL DEFAULT 'all', rules TEXT NOT NULL, actions TEXT NOT NULL,
     enabled INTEGER NOT NULL DEFAULT 1, position INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
   CREATE TABLE webmail_sessions (token TEXT PRIMARY KEY, address TEXT NOT NULL REFERENCES email_accounts(address) ON DELETE CASCADE,
     account TEXT NOT NULL, expires INTEGER NOT NULL);`,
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
