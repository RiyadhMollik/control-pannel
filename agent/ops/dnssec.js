'use strict';
// DNSSEC: BIND signs a zone by itself (policy "default": one ECDSA key that never rolls over, signatures renewed
// automatically). The domain is only protected once its DS record is entered at the registrar, and it stops
// working when the zone is unsigned while that record is still there, so switching off checks for it.
const fs = require('fs');
const path = require('path');
const v = require('../../shared/validate');
const dns = require('../lib/dns');
const { run } = require('../../shared/exec');

const schema = 'CREATE TABLE IF NOT EXISTS dnssec_zones (zone TEXT PRIMARY KEY REFERENCES dns_zones(zone) ON DELETE CASCADE ON UPDATE CASCADE, created INTEGER NOT NULL);';
const zoneS = v.str({ re: v.RE.domain, lower: true }); const F = 'zone_editor';
const keyFiles = (zone) => { try { return fs.readdirSync(dns.KEYS_DIR).filter((f) => f.startsWith(`K${zone}.+`) && /\.\+\d{3}\+\d{5}\.(key|private|state)$/.test(f)); } catch { return []; } };
const ds = async (zone) => {
  const out = [];
  for (const f of keyFiles(zone).filter((x) => x.endsWith('.key'))) {
    const r = await run('dnssec-dsfromkey', ['-2', path.join(dns.KEYS_DIR, f)]); const m = r.stdout.trim().match(/\sDS\s+(\d+)\s+(\d+)\s+(\d+)\s+([0-9A-Fa-f ]+)$/);
    const k = fs.readFileSync(path.join(dns.KEYS_DIR, f), 'utf8').match(/DNSKEY\s+(\d+)\s+3\s+(\d+)\s+([A-Za-z0-9+/= ]+)$/m);
    if (m) out.push({ tag: Number(m[1]), algorithm: Number(m[2]), digestType: Number(m[3]), digest: m[4].replace(/\s/g, ''), publicKey: k ? k[3].replace(/\s/g, '') : '' });
  }
  return out;
};
// What the parent zone publishes right now; null when it cannot be asked.
async function parentDs(zone) {
  const r = await run('dig', ['+time=3', '+tries=2', zone, 'DS']); const s = (r.stdout.match(/status: (\w+)/) || [])[1];
  if (!['NOERROR', 'NXDOMAIN'].includes(s)) return null;
  return [...r.stdout.matchAll(/^\S+\s+\d+\s+IN\s+DS\s+(\d+)\s/gm)].map((m) => Number(m[1]));
}
const on = (store, zone) => !!store.get('SELECT 1 FROM dnssec_zones WHERE zone = ?', zone);

const handlers = {
  async status({ zone }, ctx) {
    require('./dns').zoneFor(ctx, zone); if (!on(ctx.store, zone)) return { zone, enabled: false };
    const [keys, parent] = await Promise.all([ds(zone), parentDs(zone)]);
    return { zone, enabled: true, keys, parent: parent === null ? 'unknown' : !parent.length ? 'missing' : keys.some((k) => parent.includes(k.tag)) ? 'ok' : 'wrong' };
  },
  async enable({ zone }, ctx) {
    require('./dns').zoneFor(ctx, zone); if (on(ctx.store, zone)) throw ctx.httpError(409, 'DNSSEC is already on for this domain');
    const old = await parentDs(zone); if (old && old.length) throw ctx.httpError(409, 'The registrar already has a DS record for this domain, from another DNS server. Remove it there first.');
    ctx.store.run('INSERT INTO dnssec_zones (zone, created) VALUES (?,?)', zone, Date.now());
    try {
      await dns.writeZone(ctx.store, zone, { moved: true });
      for (let i = 0; i < 40 && !(await run('dig', ['+short', '+time=1', '+tries=1', '@127.0.0.1', zone, 'DNSKEY'])).stdout.trim(); i++) { if (i === 39) throw ctx.httpError(500, 'The DNS server did not sign the zone'); await new Promise((r) => setTimeout(r, 250)); }
    } catch (e) { ctx.store.run('DELETE FROM dnssec_zones WHERE zone = ?', zone); await dns.writeZone(ctx.store, zone, { moved: true }).catch(() => {}); dns.dropSigned(zone); throw e; }
  },
  async disable({ zone, force }, ctx) {
    require('./dns').zoneFor(ctx, zone); if (!on(ctx.store, zone)) throw ctx.httpError(409, 'DNSSEC is not on for this domain');
    const parent = await parentDs(zone);
    if (parent && parent.length) throw ctx.httpError(409, 'The registrar still has the DS record. Remove it there first and wait a day. Otherwise the domain stops working.');
    if (parent === null && !force) throw ctx.httpError(409, 'It could not be checked whether the registrar still has the DS record. Try again later.');
    ctx.store.run('DELETE FROM dnssec_zones WHERE zone = ?', zone);
    try { await dns.writeZone(ctx.store, zone, { moved: true }); } catch (e) { ctx.store.run('INSERT INTO dnssec_zones (zone, created) VALUES (?,?)', zone, Date.now()); throw e; }
    dns.dropSigned(zone);
  },
};
const make = (role, feature) => ({
  status: { role, feature, read: true, schema: v.obj({ zone: zoneS }), handler: handlers.status },
  enable: { role, feature, schema: v.obj({ zone: zoneS }), target: (a) => a.zone, handler: handlers.enable },
  disable: { role, feature, schema: v.obj(role === 'admin' ? { zone: zoneS, force: v.optional(v.bool(), false) } : { zone: zoneS }), target: (a) => a.zone, handler: handlers.disable },
});
const acc = make('account', F); const adm = make('admin');
const ops = { 'dns.dnssec': acc.status, 'dns.dnssecOn': acc.enable, 'dns.dnssecOff': acc.disable, 'dns.adminDnssec': adm.status, 'dns.adminDnssecOn': adm.enable, 'dns.adminDnssecOff': adm.disable };

// For backups: a restored zone must keep its key, or the DS record at the registrar no longer fits.
const exportKeys = (store, account) => store.all('SELECT s.zone FROM dnssec_zones s JOIN dns_zones z ON z.zone = s.zone WHERE z.account = ?', account)
  .map(({ zone }) => ({ zone, files: keyFiles(zone).map((name) => ({ name, text: fs.readFileSync(path.join(dns.KEYS_DIR, name), 'utf8') })) }));
async function importKeys(store, account, list) {
  for (const { zone, files } of list || []) {
    if (on(store, zone) || !store.get('SELECT 1 FROM dns_zones WHERE zone = ? AND account = ?', zone, account)) continue;
    for (const f of files) dns.writeSigned(path.join(dns.KEYS_DIR, f.name), f.text, 0o600, true);
    store.run('INSERT INTO dnssec_zones (zone, created) VALUES (?,?)', zone, Date.now()); await dns.writeZone(store, zone, { moved: true });
  }
}
module.exports = { ops, schema, exportKeys, importKeys };
