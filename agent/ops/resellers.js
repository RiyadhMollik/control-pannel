'use strict';
// Resellers: account ownership, privileges (checked before every admin operation), resource totals,
// nameservers, messages and usage.
const v = require('../../shared/validate');
const dns = require('../lib/dns');

const accounts = () => require('./accounts'); // loaded late: accounts.js uses this module too
const schema = `
CREATE TABLE IF NOT EXISTS reseller_acl (username TEXT PRIMARY KEY REFERENCES admins(username) ON DELETE CASCADE,
  denied TEXT NOT NULL DEFAULT '[]', oversell INTEGER NOT NULL DEFAULT 0, nameservers TEXT NOT NULL DEFAULT '[]');`;

// Privilege -> operations it covers (an entry ending in "." covers every operation with that prefix).
// Read-only operations that are not listed are always allowed: they only show the reseller's own accounts.
const PRIVILEGES = [
  ['list', 'List and view accounts', 'Accounts', ['accounts.list', 'accounts.get', 'acct.domains', 'acct.overQuota', 'resellers.usage', 'metrics.logDownload']],
  ['create', 'Create accounts', 'Accounts', ['accounts.create']],
  ['modify', 'Modify accounts and change packages', 'Accounts', ['accounts.modify', 'ip.changeSite']],
  ['password', 'Change account passwords', 'Accounts', ['accounts.setPassword', 'acct.forcePassword', 'acct.passwordFlags', 'twofactor.reset']],
  ['quota', 'Change disk quotas', 'Accounts', ['accounts.setLimits']],
  ['bandwidth', 'Change bandwidth limits', 'Accounts', ['acct.setBandwidth', 'accounts.setLimits', 'metrics.bwUnsuspend']],
  ['suspend', 'Suspend and unsuspend accounts', 'Accounts', ['accounts.suspend', 'accounts.unsuspend', 'acct.bulkStatus']],
  ['terminate', 'Terminate accounts', 'Accounts', ['accounts.terminate']],
  ['login', 'Log in to the hosting panel of their accounts', 'Accounts', ['auth.sso.create']],
  ['packages', 'Create, edit and delete their own packages', 'Packages', ['packages.save', 'packages.delete']],
  ['dns', 'Manage DNS zones and records', 'DNS and Email', ['dns.', 'dnsadmin.']],
  ['mail', 'Check and repair email DNS records', 'DNS and Email', ['mailadm.']],
  ['server', 'See server status and information', 'Server', ['system.']],
  ['other', 'Use other admin tools that change something', 'Server', []],
];
function privilegeOf(op) {
  const out = PRIVILEGES.filter(([, , , list]) => list.some((x) => (x.endsWith('.') ? op.startsWith(x) : x === op))).map(([id]) => id);
  return out;
}
const DEFAULT_ROW = { denied: '[]', oversell: 0, nameservers: '[]' };
const rowOf = (store, name) => store.get('SELECT * FROM reseller_acl WHERE username = ?', name) || DEFAULT_ROW;

function guard(def, actor, args, { store, op, httpError }) {
  if (!actor || actor.kind !== 'admin' || actor.role !== 'reseller' || def.role !== 'admin') return;
  const denied = new Set(JSON.parse(rowOf(store, actor.name).denied));
  if (!denied.size) return;
  let need = privilegeOf(op);
  if (!need.length) { if (def.read) return; need = ['other']; }
  // An operation listed under several privileges needs all of them.
  const no = need.find((p) => denied.has(p));
  if (no) throw httpError(403, `Your reseller account does not have this privilege: ${PRIVILEGES.find(([id]) => id === no)[1]}`);
}

// ---------------------------------------------------------------- totals
const MB = 1024 * 1024;
const limitsRow = (store, name) => { const r = store.get("SELECT limits FROM admins WHERE username = ? AND role = 'reseller'", name); return r ? JSON.parse(r.limits) : {}; };
// What a reseller has handed out. An account without a limit counts with what it uses. With
// overselling allowed, only real use counts.
function totals(store, name) {
  const over = !!rowOf(store, name).oversell; const t = { disk_mb: 0, bw_mb: 0, accounts: 0, open: { disk_mb: 0, bw_mb: 0 } };
  for (const a of store.all('SELECT * FROM accounts WHERE owner = ?', name)) {
    const l = accounts().limitsOf(store, a); t.accounts++;
    for (const [k, used] of [['disk_mb', a.disk_used], ['bw_mb', a.bw_used]]) { t[k] += over || l[k] === null ? Math.ceil(used / MB) : l[k]; if (l[k] === null) t.open[k]++; }
  }
  return t;
}
const LABEL = { disk_mb: 'disk space', bw_mb: 'bandwidth' };
// Runs a change by a reseller and refuses it (after undoing it) when it takes them over their totals.
function withinTotals(store, actor, change, undo = null) {
  if (!actor || actor.role !== 'reseller') return change();
  const max = limitsRow(store, actor.name); const oversell = !!rowOf(store, actor.name).oversell;
  const before = totals(store, actor.name); const result = change(); const after = totals(store, actor.name);
  for (const k of ['disk_mb', 'bw_mb']) {
    if (max[k] === null || max[k] === undefined) continue;
    const msg = !oversell && after.open[k] > before.open[k] ? `Your reseller account has a limit on ${LABEL[k]}, so accounts cannot have unlimited ${LABEL[k]}`
      : after[k] > max[k] && after[k] > before[k] ? `This would take you over your total ${LABEL[k]} (${after[k]} of ${max[k]} MB)` : null;
    if (msg) { if (undo) undo(); throw Object.assign(new Error(msg), { status: 403 }); }
  }
  return result;
}
function checkNew(store, actor, limits) {
  if (!actor || actor.role !== 'reseller') return;
  const max = limitsRow(store, actor.name); const oversell = !!rowOf(store, actor.name).oversell; const t = totals(store, actor.name);
  for (const k of ['disk_mb', 'bw_mb']) {
    if (max[k] === null || max[k] === undefined) continue;
    if (!oversell && limits[k] === null) throw Object.assign(new Error(`Your reseller account has a limit on ${LABEL[k]}: choose a package that limits it too`), { status: 403, field: 'package' });
    if (oversell ? t[k] >= max[k] : t[k] + limits[k] > max[k]) throw Object.assign(new Error(`Not enough ${LABEL[k]} left in your reseller account (${t[k]} of ${max[k]} MB used)`), { status: 403, field: 'package' });
  }
}

// ---------------------------------------------------------------- nameservers
// New zones of a reseller's customers name the reseller's own nameservers when set.
async function applyNameservers(store, zone, owner) {
  const list = owner === 'root' ? [] : JSON.parse(rowOf(store, owner).nameservers);
  if (!list.length || !store.get('SELECT 1 FROM dns_zones WHERE zone = ?', zone)) return false;
  store.tx(() => {
    store.run("DELETE FROM dns_records WHERE zone = ? AND name = '@' AND type = 'NS'", zone);
    for (const n of list) store.run("INSERT INTO dns_records (zone, name, ttl, type, value) VALUES (?, '@', 86400, 'NS', ?)", zone, dns.normalize('NS', n));
  });
  await dns.writeZone(store, zone);
  return true;
}

const nameS = v.str({ re: v.RE.panelUser });
const limitS = v.optional(v.int({ min: 0, max: 1e9 }), null);
const reseller = (ctx, name) => { const r = ctx.store.get("SELECT * FROM admins WHERE username = ? AND role = 'reseller'", name); if (!r) throw ctx.httpError(404, 'No such reseller'); return r; };

const ops = {
  'resellers.setOwner': { // Change Ownership of an Account (one or many)
    role: 'root',
    schema: v.obj({ usernames: v.arr(v.str({ re: v.RE.username }), { min: 1, max: 5000 }), owner: nameS }),
    target: (a) => `${a.usernames.join(', ').slice(0, 200)} → ${a.owner}`,
    handler({ usernames, owner }, ctx) {
      if (owner !== 'root') reseller(ctx, owner);
      const list = [...new Set(usernames)].map((u) => accounts().mine(ctx, u));
      const notes = [];
      ctx.store.tx(() => {
        for (const a of list) {
          ctx.store.run('UPDATE accounts SET owner = ? WHERE username = ?', owner, a.username);
          // A reseller's private package stays in use but the new owner cannot edit it.
          const p = ctx.store.get('SELECT owner FROM packages WHERE name = ?', a.package);
          if (p && p.owner !== 'root' && p.owner !== owner) notes.push(`${a.username} still uses the package ${a.package}, which belongs to ${p.owner}`);
        }
      });
      if (owner !== 'root') {
        const max = limitsRow(ctx.store, owner); const t = totals(ctx.store, owner);
        if (Number.isInteger(max.max_accounts) && t.accounts > max.max_accounts) notes.push(`${owner} now has ${t.accounts} accounts, over the limit of ${max.max_accounts}`);
        for (const k of ['disk_mb', 'bw_mb']) if (Number.isInteger(max[k]) && t[k] > max[k]) notes.push(`${owner} is now over their total ${LABEL[k]} (${t[k]} of ${max[k]} MB)`);
      }
      return { count: list.length, notes };
    },
  },
  'resellers.privileges': {
    role: 'root', read: true,
    schema: v.obj({ username: nameS }),
    handler({ username }, ctx) {
      const r = reseller(ctx, username); const a = rowOf(ctx.store, username); const denied = new Set(JSON.parse(a.denied));
      return { username, email: r.email, privileges: PRIVILEGES.map(([id, label, group]) => ({ id, label, group, allowed: !denied.has(id) })), limits: { max_accounts: null, disk_mb: null, bw_mb: null, ...JSON.parse(r.limits) },
        oversell: !!a.oversell, nameservers: JSON.parse(a.nameservers), serverNameservers: ctx.store.setting('nameservers', []), totals: totals(ctx.store, username) };
    },
  },
  'resellers.setPrivileges': {
    role: 'root',
    schema: v.obj({ username: nameS, allowed: v.arr(v.oneOf(PRIVILEGES.map(([id]) => id)), { max: 100 }), limits: v.obj({ max_accounts: limitS, disk_mb: limitS, bw_mb: limitS }), oversell: v.optional(v.bool(), false),
      nameservers: v.arr(v.str({ re: v.RE.hostname, lower: true }), { max: 4 }), updateZones: v.optional(v.bool(), false) }),
    target: (a) => a.username,
    async handler(a, ctx) {
      reseller(ctx, a.username);
      if (a.nameservers.length === 1) throw Object.assign(ctx.httpError(400, 'Enter at least two nameservers, or none to use the server\'s'), { field: 'nameservers' });
      const denied = PRIVILEGES.map(([id]) => id).filter((id) => !a.allowed.includes(id));
      ctx.store.tx(() => {
        ctx.store.run('INSERT INTO reseller_acl (username, denied, oversell, nameservers) VALUES (?,?,?,?) ON CONFLICT(username) DO UPDATE SET denied = excluded.denied, oversell = excluded.oversell, nameservers = excluded.nameservers',
          a.username, JSON.stringify(denied), a.oversell ? 1 : 0, JSON.stringify([...new Set(a.nameservers)]));
        ctx.store.run('UPDATE admins SET limits = ? WHERE username = ?', JSON.stringify(a.limits), a.username);
      });
      let zones = 0;
      if (a.updateZones && a.nameservers.length) for (const z of ctx.store.all('SELECT z.zone FROM dns_zones z JOIN accounts x ON x.username = z.account WHERE x.owner = ?', a.username)) if (await applyNameservers(ctx.store, z.zone, a.username)) zones++;
      return { zones };
    },
  },
  // Back to the state of a new reseller: every privilege, no totals, the server's nameservers and address.
  'resellers.reset': {
    role: 'root', schema: v.obj({ username: nameS }), target: (a) => a.username,
    handler({ username }, ctx) {
      reseller(ctx, username);
      ctx.store.tx(() => { ctx.store.run('DELETE FROM reseller_acl WHERE username = ?', username); ctx.store.run('DELETE FROM reseller_ips WHERE username = ?', username); ctx.store.run("UPDATE admins SET limits = '{}' WHERE username = ?", username); });
    },
  },
  'resellers.email': {
    role: 'root',
    schema: v.obj({ from: v.optional(v.str({ re: v.RE.email })), fromName: v.optional(v.str({ max: 100 }), ''), subject: v.str({ min: 1, max: 200 }), body: v.str({ min: 1, max: 50000, trim: false, oneLine: false }), test: v.optional(v.bool(), false) }),
    target: (a) => a.subject,
    handler(a, ctx) {
      return require('./accountsplus').sendAll(ctx, a, ctx.store.all("SELECT username name, email FROM admins WHERE role = 'reseller' ORDER BY username").map((r) => ({ ...r, domain: '' })));
    },
  },
  // Show Reseller Accounts and View Reseller Usage. A reseller only ever sees their own.
  'resellers.usage': {
    role: 'admin', read: true,
    schema: v.obj({ username: v.optional(nameS) }),
    handler({ username }, ctx) {
      const root = ctx.actor.role === 'root'; const name = root ? username || null : ctx.actor.name;
      const names = root ? ['root', ...ctx.store.all("SELECT username FROM admins WHERE role = 'reseller' ORDER BY username").map((r) => r.username)] : [name];
      const summary = names.map((n) => {
        const x = ctx.store.get('SELECT COUNT(*) accounts, COALESCE(SUM(suspended), 0) suspended, COALESCE(SUM(disk_used), 0) diskUsed, COALESCE(SUM(bw_used), 0) bwUsed FROM accounts WHERE owner = ?', n);
        const t = totals(ctx.store, n);
        return { username: n, ...x, limits: { max_accounts: null, disk_mb: null, bw_mb: null, ...limitsRow(ctx.store, n) }, allocated: { disk_mb: t.disk_mb, bw_mb: t.bw_mb }, oversell: !!rowOf(ctx.store, n).oversell };
      });
      if (name && !names.includes(name)) throw ctx.httpError(404, 'No such reseller');
      return { summary, selected: name, accounts: (name ? ctx.store.all('SELECT * FROM accounts WHERE owner = ? ORDER BY domain', name) : ctx.store.all('SELECT * FROM accounts ORDER BY owner, domain')).map((a) => accounts().publicAccount(ctx.store, a)) };
    },
  },
};

module.exports = { ops, schema, guard, PRIVILEGES, withinTotals, checkNew, applyNameservers, totals };
