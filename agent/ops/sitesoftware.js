'use strict';
// Site Software: installs WordPress. The archive comes from wordpress.org, is checked against its published
// checksum and kept in a root-owned cache; everything inside the account's home is done as the account.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const v = require('../../shared/validate');
const { run } = require('../../shared/exec');
const webconf = require('../lib/webconf');
const linux = require('../lib/linux');
const bgtask = require('../lib/bgtask');
const { runAs } = require('../lib/runas');
const { runConfined } = require('../lib/confined');

const CACHE = '/var/cache/cp-software';
const SCRIPT = path.join(__dirname, '..', 'helper', 'wpinstall.php');
const MAX = 80 * 1024 * 1024;
// What the installer puts into a folder, and so what removing an installation deletes.
const CORE = ['wp-admin', 'wp-includes', 'wp-content', 'index.php', 'license.txt', 'readme.html', 'wp-activate.php', 'wp-blog-header.php', 'wp-comments-post.php', 'wp-config.php', 'wp-config-sample.php',
  'wp-cron.php', 'wp-links-opml.php', 'wp-load.php', 'wp-login.php', 'wp-mail.php', 'wp-settings.php', 'wp-signup.php', 'wp-trackback.php', 'xmlrpc.php'];
const HARMLESS = new Set(['.htaccess', '.user.ini', '.well-known', 'cgi-bin', 'index.html', 'favicon.ico', 'robots.txt']);

const schema = `CREATE TABLE IF NOT EXISTS site_installs (id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE,
  app TEXT NOT NULL, domain TEXT NOT NULL, path TEXT NOT NULL, dir TEXT NOT NULL, db_name TEXT NOT NULL, db_user TEXT NOT NULL, admin TEXT NOT NULL, version TEXT NOT NULL, created INTEGER NOT NULL);
  CREATE UNIQUE INDEX IF NOT EXISTS site_installs_dir ON site_installs(account, dir);`;

// ---------- download ----------
async function fetchFrom(url, max) {
  const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(180000), headers: { 'User-Agent': 'hosting-panel' } });
  if (!r.ok) throw Object.assign(new Error(`${new URL(url).host} answered ${r.status}`), { status: 502 });
  const parts = []; let n = 0;
  for await (const c of r.body) { n += c.length; if (n > max) throw new Error('The download is larger than expected'); parts.push(c); }
  return Buffer.concat(parts);
}
let latest = { at: 0, version: null };
async function latestVersion() {
  if (Date.now() - latest.at < 3600000) return latest.version;
  const j = JSON.parse(await fetchFrom('https://api.wordpress.org/core/version-check/1.7/', 1024 * 1024));
  const ver = j.offers && j.offers[0] && j.offers[0].version;
  if (!/^\d+\.\d+(\.\d+)?$/.test(ver || '')) throw new Error('wordpress.org did not report a version');
  latest = { at: Date.now(), version: ver };
  return ver;
}
const hashOf = (algo, buf) => crypto.createHash(algo).update(buf).digest('hex');
let downloading = Promise.resolve();
function archive(ver, log) { const p = downloading.then(() => getArchive(ver, log)); downloading = p.catch(() => {}); return p; }
async function getArchive(ver, log) {
  const file = `${CACHE}/wordpress-${ver}.tar.gz`; const url = `https://wordpress.org/wordpress-${ver}.tar.gz`;
  fs.mkdirSync(CACHE, { recursive: true }); fs.chmodSync(CACHE, 0o755);
  if (fs.existsSync(file) && fs.existsSync(`${file}.sha256`) && hashOf('sha256', fs.readFileSync(file)) === fs.readFileSync(`${file}.sha256`, 'utf8')) { log(`Using the verified copy of WordPress ${ver}`); return file; }
  log(`Downloading WordPress ${ver}…`);
  const sum = (await fetchFrom(`${url}.sha1`, 1000)).toString().trim();
  const buf = await fetchFrom(url, MAX);
  if (!/^[a-f0-9]{40}$/.test(sum) || hashOf('sha1', buf) !== sum) throw new Error('The download does not match the checksum published by wordpress.org. Nothing was installed.');
  log('Checksum verified');
  for (const f of fs.readdirSync(CACHE)) fs.rmSync(path.join(CACHE, f), { force: true }); // older versions
  fs.writeFileSync(`${file}.tmp`, buf, { mode: 0o644 }); fs.renameSync(`${file}.tmp`, file);
  fs.writeFileSync(`${file}.sha256`, hashOf('sha256', buf));
  return file;
}

// ---------- install and remove ----------
const phpString = (s) => `'${s.replace(/[\\']/g, '\\$&')}'`;
function wpConfig(o) {
  const salt = () => crypto.randomBytes(48).toString('base64');
  return `<?php
// Written by the control panel's Site Software installer.
define( 'DB_NAME', ${phpString(o.db)} );
define( 'DB_USER', ${phpString(o.dbUser)} );
define( 'DB_PASSWORD', ${phpString(o.dbPassword)} );
define( 'DB_HOST', 'localhost' );
define( 'DB_CHARSET', 'utf8mb4' );
define( 'DB_COLLATE', '' );

${['AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY', 'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT'].map((k) => `define( '${k}', ${phpString(salt())} );`).join('\n')}

$table_prefix = 'wp_';

define( 'WP_DEBUG', false );
define( 'FS_METHOD', 'direct' );

if ( ! defined( 'ABSPATH' ) ) {
\tdefine( 'ABSPATH', __DIR__ . '/' );
}
require_once ABSPATH . 'wp-settings.php';
`;
}
const mysqlOp = (ctx, op, args) => require('./databases').ops[op].handler(args, ctx);
async function dropDb(ctx, db, user) {
  await mysqlOp(ctx, 'mysql.deleteDb', { name: db }).catch(() => {});
  await mysqlOp(ctx, 'mysql.deleteUser', { name: user }).catch(() => {});
}
async function removeFiles(user, dir) {
  const have = await runAs(user, 'list', { path: dir }).then((r) => r.items.map((i) => i.name), (e) => { if (e.status === 404) return []; throw e; });
  const mine = have.filter((n) => CORE.includes(n));
  if (mine.length) await runAs(user, 'trash', { paths: mine.map((n) => `${dir}/${n}`), permanent: true });
}
// The feature lists of email, databases and so on also apply to tools built on top of them.
function needFeatures(ctx, ids) {
  const a = ctx.store.get('SELECT package FROM accounts WHERE username = ?', ctx.actor.name);
  const off = require('./packages').disabledFeatures(ctx.store, a.package, ctx.actor.name);
  if (ids.some((f) => off.has(f))) throw ctx.httpError(403, 'This feature is not enabled for your account');
}

const ops = {
  'site.list': {
    role: 'account', feature: 'site_software', read: true,
    schema: v.obj({}),
    async handler(_, ctx) {
      const user = ctx.actor.name; const out = [];
      for (const s of ctx.store.all('SELECT * FROM site_installs WHERE account = ? ORDER BY created', user)) {
        // The owner can update WordPress from its own dashboard: read the version from the files.
        const text = await runAs(user, 'read', { path: `${s.dir}/wp-includes/version.php` }).then((r) => r.content || '', () => null);
        const d = ctx.store.get('SELECT ssl FROM domains WHERE domain = ? AND account = ?', s.domain, user);
        out.push({ id: s.id, app: s.app, domain: s.domain, path: s.path, dir: s.dir, db: s.db_name, dbUser: s.db_user, admin: s.admin, created: s.created, missing: text === null,
          version: ((text || '').match(/\$wp_version = '([^']+)'/) || [])[1] || s.version, url: `${d && d.ssl ? 'https' : 'http'}://${s.domain}${s.path === '/' ? '' : s.path}` });
      }
      return { installs: out, wordpress: await latestVersion().catch(() => null),
        domains: ctx.store.all("SELECT domain, docroot, ssl FROM domains WHERE account = ? AND type != 'alias' ORDER BY type != 'main', domain", user).map((d) => ({ domain: d.domain, dir: d.docroot.slice(linux.homeOf(user).length), ssl: !!d.ssl })) };
    },
  },
  'site.install': {
    role: 'account', feature: 'site_software',
    schema: v.obj({ domain: v.str({ re: v.RE.domain, lower: true }), path: v.optional(v.str({ max: 100, re: /^\/?([A-Za-z0-9_][A-Za-z0-9_-]*(\/[A-Za-z0-9_][A-Za-z0-9_-]*)*)?\/?$/ }), '/'),
      title: v.str({ min: 1, max: 120 }), admin: v.str({ re: /^[A-Za-z0-9_.@-]{3,60}$/ }), password: v.password(), email: v.str({ re: v.RE.email }), public: v.optional(v.bool(), true) }),
    target: (a) => `${a.domain}/${(a.path || '').replace(/^\//, '')}`,
    async handler(a, ctx) {
      const { store } = ctx; const user = ctx.actor.name;
      needFeatures(ctx, ['mysql_databases']); require('./files').assertQuota(ctx);
      const d = store.get("SELECT * FROM domains WHERE domain = ? AND account = ? AND type != 'alias'", a.domain, user);
      if (!d) throw Object.assign(ctx.httpError(404, `${a.domain} is not on your account`), { field: 'domain' });
      require('./auth').checkStrength(store, a.password);
      const sub = `/${a.path.replace(/^\/+|\/+$/g, '')}`; const base = sub === '/' ? '' : sub;
      const dir = `${d.docroot.slice(linux.homeOf(user).length)}${base}`;
      if (store.get('SELECT 1 FROM site_installs WHERE account = ? AND dir = ?', user, dir)) throw Object.assign(ctx.httpError(409, 'WordPress is already installed there'), { field: 'path' });
      const have = await runAs(user, 'list', { path: dir }).then((r) => r.items.map((i) => i.name), (e) => { if (e.status === 404) return []; throw e; });
      const other = have.filter((n) => !HARMLESS.has(n));
      if (have.some((n) => CORE.includes(n)) || (base && other.length)) throw Object.assign(ctx.httpError(409, `The folder ~${dir} already contains files (${other.slice(0, 3).join(', ')}). Choose an empty folder.`), { field: 'path' });
      const ver = d.php_version || store.get('SELECT php_version FROM accounts WHERE username = ?', user).php_version || webconf.phpVersions()[0];
      const php = [`/usr/bin/php${ver}`, '/usr/bin/php'].find((f) => fs.existsSync(f));
      if (!php) throw ctx.httpError(503, 'PHP is not installed on this server');

      return bgtask.start(`account:${user}`, `Install WordPress on ${a.domain}${base}`, async (log) => {
        const version = await latestVersion(); const file = await archive(version, log);
        const id = crypto.randomBytes(3).toString('hex'); const db = `${user}_wp${id}`; const dbPassword = crypto.randomBytes(18).toString('base64url') + 'aA1!';
        const home = linux.homeOf(user);
        try {
          log('Creating the database…');
          await mysqlOp(ctx, 'mysql.createDb', { name: `wp${id}` });
          await mysqlOp(ctx, 'mysql.createUser', { name: `wp${id}`, password: dbPassword });
          await mysqlOp(ctx, 'mysql.grant', { user: db, db, privileges: ['ALL PRIVILEGES'] });
          log('Unpacking the files…');
          await runAs(user, 'mkdirp', { path: dir });
          const t = await runConfined(user, 'site', ['/usr/bin/tar', '-xzf', file, '--strip-components=1', '--no-same-owner', '-C', `${home}${dir}`]);
          if (!t.ok) throw new Error(`The files could not be unpacked: ${t.stderr.trim().slice(-300)}`);
          const conf = await runConfined(user, 'site', ['/usr/bin/dd', `of=${home}${dir}/wp-config.php`, 'conv=excl', 'status=none'], { props: { UMask: '0077' }, input: wpConfig({ db, dbUser: db, dbPassword }) });
          if (!conf.ok) throw new Error(`wp-config.php could not be written: ${conf.stderr.trim().slice(-300)}`);
          log('Setting up WordPress…');
          const url = `${d.ssl ? 'https' : 'http'}://${a.domain}${base}`;
          const r = await runConfined(user, 'site', [php, SCRIPT], { cwd: `${home}${dir}`, memoryMb: 512,
            input: JSON.stringify({ dir: `${home}${dir}`, host: a.domain, base, https: !!d.ssl, url, title: a.title, user: a.admin, email: a.email, password: a.password, public: a.public }) });
          if (!r.ok || !/^OK /m.test(r.stdout)) throw new Error(`WordPress setup failed: ${(r.stderr || r.stdout).replace(/<[^>]*>/g, ' ').trim().slice(-300)}`);
          store.run('INSERT INTO site_installs (account, app, domain, path, dir, db_name, db_user, admin, version, created) VALUES (?,?,?,?,?,?,?,?,?,?)', user, 'wordpress', a.domain, base || '/', dir, db, db, a.admin, version, Date.now());
          log(`WordPress ${version} is ready: ${url}/`);
          return true;
        } catch (e) {
          log('Undoing…');
          await dropDb(ctx, db, db); await removeFiles(user, dir).catch(() => {});
          throw e;
        }
      });
    },
  },
  'site.remove': { // the program's files, its database and database user; anything else in the folder stays
    role: 'account', feature: 'site_software',
    schema: v.obj({ id: v.int({ min: 1 }) }),
    target: (a) => String(a.id),
    async handler({ id }, ctx) {
      const s = ctx.store.get('SELECT * FROM site_installs WHERE id = ? AND account = ?', id, ctx.actor.name);
      if (!s) throw ctx.httpError(404, 'No such installation');
      await removeFiles(ctx.actor.name, s.dir);
      await dropDb(ctx, s.db_name, s.db_user);
      ctx.store.run('DELETE FROM site_installs WHERE id = ?', id);
    },
  },
};

module.exports = { ops, schema, needFeatures };
