'use strict';
const v = require('../../shared/validate');
const features = require('../../shared/features');
const { hashPassword, checkStrength } = require('./auth');

// Limits: null = unlimited.
const LIMIT_KEYS = ['disk_mb', 'bw_mb', 'addon_domains', 'sub_domains', 'alias_domains', 'email_accounts', 'email_quota_mb',
  'databases', 'ftp_accounts', 'forwarders', 'autoresponders', 'max_email_per_hour'];
const limitVal = v.optional(v.int({ min: 0, max: 1e9 }), null);
const limitsSchema = v.obj({
  ...Object.fromEntries(LIMIT_KEYS.map((k) => [k, limitVal])),
  shell: v.optional(v.bool(), false),
  jail: v.optional(v.bool(), true), // shell access inside a jail
  cgi: v.optional(v.bool(), true),
}, { extra: false });
const DEFAULT_LIMITS = { disk_mb: null, bw_mb: null, addon_domains: null, sub_domains: null, alias_domains: null, email_accounts: null,
  email_quota_mb: 1024, databases: null, ftp_accounts: null, forwarders: null, autoresponders: null, max_email_per_hour: 500, shell: false, jail: true, cgi: true };
const fill = (l) => { const o = { ...DEFAULT_LIMITS, ...l }; for (const k of LIMIT_KEYS) if (o[k] === undefined) o[k] = null; return o; };

function parsePkg(r) { return r && { name: r.name, owner: r.owner, featureList: r.feature_list, limits: fill(JSON.parse(r.limits)), created: r.created }; }
function visible(actor) { return actor.role === 'root' ? ['1=1', []] : ['(owner = ? OR owner = ?)', [actor.name, 'root']]; }
function getPackage(store, name) { return parsePkg(store.get('SELECT * FROM packages WHERE name = ?', name)); }
function canEditPackage(actor, pkg) { return actor.role === 'root' || pkg.owner === actor.name; }

// Disabled features for an account (by package's feature list). With a username, the account's own shell
// setting (Manage Shell Access) counts instead of the package's.
function disabledFeatures(store, pkgName, username = null) {
  const pkg = getPackage(store, pkgName);
  const list = store.get('SELECT disabled FROM feature_lists WHERE name = ?', pkg ? pkg.featureList : 'default');
  const disabled = new Set(list ? JSON.parse(list.disabled) : []);
  // The special "disabled" list switches features off for every account.
  const global = store.get("SELECT disabled FROM feature_lists WHERE name = 'disabled'");
  if (global) for (const f of JSON.parse(global.disabled)) disabled.add(f);
  const own = username ? store.get('SELECT shell FROM accounts WHERE username = ?', username) : null;
  if (own ? !own.shell : pkg && !pkg.limits.shell) { disabled.add('terminal'); disabled.add('ssh_access'); }
  return disabled;
}

const ops = {
  'packages.list': {
    role: 'admin', read: true,
    schema: v.obj({}),
    handler(_, { store, actor }) {
      const [w, p] = visible(actor);
      return store.all(`SELECT p.*, (SELECT COUNT(*) FROM accounts a WHERE a.package = p.name) AS accounts FROM packages p WHERE ${w} ORDER BY name`, ...p)
        .map((r) => ({ ...parsePkg(r), accounts: r.accounts }));
    },
  },
  'packages.save': {
    role: 'admin',
    schema: v.obj({
      name: v.str({ re: v.RE.packageName, min: 1 }),
      original: v.optional(v.str({ re: v.RE.packageName })),
      featureList: v.optional(v.str({ re: v.RE.packageName }), 'default'),
      limits: limitsSchema,
    }),
    target: (a) => a.name,
    handler({ name, original, featureList, limits }, { store, actor, httpError }) {
      // Reseller packages are prefixed with the reseller's name (as cPanel does).
      const finalName = actor.role === 'reseller' && !name.startsWith(`${actor.name}_`) ? `${actor.name}_${name}` : name;
      if (!store.get('SELECT name FROM feature_lists WHERE name = ?', featureList)) throw httpError(400, 'No such feature list');
      if (actor.role !== 'root' && limits.shell) throw httpError(403, 'Only root can grant shell access');
      return store.tx(() => require('./resellers').withinTotals(store, actor, () => {
        if (original) {
          const pkg = getPackage(store, original);
          if (!pkg) throw httpError(404, 'No such package');
          if (!canEditPackage(actor, pkg)) throw httpError(403, 'Not your package');
          if (original !== finalName && getPackage(store, finalName)) throw httpError(409, 'A package with that name exists');
          store.run('UPDATE packages SET name = ?, limits = ?, feature_list = ? WHERE name = ?', finalName, JSON.stringify(limits), featureList, original);
          if (original !== finalName) store.run('UPDATE accounts SET package = ? WHERE package = ?', finalName, original);
        } else {
          if (getPackage(store, finalName)) throw httpError(409, 'A package with that name exists');
          store.run('INSERT INTO packages (name, owner, limits, feature_list, created) VALUES (?,?,?,?,?)', finalName, actor.name, JSON.stringify(limits), featureList, Date.now());
        }
        return getPackage(store, finalName);
      }));
    },
  },
  'packages.delete': {
    role: 'admin',
    schema: v.obj({ name: v.str({ re: v.RE.packageName }) }),
    target: (a) => a.name,
    handler({ name }, { store, actor, httpError }) {
      const pkg = getPackage(store, name);
      if (!pkg) throw httpError(404, 'No such package');
      if (!canEditPackage(actor, pkg)) throw httpError(403, 'Not your package');
      const n = store.get('SELECT COUNT(*) n FROM accounts WHERE package = ?', name).n;
      if (n) throw httpError(409, `${n} account(s) still use this package. Move them to another package first.`);
      store.run('DELETE FROM packages WHERE name = ?', name);
    },
  },

  // ---------- Feature Manager ----------
  'features.lists': {
    role: 'admin', read: true,
    schema: v.obj({}),
    handler(_, { store }) {
      return {
        catalog: features.CPANEL,
        groups: features.CPANEL_GROUPS,
        lists: store.all('SELECT * FROM feature_lists ORDER BY name').map((r) => ({ name: r.name, disabled: JSON.parse(r.disabled),
          packages: store.get('SELECT COUNT(*) n FROM packages WHERE feature_list = ?', r.name).n })),
      };
    },
  },
  'features.save': {
    role: 'root',
    schema: v.obj({ name: v.str({ re: v.RE.packageName }), disabled: v.arr(v.oneOf(features.CPANEL_IDS), { max: 500 }) }),
    target: (a) => a.name,
    handler({ name, disabled }, { store }) {
      store.run('INSERT INTO feature_lists (name, disabled) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET disabled = excluded.disabled', name, JSON.stringify([...new Set(disabled)]));
    },
  },
  'features.delete': {
    role: 'root',
    schema: v.obj({ name: v.str({ re: v.RE.packageName }) }),
    target: (a) => a.name,
    handler({ name }, { store, httpError }) {
      if (name === 'default') throw httpError(400, 'The default feature list cannot be deleted');
      if (store.get('SELECT COUNT(*) n FROM packages WHERE feature_list = ?', name).n) throw httpError(409, 'Packages still use this feature list');
      store.run('DELETE FROM feature_lists WHERE name = ?', name);
    },
  },

  // ---------- Resellers ----------
  'resellers.list': {
    role: 'root', read: true,
    schema: v.obj({}),
    handler(_, { store }) {
      return store.all("SELECT username, email, limits, created, last_login, last_ip FROM admins WHERE role = 'reseller' ORDER BY username").map((r) => ({
        ...r, limits: JSON.parse(r.limits),
        accounts: store.get('SELECT COUNT(*) n FROM accounts WHERE owner = ?', r.username).n,
        diskUsed: store.get('SELECT COALESCE(SUM(disk_used),0) n FROM accounts WHERE owner = ?', r.username).n,
      }));
    },
  },
  'resellers.save': {
    role: 'root',
    schema: v.obj({
      username: v.str({ re: v.RE.username }),
      create: v.optional(v.bool(), false),
      password: v.optional(v.password()),
      email: v.optional(v.str({ re: v.RE.email }), ''),
      limits: v.obj({ max_accounts: limitVal, disk_mb: limitVal, bw_mb: limitVal }),
    }),
    target: (a) => a.username,
    handler({ username, create, password, email, limits }, { store, httpError }) {
      const existing = store.get('SELECT * FROM admins WHERE username = ?', username);
      if (create) {
        if (existing) throw httpError(409, 'That name is already used by an admin panel login');
        if (store.get('SELECT username FROM accounts WHERE username = ?', username)) throw httpError(409, 'That name is already a hosting account');
        if (!password) throw httpError(400, 'A password is required');
        checkStrength(store, password);
        store.run("INSERT INTO admins (username, password_hash, role, email, limits, created) VALUES (?,?,'reseller',?,?,?)", username, hashPassword(password), email, JSON.stringify(limits), Date.now());
        return;
      }
      if (!existing || existing.role !== 'reseller') throw httpError(404, 'No such reseller');
      if (password) { checkStrength(store, password); store.run('UPDATE admins SET password_hash = ? WHERE username = ?', hashPassword(password), username); }
      store.run('UPDATE admins SET email = ?, limits = ? WHERE username = ?', email, JSON.stringify(limits), username);
    },
  },
  'resellers.delete': {
    role: 'root',
    schema: v.obj({ username: v.str({ re: v.RE.username }) }),
    target: (a) => a.username,
    handler({ username }, { store, httpError }) {
      const r = store.get("SELECT username FROM admins WHERE username = ? AND role = 'reseller'", username);
      if (!r) throw httpError(404, 'No such reseller');
      // Their accounts and packages pass to root, as in WHM.
      store.tx(() => {
        store.run("UPDATE accounts SET owner = 'root' WHERE owner = ?", username);
        store.run("UPDATE packages SET owner = 'root' WHERE owner = ?", username);
        store.run('DELETE FROM admins WHERE username = ?', username);
      });
    },
  },
};

// First run: a default package and feature list, like a fresh WHM.
function start({ store }) {
  if (!store.get("SELECT name FROM feature_lists WHERE name = 'default'")) store.run("INSERT INTO feature_lists (name, disabled) VALUES ('default', '[]')");
  if (!store.get("SELECT name FROM feature_lists WHERE name = 'disabled'")) store.run("INSERT INTO feature_lists (name, disabled) VALUES ('disabled', '[]')");
  if (!store.get('SELECT COUNT(*) n FROM packages').n) {
    store.run("INSERT INTO packages (name, owner, limits, feature_list, created) VALUES ('default', 'root', ?, 'default', ?)", JSON.stringify(DEFAULT_LIMITS), Date.now());
  }
}

module.exports = { ops, start, getPackage, disabledFeatures, DEFAULT_LIMITS, LIMIT_KEYS, fill };
