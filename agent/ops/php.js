'use strict';
// MultiPHP Manager and MultiPHP INI Editor. Each domain can use its own installed PHP version: the account
// has one FPM pool per version it uses. INI settings of a site live in its document root's .user.ini.
const fs = require('fs');
const v = require('../../shared/validate');
const { run } = require('../../shared/exec');
const webconf = require('../lib/webconf');
const phpini = require('../lib/phpini');
const { syncAccounts } = require('../lib/websync');
const linux = require('../lib/linux');
const { runAs } = require('../lib/runas');

const domainS = v.str({ re: v.RE.domain, lower: true });
const verS = v.str({ re: /^(\d\.\d|inherit)$/ });
const valuesS = v.map(v.str({ re: /^[A-Za-z0-9_.]{1,60}$/ }), v.str({ max: 300 }), { max: 40 });
const iniText = v.str({ max: 256 * 1024, trim: false, oneLine: false });

const schema = 'CREATE TABLE IF NOT EXISTS php_pools (account TEXT PRIMARY KEY REFERENCES accounts(username) ON DELETE CASCADE, max_children INTEGER NOT NULL);';

const defaultPhp = (store) => store.setting('default_php', null) || webconf.phpVersions()[0] || null;
const effective = (a, d, installed) => (installed.includes(d.php_version) ? d.php_version : installed.includes(a.php_version) ? a.php_version : installed[0] || null);
function assertVersion(ctx, ver) { if (ver !== 'inherit' && !webconf.phpVersions().includes(ver)) throw ctx.httpError(400, `PHP ${ver} is not installed on this server`); }

// Points domains at a version. "inherit" follows the account's main version (or, for a main domain, the server's default).
async function setVersion(ctx, rows, version) {
  const { store } = ctx;
  const users = [...new Set(rows.map((d) => d.account))];
  const before = { d: rows.map((d) => [d.php_version, d.domain]), a: users.map((u) => [store.get('SELECT php_version FROM accounts WHERE username = ?', u).php_version, u]) };
  store.tx(() => {
    for (const d of rows) {
      const val = version === 'inherit' ? (d.type === 'main' ? defaultPhp(store) : null) : version;
      store.run('UPDATE domains SET php_version = ? WHERE domain = ?', val, d.domain);
      if (d.type === 'main') store.run('UPDATE accounts SET php_version = ? WHERE username = ?', val, d.account);
    }
  });
  try { await syncAccounts(store, users); } catch (e) {
    store.tx(() => {
      for (const p of before.d) store.run('UPDATE domains SET php_version = ? WHERE domain = ?', ...p);
      for (const p of before.a) store.run('UPDATE accounts SET php_version = ? WHERE username = ?', ...p);
    });
    await syncAccounts(store, users).catch(() => {});
    throw e;
  }
}

// ---------- .user.ini of one domain ----------
function iniOf(ctx, domain) {
  const d = ctx.store.get("SELECT * FROM domains WHERE domain = ? AND account = ? AND type != 'alias'", domain, ctx.actor.name);
  if (!d) throw ctx.httpError(404, `${domain} is not on your account`);
  const dir = d.docroot.slice(linux.homeOf(ctx.actor.name).length);
  return { dir, file: `${dir}/.user.ini` };
}
async function readIni(ctx, f) {
  try { return (await runAs(ctx.actor.name, 'read', { path: f.file })).content || ''; } catch (e) { if (e.status === 404) return ''; throw e; }
}
async function writeIni(ctx, f, text) {
  if (!text.trim()) { await runAs(ctx.actor.name, 'trash', { paths: [f.file], permanent: true }).catch(() => {}); return; }
  await runAs(ctx.actor.name, 'mkdirp', { path: f.dir });
  await runAs(ctx.actor.name, 'write', { path: f.file }, { input: text });
}
const cleanAll = (values, scope) => Object.fromEntries(Object.entries(values).map(([k, val]) => [k, val === 'default' ? null : phpini.clean(k, val, scope)]));

// ---------- server php.ini ----------
const serverIni = (ver) => `/etc/php/${ver}/fpm/php.ini`;
async function saveServerIni(ctx, ver, content) {
  const tmp = `/run/cp/php-${process.pid}-${Date.now()}.ini`;
  fs.writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
  try {
    const t = await run(`php-fpm${ver}`, ['-t', '-c', tmp], { timeout: 30000 });
    const msg = `${t.stdout}\n${t.stderr}`;
    if (!t.ok || /syntax error|Unable to load|Fatal/i.test(msg)) throw ctx.httpError(400, `PHP ${ver} does not accept this file: ${(msg.match(/.*(syntax error|Unable to load|Fatal|ERROR).*/i) || [msg.trim().slice(-200)])[0].trim()}`);
  } finally { fs.rmSync(tmp, { force: true }); }
  await webconf.apply([{ file: serverIni(ver), content }], new Set([`php-${ver}`]));
}

const ops = {
  // ---------------------------------------------------------------- hosting panel
  'php.domains': {
    role: 'account', feature: 'multiphp_manager', read: true,
    schema: v.obj({}),
    handler(_, { store, actor }) {
      const a = store.get('SELECT * FROM accounts WHERE username = ?', actor.name); const versions = webconf.phpVersions();
      return { versions, systemDefault: defaultPhp(store),
        domains: store.all("SELECT * FROM domains WHERE account = ? AND type != 'alias' ORDER BY type != 'main', domain", actor.name)
          .map((d) => ({ domain: d.domain, type: d.type, version: effective(a, d, versions), inherit: d.type !== 'main' && !versions.includes(d.php_version) })) };
    },
  },
  'php.setVersion': {
    role: 'account', feature: 'multiphp_manager',
    schema: v.obj({ domains: v.arr(domainS, { min: 1, max: 500 }), version: verS }),
    target: (a) => `${a.domains.join(', ')} → ${a.version}`,
    async handler({ domains, version }, ctx) {
      assertVersion(ctx, version);
      const rows = [...new Set(domains)].map((x) => {
        const d = ctx.store.get("SELECT * FROM domains WHERE domain = ? AND account = ? AND type != 'alias'", x, ctx.actor.name);
        if (!d) throw ctx.httpError(404, `${x} is not on your account`);
        return d;
      });
      await setVersion(ctx, rows, version);
    },
  },
  'php.ini': {
    role: 'account', feature: 'multiphp_ini', read: true,
    schema: v.obj({ domain: domainS }),
    async handler({ domain }, ctx) {
      const f = iniOf(ctx, domain); const content = await readIni(ctx, f);
      const a = ctx.store.get('SELECT * FROM accounts WHERE username = ?', ctx.actor.name);
      const d = ctx.store.get('SELECT * FROM domains WHERE domain = ?', domain);
      const ver = effective(a, d, webconf.phpVersions());
      const server = ver && fs.existsSync(serverIni(ver)) ? phpini.values(fs.readFileSync(serverIni(ver), 'utf8')) : {};
      return { file: `~${f.file}`, version: ver, content, directives: phpini.basics('dir'), values: phpini.values(content), inherited: { ...phpini.DEFAULTS, ...server } };
    },
  },
  'php.setIni': { // basic mode; the value "default" removes a directive
    role: 'account', feature: 'multiphp_ini',
    schema: v.obj({ domain: domainS, values: valuesS }),
    target: (a) => a.domain,
    async handler({ domain, values }, ctx) {
      const f = iniOf(ctx, domain); const set = cleanAll(values, 'dir');
      await writeIni(ctx, f, phpini.merge(await readIni(ctx, f), set));
    },
  },
  'php.saveIni': { // editor mode
    role: 'account', feature: 'multiphp_ini',
    schema: v.obj({ domain: domainS, content: iniText }),
    target: (a) => a.domain,
    async handler({ domain, content }, ctx) { const f = iniOf(ctx, domain); phpini.checkUserIni(content); await writeIni(ctx, f, content); },
  },

  // ---------------------------------------------------------------- admin panel
  'php.server': {
    role: 'root', read: true,
    schema: v.obj({}),
    async handler(_, { store }) {
      const versions = webconf.phpVersions(); const list = [];
      for (const ver of versions) {
        const pv = await run(`php-fpm${ver}`, ['-v']);
        list.push({ version: ver, full: (pv.stdout.match(/PHP (\S+)/) || [])[1] || ver, active: (await run('systemctl', ['is-active', `php${ver}-fpm`])).stdout.trim() });
      }
      const accts = new Map(store.all('SELECT * FROM accounts').map((a) => [a.username, a]));
      const pools = new Map(store.all('SELECT * FROM php_pools').map((p) => [p.account, p.max_children]));
      return { versions: list, default: defaultPhp(store), domains: store.all("SELECT * FROM domains WHERE type != 'alias' ORDER BY domain").map((d) => ({
        domain: d.domain, account: d.account, type: d.type, version: effective(accts.get(d.account), d, versions),
        inherit: d.type !== 'main' && !versions.includes(d.php_version), maxChildren: pools.get(d.account) || 5 })) };
    },
  },
  'php.setDefault': {
    role: 'root',
    schema: v.obj({ version: v.str({ re: /^\d\.\d$/ }) }),
    target: (a) => a.version,
    handler({ version }, ctx) { assertVersion(ctx, version); ctx.store.setSetting('default_php', version); },
  },
  'php.setDomains': {
    role: 'root',
    schema: v.obj({ domains: v.arr(domainS, { min: 1, max: 1000 }), version: verS }),
    target: (a) => `${a.domains.length} domain(s) → ${a.version}`,
    async handler({ domains, version }, ctx) {
      assertVersion(ctx, version);
      const rows = [...new Set(domains)].map((x) => { const d = ctx.store.get("SELECT * FROM domains WHERE domain = ? AND type != 'alias'", x); if (!d) throw ctx.httpError(404, `No domain ${x}`); return d; });
      await setVersion(ctx, rows, version);
    },
  },
  'php.setPool': {
    role: 'root',
    schema: v.obj({ account: v.str({ re: v.RE.username }), maxChildren: v.int({ min: 1, max: 100 }) }),
    target: (a) => a.account,
    async handler({ account, maxChildren }, ctx) {
      if (!ctx.store.get('SELECT 1 FROM accounts WHERE username = ?', account)) throw ctx.httpError(404, `No account named ${account}`);
      const old = ctx.store.get('SELECT max_children FROM php_pools WHERE account = ?', account);
      const put = (n) => (n ? ctx.store.run('INSERT INTO php_pools (account, max_children) VALUES (?,?) ON CONFLICT(account) DO UPDATE SET max_children = excluded.max_children', account, n) : ctx.store.run('DELETE FROM php_pools WHERE account = ?', account));
      put(maxChildren);
      try { await syncAccounts(ctx.store, [account]); } catch (e) { put(old && old.max_children); throw e; }
    },
  },
  'php.serverIni': {
    role: 'root', read: true,
    schema: v.obj({ version: v.str({ re: /^\d\.\d$/ }) }),
    handler({ version }, ctx) {
      assertVersion(ctx, version);
      const content = fs.readFileSync(serverIni(version), 'utf8');
      return { file: serverIni(version), version, content, directives: phpini.basics('server'), values: phpini.values(content), inherited: phpini.DEFAULTS };
    },
  },
  'php.setServerIni': {
    role: 'root',
    schema: v.obj({ version: v.str({ re: /^\d\.\d$/ }), values: valuesS }),
    target: (a) => a.version,
    async handler({ version, values }, ctx) { assertVersion(ctx, version); await saveServerIni(ctx, version, phpini.merge(fs.readFileSync(serverIni(version), 'utf8'), cleanAll(values, 'server'))); },
  },
  'php.saveServerIni': {
    role: 'root',
    schema: v.obj({ version: v.str({ re: /^\d\.\d$/ }), content: v.str({ min: 1, max: 256 * 1024, trim: false, oneLine: false }) }),
    target: (a) => a.version,
    async handler({ version, content }, ctx) { assertVersion(ctx, version); await saveServerIni(ctx, version, content); },
  },
};

// At start: closes the shared PHP sockets and moves accounts made by older versions to private ones.
function start({ store }) {
  setTimeout(async () => {
    try {
      await webconf.secureSharedPools();
      const old = store.all("SELECT account, domain FROM domains WHERE type != 'alias'").filter((d) => webconf.usesOldSocket(d.domain)).map((d) => d.account);
      // New templates (a security fix, a new include) must reach the sites that already exist.
      const print = webconf.templatePrint();
      const all = store.setting('web_templates_print') !== print;
      const list = all ? store.all('SELECT username FROM accounts').map((a) => a.username) : old;
      if (list.length) await syncAccounts(store, list);
      if (all) store.setSetting('web_templates_print', print);
    } catch (e) { console.error('[php] securing pools:', e.message); }
  }, 500).unref();
}

module.exports = { ops, schema, start };
