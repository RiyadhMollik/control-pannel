'use strict';
// Admin panel, Software: Apache and PHP modules, distro packages, system update, NGINX Manager and web templates.
const fs = require('fs');
const v = require('../../shared/validate');
const { run, must } = require('../../shared/exec');
const webconf = require('../lib/webconf');
const templates = require('../lib/webtemplates');
const { syncAccounts } = require('../lib/websync');

// ---------------------------------------------------------------- Apache modules and PHP extensions
// Only modules listed here can be switched. The others either keep the panel working, belong to another
// tool (ModSecurity, status), or would let one account act outside its own user (CGI, SSI, Lua, userdir...).
const APACHE = {
  allowmethods: 'Restrict the HTTP methods of a folder', asis: 'Send files that contain their own headers', auth_digest: 'Digest authentication',
  authn_anon: 'Anonymous access in password-protected areas', authn_dbm: 'Passwords in DBM files', authn_socache: 'Cache password lookups', authz_dbm: 'Groups in DBM files', authz_groupfile: 'Groups in plain-text files',
  authz_owner: 'Access by file owner', autoindex: 'Folder listings (Indexes tool)', brotli: 'Brotli compression', buffer: 'Buffer requests and responses', charset_lite: 'Translate character sets', data: 'Convert responses to data URLs',
  expires: 'Expiry headers for browser caching', negotiation: 'Choose files by language and type (MultiViews)', ratelimit: 'Limit the bandwidth of a response', sed: 'Edit responses with sed rules', speling: 'Correct small typing mistakes in addresses',
  substitute: 'Search and replace in responses', usertrack: 'Visitor cookies for click tracking', xml2enc: 'Character-set support for markup filters', socache_shmcb: 'Shared-memory cache used by other modules',
};
const PHP_NEEDED = new Set(['ctype', 'curl', 'dom', 'fileinfo', 'iconv', 'json', 'mbstring', 'mysqli', 'mysqlnd', 'pdo', 'pdo_mysql', 'pdo_sqlite', 'posix', 'simplexml', 'sqlite3', 'tokenizer', 'xml', 'xmlreader', 'xmlwriter', 'zip']);
const enabledApache = () => new Set(fs.readdirSync('/etc/apache2/mods-enabled').filter((f) => f.endsWith('.load')).map((f) => f.slice(0, -5)));
const phpIni = (ver) => fs.readdirSync(`/etc/php/${ver}/mods-available`).filter((f) => /^[a-z0-9_]+\.ini$/i.test(f)).map((f) => f.slice(0, -4)).sort();
const phpOn = (ver) => new Set(fs.readdirSync(`/etc/php/${ver}/fpm/conf.d`).map((f) => (f.match(/^\d+-(.+)\.ini$/) || [])[1]).filter(Boolean));
let modChain = Promise.resolve();
const oneAtATime = (fn) => { const p = modChain.then(fn, fn); modChain = p.catch(() => {}); return p; };
const tail = (r) => `${r.stderr}\n${r.stdout}`.trim().split('\n').filter((l) => !/AH00558|Syntax OK/.test(l)).slice(-3).join(' ').slice(0, 500);

// ---------------------------------------------------------------- apt
// Long apt runs live in a systemd unit of their own, so an update that restarts the panel cannot stop dpkg half way.
const JOB = 'cp-apt-job'; const JOB_LOG = '/var/log/cp/apt-job.log';
const PKG = /^[a-z0-9][a-z0-9.+-]{0,98}[a-z0-9+.]$/;
const namesS = v.arr(v.str({ re: PKG }), { min: 1, max: 50 });
const APT_ENV = { DEBIAN_FRONTEND: 'noninteractive', NEEDRESTART_SUSPEND: '1' };
// Packages the panel or the server cannot do without. Anything dpkg calls essential or required is added at run time.
const PROTECTED = /^(nginx(-.+)?|apache2(-.+)?|libapache2-mod-.+|php[\d.]*(-.+)?|mysql-.+|mariadb-.+|postfix(-.+)?|dovecot-.+|rspamd|opendkim(-.+)?|roundcube(-.+)?|phpmyadmin|pure-ftpd(-.+)?|bind9(-.+)?|dnsutils|nftables|iptables|openssh-(server|client)|systemd(-.+)?|dbus(-.+)?|cron|sudo|certbot|openssl|ca-certificates|curl|git|rsync|quota|python3(-minimal|-venv|-pip)?|python3\.\d+(-.+)?|apt(-.+)?|dpkg|linux-(image|generic|virtual).*|grub-.+|netplan\.io|ifupdown|network-manager|cloud-init)$/;
const APT = ['-q', '-o', 'DPkg::Lock::Timeout=120'];

async function job() {
  const r = await run('systemctl', ['show', `${JOB}.service`, '-p', 'ActiveState,SubState,Result,Description,LoadState']);
  const kv = Object.fromEntries(r.stdout.trim().split('\n').map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)]; }));
  const known = kv.LoadState === 'loaded';
  const running = known && (kv.ActiveState === 'activating' || (kv.ActiveState === 'active' && kv.SubState === 'running'));
  return { known, running, ok: known && !running ? kv.Result === 'success' : null, title: known ? kv.Description : '' };
}
let starting = false;
async function startJob(ctx, title, args) {
  if (starting || (await job()).running) throw ctx.httpError(409, 'A package job is already running. Wait until it has finished.');
  starting = true;
  try {
    await run('systemctl', ['stop', `${JOB}.service`]); await run('systemctl', ['reset-failed', `${JOB}.service`]);
    fs.mkdirSync('/var/log/cp', { recursive: true });
    fs.writeFileSync(JOB_LOG, `${new Date().toLocaleString()}  ${title}\n`, { mode: 0o600 }); fs.chmodSync(JOB_LOG, 0o600);
    await must('systemd-run', ['--quiet', `--unit=${JOB}`, `--description=${title}`, '--remain-after-exit', '--service-type=exec', `--property=StandardOutput=append:${JOB_LOG}`, `--property=StandardError=append:${JOB_LOG}`,
      ...Object.entries({ ...APT_ENV, LC_ALL: 'C.UTF-8' }).map(([k, val]) => `--setenv=${k}=${val}`), '--', 'apt-get', ...APT, ...args]);
  } finally { starting = false; }
  return { started: true };
}
async function simulate(ctx, args) {
  const r = await run('apt-get', ['-s', ...APT, ...args], { env: APT_ENV, timeout: 120000 });
  if (!r.ok) throw ctx.httpError(400, (r.stderr.trim().split('\n').filter((l) => l.startsWith('E:')).map((l) => l.slice(3)).join(' ') || 'apt cannot do that').slice(0, 500));
  const inst = []; const remove = [];
  for (const l of r.stdout.split('\n')) {
    const i = l.match(/^Inst (\S+) (?:\[([^\]]+)\] )?\((\S+) ([^)]*)/); const x = l.match(/^(?:Remv|Purg) (\S+)/);
    if (i) inst.push({ name: i[1], from: i[2] || null, to: i[3], security: /-security\b/.test(i[4]) });
    if (x && !remove.includes(x[1])) remove.push(x[1]);
  }
  return { install: inst, remove };
}
async function assertRemovable(ctx, names) {
  if (!names.length) return;
  const r = await run('dpkg-query', ['-W', '-f=${Package} ${Essential} ${Priority}\n', ...names]);
  const vital = r.stdout.split('\n').filter((l) => / yes | required$| important$/.test(l)).map((l) => l.split(' ')[0]);
  const bad = names.filter((n) => PROTECTED.test(n.replace(/:.*$/, '')) || vital.includes(n.replace(/:.*$/, '')));
  if (bad.length) throw ctx.httpError(403, `This would remove packages the server needs: ${bad.slice(0, 8).join(', ')}`);
}
// apt reads "name-" and "name+" as instructions when no such package exists: accept exact names only.
async function assertExist(ctx, names, installed) {
  const r = installed ? await run('dpkg-query', ['-W', '-f=${Package} ${db:Status-Status}\n', ...names]) : await run('apt-cache', ['show', '--no-all-versions', ...names], { timeout: 60000 });
  const have = new Set(installed ? r.stdout.split('\n').filter((l) => l.endsWith(' installed')).map((l) => l.split(' ')[0]) : [...r.stdout.matchAll(/^Package: (\S+)$/gm)].map((m) => m[1]));
  const missing = names.filter((n) => !have.has(n));
  if (missing.length) throw ctx.httpError(404, `${installed ? 'Not installed' : 'No such package'}: ${missing.join(', ')}`);
}
const KEEP_CONFIG = ['-o', 'Dpkg::Options::=--force-confdef', '-o', 'Dpkg::Options::=--force-confold'];
const listsAge = () => { for (const f of ['/var/lib/apt/periodic/update-success-stamp', '/var/lib/apt/lists']) { try { return fs.statSync(f).mtimeMs; } catch { /* next */ } } return null; };

// ---------------------------------------------------------------- nginx cache
const cacheGlobal = (store) => ({ enabled: false, minutes: 10, ...store.setting('nginx_cache', {}) });
async function sizeOf(dir) { if (!fs.existsSync(dir)) return 0; const r = await run('du', ['-sb', dir], { timeout: 60000 }); return Number(r.stdout.split('\t')[0]) || 0; }
const pageS = v.oneOf(['default', 'suspended']);
const pageText = v.str({ min: 1, max: 256 * 1024, trim: false, oneLine: false });

const ops = {
  // ---------------------------------------------------------------- modules
  'modules.list': {
    role: 'root', read: true,
    schema: v.obj({}),
    handler(_, { store }) {
      const on = enabledApache(); const available = new Set(fs.readdirSync('/etc/apache2/mods-available').filter((f) => f.endsWith('.load')).map((f) => f.slice(0, -5)));
      return {
        apache: [...Object.keys(APACHE).filter((m) => available.has(m)).map((m) => ({ name: m, about: APACHE[m], enabled: on.has(m), fixed: false })),
          ...[...on].filter((m) => !APACHE[m]).map((m) => ({ name: m, about: 'Used by the panel', enabled: true, fixed: true }))].sort((a, b) => a.name.localeCompare(b.name)),
        php: webconf.phpVersions().map((ver) => { const act = phpOn(ver); return { version: ver, extensions: phpIni(ver).map((e) => ({ name: e, enabled: act.has(e), fixed: PHP_NEEDED.has(e) && act.has(e) })) }; }),
        accounts: store.get('SELECT COUNT(*) n FROM accounts').n,
      };
    },
  },
  'modules.setApache': {
    role: 'root',
    schema: v.obj({ name: v.str({ re: /^[a-z0-9_]{1,40}$/ }), enabled: v.bool() }),
    target: (a) => `${a.name} ${a.enabled ? 'on' : 'off'}`,
    handler({ name, enabled }, ctx) {
      if (!Object.hasOwn(APACHE, name)) throw ctx.httpError(403, `The module ${name} cannot be changed here`);
      if (!fs.existsSync(`/etc/apache2/mods-available/${name}.load`)) throw ctx.httpError(404, `The module ${name} is not installed`);
      return oneAtATime(async () => {
        const before = enabledApache();
        if (before.has(name) === enabled) return;
        // Enabling can pull in other modules: put back exactly what was there if the test fails.
        const undo = async () => { for (const m of enabledApache()) if (!before.has(m)) await run('a2dismod', ['-q', '-f', m]); for (const m of before) if (!enabledApache().has(m)) await run('a2enmod', ['-q', m]); };
        const r = await run(enabled ? 'a2enmod' : 'a2dismod', ['-q', name]);
        const t = r.ok ? await run('apache2ctl', ['configtest'], { timeout: 30000 }) : r;
        if (!r.ok || !t.ok) { await undo(); throw ctx.httpError(400, `Nothing was changed. Apache reported: ${tail(t)}`); }
        const live = await run('systemctl', ['reload', 'apache2'], { timeout: 60000 });
        await new Promise((ok) => setTimeout(ok, 700));
        const up = await run('systemctl', ['is-active', 'apache2']);
        if (!live.ok || up.stdout.trim() !== 'active') { await undo(); await run('systemctl', ['restart', 'apache2'], { timeout: 60000 }); throw ctx.httpError(500, 'Apache did not accept the change, so it was undone'); }
      });
    },
  },
  'modules.setPhp': {
    role: 'root',
    schema: v.obj({ version: v.str({ re: /^\d\.\d$/ }), name: v.str({ re: /^[a-z0-9_]{1,40}$/i }), enabled: v.bool() }),
    target: (a) => `PHP ${a.version} ${a.name} ${a.enabled ? 'on' : 'off'}`,
    handler({ version, name, enabled }, ctx) {
      if (!webconf.phpVersions().includes(version)) throw ctx.httpError(400, `PHP ${version} is not installed`);
      if (!phpIni(version).includes(name)) throw ctx.httpError(404, `The extension ${name} is not installed`);
      if (!enabled && PHP_NEEDED.has(name)) throw ctx.httpError(403, `phpMyAdmin, webmail or most websites need ${name}: it stays on`);
      return oneAtATime(async () => {
        if (phpOn(version).has(name) === enabled) return;
        const set = (on) => run(on ? 'phpenmod' : 'phpdismod', ['-v', version, '-s', 'fpm', name]);
        await set(enabled);
        const t = await run(`php-fpm${version}`, ['-t'], { timeout: 30000 });
        if (!t.ok || /Unable to load|undefined symbol/i.test(t.stderr + t.stdout) || phpOn(version).has(name) !== enabled) { await set(!enabled); throw ctx.httpError(400, `Nothing was changed. PHP reported: ${tail(t)}`); }
        const r = await run('systemctl', ['reload', `php${version}-fpm`], { timeout: 60000 });
        if (!r.ok) { await set(!enabled); await run('systemctl', ['restart', `php${version}-fpm`], { timeout: 60000 }); throw ctx.httpError(500, 'PHP did not accept the change, so it was undone'); }
      });
    },
  },

  // ---------------------------------------------------------------- packages
  'pkg.job': {
    role: 'root', read: true,
    schema: v.obj({}),
    async handler() { const j = await job(); let log = ''; try { log = fs.readFileSync(JOB_LOG, 'utf8').slice(-200000).replace(/\r/g, '\n'); } catch { /* none yet */ } return { ...j, log: j.known ? log : '', lists: listsAge(), reboot: fs.existsSync('/run/reboot-required') }; },
  },
  'pkg.refresh': { role: 'root', schema: v.obj({}), handler(_, ctx) { return startJob(ctx, 'Refresh package lists', ['update']); } },
  'pkg.search': {
    role: 'root', read: true,
    schema: v.obj({ q: v.str({ re: /^[A-Za-z0-9][A-Za-z0-9.+-]{1,59}$/, lower: true }), installed: v.optional(v.bool(), false) }),
    async handler({ q, installed }) {
      const dp = await run('dpkg-query', ['-W', '-f=${Package}\t${Version}\t${db:Status-Status}\t${binary:Summary}\n']);
      const have = new Map(dp.stdout.split('\n').map((l) => l.split('\t')).filter((p) => p[2] === 'installed').map((p) => [p[0], { version: p[1], about: p[3] }]));
      let list;
      if (installed) list = [...have].filter(([n]) => n.includes(q)).map(([name, x]) => ({ name, about: x.about }));
      else {
        const r = await run('apt-cache', ['search', '--', q.replace(/[.+]/g, '\\$&')], { timeout: 60000 });
        list = r.stdout.split('\n').map((l) => l.match(/^(\S+) - (.*)$/)).filter(Boolean).map((m) => ({ name: m[1], about: m[2] }));
      }
      const rank = (n) => (n === q ? 0 : n.startsWith(q) ? 1 : n.includes(q) ? 2 : 3);
      list.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
      return { total: list.length, packages: list.slice(0, 200).map((p) => ({ ...p, version: have.has(p.name) ? have.get(p.name).version : null, installed: have.has(p.name), protected: PROTECTED.test(p.name) })) };
    },
  },
  'pkg.plan': { // what an install or removal would do, before it is confirmed
    role: 'root', read: true,
    schema: v.obj({ action: v.oneOf(['install', 'remove']), names: namesS }),
    async handler({ action, names }, ctx) { await assertExist(ctx, names, action === 'remove'); const p = await simulate(ctx, [action, '--', ...names]); await assertRemovable(ctx, p.remove); return p; },
  },
  'pkg.run': {
    role: 'root',
    schema: v.obj({ action: v.oneOf(['install', 'remove']), names: namesS }),
    target: (a) => `${a.action} ${a.names.join(' ')}`,
    async handler({ action, names }, ctx) {
      await assertExist(ctx, names, action === 'remove');
      await assertRemovable(ctx, (await simulate(ctx, [action, '--', ...names])).remove);
      return startJob(ctx, `${action === 'install' ? 'Install' : 'Remove'} ${names.join(', ')}`.slice(0, 200), ['-y', ...KEEP_CONFIG, action, '--', ...names]);
    },
  },
  'sysupdate.list': {
    role: 'root', read: true,
    schema: v.obj({}),
    async handler(_, ctx) {
      const p = await simulate(ctx, ['--with-new-pkgs', 'upgrade']);
      const held = await run('apt-mark', ['showhold']);
      return { packages: p.install.filter((x) => x.from), extra: p.install.filter((x) => !x.from).map((x) => x.name), held: held.stdout.split('\n').filter(Boolean), lists: listsAge(), reboot: fs.existsSync('/run/reboot-required') };
    },
  },
  'sysupdate.run': {
    role: 'root',
    schema: v.obj({ scope: v.oneOf(['all', 'security']) }),
    target: (a) => a.scope,
    async handler({ scope }, ctx) {
      const all = ['--with-new-pkgs', 'upgrade'];
      if (scope === 'all') return startJob(ctx, 'Install all updates', ['-y', ...KEEP_CONFIG, ...all]);
      const names = (await simulate(ctx, all)).install.filter((x) => x.from && x.security).map((x) => x.name);
      if (!names.length) throw ctx.httpError(409, 'There are no security updates to install');
      const args = ['--only-upgrade', 'install', '--', ...names];
      await assertRemovable(ctx, (await simulate(ctx, args)).remove);
      return startJob(ctx, 'Install security updates', ['-y', ...KEEP_CONFIG, ...args]);
    },
  },

  // ---------------------------------------------------------------- NGINX Manager
  'nginx.status': {
    role: 'root', read: true,
    schema: v.obj({}),
    async handler(_, { store }) {
      const [ver, st] = await Promise.all([run('nginx', ['-v']), run('systemctl', ['show', 'nginx', '-p', 'ActiveState,ActiveEnterTimestamp,TasksCurrent'])]);
      const g = cacheGlobal(store); const own = new Map(store.all('SELECT * FROM nginx_cache').map((c) => [c.account, !!c.enabled]));
      const accounts = [];
      for (const a of store.all('SELECT username, domain, suspended FROM accounts ORDER BY username')) accounts.push({ username: a.username, domain: a.domain, mode: own.has(a.username) ? (own.get(a.username) ? 'on' : 'off') : 'default', enabled: own.has(a.username) ? own.get(a.username) : g.enabled, size: await sizeOf(webconf.cacheDir(a.username)) });
      const kv = Object.fromEntries(st.stdout.trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
      return { version: (ver.stderr.match(/nginx\/(\S+)/) || [])[1] || '', active: kv.ActiveState, since: kv.ActiveEnterTimestamp, global: g, accounts };
    },
  },
  'nginx.setGlobal': {
    role: 'root',
    schema: v.obj({ enabled: v.bool(), minutes: v.int({ min: 1, max: 1440 }) }),
    target: (a) => (a.enabled ? `on, ${a.minutes} min` : 'off'),
    async handler(a, { store }) {
      const old = store.setting('nginx_cache', null); store.setSetting('nginx_cache', a);
      try { await syncAccounts(store, store.all('SELECT username FROM accounts').map((x) => x.username), { nginxOnly: true }); } catch (e) { store.setSetting('nginx_cache', old || { enabled: false, minutes: 10 }); throw e; }
    },
  },
  'nginx.setAccount': {
    role: 'root',
    schema: v.obj({ account: v.str({ re: v.RE.username }), mode: v.oneOf(['default', 'on', 'off']) }),
    target: (a) => `${a.account} ${a.mode}`,
    async handler({ account, mode }, ctx) {
      const { store } = ctx;
      if (!store.get('SELECT 1 FROM accounts WHERE username = ?', account)) throw ctx.httpError(404, `No account named ${account}`);
      const old = store.get('SELECT enabled FROM nginx_cache WHERE account = ?', account);
      const put = (on) => (on === null ? store.run('DELETE FROM nginx_cache WHERE account = ?', account) : store.run('INSERT INTO nginx_cache (account, enabled) VALUES (?,?) ON CONFLICT(account) DO UPDATE SET enabled = excluded.enabled', account, on));
      put(mode === 'default' ? null : mode === 'on' ? 1 : 0);
      try { await syncAccounts(store, [account], { nginxOnly: true }); } catch (e) { put(old ? old.enabled : null); throw e; }
    },
  },
  'nginx.clear': {
    role: 'root',
    schema: v.obj({ account: v.optional(v.str({ re: v.RE.username }), null) }),
    target: (a) => a.account || 'all accounts',
    handler({ account }, ctx) {
      if (account && !ctx.store.get('SELECT 1 FROM accounts WHERE username = ?', account)) throw ctx.httpError(404, `No account named ${account}`);
      for (const u of account ? [account] : ctx.store.all('SELECT username FROM accounts').map((a) => a.username)) {
        const dir = webconf.cacheDir(u); // nginx keeps the folder open, so only its contents go
        if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir)) fs.rmSync(`${dir}/${f}`, { recursive: true, force: true });
      }
    },
  },
  'nginx.rebuild': { // writes every account's web config again, for example after an update of the templates
    role: 'root',
    schema: v.obj({}),
    async handler(_, { store }) { const all = store.all('SELECT username FROM accounts').map((x) => x.username); await syncAccounts(store, all); return { accounts: all.length }; },
  },

  // ---------------------------------------------------------------- Web Template Editor
  'webtpl.get': {
    role: 'root', read: true,
    schema: v.obj({}),
    handler() { return { default: templates.read('default'), suspended: templates.read('suspended'), skeleton: { files: templates.skeleton(), edited: templates.skeletonEdited() } }; },
  },
  'webtpl.save': { role: 'root', schema: v.obj({ page: pageS, content: pageText }), target: (a) => a.page, handler({ page, content }) { templates.save(page, content); } },
  'webtpl.reset': {
    role: 'root', schema: v.obj({ page: v.oneOf(['default', 'suspended', 'skeleton']) }), target: (a) => a.page,
    handler({ page }) { if (page === 'skeleton') templates.resetSkeleton(); else templates.reset(page); },
  },
  'webtpl.saveSkeleton': {
    role: 'root',
    schema: v.obj({ files: v.arr(v.obj({ name: v.str({ re: templates.NAME }), content: v.str({ max: 256 * 1024, trim: false, oneLine: false }) }), { max: 30 }) }),
    target: (a) => a.files.map((f) => f.name).join(', '),
    handler({ files }, ctx) {
      if (new Set(files.map((f) => f.name)).size !== files.length) throw ctx.httpError(400, 'Two files have the same name');
      templates.saveSkeleton(files);
    },
  },
};

const schema = 'CREATE TABLE IF NOT EXISTS nginx_cache (account TEXT PRIMARY KEY REFERENCES accounts(username) ON DELETE CASCADE, enabled INTEGER NOT NULL);';
function start() { try { templates.reapply(); } catch (e) { console.error('[software] web templates:', e.message); } }

module.exports = { ops, schema, start };
