'use strict';
// Writes web-server config for accounts and domains: nginx (front, TLS, logs) -> Apache on
// 127.0.0.1:8080 (.htaccess) -> per-account PHP-FPM pool. Every change is applied as a batch:
// old contents are kept, configs are tested, and the batch is rolled back if a test fails.
const fs = require('fs');
const path = require('path');
const { run } = require('../../shared/exec');
const paths = require('../paths');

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
function poolSocket(user) { return `/run/php/cp-${user}.sock`; }
function poolConfig(user, ver, { maxChildren = 5 } = {}) {
  assertSafe(user, ver);
  return tpl('php-fpm-pool.conf', { user, home: `${paths.homeBase}/${user}`, maxChildren });
}

// ---------- vhosts ----------
// domain: { domain, docroot, type, aliases: [] }   account: { username, suspended }
function serverNames(d) {
  const names = [d.domain];
  if (!d.domain.startsWith('www.') && d.type !== 'sub') names.push(`www.${d.domain}`);
  for (const a of d.aliases || []) { names.push(a); if (!a.startsWith('www.')) names.push(`www.${a}`); }
  return names;
}
function nginxVhost(acct, d) {
  assertSafe(d.domain, d.docroot, acct.username);
  if (!SAFE_PATH.test(d.docroot)) throw new Error('unsafe docroot');
  const names = serverNames(d).join(' ');
  if (acct.suspended) return tpl('nginx-suspended.conf', { user: acct.username, domain: d.domain, names });
  return tpl('nginx-vhost.conf', { user: acct.username, domain: d.domain, names, sslBlock: sslBlock(d, names) });
}
function sslBlock(d, names) {
  if (!d.ssl) return '';
  const dir = `${paths.etc}/ssl/domains/${d.domain}`;
  return tpl('nginx-ssl.conf', { domain: d.domain, names, crt: `${dir}/cert.pem`, key: `${dir}/key.pem` });
}
function apacheVhost(acct, d) {
  assertSafe(d.domain, d.docroot, acct.username);
  if (!SAFE_PATH.test(d.docroot)) throw new Error('unsafe docroot');
  const aliases = serverNames(d).slice(1).join(' ') || d.domain;
  return tpl('apache-vhost.conf', { user: acct.username, domain: d.domain, aliases, docroot: d.docroot, home: `${paths.homeBase}/${acct.username}` });
}
const nginxFile = (domain) => path.join(NGINX_DIR, `cp-${domain}.conf`);
const apacheFile = (domain) => path.join(APACHE_DIR, `cp-${domain}.conf`);
const redirectFile = (domain) => path.join(paths.etc, 'nginx', 'redirect-https', `${domain}.conf`);

// ---------- transactional apply ----------
// changes: [{ file, content }]  (content null = delete)
// reload: set of 'nginx' | 'apache' | 'php-X.Y'
async function apply(changes, reload) {
  const backups = changes.map((c) => ({ file: c.file, old: fs.existsSync(c.file) ? fs.readFileSync(c.file) : null }));
  const restore = () => { for (const b of backups) { if (b.old === null) fs.rmSync(b.file, { force: true }); else fs.writeFileSync(b.file, b.old); } };
  try {
    for (const c of changes) {
      if (c.content === null) fs.rmSync(c.file, { force: true });
      else { fs.mkdirSync(path.dirname(c.file), { recursive: true }); fs.writeFileSync(c.file, c.content, { mode: 0o644 }); }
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
  for (const d of web) {
    const withAliases = { ...d, aliases: domains.filter((x) => x.type === 'alias' && d.type === 'main').map((x) => x.domain) };
    changes.push({ file: nginxFile(d.domain), content: remove ? null : nginxVhost(acct, withAliases) });
    changes.push({ file: apacheFile(d.domain), content: remove ? null : apacheVhost(acct, withAliases) });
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
  for (const ver of phpVersions()) {
    const content = !remove && ver === phpVer ? poolConfig(acct.username, ver) : null;
    if (content || fs.existsSync(poolFile(ver, acct.username))) { changes.push({ file: poolFile(ver, acct.username), content }); reload.add(`php-${ver}`); }
  }
  return { changes, reload };
}

module.exports = { apply, accountChanges, phpVersions, poolSocket, nginxFile, apacheFile, DOMLOGS, serverNames };
