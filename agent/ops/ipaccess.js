'use strict';
// IPv6 for websites, and which addresses a reseller may use. nginx, mail and FTP listen on every address, so an
// account's IPv6 address is only a matter of DNS: lib/dns.js adds an AAAA record beside each A record that
// points to the account's own address, whenever a zone is written.
const crypto = require('crypto');
const net = require('net');
const v = require('../../shared/validate');
const na = require('../lib/netaddr');
const dns = require('../lib/dns');
const { serialize } = require('../lib/safeconf');

const schema = `CREATE TABLE IF NOT EXISTS account_ipv6 (account TEXT PRIMARY KEY REFERENCES accounts(username) ON DELETE CASCADE ON UPDATE CASCADE, ip TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS reseller_ips (username TEXT NOT NULL REFERENCES admins(username) ON DELETE CASCADE ON UPDATE CASCADE, ip TEXT NOT NULL, shared INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (username, ip));`;
const nameS = v.str({ re: v.RE.panelUser }); const ip4 = v.str({ re: v.RE.ipv4 || /^(\d{1,3}\.){3}\d{1,3}$/ });
const main = (store) => store.setting('shared_ip', require('./system').primaryIp());

// The address new accounts of this owner get, and the ones a reseller may move their accounts to.
const sharedFor = (store, owner) => { const r = store.get('SELECT ip FROM reseller_ips WHERE username = ? AND shared = 1', owner); return r ? r.ip : main(store); };
const allowed = (store, owner) => [...new Set([sharedFor(store, owner), ...store.all('SELECT ip FROM reseller_ips WHERE username = ? ORDER BY ip', owner).map((r) => r.ip)])];
const zonesOf = (store, account) => store.all('SELECT zone FROM dns_zones WHERE account = ?', account).map((z) => z.zone);
const reseller = (ctx, name) => { if (!ctx.store.get("SELECT 1 FROM admins WHERE username = ? AND role = 'reseller'", name)) throw ctx.httpError(404, 'No such reseller'); };
const v6 = async () => (await na.addresses()).filter((a) => a.family === 6);

// A free address in the network of one the server already has (a provider gives a server a whole /64).
async function fresh(from, httpError) {
  const bytes = new net.SocketAddress({ address: from.ip, family: 'ipv6' }) && new URL(`http://[${from.ip}]`).hostname.slice(1, -1);
  const [a, b = ''] = bytes.split('::'); const l = a ? a.split(':') : []; const r = b ? b.split(':') : [];
  const groups = bytes.includes('::') ? [...l, ...Array(8 - l.length - r.length).fill('0'), ...r] : l;
  if (from.prefix > 64) throw httpError(409, `${from.ip} was added as /${from.prefix}, so there are no other addresses beside it. Add it as /64, or add one address for each account.`);
  const tail = [...crypto.randomBytes(8)]; const ip = new URL(`http://[${[...groups.slice(0, 4), ...[0, 2, 4, 6].map((i) => ((tail[i] << 8) | tail[i + 1]).toString(16))].join(':')}]`).hostname.slice(1, -1);
  if (await na.answers(ip)) throw httpError(409, 'Try again');
  return { ip, prefix: from.prefix, iface: from.iface };
}

const ops = {
  'ipv6.list': {
    role: 'root', read: true, schema: v.obj({}),
    async handler(_, { store }) {
      return { addresses: (await v6()).map((a) => ({ ip: a.ip, prefix: a.prefix, iface: a.iface })), accounts: store.all('SELECT a.username, a.domain, a.owner, a.ip ip4, i.ip FROM accounts a LEFT JOIN account_ipv6 i ON i.account = a.username ORDER BY a.domain') };
    },
  },
  'ipv6.assign': {
    role: 'root', target: (a) => `${a.usernames.join(', ').slice(0, 200)} ${a.mode}`,
    schema: v.obj({ usernames: v.arr(v.str({ re: v.RE.username }), { min: 1, max: 1000 }), mode: v.oneOf(['shared', 'own', 'none']), ip: v.optional(v.str({ max: 45, lower: true })) }),
    handler({ usernames, mode, ip }, { store, httpError }) {
      return serialize(async () => {
        const from = mode === 'none' ? null : (await v6()).find((a) => a.ip === ip);
        if (mode !== 'none' && !from) throw Object.assign(httpError(400, 'Choose one of the server\'s IPv6 addresses'), { field: 'ip' });
        if (mode === 'own' && usernames.length > 100) throw httpError(400, 'Give at most 100 accounts an address of their own at once');
        const notes = []; let done = 0;
        for (const u of [...new Set(usernames)]) {
          if (!store.get('SELECT 1 FROM accounts WHERE username = ?', u)) { notes.push(`${u}: no such account`); continue; }
          const old = store.get('SELECT ip FROM account_ipv6 WHERE account = ?', u); let made = null; let to = null;
          const set = (x) => (x ? store.run('INSERT INTO account_ipv6 (account, ip) VALUES (?,?) ON CONFLICT(account) DO UPDATE SET ip = excluded.ip', u, x) : store.run('DELETE FROM account_ipv6 WHERE account = ?', u));
          try {
            if (mode === 'shared') to = from.ip;
            if (mode === 'own') { made = await fresh(from, httpError); await na.add(made); store.run('INSERT INTO panel_ips (ip, prefix, iface, created) VALUES (?,?,?,?)', made.ip, made.prefix, made.iface, Date.now()); to = made.ip; }
            set(to); for (const z of zonesOf(store, u)) await dns.writeZone(store, z); done++;
          } catch (e) {
            set(old && old.ip); if (made) { await na.del(made).catch(() => {}); store.run('DELETE FROM panel_ips WHERE ip = ?', made.ip); }
            for (const z of zonesOf(store, u)) await dns.writeZone(store, z).catch(() => {});
            notes.push(`${u}: ${e.message}`);
          }
        }
        if (!done) throw httpError(400, notes.join('; '));
        return { done, notes };
      });
    },
  },
  'resellerips.get': {
    role: 'root', read: true, schema: v.obj({ username: nameS }),
    async handler({ username }, ctx) {
      reseller(ctx, username); const { store } = ctx; const mine = store.all('SELECT ip, shared FROM reseller_ips WHERE username = ?', username);
      const list = (await require('./ip').overview(store)).filter((a) => a.family === 4 && !a.missing);
      return { username, main: main(store), shared: (mine.find((r) => r.shared) || {}).ip || null, delegated: mine.filter((r) => !r.shared).map((r) => r.ip),
        addresses: list.map((a) => ({ ip: a.ip, reserved: a.reserved, accounts: a.sites.length, others: store.all('SELECT username FROM reseller_ips WHERE ip = ? AND username != ?', a.ip, username).map((r) => r.username) })) };
    },
  },
  'resellerips.set': {
    role: 'root', schema: v.obj({ username: nameS, shared: v.optional(ip4, null), delegated: v.arr(ip4, { max: 256 }) }), target: (a) => a.username,
    async handler({ username, shared, delegated }, ctx) {
      reseller(ctx, username); const have = new Map((await require('./ip').overview(ctx.store)).filter((a) => a.family === 4 && !a.missing).map((a) => [a.ip, a]));
      for (const ip of [shared, ...delegated].filter(Boolean)) { if (!have.has(ip)) throw ctx.httpError(400, `The server does not have the address ${ip}`); if (have.get(ip).reserved) throw ctx.httpError(409, `${ip} is reserved`); }
      ctx.store.tx(() => {
        ctx.store.run('DELETE FROM reseller_ips WHERE username = ?', username);
        if (shared && shared !== main(ctx.store)) ctx.store.run('INSERT INTO reseller_ips (username, ip, shared) VALUES (?,?,1)', username, shared);
        for (const ip of new Set(delegated)) if (ip !== shared) ctx.store.run('INSERT INTO reseller_ips (username, ip, shared) VALUES (?,?,0)', username, ip);
      });
    },
  },
  // For Change Site's IP Address: the accounts and addresses this administrator may choose from.
  'ip.choices': {
    role: 'admin', read: true, schema: v.obj({}),
    async handler(_, ctx) {
      const { store, actor } = ctx; const root = actor.role === 'root'; const all = (await require('./ip').overview(store)).filter((a) => a.family === 4 && !a.missing && !a.reserved).map((a) => a.ip);
      const own = new Set(root ? all : allowed(store, actor.name));
      return { addresses: all.filter((x) => own.has(x)), accounts: (root ? store.all('SELECT username, domain, ip FROM accounts ORDER BY domain') : store.all('SELECT username, domain, ip FROM accounts WHERE owner = ? ORDER BY domain', actor.name)).map((a) => ({ ...a, ip: a.ip || main(store) })) };
    },
  },
};
module.exports = { ops, schema, sharedFor, allowed };
