'use strict';
// Zone Editor (hosting panel) and DNS Functions (admin panel): zones, records, the zone template, nameservers.
const v = require('../../shared/validate');
const dns = require('../lib/dns');

const zoneS = v.str({ re: v.RE.domain, lower: true });
const recS = { name: v.str({ max: 253, lower: true }), ttl: v.optional(v.int({ min: 60, max: 604800 })), type: v.oneOf(dns.TYPES), value: v.str({ max: 4000, trim: false }) };

async function need(ctx) { if (!(await dns.available())) throw ctx.httpError(503, 'The DNS server (BIND) is not installed on this server'); }
// Who may manage a zone: its account (hosting panel), root, or the reseller that owns the account (admin panel).
function zoneFor(ctx, zone) {
  const z = ctx.store.get('SELECT * FROM dns_zones WHERE zone = ?', zone);
  if (!z) throw ctx.httpError(404, `No DNS zone for ${zone}`);
  const a = ctx.actor;
  if (a.kind === 'account') { if (z.account !== a.name) throw ctx.httpError(404, `No DNS zone for ${zone}`); } else if (a.role !== 'root') {
    const owner = z.account && ctx.store.get('SELECT owner FROM accounts WHERE username = ?', z.account);
    if (!owner || owner.owner !== a.name) throw ctx.httpError(403, 'That zone belongs to an account you do not own');
  }
  return z;
}
const records = (store, zone) => store.all('SELECT id, name, ttl, type, value FROM dns_records WHERE zone = ? ORDER BY CASE WHEN name = \'@\' THEN 0 ELSE 1 END, name, type, id', zone);
const isApexNs = (r) => r.name === '@' && r.type === 'NS';

// Add or edit one record, validated, then rewrite the zone (rolled back if BIND rejects it).
async function saveRecord(ctx, zone, rec, id) {
  const restricted = ctx.actor.kind === 'account';
  const r = { id, name: dns.relName(zone, rec.name), ttl: rec.ttl || dns.ttlFor(ctx.store), type: rec.type, value: dns.normalize(rec.type, rec.value) };
  if (restricted && isApexNs(r)) throw ctx.httpError(403, 'Only your host can change the nameservers of the zone');
  const all = records(ctx.store, zone);
  let old = null;
  if (id) {
    old = all.find((x) => x.id === id);
    if (!old) throw ctx.httpError(404, 'No such record');
    if (restricted && isApexNs(old)) throw ctx.httpError(403, 'Only your host can change the nameservers of the zone');
  }
  dns.checkRecord(zone, r, all);
  if (id) ctx.store.run('UPDATE dns_records SET name = ?, ttl = ?, type = ?, value = ? WHERE id = ?', r.name, r.ttl, r.type, r.value, id);
  else r.id = Number(ctx.store.run('INSERT INTO dns_records (zone, name, ttl, type, value) VALUES (?,?,?,?,?)', zone, r.name, r.ttl, r.type, r.value).lastInsertRowid);
  try { await dns.writeZone(ctx.store, zone); } catch (e) {
    if (old) ctx.store.run('UPDATE dns_records SET name = ?, ttl = ?, type = ?, value = ? WHERE id = ?', old.name, old.ttl, old.type, old.value, id);
    else ctx.store.run('DELETE FROM dns_records WHERE id = ?', r.id);
    throw e;
  }
  return r;
}
async function deleteRecord(ctx, zone, id) {
  const r = ctx.store.get('SELECT * FROM dns_records WHERE id = ? AND zone = ?', id, zone);
  if (!r) throw ctx.httpError(404, 'No such record');
  if (isApexNs(r)) {
    if (ctx.actor.kind === 'account') throw ctx.httpError(403, 'Only your host can change the nameservers of the zone');
    if (ctx.store.get("SELECT COUNT(*) n FROM dns_records WHERE zone = ? AND name = '@' AND type = 'NS'", zone).n <= 1) throw ctx.httpError(400, 'A zone needs at least one NS record');
  }
  ctx.store.run('DELETE FROM dns_records WHERE id = ?', id);
  try { await dns.writeZone(ctx.store, zone); } catch (e) {
    ctx.store.run('INSERT INTO dns_records (id, zone, name, ttl, type, value) VALUES (?,?,?,?,?,?)', r.id, zone, r.name, r.ttl, r.type, r.value); throw e;
  }
}
const recordOps = (role, feature) => ({
  records: { role, feature, read: true, schema: v.obj({ zone: zoneS }), handler({ zone }, ctx) { zoneFor(ctx, zone); return { zone, records: records(ctx.store, zone) }; } },
  add: { role, feature, schema: v.obj({ zone: zoneS, ...recS }), target: (a) => `${a.zone} ${a.name} ${a.type}`,
    async handler({ zone, ...rec }, ctx) { await need(ctx); zoneFor(ctx, zone); return saveRecord(ctx, zone, rec); } },
  edit: { role, feature, schema: v.obj({ zone: zoneS, id: v.int({ min: 1 }), ...recS }), target: (a) => `${a.zone} #${a.id}`,
    async handler({ zone, id, ...rec }, ctx) { await need(ctx); zoneFor(ctx, zone); return saveRecord(ctx, zone, rec, id); } },
  delete: { role, feature, schema: v.obj({ zone: zoneS, id: v.int({ min: 1 }) }), target: (a) => `${a.zone} #${a.id}`,
    async handler({ zone, id }, ctx) { await need(ctx); zoneFor(ctx, zone); await deleteRecord(ctx, zone, id); } },
});
const acc = recordOps('account', 'zone_editor');
const adm = recordOps('admin');

const ops = {
  // ---------------------------------------------------------------- Hosting panel Zone Editor
  'dns.myZones': {
    role: 'account', feature: 'zone_editor', read: true,
    schema: v.obj({}),
    async handler(_, ctx) {
      return { available: await dns.available(), zones: ctx.store.all('SELECT zone FROM dns_zones WHERE account = ? ORDER BY zone', ctx.actor.name).map((z) => z.zone), types: dns.TYPES };
    },
  },
  'dns.records': acc.records, 'dns.add': acc.add, 'dns.edit': acc.edit, 'dns.delete': acc.delete,

  // ---------------------------------------------------------------- Admin panel DNS Functions
  'dns.zones': {
    role: 'admin', read: true,
    schema: v.obj({}),
    async handler(_, ctx) {
      const all = ctx.store.all('SELECT z.zone, z.account, z.serial, a.owner FROM dns_zones z LEFT JOIN accounts a ON a.username = z.account ORDER BY z.zone');
      const zones = ctx.actor.role === 'root' ? all : all.filter((z) => z.owner === ctx.actor.name);
      return { available: await dns.available(), zones: zones.map((z) => ({ ...z, records: ctx.store.get('SELECT COUNT(*) n FROM dns_records WHERE zone = ?', z.zone).n })) };
    },
  },
  'dns.adminRecords': adm.records, 'dns.adminAdd': adm.add, 'dns.adminEdit': adm.edit, 'dns.adminDelete': adm.delete,
  'dns.addZone': {
    role: 'admin',
    schema: v.obj({ domain: zoneS, ip: v.str({ re: v.RE.ipv4 }), account: v.optional(v.str({ re: v.RE.username })) }),
    target: (a) => a.domain,
    async handler({ domain, ip, account }, ctx) {
      await need(ctx);
      if (account) {
        const a = ctx.store.get('SELECT owner FROM accounts WHERE username = ?', account);
        if (!a) throw ctx.httpError(404, 'No such account');
        if (ctx.actor.role !== 'root' && a.owner !== ctx.actor.name) throw ctx.httpError(403, 'That account belongs to someone else');
      } else if (ctx.actor.role !== 'root') throw ctx.httpError(403, 'Resellers can only add zones for their own accounts');
      const d = ctx.store.get('SELECT account FROM domains WHERE domain = ?', domain);
      if (d && d.account !== account) throw Object.assign(ctx.httpError(409, `${domain} belongs to the account ${d.account}`), { field: 'domain' });
      await dns.createZone(ctx.store, domain, account || null, ip);
      return { zone: domain };
    },
  },
  'dns.deleteZone': {
    role: 'admin',
    schema: v.obj({ domain: zoneS }),
    target: (a) => a.domain,
    async handler({ domain }, ctx) {
      zoneFor(ctx, domain);
      await dns.deleteZone(ctx.store, domain);
    },
  },
  'dns.template': {
    role: 'root', read: true,
    schema: v.obj({}),
    handler(_, { store }) { return { records: dns.template(store), defaults: dns.DEFAULT_TEMPLATE, types: dns.TYPES }; },
  },
  'dns.setTemplate': {
    role: 'root',
    schema: v.obj({ records: v.arr(v.obj({ name: v.str({ max: 253, lower: true }), type: v.oneOf(dns.TYPES), value: v.str({ max: 4000 }), ttl: v.optional(v.int({ min: 60, max: 604800 })) }), { min: 1, max: 200 }) }),
    handler({ records: recs }, { store, httpError }) {
      // Check every record with sample values, so a broken template never reaches a real zone.
      const sample = dns.expand(store, recs, { domain: 'example.com', ip: '192.0.2.1' });
      const done = [];
      for (const r of sample) {
        const rec = { name: dns.relName('example.com', r.name), type: r.type, value: dns.normalize(r.type, r.value), ttl: r.ttl };
        dns.checkRecord('example.com', rec, done); done.push(rec);
      }
      if (!sample.some((r) => r.type === 'NS' && r.name === '@')) throw httpError(400, 'The template needs NS records for the zone (use %nameserver1%)');
      store.setSetting('dns_template', recs);
    },
  },
  'dns.nameservers': {
    role: 'root', read: true,
    schema: v.obj({}),
    async handler(_, { store }) {
      const { run } = require('../../shared/exec');
      const st = await run('systemctl', ['is-active', 'named']);
      return { nameservers: store.setting('nameservers', ['ns1.example.com', 'ns2.example.com']), installed: await dns.available(), running: st.stdout.trim() === 'active',
        zones: store.get('SELECT COUNT(*) n FROM dns_zones').n };
    },
  },
  'dns.setNameservers': {
    role: 'root',
    schema: v.obj({ nameservers: v.arr(v.str({ re: v.RE.hostname, lower: true }), { min: 2, max: 4 }), updateZones: v.optional(v.bool(), false) }),
    async handler({ nameservers, updateZones }, { store }) {
      const old = store.setting('nameservers', []);
      store.setSetting('nameservers', nameservers);
      let changed = 0;
      if (updateZones) {
        // Replace the apex NS records that still list the previous nameservers.
        const oldSet = new Set(old.map((n) => `${n}.`));
        for (const { zone } of store.all('SELECT zone FROM dns_zones')) {
          const ns = store.all("SELECT * FROM dns_records WHERE zone = ? AND name = '@' AND type = 'NS'", zone);
          if (!ns.length || !ns.every((r) => oldSet.has(r.value))) continue;
          store.tx(() => {
            store.run("DELETE FROM dns_records WHERE zone = ? AND name = '@' AND type = 'NS'", zone);
            for (const n of nameservers) store.run("INSERT INTO dns_records (zone, name, ttl, type, value) VALUES (?, '@', ?, 'NS', ?)", zone, ns[0].ttl, `${n}.`);
          });
          await dns.writeZone(store, zone).catch(() => {});
          changed++;
        }
      } else for (const { zone } of store.all('SELECT zone FROM dns_zones')) await dns.writeZone(store, zone).catch(() => {}); // SOA uses ns1
      return { zones: changed };
    },
  },
};

module.exports = { ops, zoneFor };
