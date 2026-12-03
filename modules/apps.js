'use strict';
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const config = require('../lib/config');
const { safePath, httpError } = require('../lib/safePath');
const { run } = require('../lib/exec');

const REGISTRY = path.join(config.DATA_DIR, 'apps.json');
const UNIT_DIR = path.join(os.homedir(), '.config', 'systemd', 'user');
const TYPES = ['node', 'python', 'django', 'php', 'wordpress', 'static'];
const SERVICE_TYPES = ['node', 'python', 'django']; // need a long-running process
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;

// ---------- registry ----------
function load() { try { return JSON.parse(fs.readFileSync(REGISTRY, 'utf8')); } catch { return []; } }
function save(apps) { fs.writeFileSync(REGISTRY, JSON.stringify(apps, null, 2), { mode: 0o600 }); }
function find(id) { const a = load().find((x) => x.id === id); if (!a) throw httpError(404, 'App not found'); return a; }
function update(id, patch) { const apps = load(); const i = apps.findIndex((x) => x.id === id); apps[i] = { ...apps[i], ...patch }; save(apps); return apps[i]; }
const unitName = (id) => `cp-app-${id}.service`;
const appDir = (a) => safePath(config.get().fileRoot, a.dir);

function nextPort(apps) {
  const used = new Set(apps.map((a) => a.port));
  let p = 3001; while (used.has(p)) p += 1; return p;
}

const { startTask, step, running } = require('../lib/tasks');

// ---------- systemd user units ----------
function sdEscape(v) {
  if (/[\r\n]/.test(v)) throw httpError(400, 'Values cannot contain newlines');
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
}
function startCommand(a, dir) {
  if (a.startCmd) return `/bin/sh -c "${sdEscape(a.startCmd)}"`;
  const nodeBin = process.execPath;
  if (a.type === 'node') {
    const pkg = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { return {}; } })();
    if (pkg.scripts && pkg.scripts.start && !a.entry) return `${path.join(path.dirname(nodeBin), 'npm')} start`;
    return `${nodeBin} ${sdEscape(a.entry || 'server.js')}`;
  }
  const gunicorn = path.join(dir, 'venv', 'bin', 'gunicorn');
  if (a.type === 'django') return `${gunicorn} --bind 127.0.0.1:${a.port} --workers 2 ${sdEscape(a.entry || `${a.djangoProject || 'mysite'}.wsgi:application`)}`;
  if (a.type === 'python') return `${gunicorn} --bind 127.0.0.1:${a.port} --workers 2 ${sdEscape(a.entry || 'app:application')}`;
  throw httpError(400, 'This app type does not run as a service');
}
async function writeUnit(a) {
  const dir = appDir(a);
  const env = { PORT: String(a.port), NODE_ENV: 'production', PYTHONUNBUFFERED: '1', PATH: `${path.dirname(process.execPath)}:${path.join(dir, 'venv', 'bin')}:/usr/local/bin:/usr/bin:/bin`, ...(a.env || {}) };
  const unit = [
    '[Unit]', `Description=Control panel app ${a.id} (${a.type})`, 'After=network.target', '',
    '[Service]', `WorkingDirectory=${sdEscape(dir)}`, `ExecStart=${startCommand(a, dir)}`,
    ...Object.entries(env).map(([k, v]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw httpError(400, `Invalid env name: ${k}`);
      return `Environment="${k}=${sdEscape(String(v))}"`;
    }),
    'Restart=on-failure', 'RestartSec=3', '',
    '[Install]', 'WantedBy=default.target', '',
  ].join('\n');
  await fsp.mkdir(UNIT_DIR, { recursive: true });
  await fsp.writeFile(path.join(UNIT_DIR, unitName(a.id)), unit);
  await run('systemctl', ['--user', 'daemon-reload']);
}
async function sd(action, a) {
  const r = await run('systemctl', ['--user', action, unitName(a.id)], { timeout: 30000 });
  if (!r.ok && action !== 'stop' && action !== 'disable') throw httpError(500, r.stderr || `systemctl ${action} failed`);
}
async function serviceState(a) {
  if (!SERVICE_TYPES.includes(a.type)) return 'n/a';
  const r = await run('systemctl', ['--user', 'is-active', unitName(a.id)]);
  return r.stdout.trim() || 'inactive';
}

// ---------- starter templates ----------
const STARTERS = {
  node: { 'server.js': `const http = require('http');\nconst port = process.env.PORT || 3000;\nhttp.createServer((req, res) => {\n  res.writeHead(200, { 'Content-Type': 'text/html' });\n  res.end('<h1>Hello from Node.js</h1>');\n}).listen(port, '127.0.0.1', () => console.log('listening on ' + port));\n`,
    'package.json': '{\n  "name": "app",\n  "version": "1.0.0",\n  "main": "server.js"\n}\n' },
  python: { 'app.py': `def application(environ, start_response):\n    start_response('200 OK', [('Content-Type', 'text/html')])\n    return [b'<h1>Hello from Python</h1>']\n`, 'requirements.txt': '' },
  php: { 'index.php': "<?php\necho '<h1>Hello from PHP ' . PHP_VERSION . '</h1>';\n" },
  static: { 'index.html': '<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>New site</title></head>\n<body><h1>It works!</h1></body></html>\n' },
};

async function setupApp(a, log) {
  const dir = appDir(a);
  if (a.type === 'node') {
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      await step(log, path.join(path.dirname(process.execPath), 'npm'), ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: dir, env: { PATH: `${path.dirname(process.execPath)}:${process.env.PATH}` } });
    } else log('No package.json, skipping npm install');
  }
  if (a.type === 'python' || a.type === 'django') {
    if (!fs.existsSync(path.join(dir, 'venv'))) await step(log, 'python3', ['-m', 'venv', 'venv'], { cwd: dir });
    const pip = path.join(dir, 'venv', 'bin', 'pip');
    await step(log, pip, ['install', '--upgrade', 'pip', '--quiet'], { cwd: dir });
    if (a.type === 'django' && !fs.existsSync(path.join(dir, 'manage.py'))) {
      await step(log, pip, ['install', 'django', 'gunicorn'], { cwd: dir });
      await step(log, path.join(dir, 'venv', 'bin', 'django-admin'), ['startproject', a.djangoProject || 'mysite', '.'], { cwd: dir });
      const settings = path.join(dir, a.djangoProject || 'mysite', 'settings.py');
      let s = await fsp.readFile(settings, 'utf8');
      s = s.replace(/ALLOWED_HOSTS = \[\]/, `ALLOWED_HOSTS = [${JSON.stringify(a.domain || 'localhost')}, 'localhost', '127.0.0.1']`);
      s += `\nimport os\nSTATIC_ROOT = BASE_DIR / 'staticfiles'\n`;
      await fsp.writeFile(settings, s);
    }
    if (fs.existsSync(path.join(dir, 'requirements.txt')) && fs.statSync(path.join(dir, 'requirements.txt')).size > 0) {
      await step(log, pip, ['install', '-r', 'requirements.txt'], { cwd: dir });
    }
    await step(log, pip, ['install', 'gunicorn', '--quiet'], { cwd: dir });
    if (a.type === 'django') {
      const py = path.join(dir, 'venv', 'bin', 'python');
      await step(log, py, ['manage.py', 'migrate', '--noinput'], { cwd: dir });
      await step(log, py, ['manage.py', 'collectstatic', '--noinput'], { cwd: dir });
    }
  }
  if (SERVICE_TYPES.includes(a.type)) {
    await writeUnit(a);
    await sd('enable', a);
    await sd('restart', a);
    log(`Service ${unitName(a.id)} started on 127.0.0.1:${a.port}`);
  }
}

// ---------- WordPress ----------
function phpStr(s) { return `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`; }
async function installWordPress(a, log) {
  const db = require('./databases');
  const dir = appDir(a);
  if (fs.existsSync(path.join(dir, 'wp-config.php'))) throw new Error('WordPress already installed in this folder');
  const tmp = path.join(os.tmpdir(), `cp-wp-${a.id}-${Date.now()}.tar.gz`);
  await step(log, 'curl', ['-fsSL', '--proto', '=https', '-o', tmp, 'https://wordpress.org/latest.tar.gz']);
  await step(log, 'tar', ['-xzf', tmp, '-C', dir, '--strip-components=1', '--no-same-owner']);
  await fsp.rm(tmp, { force: true });

  const suffix = a.id.replace(/-/g, '_').slice(0, 20);
  const dbName = `wp_${suffix}`; const dbUser = `wp_${suffix}`.slice(0, 32);
  const dbPass = crypto.randomBytes(18).toString('base64url');
  log(`Creating database ${dbName} and user ${dbUser}`);
  await db.createDatabase(dbName);
  await db.createUser(dbUser, dbPass, 'localhost');
  await db.grant(dbUser, dbName, 'localhost');

  const sample = await fsp.readFile(path.join(dir, 'wp-config-sample.php'), 'utf8');
  const dbHost = config.get().mysql.host === '127.0.0.1' ? 'localhost' : config.get().mysql.host;
  let cfg = sample
    .replace(/'database_name_here'/, phpStr(dbName))
    .replace(/'username_here'/, phpStr(dbUser))
    .replace(/'password_here'/, phpStr(dbPass))
    .replace(/define\(\s*'DB_HOST',\s*'localhost'\s*\);/, `define( 'DB_HOST', ${phpStr(dbHost)} );`);
  cfg = cfg.replace(/'put your unique phrase here'/g, () => phpStr(crypto.randomBytes(48).toString('base64')));
  cfg = cfg.replace("/* That's all, stop editing!", "define( 'FS_METHOD', 'direct' );\n\n/* That's all, stop editing!");
  await fsp.writeFile(path.join(dir, 'wp-config.php'), cfg, { mode: 0o640 });
  update(a.id, { wpDb: dbName, wpUser: dbUser });
  log(`WordPress files ready. Finish the install at http://${a.domain}/wp-admin/install.php`);
}

// ---------- routes ----------
async function list() {
  const apps = load();
  return { apps: await Promise.all(apps.map(async (a) => ({ ...a, state: await serviceState(a) }))), tasks: running() };
}

async function create({ body }) {
  const apps = load();
  const id = String(body.id || '').toLowerCase();
  if (!ID_RE.test(id)) throw httpError(400, 'App ID: lowercase letters, numbers and dashes');
  if (apps.some((a) => a.id === id)) throw httpError(409, 'An app with that ID already exists');
  if (!TYPES.includes(body.type)) throw httpError(400, 'Unknown app type');
  const domain = String(body.domain || '').toLowerCase().trim();
  if (domain && !DOMAIN_RE.test(domain)) throw httpError(400, 'Invalid domain');
  const dirRel = String(body.dir || id).replace(/^\/+/, '');
  const dir = safePath(config.get().fileRoot, dirRel);
  if (body.type === 'django' && body.djangoProject && !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(body.djangoProject)) throw httpError(400, 'Invalid Django project name');

  await fsp.mkdir(dir, { recursive: true });
  const empty = (await fsp.readdir(dir)).length === 0;
  if (empty && STARTERS[body.type] && body.starter !== false) {
    for (const [f, c] of Object.entries(STARTERS[body.type])) await fsp.writeFile(path.join(dir, f), c);
  }
  if (body.type === 'wordpress' && !empty) throw httpError(400, 'WordPress needs an empty folder');

  const port = SERVICE_TYPES.includes(body.type) ? (Number(body.port) || nextPort(apps)) : null;
  if (port && (port < 1024 || port > 65535 || apps.some((a) => a.port === port))) throw httpError(400, 'Port must be 1024-65535 and unused');
  const a = {
    id, type: body.type, domain, dir: path.relative(fs.realpathSync(config.get().fileRoot), dir), port,
    entry: body.entry || '', startCmd: body.startCmd || '', djangoProject: body.djangoProject || (body.type === 'django' ? 'mysite' : ''),
    env: {}, created: Date.now(),
  };
  apps.push(a); save(apps);

  const web = require('./web');
  if (domain) await web.writeVhost(a).catch(() => {});
  if (a.type === 'wordpress') return { app: a, ...startTask(`Install WordPress (${id})`, (log) => installWordPress(a, log)) };
  if (SERVICE_TYPES.includes(a.type)) return { app: a, ...startTask(`Set up ${a.type} app (${id})`, (log) => setupApp(a, log)) };
  return { app: a };
}

async function action({ body }) {
  const a = find(body.id);
  if (!SERVICE_TYPES.includes(a.type)) throw httpError(400, 'Only Node, Python and Django apps run as services');
  if (body.action === 'start' || body.action === 'restart') { await writeUnit(a); await sd(body.action, a); }
  else if (body.action === 'stop') await sd('stop', a);
  else if (body.action === 'rebuild') return startTask(`Rebuild ${a.id}`, (log) => setupApp(a, log));
  else throw httpError(400, 'Unknown action');
  return { ok: true, state: await serviceState(a) };
}

async function logs({ query }) {
  const a = find(query.id);
  const r = await run('journalctl', ['--user', '-u', unitName(a.id), '-n', String(Math.min(Number(query.lines) || 200, 2000)), '--no-pager', '-o', 'short-iso']);
  return { logs: r.stdout || r.stderr };
}

async function settings({ body }) {
  const a = find(body.id);
  const patch = {};
  if (body.env !== undefined) {
    if (typeof body.env !== 'object' || Array.isArray(body.env)) throw httpError(400, 'env must be an object');
    for (const [k, v] of Object.entries(body.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw httpError(400, `Invalid env name: ${k}`);
      if (/[\r\n]/.test(String(v))) throw httpError(400, 'Env values cannot contain newlines');
    }
    patch.env = body.env;
  }
  if (body.entry !== undefined) patch.entry = String(body.entry);
  if (body.startCmd !== undefined) patch.startCmd = String(body.startCmd);
  if (body.domain !== undefined) {
    const d = String(body.domain).toLowerCase().trim();
    if (d && !DOMAIN_RE.test(d)) throw httpError(400, 'Invalid domain');
    patch.domain = d;
    if (d !== a.domain) patch.ssl = false; // the old certificate does not cover a new domain
  }
  const next = update(a.id, patch);
  if (SERVICE_TYPES.includes(next.type)) { await writeUnit(next); if ((await serviceState(next)) === 'active') await sd('restart', next); }
  const web = require('./web');
  if (next.domain) await web.writeVhost(next).catch(() => {});
  else await web.removeVhost(next.id);
  return { app: next };
}

async function remove({ body }) {
  const a = find(body.id);
  if (SERVICE_TYPES.includes(a.type)) {
    await sd('stop', a); await sd('disable', a);
    await fsp.rm(path.join(UNIT_DIR, unitName(a.id)), { force: true });
    await run('systemctl', ['--user', 'daemon-reload']);
  }
  await require('./web').removeVhost(a.id);
  if (body.deleteFiles) await fsp.rm(appDir(a), { recursive: true, force: true });
  if (body.deleteDb && a.wpDb) {
    const db = require('./databases');
    await db.sql(`DROP DATABASE IF EXISTS \`${a.wpDb}\``).catch(() => {});
    await db.sql(`DROP USER IF EXISTS '${a.wpUser}'@'localhost'`).catch(() => {});
  }
  save(load().filter((x) => x.id !== a.id));
  return { ok: true };
}

module.exports = {
  load,
  setSsl: (id, on, www) => update(find(id).id, on ? { ssl: true, sslWww: !!www } : { ssl: false }),
  routes: [
    ['GET', '/api/apps/list', list],
    ['POST', '/api/apps/create', create],
    ['POST', '/api/apps/action', action],
    ['POST', '/api/apps/settings', settings],
    ['POST', '/api/apps/delete', remove],
    ['GET', '/api/apps/logs', logs],
  ],
};
