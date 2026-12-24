'use strict';
// Dynamic DNS: a host name whose A/AAAA record follows a home or office connection. Each host has a secret
// update link, answered by web/server.js at /ddns/<token>. Only a hash of the secret is stored, and the
// link can change nothing but the address of that one name.
const net = require('net');
const crypto = require('crypto');
const v = require('../../shared/validate');
const dns = require('../lib/dns');

const schema = `
CREATE TABLE IF NOT EXISTS ddns_hosts (id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE ON UPDATE CASCADE,
  host TEXT NOT NULL UNIQUE, description TEXT NOT NULL DEFAULT '', token_hash TEXT NOT NULL UNIQUE, last_time INTEGER, last_ip TEXT, updates INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);`;
const TTL = 300;
const MAX = 50;
const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
const newToken = () => crypto.randomBytes(24).toString('base64url');
const D = { role: 'account', feature: 'dynamic_dns' };
const own = (ctx, id) => { const h = ctx.store.get('SELECT * FROM ddns_hosts WHERE id = ? AND account = ?', id, ctx.actor.name); if (!h) throw ctx.httpError(404, 'No such dynamic host'); return h; };
// The zone and relative name of a host, only when the zone is served here and belongs to the account.
function place(store, account, host) {
  const zone = dns.zoneFor(store, host);
  if (!zone || store.get('SELECT account FROM dns_zones WHERE zone = ?', zone).account !== account) return null;
  return { zone, name: dns.relName(zone, `${host}.`) };
}
const addresses = (store, p) => (p ? store.all("SELECT type, value FROM dns_records WHERE zone = ? AND name = ? AND type IN ('A','AAAA')", p.zone, p.name) : []);

// Addresses that make no sense for a public name. Private ranges are allowed (a VPN or office network).
const usable = (ip) => (net.isIPv4(ip) ? !/^(0|127|22[4-9]|2[3-5]\d)\./.test(ip) : net.isIPv6(ip) && !/^(::1?$|ff|fe80|::ffff:)/i.test(ip) && !ip.includes('%'));

const windows = new Map(); // client address or host -> [calls in the last ten minutes]
function limited(key, max) {
  const now = Date.now(); if (windows.size > 5000) for (const [k, l] of windows) if (now - l[l.length - 1] > 600000) windows.delete(k);
  const l = (windows.get(key) || []).filter((t) => now - t < 600000); if (l.length >= max) { windows.set(key, l); return true; }
  l.push(now); windows.set(key, l); return false;
}

const ops = {
  'ddns.list': {
    ...D, read: true, schema: v.obj({}),
    handler(_, { store, actor }) {
      return { hosts: store.all('SELECT id, host, description, last_time, last_ip, updates, created FROM ddns_hosts WHERE account = ? ORDER BY host', actor.name).map((h) => ({ ...h, records: addresses(store, place(store, actor.name, h.host)) })),
        zones: store.all('SELECT z.zone FROM dns_zones z JOIN domains d ON d.domain = z.zone AND d.account = z.account WHERE z.account = ? ORDER BY z.zone', actor.name).map((z) => z.zone), hostname: require('os').hostname() };
    },
  },
  'ddns.create': {
    ...D, schema: v.obj({ host: v.str({ re: v.RE.domain, lower: true }), description: v.optional(v.str({ max: 100 }), '') }), target: (a) => a.host,
    handler({ host, description }, ctx) {
      const { store, actor } = ctx; const p = place(store, actor.name, host); const bad = (s, m) => Object.assign(ctx.httpError(s, m), { field: 'host' });
      if (!p) throw bad(400, 'The name must be inside a domain of your account whose DNS is hosted here');
      if (p.name === '@' || store.get('SELECT 1 FROM domains WHERE domain = ?', host)) throw bad(409, `${host} is a website on this account. Choose another name, such as home.${p.zone}`);
      if (store.get('SELECT 1 FROM ddns_hosts WHERE host = ?', host)) throw bad(409, 'That dynamic host already exists');
      if (store.get("SELECT 1 FROM dns_records WHERE zone = ? AND name = ? AND type IN ('A','AAAA','CNAME','NS')", p.zone, p.name)) throw bad(409, `${host} already has a DNS record. Remove it in Zone Editor first.`);
      if (store.get('SELECT COUNT(*) n FROM ddns_hosts WHERE account = ?', actor.name).n >= MAX) throw ctx.httpError(403, `An account can have ${MAX} dynamic hosts`);
      const token = newToken();
      const id = Number(store.run('INSERT INTO ddns_hosts (account, host, description, token_hash, created) VALUES (?,?,?,?,?)', actor.name, host, description, hash(token), Date.now()).lastInsertRowid);
      return { id, host, path: `/ddns/${token}` }; // shown once
    },
  },
  'ddns.renew': {
    ...D, schema: v.obj({ id: v.int({ min: 1 }) }), target: (a) => String(a.id),
    handler({ id }, ctx) { const h = own(ctx, id); const token = newToken(); ctx.store.run('UPDATE ddns_hosts SET token_hash = ? WHERE id = ?', hash(token), id); return { id, host: h.host, path: `/ddns/${token}` }; },
  },
  'ddns.delete': {
    ...D, schema: v.obj({ id: v.int({ min: 1 }) }), target: (a) => String(a.id),
    async handler({ id }, ctx) {
      const h = own(ctx, id); const p = place(ctx.store, ctx.actor.name, h.host);
      ctx.store.run('DELETE FROM ddns_hosts WHERE id = ?', id);
      if (p && ctx.store.run("DELETE FROM dns_records WHERE zone = ? AND name = ? AND type IN ('A','AAAA')", p.zone, p.name).changes) await dns.writeZone(ctx.store, p.zone);
    },
  },
  'ddns.update': { // called by web/server.js for /ddns/<token>
    role: 'public', audit: false,
    schema: v.obj({ token: v.str({ re: /^[A-Za-z0-9_-]{32}$/ }), ip: v.optional(v.str({ max: 45 })), client: v.str({ max: 45 }) }),
    async handler({ token, ip, client }, ctx) {
      const { store } = ctx;
      if (limited(`c:${client}`, 60)) throw ctx.httpError(429, 'Too many updates. Try again in a few minutes.');
      const h = store.get('SELECT h.*, a.suspended, a.package FROM ddns_hosts h JOIN accounts a ON a.username = h.account WHERE h.token_hash = ?', hash(token));
      if (!h) throw ctx.httpError(404, 'Unknown update link');
      if (h.suspended || require('./accountsplus').isDemo(store, h.account) || require('./packages').disabledFeatures(store, h.package, h.account).has('dynamic_dns')) throw ctx.httpError(403, 'Dynamic DNS is switched off for this account');
      const addr = (ip || client).toLowerCase(); if (!usable(addr)) throw ctx.httpError(400, 'That is not a usable IP address');
      const p = place(store, h.account, h.host); if (!p) throw ctx.httpError(409, 'The DNS zone of this name is no longer hosted here');
      const type = net.isIPv4(addr) ? 'A' : 'AAAA'; const cur = addresses(store, p).filter((r) => r.type === type);
      if (cur.length === 1 && cur[0].value === addr) { store.run('UPDATE ddns_hosts SET last_time = ?, last_ip = ? WHERE id = ?', Date.now(), addr, h.id); return { status: 'unchanged', host: h.host, ip: addr }; }
      if (limited(`h:${h.id}`, 20)) throw ctx.httpError(429, 'Too many changes to this name. Try again in a few minutes.');
      store.tx(() => {
        store.run('DELETE FROM dns_records WHERE zone = ? AND name = ? AND type = ?', p.zone, p.name, type);
        dns.checkRecord(p.zone, { name: p.name, type, value: addr }, store.all('SELECT * FROM dns_records WHERE zone = ?', p.zone));
        store.run('INSERT INTO dns_records (zone, name, ttl, type, value) VALUES (?,?,?,?,?)', p.zone, p.name, TTL, type, dns.normalize(type, addr));
        store.run('UPDATE ddns_hosts SET last_time = ?, last_ip = ?, updates = updates + 1 WHERE id = ?', Date.now(), addr, h.id);
      });
      await dns.writeZone(store, p.zone);
      return { status: 'updated', host: h.host, ip: addr };
    },
  },
};
module.exports = { ops, schema };
