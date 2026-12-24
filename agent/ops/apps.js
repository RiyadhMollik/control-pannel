'use strict';
// Setup Node.js App and Setup Python App. Each application is a systemd service that runs as the hosting
// account with memory, CPU and process limits. systemd owns its listening socket (/run/cp-apps/<id>.sock,
// root:www-data 0660) and nginx proxies the chosen domain or path to it.
const fs = require('fs');
const path = require('path');
const v = require('../../shared/validate');
const { run, must } = require('../../shared/exec');
const linux = require('../lib/linux');
const paths = require('../paths');
const webconf = require('../lib/webconf');
const bgtask = require('../lib/bgtask');
const { syncAccounts } = require('../lib/websync');
const { logConfined, runConfined } = require('../lib/confined');
const { runAs } = require('../lib/runas');

const HELPERS = path.join(__dirname, '..', 'helper');
const UNITS = '/etc/systemd/system';
const ENV_DIR = path.join(paths.etc, 'apps');
const LIMITS = { memory_mb: 512, cpu_percent: 100, tasks: 100, max_apps: 10 }; // server setting "app_limits" overrides
const FEATURE = { node: 'nodejs_app', python: 'python_app' };

const schema = `CREATE TABLE IF NOT EXISTS apps (id INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE, type TEXT NOT NULL, root TEXT NOT NULL,
  domain TEXT NOT NULL REFERENCES domains(domain) ON DELETE CASCADE ON UPDATE CASCADE, path TEXT NOT NULL,
  version TEXT NOT NULL, mode TEXT NOT NULL, startup TEXT NOT NULL, entry TEXT NOT NULL DEFAULT '', env TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL, UNIQUE (domain, path));
  CREATE INDEX IF NOT EXISTS apps_account ON apps(account);`;

const relPath = v.str({ min: 1, max: 200, re: /^\/?[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)*\/?$/ });
const uri = v.str({ max: 100, re: /^\/?([A-Za-z0-9_][A-Za-z0-9_-]*(\/[A-Za-z0-9_][A-Za-z0-9_-]*)*)?\/?$/ });
const idS = v.int({ min: 1 });
const typeS = v.oneOf(['node', 'python']);
const envS = v.map(v.str({ re: /^[A-Za-z_][A-Za-z0-9_]{0,99}$/ }), v.str({ max: 4000, trim: false }), { max: 100 });
const RESERVED_ENV = /^(LISTEN_\w+|CP_BASE_URI|NOTIFY_SOCKET)$/;

// ---------- runtimes ----------
async function nodeVersions() {
  const out = [];
  for (const bin of ['/usr/local/cp/node/bin/node', '/usr/bin/node', ...safeDirs('/opt/cp-node').map((d) => `/opt/cp-node/${d}/bin/node`)]) {
    if (!fs.existsSync(bin)) continue;
    const r = await run(bin, ['--version']); const m = r.stdout.match(/^v((\d+)\.\d+\.\d+)/);
    if (m && !out.some((x) => x.id === m[2])) out.push({ id: m[2], full: m[1], bin });
  }
  return out.sort((a, b) => b.id - a.id);
}
function safeDirs(d) { try { return fs.readdirSync(d).filter((x) => /^[A-Za-z0-9._-]+$/.test(x)); } catch { return []; } }
async function pythonVersions() {
  const out = [];
  for (const f of safeDirs('/usr/bin').filter((x) => /^python3\.\d+$/.test(x))) {
    const r = await run(`/usr/bin/${f}`, ['--version']); const m = (r.stdout + r.stderr).match(/Python (\S+)/);
    if (m) out.push({ id: f.slice(6), full: m[1], bin: `/usr/bin/${f}` });
  }
  return out.sort((a, b) => b.id.split('.')[1] - a.id.split('.')[1]);
}
const versionsOf = (type) => (type === 'node' ? nodeVersions() : pythonVersions());
const npmCli = () => ['/usr/local/cp/node/lib/node_modules/npm/bin/npm-cli.js', '/usr/lib/node_modules/npm/bin/npm-cli.js', '/usr/share/nodejs/npm/bin/npm-cli.js'].find((f) => fs.existsSync(f)) || null;
const venvOf = (a) => `${linux.homeOf(a.account)}/virtualenv/app${a.id}`;
const limits = (store) => ({ ...LIMITS, ...store.setting('app_limits', {}) });

// ---------- systemd units ----------
const unit = (id) => `cp-app-${id}`;
const envFile = (id) => path.join(ENV_DIR, `${id}.env`);
const quote = (s) => `"${s.replace(/[\\"$`]/g, '\\$&')}"`;
async function unitFiles(store, a) {
  const home = linux.homeOf(a.account); const lim = limits(store);
  const versions = await versionsOf(a.type);
  const rt = versions.find((x) => x.id === a.version) || versions[0];
  if (!rt) throw Object.assign(new Error(`${a.type === 'node' ? 'Node.js' : 'Python'} is not installed on this server`), { status: 503 });
  const root = `${home}${a.root}`; const startup = `${root}/${a.startup}`;
  for (const x of [root, startup, a.entry]) if (!/^[A-Za-z0-9._\/-]*$/.test(x)) throw new Error('unsafe value in unit file');
  const exec = a.type === 'node' ? `${rt.bin} ${HELPERS}/nodeapp.js ${startup}` : `${venvOf(a)}/bin/python -u ${HELPERS}/pyapp.py ${startup} ${a.entry}`;
  const binDir = a.type === 'node' ? path.dirname(rt.bin) : `${venvOf(a)}/bin`;
  const env = { HOME: home, USER: a.account, LANG: 'C.UTF-8', PORT: '3000', PATH: `${binDir}:/usr/local/bin:/usr/bin:/bin`, CP_BASE_URI: a.path === '/' ? '' : a.path,
    ...(a.type === 'node' ? { NODE_ENV: a.mode } : { APP_ENV: a.mode }), ...JSON.parse(a.env) };
  return {
    [`${UNITS}/${unit(a.id)}.socket`]: `# Managed by the control panel. Changes are overwritten.
[Unit]
Description=Listening socket of application ${a.id} (${a.account})

[Socket]
ListenStream=${webconf.appSocket(a.id)}
SocketUser=root
SocketGroup=www-data
SocketMode=0660
DirectoryMode=0755
RemoveOnStop=yes

[Install]
WantedBy=sockets.target
`,
    [`${UNITS}/${unit(a.id)}.service`]: `# Managed by the control panel. Changes are overwritten.
[Unit]
Description=Application ${a.id} of ${a.account} (${a.type})
Requires=${unit(a.id)}.socket
After=network.target ${unit(a.id)}.socket
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
User=${a.account}
Group=${a.account}
WorkingDirectory=${root}
EnvironmentFile=${envFile(a.id)}
ExecStart=${exec}
Restart=on-failure
RestartSec=2
TimeoutStopSec=10
KillMode=control-group
SyslogIdentifier=${unit(a.id)}
UMask=0022
NoNewPrivileges=yes
CapabilityBoundingSet=
RestrictSUIDSGID=yes
LockPersonality=yes
ProtectSystem=full
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
MemoryMax=${lim.memory_mb}M
MemorySwapMax=0
CPUQuota=${lim.cpu_percent}%
TasksMax=${lim.tasks}

[Install]
WantedBy=multi-user.target
`,
    [envFile(a.id)]: Object.entries(env).map(([k, val]) => `${k}=${quote(val)}\n`).join(''),
  };
}
async function stopUnit(id) {
  await run('systemctl', ['disable', '--now', `${unit(id)}.socket`, `${unit(id)}.service`], { timeout: 60000 });
  await run('systemctl', ['reset-failed', `${unit(id)}.socket`, `${unit(id)}.service`]);
}
async function removeUnit(id) {
  await stopUnit(id);
  for (const f of [`${UNITS}/${unit(id)}.socket`, `${UNITS}/${unit(id)}.service`, envFile(id)]) fs.rmSync(f, { force: true });
}
// Writes the units; returns whether anything changed.
async function writeUnits(store, a) {
  fs.mkdirSync(ENV_DIR, { recursive: true, mode: 0o700 }); fs.chmodSync(ENV_DIR, 0o700);
  let changed = false;
  for (const [f, text] of Object.entries(await unitFiles(store, a))) {
    if (fs.existsSync(f) && fs.readFileSync(f, 'utf8') === text) continue;
    fs.writeFileSync(f, text, { mode: f.startsWith(ENV_DIR) ? 0o600 : 0o644 }); changed = true;
  }
  if (changed) await must('systemctl', ['daemon-reload']);
  return changed;
}
async function startUnit(store, a) {
  await writeUnits(store, a);
  await run('systemctl', ['reset-failed', `${unit(a.id)}.socket`, `${unit(a.id)}.service`]);
  await must('systemctl', ['enable', '--quiet', `${unit(a.id)}.socket`, `${unit(a.id)}.service`]);
  await must('systemctl', ['start', `${unit(a.id)}.socket`]);
  const r = await run('systemctl', ['restart', `${unit(a.id)}.service`], { timeout: 60000 });
  await new Promise((ok) => setTimeout(ok, 1200));
  const s = await status(a);
  if (!r.ok || s.state !== 'active') return { started: false, ...s };
  return { started: true, ...s };
}
async function status(a) {
  const r = await run('systemctl', ['show', `${unit(a.id)}.service`, '-p', 'ActiveState,SubState,MainPID,MemoryCurrent,NRestarts']);
  const kv = Object.fromEntries(r.stdout.trim().split('\n').map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)]; }));
  return { state: a.enabled ? kv.ActiveState : 'stopped', sub: kv.SubState, pid: Number(kv.MainPID) || null, memory: /^\d+$/.test(kv.MemoryCurrent) ? Number(kv.MemoryCurrent) : null, restarts: Number(kv.NRestarts) || 0 };
}

// Makes the units match the database: applications of deleted domains or accounts go, those of suspended
// accounts stop, and those of accounts that are active again start.
let reconciling = Promise.resolve();
function reconcile(store) { reconciling = reconciling.then(() => doReconcile(store), () => doReconcile(store)); return reconciling; }
async function doReconcile(store) {
  const want = new Map(store.all('SELECT p.* FROM apps p JOIN accounts a ON a.username = p.account WHERE p.enabled = 1 AND a.suspended = 0').map((a) => [a.id, a]));
  let reload = false;
  for (const f of fs.readdirSync(UNITS)) {
    const m = f.match(/^cp-app-(\d+)\.(service|socket)$/);
    if (m && !want.has(Number(m[1]))) { await removeUnit(Number(m[1])); reload = true; }
  }
  if (reload) await run('systemctl', ['daemon-reload']);
  for (const a of want.values()) if (!fs.existsSync(`${UNITS}/${unit(a.id)}.service`)) await startUnit(store, a).catch((e) => console.error(`[apps] ${a.id}:`, e.message));
}
async function stopAccount(store, username) { for (const a of store.all('SELECT id FROM apps WHERE account = ?', username)) await removeUnit(a.id); }

// ---------- helpers for the ops ----------
function needFeature(ctx, type) {
  const a = ctx.store.get('SELECT package FROM accounts WHERE username = ?', ctx.actor.name);
  if (require('./packages').disabledFeatures(ctx.store, a.package, ctx.actor.name).has(FEATURE[type])) throw ctx.httpError(403, 'This feature is not enabled for your account');
}
function mine(ctx, id) {
  const a = ctx.store.get('SELECT * FROM apps WHERE id = ? AND account = ?', id, ctx.actor.name);
  if (!a) throw ctx.httpError(404, 'No such application');
  needFeature(ctx, a.type);
  return a;
}
const norm = (p) => `/${p.replace(/^\/+|\/+$/g, '')}`;
async function assertPlace(ctx, a, exceptId = 0) {
  const bad = (msg, field) => Object.assign(ctx.httpError(400, msg), { field });
  if (!ctx.store.get("SELECT 1 FROM domains WHERE domain = ? AND account = ? AND type != 'alias'", a.domain, ctx.actor.name)) throw bad('That domain is not on your account', 'domain');
  if (ctx.store.get('SELECT 1 FROM apps WHERE domain = ? AND path = ? AND id != ?', a.domain, a.path, exceptId)) throw bad('Another application already uses that address', 'path');
  if (/^\/(public_html|mail|etc|logs|tmp|ssl|virtualenv)(\/|$)/.test(a.root)) throw bad('Keep the application outside public_html and the system folders, so its source files are never served', 'root');
}
async function pickVersion(ctx, type, version) {
  const versions = await versionsOf(type);
  const rt = version ? versions.find((x) => x.id === version) : versions[0];
  if (!rt) throw Object.assign(ctx.httpError(version ? 400 : 503, version ? 'That version is not installed' : `${type === 'node' ? 'Node.js' : 'Python'} is not installed on this server`), { field: 'version' });
  return rt;
}
function cleanEnv(ctx, env) { for (const k of Object.keys(env)) if (RESERVED_ENV.test(k)) throw ctx.httpError(400, `${k} is set by the panel`); return JSON.stringify(env); }
const SAMPLE = {
  node: "const http = require('http');\n\nhttp.createServer((req, res) => {\n  res.setHeader('Content-Type', 'text/plain');\n  res.end(`It works! Node.js ${process.version}\\n`);\n}).listen(process.env.PORT);\n",
  python: "import sys\n\n\ndef application(environ, start_response):\n    start_response('200 OK', [('Content-Type', 'text/plain')])\n    return [f'It works! Python {sys.version.split()[0]}\\n'.encode()]\n",
};
async function makeVenv(ctx, a, rt) {
  await runAs(a.account, 'mkdirp', { path: '/virtualenv' });
  const r = await runConfined(a.account, 'venv', [rt.bin, '-m', 'venv', '--clear', venvOf(a)]);
  if (!r.ok) throw ctx.httpError(500, `The virtual environment could not be created: ${(r.stderr || r.stdout).trim().split('\n').slice(-2).join(' ')}`);
}
const view = async (a) => ({ id: a.id, type: a.type, root: a.root, domain: a.domain, path: a.path, version: a.version, mode: a.mode, startup: a.startup, entry: a.entry,
  env: JSON.parse(a.env), enabled: !!a.enabled, created: a.created, venv: a.type === 'python' ? venvOf(a).replace(linux.homeOf(a.account), '~') : null, ...await status(a) });

const ops = {
  'apps.list': {
    role: 'account', read: true,
    schema: v.obj({ type: typeS }),
    async handler({ type }, ctx) {
      needFeature(ctx, type);
      const versions = await versionsOf(type);
      return {
        versions: versions.map(({ id, full }) => ({ id, full })), limits: limits(ctx.store), npm: !!npmCli(),
        domains: ctx.store.all("SELECT domain FROM domains WHERE account = ? AND type != 'alias' ORDER BY type != 'main', domain", ctx.actor.name).map((d) => d.domain),
        apps: await Promise.all(ctx.store.all('SELECT * FROM apps WHERE account = ? AND type = ? ORDER BY id', ctx.actor.name, type).map(view)),
      };
    },
  },
  'apps.create': {
    role: 'account',
    schema: v.obj({ type: typeS, root: relPath, domain: v.str({ re: v.RE.domain, lower: true }), path: v.optional(uri, '/'), version: v.optional(v.str({ re: /^[0-9.]{1,10}$/ })),
      mode: v.optional(v.oneOf(['production', 'development']), 'production'), startup: v.optional(relPath), entry: v.optional(v.str({ re: /^[A-Za-z_][A-Za-z0-9_]{0,60}$/ }), 'application'), envData: v.optional(envS, {}) }),
    target: (a) => `${a.domain}${a.path || '/'}`,
    async handler(args, ctx) {
      const { store } = ctx; const user = ctx.actor.name;
      needFeature(ctx, args.type); require('./files').assertQuota(ctx);
      const max = limits(store).max_apps;
      if (store.get('SELECT COUNT(*) n FROM apps WHERE account = ?', user).n >= max) throw ctx.httpError(403, `Up to ${max} applications are allowed per account`);
      const a = { account: user, type: args.type, root: norm(args.root), domain: args.domain, path: norm(args.path), mode: args.mode,
        startup: (args.startup || (args.type === 'node' ? 'app.js' : 'passenger_wsgi.py')).replace(/^\//, ''), entry: args.type === 'python' ? args.entry : '', env: cleanEnv(ctx, args.envData) };
      await assertPlace(ctx, a);
      const rt = await pickVersion(ctx, a.type, args.version); a.version = rt.id;
      await runAs(user, 'mkdirp', { path: a.root });
      const file = `${a.root}/${a.startup}`;
      const exists = await runAs(user, 'stat', { path: file }).then(() => true, (e) => { if (e.status === 404) return false; throw e; });
      if (!exists) { await runAs(user, 'mkdirp', { path: path.posix.dirname(file) }); await runAs(user, 'write', { path: file }, { input: SAMPLE[a.type] }); }
      const cols = Object.keys(a);
      a.id = Number(store.run(`INSERT INTO apps (${cols.join(', ')}, created) VALUES (${cols.map(() => '?').join(', ')}, ?)`, ...cols.map((k) => a[k]), Date.now()).lastInsertRowid);
      a.enabled = 1;
      try {
        if (a.type === 'python') await makeVenv(ctx, a, rt);
        const started = await startUnit(store, a);
        await syncAccounts(store, [user], { nginxOnly: true });
        return { id: a.id, sample: !exists, ...started };
      } catch (e) {
        store.run('DELETE FROM apps WHERE id = ?', a.id);
        await removeUnit(a.id); await run('systemctl', ['daemon-reload']);
        await syncAccounts(store, [user], { nginxOnly: true }).catch(() => {});
        throw e;
      }
    },
  },
  'apps.update': {
    role: 'account',
    schema: v.obj({ id: idS, root: relPath, domain: v.str({ re: v.RE.domain, lower: true }), path: v.optional(uri, '/'), version: v.str({ re: /^[0-9.]{1,10}$/ }),
      mode: v.oneOf(['production', 'development']), startup: relPath, entry: v.optional(v.str({ re: /^[A-Za-z_][A-Za-z0-9_]{0,60}$/ }), 'application'), envData: v.optional(envS, {}) }),
    target: (a) => String(a.id),
    async handler(args, ctx) {
      const { store } = ctx; const old = mine(ctx, args.id);
      const a = { ...old, root: norm(args.root), domain: args.domain, path: norm(args.path), mode: args.mode, startup: args.startup.replace(/^\//, ''), entry: old.type === 'python' ? args.entry : '', env: cleanEnv(ctx, args.envData) };
      await assertPlace(ctx, a, a.id);
      const rt = await pickVersion(ctx, a.type, args.version); a.version = rt.id;
      await runAs(ctx.actor.name, 'stat', { path: `${a.root}/${a.startup}` });
      const cols = ['root', 'domain', 'path', 'version', 'mode', 'startup', 'entry', 'env'];
      const put = (x) => store.run(`UPDATE apps SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, ...cols.map((c) => x[c]), a.id);
      put(a);
      try {
        if (a.type === 'python' && a.version !== old.version) await makeVenv(ctx, a, rt);
        await syncAccounts(store, [ctx.actor.name], { nginxOnly: true });
        if (a.enabled) return await startUnit(store, a);
        return status(a);
      } catch (e) { put(old); await syncAccounts(store, [ctx.actor.name], { nginxOnly: true }).catch(() => {}); if (old.enabled) await startUnit(store, old).catch(() => {}); throw e; }
    },
  },
  'apps.action': {
    role: 'account',
    schema: v.obj({ id: idS, action: v.oneOf(['start', 'stop', 'restart']) }),
    target: (a) => `${a.id} ${a.action}`,
    async handler({ id, action }, ctx) {
      const a = mine(ctx, id); const on = action !== 'stop';
      ctx.store.run('UPDATE apps SET enabled = ? WHERE id = ?', on ? 1 : 0, id); a.enabled = on ? 1 : 0;
      let r;
      if (on) r = await startUnit(ctx.store, a); else { await removeUnit(id); await run('systemctl', ['daemon-reload']); r = await status(a); }
      if (action !== 'restart') await syncAccounts(ctx.store, [ctx.actor.name], { nginxOnly: true });
      return r;
    },
  },
  'apps.delete': { // the application's files stay; only the registration and the virtual environment go
    role: 'account',
    schema: v.obj({ id: idS }),
    target: (a) => String(a.id),
    async handler({ id }, ctx) {
      const a = mine(ctx, id);
      ctx.store.run('DELETE FROM apps WHERE id = ?', id);
      await syncAccounts(ctx.store, [ctx.actor.name], { nginxOnly: true });
      await removeUnit(id); await run('systemctl', ['daemon-reload']);
      if (a.type === 'python') await runAs(a.account, 'trash', { paths: [`/virtualenv/app${id}`], permanent: true }).catch(() => {});
    },
  },
  'apps.install': { // npm install / pip install -r requirements.txt, as the account
    role: 'account',
    schema: v.obj({ id: idS, file: v.optional(relPath, 'requirements.txt') }),
    target: (a) => String(a.id),
    async handler({ id, file }, ctx) {
      const a = mine(ctx, id); const user = ctx.actor.name; const home = linux.homeOf(user); const cwd = `${home}${a.root}`;
      require('./files').assertQuota(ctx);
      let argv; const env = {};
      if (a.type === 'node') {
        const npm = npmCli();
        if (!npm) throw ctx.httpError(503, 'npm is not installed on this server');
        await runAs(user, 'stat', { path: `${a.root}/package.json` }).catch(() => { throw ctx.httpError(400, 'There is no package.json in the application folder'); });
        const rt = (await nodeVersions()).find((x) => x.id === a.version) || (await nodeVersions())[0];
        argv = [rt.bin, npm, 'install', '--no-audit', '--no-fund', '--no-update-notifier', '--loglevel=http', ...(a.mode === 'production' ? ['--omit=dev'] : [])];
        env.PATH = `${path.dirname(rt.bin)}:/usr/local/bin:/usr/bin:/bin`;
      } else {
        await runAs(user, 'stat', { path: `${a.root}/${file}` }).catch(() => { throw ctx.httpError(400, `There is no ${file} in the application folder`); });
        argv = [`${venvOf(a)}/bin/python`, '-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--progress-bar=off', '-r', `${cwd}/${file.replace(/^\//, '')}`];
      }
      return bgtask.start(`account:${user}`, a.type === 'node' ? 'npm install' : `pip install -r ${file}`, async (log) => {
        const ok = await logConfined(user, 'install', argv, { cwd, env, memoryMb: 1024 }, log);
        if (ok && a.enabled) { log('Restarting the application…'); const s = await startUnit(ctx.store, ctx.store.get('SELECT * FROM apps WHERE id = ?', id) || a); log(s.started ? 'Running.' : 'It did not start: see its log.'); }
        log(ok ? 'Finished.' : 'Failed.');
        return ok;
      });
    },
  },
  'apps.logs': {
    role: 'account', read: true,
    schema: v.obj({ id: idS, lines: v.optional(v.int({ min: 10, max: 2000 }), 300) }),
    async handler({ id, lines }, ctx) {
      mine(ctx, id);
      const r = await run('journalctl', ['-u', `${unit(id)}.service`, '-n', String(lines), '-o', 'short-iso', '--no-hostname', '--no-pager'], { timeout: 20000 });
      return { log: r.stdout.replace(/^-- No entries --\n?$/, '') };
    },
  },
  'software.task': {
    role: 'any', read: true,
    schema: v.obj({ task: v.str({ re: /^[a-f0-9]{24}$/ }) }),
    handler({ task }, { actor }) { return bgtask.get(`${actor.kind}:${actor.name}`, task); },
  },
};

function start({ store }) {
  const tick = () => reconcile(store).catch((e) => console.error('[apps]', e.message));
  setTimeout(tick, 3000).unref(); setInterval(tick, 60000).unref();
}

module.exports = { ops, schema, start, reconcile, stopAccount };
