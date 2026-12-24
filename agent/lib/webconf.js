'use strict';
// Writes web-server config for accounts and domains: nginx (front, TLS, logs) -> Apache on
// 127.0.0.1:8080 (.htaccess) -> per-account PHP-FPM pool. Every change is applied as a batch:
// old contents are kept, configs are tested, and the batch is rolled back if a test fails.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { run } = require('../../shared/exec');
const paths = require('../paths');

const NGINX_CONFD = process.env.CP_NGINX_CONFD || '/etc/nginx/conf.d';
const NGINX_DIR = process.env.CP_NGINX_DIR || '/etc/nginx/sites-enabled';
const APACHE_DIR = process.env.CP_APACHE_DIR || '/etc/apache2/sites-enabled';
const DOMLOGS = '/var/log/cp/domlogs';
const SAFE_PATH = /^\/[A-Za-z0-9._\/-]+$/; // anything put into a config file must match this

function tpl(name, vars) {
  const text = fs.readFileSync(path.join(paths.templates, name), 'utf8');
  return text.replace(/\$\{(\w+)\}/g, (_, k) => {
    if (!(k in vars)) throw new Error(`template ${name}: missing ${k}`);
    return String(vars[k]);
  });
}
// Changes whenever a template that site configs are written from changes.
function templatePrint() {
  const h = require('crypto').createHash('sha256');
  for (const f of ['php-fpm-pool.conf', 'apache-vhost.conf', 'nginx-vhost.conf', 'nginx-ssl.conf', 'nginx-suspended.conf']) h.update(fs.readFileSync(path.join(paths.templates, f)));
  return h.digest('hex');
}
function assertSafe(...values) {
  for (const val of values) if (/[\s;{}"'`$\\#\r\n]/.test(String(val))) throw new Error(`unsafe value in config: ${val}`);
}

// ---------- PHP ----------
function phpVersions() {
  try {
    return fs.readdirSync('/etc/php').filter((d) => /^\d\.\d$/.test(d) && fs.existsSync(`/etc/php/${d}/fpm/pool.d`))
      .sort((a, b) => Number(b) - Number(a));
  } catch { return []; }
}
function poolFile(ver, user) { return `/etc/php/${ver}/fpm/pool.d/cp-${user}.conf`; }
// Sockets of the PHP pools. Apache serves every account as www-data and .htaccess can name any socket
// (SetHandler "proxy:unix:..."), so whoever knows the path of another pool's socket can run code as that
// account. Each pool's socket therefore sits in a folder with a random name that nobody but root can list:
//   s/<secret>/8.3.sock          the path Apache uses; only in vhost files, which only root can read
//   names/<user> -> ../s/<secret>  the path FPM binds, and so the one /proc/net/unix shows; root only
// One socket per version: two FPM masters must never share a path.
const FPM_DIR = '/var/lib/cp-fpm';
function poolSecret(user) {
  assertSafe(user);
  const link = path.join(FPM_DIR, 'names', user);
  let dir = null;
  try { dir = path.basename(fs.readlinkSync(link)); } catch { /* new pool */ }
  if (!dir) {
    for (const [d, mode] of [[FPM_DIR, 0o711], [`${FPM_DIR}/s`, 0o711], [`${FPM_DIR}/names`, 0o700]]) { fs.mkdirSync(d, { recursive: true }); fs.chmodSync(d, mode); }
    dir = crypto.randomBytes(16).toString('hex');
    fs.symlinkSync(`../s/${dir}`, link);
  }
  fs.mkdirSync(`${FPM_DIR}/s/${dir}`, { recursive: true, mode: 0o711 }); fs.chmodSync(`${FPM_DIR}/s/${dir}`, 0o711);
  return dir;
}
const poolSocket = (user, ver) => `${FPM_DIR}/s/${poolSecret(user)}/${ver}.sock`;
const poolListen = (user, ver) => { poolSecret(user); return `${FPM_DIR}/names/${user}/${ver}.sock`; };
function dropPool(user) {
  assertSafe(user);
  const link = path.join(FPM_DIR, 'names', user);
  try { fs.rmSync(path.join(FPM_DIR, 's', path.basename(fs.readlinkSync(link))), { recursive: true, force: true }); fs.unlinkSync(link); } catch { /* never had one */ }
}
function poolConfig(user, ver, { maxChildren = 5, exts = [] } = {}) {
  assertSafe(user, ver, maxChildren, ...exts);
  return tpl('php-fpm-pool.conf', { user, home: `${paths.homeBase}/${user}`, maxChildren, socket: poolListen(user, ver), extraExts: exts.map((e) => ` .${e}`).join('') });
}

// ---------- settings of the software tools ----------
// Applications, cache and handler settings live in tables of their own. They are read here through a
// separate read-only connection, so every caller that rewrites an account's config includes them.
let db = null;
function query(sql, ...p) {
  try {
    if (!db) db = new DatabaseSync(paths.db, { readOnly: true });
    return db.prepare(sql).all(...p);
  } catch (e) { if (/no such table|unable to open/.test(e.message)) return []; throw e; }
}
function extrasOf(username) {
  const h = query("SELECT value FROM web_settings WHERE account = ? AND key = 'handlers'", username)[0];
  const handlers = h ? JSON.parse(h.value) : [];
  const exts = (type) => handlers.filter((x) => x.handler === type).flatMap((x) => x.exts).filter((e) => /^[a-z0-9]{1,15}$/.test(e));
  const c = query('SELECT * FROM nginx_cache WHERE account = ?', username)[0];
  const g = query("SELECT value FROM settings WHERE key = 'nginx_cache'")[0];
  const global = { enabled: false, minutes: 10, ...(g ? JSON.parse(g.value) : {}) };
  const pool = query('SELECT max_children FROM php_pools WHERE account = ?', username)[0];
  return {
    phpExts: exts('php'), staticExts: exts('static'),
    apps: query('SELECT id, domain, path FROM apps WHERE account = ? AND enabled = 1', username),
    cache: (c ? !!c.enabled : global.enabled) ? { minutes: global.minutes } : null,
    maxChildren: pool ? pool.max_children : 5,
  };
}
const cacheFile = (user) => path.join(NGINX_CONFD, `cp-cache-${user}.conf`);
const cacheDir = (user) => `/var/cache/nginx/cp-${user}`;
const appSocket = (id) => `/run/cp-apps/${id}.sock`;

// ---------- vhosts ----------
// domain: { domain, docroot, type, aliases: [] }   account: { username, suspended }
function serverNames(d) {
  const names = [d.domain];
  if (!d.domain.startsWith('www.') && d.type !== 'sub') names.push(`www.${d.domain}`);
  for (const a of d.aliases || []) { names.push(a); if (!a.startsWith('www.')) names.push(`www.${a}`); }
  return names;
}
// The location blocks of one site. Applications are proxied straight to their own socket; everything
// else goes to Apache.
function locations(acct, d, x, { https = false } = {}) {
  const redirect = https ? '' : `        # "Force HTTPS Redirect" (Domains): the file exists only while it is switched on.
        include /etc/cp/nginx/redirect-https/${d.domain}.con[f];\n`;
  const appBody = (id) => `${redirect}        set $cp_conn "";
        if ($http_upgrade) { set $cp_conn "upgrade"; }
        proxy_pass http://unix:${appSocket(id)}:;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $cp_conn;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 300s;\n`;
  const out = [];
  let root = null;
  for (const a of x.apps.filter((k) => k.domain === d.domain)) {
    if (!/^\/[A-Za-z0-9_\/-]*$/.test(a.path) || !Number.isInteger(a.id)) throw new Error('unsafe application path');
    if (a.path === '/') root = a.id;
    else out.push(`    location = ${a.path} {\n${appBody(a.id)}    }\n    location ^~ ${a.path}/ {\n${appBody(a.id)}    }\n`);
  }
  if (root !== null) out.push(`    location / {\n${appBody(root)}    }\n`);
  else {
    // Only requests without cookies or a login are cached, so nobody is served another visitor's page.
    const cache = x.cache ? `        proxy_cache cp_${acct.username};
        proxy_cache_key "$scheme$request_method$host$request_uri";
        proxy_cache_valid 200 301 302 ${x.cache.minutes}m;
        proxy_cache_bypass $http_cookie $http_authorization;
        proxy_no_cache $http_cookie $http_authorization;
        proxy_cache_use_stale error timeout updating;
        proxy_cache_lock on;
        add_header X-Cache $upstream_cache_status;\n` : '';
    out.push(`    location / {\n${redirect}${cache}        proxy_pass http://127.0.0.1:8080;
        include /etc/cp/nginx/proxy.conf;${https ? '\n        proxy_set_header HTTPS on;' : ''}\n    }\n`);
  }
  return out.join('');
}
// Names in the certificate a domain uses, read from the file nginx will load.
function certNames(d) {
  if (!d.ssl) return [];
  try { return (new crypto.X509Certificate(fs.readFileSync(`${paths.etc}/ssl/domains/${d.domain}/cert.pem`)).subjectAltName || '').split(', ').filter((n) => n.startsWith('DNS:')).map((n) => n.slice(4).toLowerCase()); } catch { return []; }
}
// autoconfig.<domain> and autodiscover.<domain>: only mail program settings live there, not the website.
function mailSetupNames(d) {
  if (d.type === 'sub') return [];
  return [d.domain, ...(d.aliases || [])].flatMap((n) => [`autoconfig.${n}`, `autodiscover.${n}`]).filter((n) => !query('SELECT 1 FROM domains WHERE domain = ?', n).length);
}
function mailSetupBlock(d) {
  const names = mailSetupNames(d); if (!names.length) return '';
  assertSafe(...names);
  const body = `    include /etc/cp/nginx/automail.con[f];
    location = /mail/config-v1.1.xml { proxy_pass http://127.0.0.1:2094; proxy_set_header Host $host; }
    location / { return 404; }
    access_log off;\n`;
  const have = certNames(d); const tls = names.filter((n) => have.includes(n) || have.includes(`*.${n.split('.').slice(1).join('.')}`)); const dir = `${paths.etc}/ssl/domains/${d.domain}`;
  return `server {\n    listen 80;\n    listen [::]:80;\n    server_name ${names.join(' ')};
    location ^~ /.well-known/acme-challenge/ { root /var/www/cp-acme; default_type text/plain; }\n${body}}\n${tls.length ? `server {\n    listen 443 ssl http2;\n    listen [::]:443 ssl http2;\n    server_name ${tls.join(' ')};
    ssl_certificate ${dir}/cert.pem;\n    ssl_certificate_key ${dir}/key.pem;\n${body}}\n` : ''}`;
}

// ---------- wildcard subdomains: *.example.com ----------
// One site for every name under a domain that has no site of its own. HTTPS works when the certificate of the
// domain also covers the wildcard. Its files sort after all others: Apache uses the first match, not the best one.
const wildNginx = (domain) => path.join(NGINX_DIR, `zz-cp-wildcard-${domain}.conf`);
const wildApache = (domain) => path.join(APACHE_DIR, `zz-cp-wildcard-${domain}.conf`);
function wildcardFiles(acct, d, w, x, ver) {
  const names = `*.${d.domain}`; const ssl = d.ssl && certNames(d).includes(names); const site = { ...d, docroot: w.docroot, ssl, aliases: [] };
  assertSafe(d.domain, w.docroot, acct.username); if (!SAFE_PATH.test(w.docroot)) throw new Error('unsafe docroot');
  if (acct.suspended) return { nginx: tpl('nginx-suspended.conf', { user: acct.username, domain: d.domain, names }), apache: apacheVhost(acct, site, x, ver, names) };
  const plain = { ...x, apps: [] }; // applications belong to the domain itself
  const loc = (https) => locations(acct, ssl ? site : { ...site, domain: '_none' }, plain, { https }); // "Force HTTPS" only counts when HTTPS works here
  const dir = `${paths.etc}/ssl/domains/${d.domain}`;
  return { nginx: tpl('nginx-vhost.conf', { user: acct.username, domain: d.domain, names, locations: loc(false), extraBlocks: '',
    sslBlock: ssl ? tpl('nginx-ssl.conf', { user: acct.username, domain: d.domain, names, crt: `${dir}/cert.pem`, key: `${dir}/key.pem`, locations: loc(true) }) : '' }),
  apache: apacheVhost(acct, site, x, ver, names) };
}
function nginxVhost(acct, d, x) {
  assertSafe(d.domain, d.docroot, acct.username);
  if (!SAFE_PATH.test(d.docroot)) throw new Error('unsafe docroot');
  const names = serverNames(d).join(' ');
  if (acct.suspended) return tpl('nginx-suspended.conf', { user: acct.username, domain: d.domain, names });
  return tpl('nginx-vhost.conf', { user: acct.username, domain: d.domain, names, locations: locations(acct, d, x), sslBlock: sslBlock(acct, d, names, x), extraBlocks: mailSetupBlock(d) });
}
function sslBlock(acct, d, names, x) {
  if (!d.ssl) return '';
  const dir = `${paths.etc}/ssl/domains/${d.domain}`;
  return tpl('nginx-ssl.conf', { user: acct.username, domain: d.domain, names, crt: `${dir}/cert.pem`, key: `${dir}/key.pem`, locations: locations(acct, d, x, { https: true }) });
}
function apacheVhost(acct, d, x, ver, wildcard = null) {
  assertSafe(d.domain, d.docroot, acct.username);
  if (!SAFE_PATH.test(d.docroot)) throw new Error('unsafe docroot');
  const aliases = wildcard || serverNames(d).slice(1).join(' ') || d.domain;
  return tpl('apache-vhost.conf', { user: acct.username, domain: d.domain, serverName: wildcard ? `wildcard.invalid` : d.domain, aliases, docroot: d.docroot,
    socket: poolSocket(acct.username, ver), phpExts: ['php', 'phtml', ...x.phpExts].join('|'),
    handlers: x.staticExts.length ? `    <FilesMatch "\\.(${x.staticExts.join('|')})$">\n        SetHandler default-handler\n    </FilesMatch>\n` : '' });
}
const nginxFile = (domain) => path.join(NGINX_DIR, `cp-${domain}.conf`);
const apacheFile = (domain) => path.join(APACHE_DIR, `cp-${domain}.conf`);
// Files that name a pool's socket are for root only (see poolSocket).
function putFile(file, content) {
  const secret = file.startsWith(`${APACHE_DIR}/`) || String(content).includes(`${FPM_DIR}/s/`);
  if (secret && fs.existsSync(file)) fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, content, { mode: secret ? 0o600 : 0o644 });
}
const redirectFile = (domain) => path.join(paths.etc, 'nginx', 'redirect-https', `${domain}.conf`);

// ---------- transactional apply ----------
// changes: [{ file, content }]  (content null = delete)
// reload: set of 'nginx' | 'apache' | 'php-X.Y'
// One batch at a time: two half-applied batches could roll back each other's files.
let applyChain = Promise.resolve();
function apply(changes, reload) {
  const p = applyChain.then(() => applyNow(changes, reload));
  applyChain = p.catch(() => {});
  return p;
}
async function applyNow(changes, reload) {
  const backups = changes.map((c) => ({ file: c.file, old: fs.existsSync(c.file) ? fs.readFileSync(c.file) : null }));
  const restore = () => { for (const b of backups) { if (b.old === null) fs.rmSync(b.file, { force: true }); else putFile(b.file, b.old); } };
  try {
    for (const c of changes) {
      if (c.content === null) fs.rmSync(c.file, { force: true });
      else { fs.mkdirSync(path.dirname(c.file), { recursive: true }); putFile(c.file, c.content); }
    }
    for (const r of reload) {
      const test = r === 'nginx' ? ['nginx', ['-t']] : r === 'apache' ? ['apache2ctl', ['configtest']] : [`php-fpm${r.slice(4)}`, ['-t']];
      const t = await run(test[0], test[1], { timeout: 30000 });
      if (!t.ok) { const e = new Error(`${r} config test failed: ${(t.stderr || t.stdout).trim().split('\n').slice(-3).join(' ')}`); e.status = 500; throw e; }
    }
  } catch (e) { restore(); throw e; }
  for (const r of reload) {
    const unit = r === 'nginx' ? 'nginx' : r === 'apache' ? 'apache2' : `php${r.slice(4)}-fpm`;
    const before = r === 'nginx' ? await nginxWorkers() : null;
    const res = await run('systemctl', ['reload', unit], { timeout: 60000 });
    if (!res.ok) await run('systemctl', ['restart', unit], { timeout: 60000 });
    // A reload returns before the new config is live: old workers keep accepting connections until
    // the master retires them. Wait (up to 5 s) until none of the old workers is left.
    if (before) {
      for (let i = 0; i < 100; i++) {
        const now = await nginxWorkers();
        if (!now.some((p) => before.includes(p))) break;
        await new Promise((ok) => setTimeout(ok, 50));
      }
    }
  }
  for (const c of changes) if (c.after) c.after();
}
async function nginxWorkers() {
  const r = await run('pgrep', ['-f', '^nginx: worker process']);
  return r.stdout.split('\n').filter(Boolean);
}

// Every config file for one account: one nginx + Apache vhost per web domain, and its PHP pool.
function accountChanges(acct, domains, phpVer, { remove = false, gone = [] } = {}) {
  const changes = []; const reload = new Set(['nginx', 'apache']);
  // Domains just removed from the account: their files go too.
  for (const g of gone) for (const file of [nginxFile(g), apacheFile(g), redirectFile(g)]) changes.push({ file, content: null });
  const web = domains.filter((d) => d.type !== 'alias');
  const x = extrasOf(acct.username);
  const installed = phpVersions();
  // A domain's own version (MultiPHP Manager), or the account's when that one is not installed.
  const verOf = (d) => (installed.includes(d.php_version) ? d.php_version : installed.includes(phpVer) ? phpVer : installed[0] || null);
  const used = new Set(web.map(verOf).filter(Boolean));
  for (const d of web) {
    const withAliases = { ...d, aliases: domains.filter((x) => x.type === 'alias' && d.type === 'main').map((x) => x.domain) };
    changes.push({ file: nginxFile(d.domain), content: remove ? null : nginxVhost(acct, withAliases, x) });
    changes.push({ file: apacheFile(d.domain), content: remove ? null : apacheVhost(acct, withAliases, x, verOf(d)) });
  }
  const wild = new Map(remove ? [] : query('SELECT parent, docroot FROM wildcards WHERE account = ?', acct.username).map((w) => [w.parent, w]));
  for (const name of [...domains.map((d) => d.domain), ...gone]) {
    const d = web.find((k) => k.domain === name); const f = d && wild.has(name) ? wildcardFiles(acct, d, wild.get(name), x, verOf(d)) : null;
    for (const [file, content] of [[wildNginx(name), f && f.nginx], [wildApache(name), f && f.apache]]) if (content || fs.existsSync(file)) changes.push({ file, content: content || null });
  }
  for (const d of web) {
    const on = !remove && !acct.suspended && d.ssl && d.force_https;
    changes.push({ file: redirectFile(d.domain), content: on ? 'return 301 https://$host$request_uri;\n' : null });
  }
  for (const d of domains.filter((x) => x.type === 'alias')) {
    // aliases are served by the main vhost; make sure no stale standalone files remain
    changes.push({ file: nginxFile(d.domain), content: null });
    changes.push({ file: apacheFile(d.domain), content: null });
  }
  assertSafe(acct.username);
  const cached = !remove && !acct.suspended && x.cache;
  if (cached || fs.existsSync(cacheFile(acct.username))) {
    fs.mkdirSync(path.dirname(cacheDir(acct.username)), { recursive: true }); // nginx creates only the last folder
    changes.push({ file: cacheFile(acct.username), content: cached ? `# Managed by the control panel (NGINX Manager).
proxy_cache_path ${cacheDir(acct.username)} levels=1:2 keys_zone=cp_${acct.username}:1m max_size=256m inactive=60m use_temp_path=off;\n` : null });
  }
  for (const ver of installed) {
    const content = !remove && used.has(ver) ? poolConfig(acct.username, ver, { maxChildren: x.maxChildren, exts: x.phpExts }) : null;
    if (content || fs.existsSync(poolFile(ver, acct.username))) { changes.push({ file: poolFile(ver, acct.username), content, after: remove ? () => { dropPool(acct.username); fs.rmSync(cacheDir(acct.username), { recursive: true, force: true }); } : null }); reload.add(`php-${ver}`); }
  }
  return { changes, reload };
}

// The server's own pools (phpMyAdmin, webmail) and the default "www" pool need the same protection. The
// installer writes them with well-known socket paths; this moves the first two to secret ones and closes
// the last one, which nothing here uses. Also rewrites accounts that still have an old socket path.
async function secureSharedPools() {
  const changes = []; const reload = new Set();
  const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
  for (const ver of phpVersions()) {
    const dir = `/etc/php/${ver}/fpm/pool.d`;
    const lock = `${dir}/zz-cp-www.conf`; const text = '; Managed by the control panel: the default pool is not used, so only root may connect to it.\n[www]\nlisten.owner = root\nlisten.group = root\nlisten.mode = 0600\n';
    const www = /^\s*\[www\]/m.test(read(`${dir}/www.conf`) || '') ? text : null;
    if (read(lock) !== www) { changes.push({ file: lock, content: www }); reload.add(`php-${ver}`); }
    for (const name of ['pma', 'roundcube']) {
      const pool = `${dir}/cp-${name}.conf`; const front = path.join(NGINX_CONFD, `cp-${name}.conf`);
      const p = read(pool); const n = read(front); const old = `/run/php/cp-${name}.sock`;
      if (!p || !n || !(p.includes(old) || n.includes(old))) continue;
      changes.push({ file: pool, content: p.replace(old, poolListen(name, ver)) }, { file: front, content: n.replace(old, poolSocket(name, ver)) });
      reload.add(`php-${ver}`); reload.add('nginx');
    }
  }
  const lock = () => { // a reload keeps the open socket and its old mode
    for (const ver of phpVersions()) { const f = `/run/php/php${ver}-fpm.sock`; if (/^\s*\[www\]/m.test(read(`/etc/php/${ver}/fpm/pool.d/www.conf`) || '') && fs.existsSync(f)) { fs.chmodSync(f, 0o600); fs.chownSync(f, 0, 0); } }
  };
  if (changes.length) await apply(changes, new Set([...reload].sort((a, b) => b.startsWith('php') - a.startsWith('php'))));
  lock();
}
const usesOldSocket = (domain) => { try { return fs.readFileSync(apacheFile(domain), 'utf8').includes('/run/php/cp-'); } catch { return false; } };

module.exports = { templatePrint, secureSharedPools, usesOldSocket, apply, accountChanges, phpVersions, poolSocket, cacheDir, appSocket, extrasOf, nginxFile, apacheFile, DOMLOGS, serverNames, mailSetupNames, certNames };
