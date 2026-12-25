'use strict';
// DNS Cluster: other DNS servers keep a copy of every zone of this one, and this one of theirs. It is plain BIND: signed
// zone transfers (TSIG), and a catalog zone that tells the copies which zones exist. A server never gets another's keys.
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const v = require('../../shared/validate');
const { run } = require('../../shared/exec');
const dns = require('../lib/dns');

const DIR = process.env.CP_BIND_DIR || '/etc/bind/cp'; const OPTIONS = path.join(DIR, 'cluster-options.conf'); const CONF = path.join(DIR, 'cluster.conf'); const CATALOG = path.join(DIR, 'catalog.db'); const NAMED = '/etc/bind/named.conf.options';
const HEAD = '// Managed by the control panel.\n'; const httpError = (s, m, field) => Object.assign(new Error(m), { status: s, field });
const ipS = (x, p) => { if (typeof x !== 'string' || !net.isIP(x.trim())) throw new v.ValidationError(p, 'must be an IP address'); return x.trim(); };
const get = (store) => ({ secondaries: [], primaries: [], ...store.setting('dns_cluster', {}) });
function own(store) { // this server's name and key, made once
  const c = get(store); if (c.id) return c; c.id = crypto.randomBytes(6).toString('hex'); c.secret = crypto.randomBytes(32).toString('base64'); store.setSetting('dns_cluster', c); return c;
}
const catalogOf = (id) => `catalog-${id}.cp.invalid`; const keyOf = (id) => `cp-${id}`;
const keyText = (id, secret) => `key "${keyOf(id)}" { algorithm hmac-sha256; secret "${secret}"; };\n`;

function catalogText(store, c) {
  const zones = store.all('SELECT zone FROM dns_zones ORDER BY zone').map((z) => z.zone); const serial = Math.max(Math.floor(Date.now() / 1000), (c.serial || 0) + 1); store.setSetting('dns_cluster', { ...get(store), serial });
  return `; Managed by the control panel.\n$TTL 60\n@ IN SOA invalid. invalid. ( ${serial} 300 60 1209600 60 )\n@ IN NS invalid.\nversion IN TXT "2"\n${zones.map((z) => `${crypto.createHash('sha1').update(z).digest('hex')}.zones IN PTR ${z}.`).join('\n')}\n`;
}
// What each zone of this server says about the copies. Used by lib/dns when it writes the zone list.
function zoneOptions(store) { const c = get(store); return c.secondaries.length ? `allow-transfer { !{ ${c.secondaries.map((s) => `!${s.ip};`).join(' ')} any; }; key "${keyOf(c.id)}"; }; also-notify { ${c.secondaries.map((s) => `${s.ip} key "${keyOf(c.id)}";`).join(' ')} };` : 'allow-transfer { none; };'; }
const put = (f, text) => { fs.writeFileSync(`${f}.new`, text, { mode: 0o640 }); let gid = 0; try { gid = Number(fs.readFileSync('/etc/group', 'utf8').match(/^bind:[^:]*:(\d+)/m)[1]); } catch { /* no bind */ } fs.chownSync(`${f}.new`, 0, gid); fs.renameSync(`${f}.new`, f); };
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };

async function apply(store) {
  if (!(await dns.available())) throw httpError(409, 'The DNS server (BIND) is not installed'); const c = get(store); const before = [OPTIONS, CONF, NAMED].map((f) => [f, read(f)]);
  try {
    const opt = read(NAMED) || ''; if (!opt.includes(OPTIONS)) { const n = opt.replace(/options\s*\{\n?/, (m) => `${m.replace(/\n?$/, '\n')}    include "${OPTIONS}";\n`); if (n === opt) throw httpError(500, `${NAMED} has no options section`); fs.writeFileSync(NAMED, n); }
    put(OPTIONS, `${HEAD}${c.primaries.length ? `catalog-zones {\n${c.primaries.map((p) => `    zone "${catalogOf(p.id)}" default-primaries { ${p.ip} key "${keyOf(p.id)}"; } zone-directory "/var/cache/bind" min-update-interval 5;`).join('\n')}\n};\n` : ''}`);
    if (c.secondaries.length) put(CATALOG, catalogText(store, c));
    put(CONF, `${HEAD}${c.secondaries.length ? `${keyText(c.id, c.secret)}zone "${catalogOf(c.id)}" { type primary; file "${CATALOG}"; notify explicit; ${zoneOptions(store)} };\n` : ''}${c.primaries.map((p) => `${keyText(p.id, p.secret)}zone "${catalogOf(p.id)}" { type secondary; file "/var/cache/bind/${catalogOf(p.id)}.db"; primaries { ${p.ip} key "${keyOf(p.id)}"; }; allow-query { none; }; allow-transfer { none; }; };\n`).join('')}`);
    await dns.writeZoneList(store); const r = await run('rndc', ['reconfig'], { timeout: 30000 }); if (!r.ok) throw httpError(500, `The DNS server did not take the change: ${r.stderr.trim().slice(0, 200)}`); await run('rndc', ['reload', catalogOf(c.id)]);
  } catch (e) { for (const [f, t] of before) { if (t === null) fs.rmSync(f, { force: true }); else fs.writeFileSync(f, t); } throw e; }
}
// Called by lib/dns whenever a zone is added or removed.
async function zonesChanged(store) { const c = get(store); if (!c.secondaries.length) return; put(CATALOG, catalogText(store, c)); await run('rndc', ['reload', catalogOf(c.id)], { timeout: 30000 }); }
let busy = Promise.resolve();
const change = (store, edit) => { const fn = async () => { const old = get(store); const next = edit(own(store)); store.setSetting('dns_cluster', next); try { await apply(store); } catch (e) { store.setSetting('dns_cluster', old.id ? old : { ...next, secondaries: [], primaries: [] }); await apply(store).catch(() => {}); throw e; } }; const p = busy.then(fn, fn); busy = p.catch(() => {}); return p; };
const linkOf = (store, ip) => { const c = own(store); return Buffer.from(JSON.stringify({ v: 1, id: c.id, name: os.hostname(), ip, secret: c.secret })).toString('base64url'); };
const myIp = (store) => store.setting('shared_ip', '') || require('./system').primaryIp();
const serialOf = async (ip, zone) => { const r = await run('dig', [`@${ip}`, '+norecurse', '+short', '+time=2', '+tries=1', 'SOA', zone], { timeout: 6000 }); const s = r.stdout.trim().split(/\s+/)[2]; return /^\d+$/.test(s || '') ? Number(s) : null; };

const ops = {
  'dnscluster.get': { role: 'root', read: true, schema: v.obj({}), async handler(_, { store }) { const c = get(store); return { available: await dns.available(), ip: myIp(store), secondaries: c.secondaries, primaries: c.primaries.map(({ secret, ...p }) => p) }; } },
  'dnscluster.link': { role: 'root', schema: v.obj({ address: ipS }), audit: false, handler: ({ address }, { store }) => ({ code: linkOf(store, address) }) },
  'dnscluster.addSecondary': {
    role: 'root', target: (a) => a.ip, schema: v.obj({ ip: ipS, name: v.optional(v.str({ max: 60, re: /^[\w. -]*$/ }), '') }),
    handler({ ip, name }, { store }) { if (ip === myIp(store) || /^(127\.|::1$)/.test(ip)) throw httpError(400, 'That is this server', 'ip'); return change(store, (c) => { if (c.secondaries.some((s) => s.ip === ip)) throw httpError(409, 'That server is already in the list', 'ip'); return { ...c, secondaries: [...c.secondaries, { ip, name, added: Date.now() }].slice(0, 20) }; }); },
  },
  'dnscluster.removeSecondary': { role: 'root', target: (a) => a.ip, schema: v.obj({ ip: ipS }), handler: ({ ip }, { store }) => change(store, (c) => ({ ...c, secondaries: c.secondaries.filter((s) => s.ip !== ip) })) }, // transfers need the key and a listed address
  'dnscluster.newKey': { role: 'root', schema: v.obj({}), handler: (_, { store }) => change(store, (c) => ({ ...c, secret: crypto.randomBytes(32).toString('base64') })) },
  'dnscluster.addPrimary': {
    role: 'root', schema: v.obj({ secretCode: v.str({ min: 20, max: 2000 }) }),
    async handler({ secretCode }, { store }) {
      let p; try { p = JSON.parse(Buffer.from(secretCode.trim(), 'base64url').toString('utf8')); } catch { p = null; }
      if (!p || p.v !== 1 || !/^[0-9a-f]{12}$/.test(p.id) || !net.isIP(p.ip || '') || !/^[A-Za-z0-9+/]{43}=$/.test(p.secret || '')) throw httpError(400, 'This is not a connection code of a DNS cluster', 'secretCode');
      if (p.id === get(store).id) throw httpError(400, 'This code is from this server', 'secretCode');
      await change(store, (c) => ({ ...c, primaries: [...c.primaries.filter((x) => x.id !== p.id), { id: p.id, ip: p.ip, name: String(p.name || '').replace(/[^\w.-]/g, '').slice(0, 60), secret: p.secret, added: Date.now() }].slice(0, 20) })); return { name: p.name, ip: p.ip };
    },
  },
  'dnscluster.removePrimary': { role: 'root', target: (a) => a.id, schema: v.obj({ id: v.str({ re: /^[0-9a-f]{12}$/ }) }), async handler({ id }, { store }) { await change(store, (c) => ({ ...c, primaries: c.primaries.filter((p) => p.id !== id) })); fs.rmSync(`/var/cache/bind/${catalogOf(id)}.db`, { force: true }); } },
  'dnscluster.status': { // is every copy up to date?
    role: 'root', read: true, schema: v.obj({}),
    async handler(_, { store }) {
      const c = get(store); const zones = store.all('SELECT zone FROM dns_zones ORDER BY zone LIMIT 300').map((z) => z.zone); const out = [];
      for (const s of c.secondaries) { const behind = []; const todo = [...zones]; let answered = 0; await Promise.all(Array.from({ length: 8 }, async () => { for (let z = todo.shift(); z; z = todo.shift()) { const [a, b] = await Promise.all([serialOf('127.0.0.1', z), serialOf(s.ip, z)]); if (b !== null) answered++; if (a !== b) behind.push(z); } })); out.push({ ip: s.ip, zones: zones.length, answered, behind: behind.sort().slice(0, 20), behindCount: behind.length }); }
      const p = []; for (const x of c.primaries) { const r = await run('rndc', ['zonestatus', catalogOf(x.id)], { timeout: 10000 }); p.push({ id: x.id, loaded: r.ok && /^serial:/m.test(r.stdout) }); } return { secondaries: out, primaries: p };
    },
  },
};
module.exports = { ops, zoneOptions, zonesChanged, CONF };
