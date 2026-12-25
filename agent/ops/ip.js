'use strict';
// IP Functions (show, add, delete, usage, reserved) and Change Site's IP Address.
const net = require('net');
const v = require('../../shared/validate');
const jobs = require('../lib/jobs');
const na = require('../lib/netaddr');
const dns = require('../lib/dns');
const { serialize } = require('../lib/safeconf');

const ipS = (x, p) => { const s = v.str({ max: 45, lower: true })(x, p); if (!net.isIP(s)) throw new v.ValidationError(p, 'must be an IP address'); return s; };
const sharedIp = (store) => store.setting('shared_ip', require('./system').primaryIp());

async function overview(store) {
  const [list, prim] = await Promise.all([na.addresses(), na.primaries()]);
  const primary = new Set(prim.map((p) => p.ip)); const shared = sharedIp(store);
  const reserved = new Map(store.all('SELECT ip, reason FROM reserved_ips').map((r) => [r.ip, r.reason]));
  const mine = store.all('SELECT * FROM panel_ips'); const added = new Set(mine.map((a) => a.ip));
  for (const a of mine) if (!list.some((x) => x.ip === a.ip)) list.push({ ip: a.ip, prefix: a.prefix, iface: a.iface, family: net.isIP(a.ip), missing: true });
  // Behind NAT the shared address is not on any interface, but sites still use it.
  if (!list.some((x) => x.ip === shared)) list.push({ ip: shared, prefix: null, iface: null, family: net.isIP(shared), external: true });
  return list.map((a) => {
    const sites = store.all('SELECT username, domain FROM accounts WHERE ip = ? ORDER BY domain', a.ip);
    const six = store.all('SELECT a.username, a.domain FROM account_ipv6 i JOIN accounts a ON a.username = i.account WHERE i.ip = ? ORDER BY a.domain', a.ip); sites.push(...six);
    const resellers = store.all('SELECT username FROM reseller_ips WHERE ip = ?', a.ip).map((r) => r.username);
    const why = primary.has(a.ip) ? 'Primary address' : a.ip === shared ? 'Shared address of the server' : !added.has(a.ip) ? 'Set in the system\'s own network configuration' : sites.length ? `Used by ${sites.length} account(s)` : resellers.length ? `Given to the reseller ${resellers.join(', ')}` : null;
    return { ...a, primary: primary.has(a.ip), shared: a.ip === shared, added: added.has(a.ip), reserved: reserved.has(a.ip), reason: reserved.get(a.ip) || '', sites,
      records: store.get("SELECT COUNT(*) n FROM dns_records WHERE type IN ('A','AAAA') AND value = ?", a.ip).n, deletable: !why, why };
  });
}

const ops = {
  'ip.list': { role: 'root', read: true, schema: v.obj({}), async handler(_, { store }) { return { addresses: await overview(store), interfaces: [...new Set((await na.addresses()).map((a) => a.iface))], defaultInterface: ((await na.primaries())[0] || {}).iface || null }; } },
  'ip.add': {
    role: 'root',
    schema: v.obj({ addresses: v.str({ min: 3, max: 100 }), prefix: v.optional(v.int({ min: 8, max: 128 })), iface: v.str({ re: /^[A-Za-z0-9_.-]{1,15}$/ }), reserve: v.optional(v.bool(), false) }), target: (a) => a.addresses,
    async handler({ addresses, prefix, iface, reserve }, { store, httpError }) {
      return serialize(async () => {
        const list = na.expand(addresses); const have = await na.addresses();
        if (!have.some((a) => a.iface === iface)) throw httpError(400, 'Choose one of the server\'s network interfaces');
        const max = net.isIPv4(list[0]) ? 32 : 128; const len = prefix ?? max;
        if (len > max) throw Object.assign(httpError(400, 'That netmask is only for IPv6'), { field: 'prefix' });
        const todo = list.filter((ip) => !have.some((a) => a.ip === ip));
        if (!todo.length) throw Object.assign(httpError(409, 'The server already has that address'), { field: 'addresses' });
        // Taking an address that another machine uses would break both of them.
        const taken = await Promise.all(todo.map((ip) => na.answers(ip)));
        const used = todo.filter((_, i) => taken[i]);
        if (used.length) throw Object.assign(httpError(409, `Another device on the network answers at ${used.join(', ')}`), { field: 'addresses' });
        const done = [];
        try { for (const ip of todo) { const a = { ip, prefix: len, iface }; await na.add(a); done.push(a); } } catch (e) {
          for (const a of done) await na.del(a).catch(() => {});
          throw httpError(400, `Nothing was added: ${e.message}`);
        }
        store.tx(() => {
          for (const a of done) {
            store.run('INSERT OR REPLACE INTO panel_ips (ip, prefix, iface, created) VALUES (?,?,?,?)', a.ip, a.prefix, a.iface, Date.now());
            if (reserve) store.run("INSERT OR IGNORE INTO reserved_ips (ip, reason, created) VALUES (?, 'Reserved when it was added', ?)", a.ip, Date.now());
          }
        });
        return { added: done.map((a) => a.ip), skipped: list.length - done.length };
      });
    },
  },
  'ip.delete': {
    role: 'root', schema: v.obj({ ip: ipS }), target: (a) => a.ip,
    async handler({ ip }, { store, httpError }) {
      return serialize(async () => {
        const a = (await overview(store)).find((x) => x.ip === ip);
        if (!a) throw httpError(404, 'The server does not have that address');
        if (!a.deletable) throw httpError(409, `${ip} cannot be removed: ${a.why}`);
        const row = store.get('SELECT * FROM panel_ips WHERE ip = ?', ip);
        if (!a.missing) await na.del(row);
        store.run('DELETE FROM panel_ips WHERE ip = ?', ip); store.run('DELETE FROM reserved_ips WHERE ip = ?', ip);
      });
    },
  },
  'ip.setReserved': {
    role: 'root', schema: v.obj({ ip: ipS, reserved: v.bool(), reason: v.optional(v.str({ max: 200 }), '') }), target: (a) => a.ip,
    async handler({ ip, reserved, reason }, { store, httpError }) {
      const a = (await overview(store)).find((x) => x.ip === ip);
      if (!a) throw httpError(404, 'The server does not have that address');
      if (!reserved) { store.run('DELETE FROM reserved_ips WHERE ip = ?', ip); return; }
      if (a.shared) throw httpError(400, 'New accounts use the shared address, so it cannot be reserved');
      store.run('INSERT INTO reserved_ips (ip, reason, created) VALUES (?,?,?) ON CONFLICT(ip) DO UPDATE SET reason = excluded.reason', ip, reason, Date.now());
    },
  },
  'ip.changeSite': {
    role: 'admin', schema: v.obj({ username: v.str({ re: v.RE.username }), ip: ipS }), target: (a) => `${a.username} ${a.ip}`,
    async handler({ username, ip }, ctx) {
      const { store, httpError } = ctx; require('./accounts').mine(ctx, username);
      if (ctx.actor.role !== 'root' && !require('./ipaccess').allowed(store, ctx.actor.name).includes(ip)) throw Object.assign(httpError(403, 'That address is not yours to use'), { field: 'ip' });
      const acct = store.get('SELECT username, ip FROM accounts WHERE username = ?', username);
      if (!acct) throw httpError(404, 'No such account');
      if (!net.isIPv4(ip)) throw Object.assign(httpError(400, 'Choose an IPv4 address'), { field: 'ip' });
      const a = (await overview(store)).find((x) => x.ip === ip);
      if (!a || a.missing) throw Object.assign(httpError(400, 'The server does not have that address'), { field: 'ip' });
      if (a.reserved) throw Object.assign(httpError(409, `${ip} is reserved${a.reason ? `: ${a.reason}` : ''}`), { field: 'ip' });
      const old = acct.ip || sharedIp(store);
      if (old === ip) throw Object.assign(httpError(400, 'The account already uses that address'), { field: 'ip' });
      // Web servers listen on every address, so the move is the account's address plus its DNS records.
      const zones = store.all('SELECT zone FROM dns_zones WHERE account = ?', username).map((z) => z.zone);
      const before = zones.flatMap((z) => store.all('SELECT * FROM dns_records WHERE zone = ?', z));
      const spf = (s) => s.split(' ').map((w) => w.replace(/^([+?~-]?ip4:)(.*)$/, (m, k, x) => (x === old ? k + ip : m))).join(' ');
      let changed = 0; const touched = new Set();
      store.tx(() => {
        store.run('UPDATE accounts SET ip = ? WHERE username = ?', ip, username);
        for (const r of before) {
          const val = r.type === 'A' && r.value === old ? ip : r.type === 'TXT' && /^v=spf1 /.test(r.value) ? spf(r.value) : r.value;
          if (val !== r.value) { store.run('UPDATE dns_records SET value = ? WHERE id = ?', val, r.id); changed++; touched.add(r.zone); }
        }
      });
      try { for (const z of touched) await dns.writeZone(store, z); } catch (e) {
        store.tx(() => { store.run('UPDATE accounts SET ip = ? WHERE username = ?', acct.ip, username); for (const r of before) store.run('UPDATE dns_records SET value = ? WHERE id = ?', r.value, r.id); });
        for (const z of touched) await dns.writeZone(store, z).catch(() => {});
        throw e;
      }
      return { from: old, to: ip, records: changed, zones: touched.size };
    },
  },
};
function start({ store }) {
  jobs.register({ id: 'ip_addresses', title: 'Keep added IP addresses in place', schedule: '* * * * *', help: 'Puts addresses from Add a New IP Address back after a network restart.', fn: na.reapply });
  na.reapply(store).catch((e) => console.error('[cpd] addresses:', e.message));
}

module.exports = { ops, overview, start, schema: na.schema };
