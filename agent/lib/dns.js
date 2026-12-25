'use strict';
// DNS zones for BIND9. Zones and records live in the panel database; zone files are generated from
// them, checked with named-checkzone and loaded with rndc. Every value is validated per record type
// before it reaches a zone file, so nothing typed into the panel can inject zone-file syntax.
const fs = require('fs');
const path = require('path');
const net = require('net');
const { run } = require('../../shared/exec');

const BIND_DIR = process.env.CP_BIND_DIR || '/etc/bind/cp';
const ZONES_DIR = path.join(BIND_DIR, 'zones');
const ZONES_CONF = path.join(BIND_DIR, 'zones.conf');
// Signed zones: named itself writes next to these files, so they are in its own folder.
const SIGNED_DIR = process.env.CP_BIND_SIGNED || '/var/lib/bind/cp'; const KEYS_DIR = path.join(SIGNED_DIR, 'keys');
const TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'SRV', 'CAA', 'NS'];
const DEFAULT_TTL = 14400;
const ttlFor = (store) => store.setting('dns_default_ttl', DEFAULT_TTL); // set in Tweak Settings

const httpError = (status, msg, field) => Object.assign(new Error(msg), { status, field });
const HOST = /^(?=.{1,253}\.?$)(\*\.)?([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.)*[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.?$/;
const ZONE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

async function available() { return fs.existsSync('/usr/sbin/named'); }

// Name relative to the zone: "@" for the apex, otherwise labels without the zone suffix.
function relName(zone, name) {
  let n = String(name || '@').trim().toLowerCase();
  if (n === '' || n === '@' || n === `${zone}.` || n === zone) return '@';
  if (n.endsWith('.')) {
    if (!n.endsWith(`.${zone}.`)) throw httpError(400, `The name must be inside ${zone}`, 'name');
    n = n.slice(0, -(zone.length + 2));
  } else if (n.endsWith(`.${zone}`)) n = n.slice(0, -(zone.length + 1));
  if (n !== '*' && (!HOST.test(n) || n.endsWith('.'))) throw httpError(400, `Invalid name: ${name}`, 'name');
  return n;
}
const fqdn = (h) => { const x = String(h).trim().toLowerCase(); if (!HOST.test(x) || x.startsWith('*')) throw httpError(400, `Invalid host name: ${h}`, 'value'); return x.endsWith('.') ? x : `${x}.`; };
const intIn = (v, lo, hi, what) => { const n = Number(v); if (!Number.isInteger(n) || n < lo || n > hi) throw httpError(400, `${what} must be ${lo}–${hi}`, 'value'); return n; };
const noCtl = (s) => { if (/[\x00-\x1f\x7f]/.test(s)) throw httpError(400, 'Control characters are not allowed', 'value'); return s; };

// Returns the normalized value string stored in the database (also the zone-file form).
function normalize(type, value) {
  const v = typeof value === 'string' ? value.trim() : value;
  switch (type) {
    case 'A': if (!net.isIPv4(v)) throw httpError(400, 'Enter an IPv4 address', 'value'); return v;
    case 'AAAA': if (!net.isIPv6(v)) throw httpError(400, 'Enter an IPv6 address', 'value'); return v.toLowerCase();
    case 'CNAME': case 'NS': return fqdn(v);
    case 'MX': { const [p, h, ...rest] = String(v).split(/\s+/); if (rest.length) throw httpError(400, 'MX: priority and host', 'value'); return `${intIn(p, 0, 65535, 'Priority')} ${fqdn(h)}`; }
    case 'SRV': { const [p, w, port, t, ...rest] = String(v).split(/\s+/); if (rest.length || !t) throw httpError(400, 'SRV: priority weight port target', 'value'); return `${intIn(p, 0, 65535, 'Priority')} ${intIn(w, 0, 65535, 'Weight')} ${intIn(port, 0, 65535, 'Port')} ${t === '.' ? '.' : fqdn(t)}`; }
    case 'TXT': { const s = noCtl(String(v)); if (!s.length || s.length > 4000) throw httpError(400, 'TXT data must be 1–4000 characters', 'value'); return s; }
    case 'CAA': {
      const m = String(v).match(/^(\d{1,3})\s+(issue|issuewild|iodef)\s+"?([^"]*)"?$/);
      if (!m || Number(m[1]) > 255) throw httpError(400, 'CAA: flags tag "value" (tag is issue, issuewild or iodef)', 'value');
      return `${m[1]} ${m[2]} "${noCtl(m[3])}"`;
    }
    default: throw httpError(400, `Unsupported record type ${type}`, 'type');
  }
}
// TXT strings longer than 255 bytes are split into several quoted strings.
function txtData(s) {
  const esc = (x) => x.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  // At most 255 bytes per string: 250 characters of ASCII, or 63 (≤ 4 bytes each) when there is other text.
  const step = /[^\x00-\x7f]/.test(s) ? 63 : 250; const chars = [...s];
  const parts = []; for (let i = 0; i < chars.length; i += step) parts.push(`"${esc(chars.slice(i, i + step).join(''))}"`);
  return parts.join(' ');
}

// Validates a record against the rest of the zone (CNAME exclusivity, apex rules).
function checkRecord(zone, rec, others) {
  const same = others.filter((o) => o.name === rec.name && (rec.id === undefined || o.id !== rec.id));
  if (rec.type === 'CNAME' && rec.name === '@') throw httpError(400, 'The zone apex cannot be a CNAME', 'type');
  if (rec.type === 'CNAME' && same.length) throw httpError(409, `${rec.name === '@' ? zone : `${rec.name}.${zone}`} already has other records, so it cannot be a CNAME`, 'name');
  if (rec.type !== 'CNAME' && same.some((o) => o.type === 'CNAME')) throw httpError(409, `${rec.name}.${zone} is a CNAME, so it cannot have other records`, 'name');
  if (same.some((o) => o.type === rec.type && o.value === rec.value)) throw httpError(409, 'That record already exists');
}

function nextSerial(old) {
  const d = new Date(); const base = Number(`${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}00`);
  return old >= base ? old + 1 : base;
}

function render(zone, serial, records, { nameservers, hostmaster }) {
  const lines = [`; Managed by the control panel. Changes made here are overwritten.`, `$TTL ${DEFAULT_TTL}`,
    `@\t86400\tIN\tSOA\t${fqdn(nameservers[0])}\t${hostmaster}\t( ${serial} 3600 1800 1209600 86400 )`];
  for (const r of records) {
    const data = r.type === 'TXT' ? txtData(r.value) : r.value;
    lines.push(`${r.name}\t${r.ttl}\tIN\t${r.type}\t${data}`);
  }
  return `${lines.join('\n')}\n`;
}

// Writes the zone and reloads it. If the zone is new or removed, the zone list is rewritten too.
// named may write in this folder, so a link it could have placed there is never followed.
function writeSigned(file, text, mode, owned = false) {
  const bind = (f) => Number(fs.readFileSync(f, 'utf8').split('\n').find((l) => l.startsWith('bind:')).split(':')[2]); const gid = bind('/etc/group'); const uid = owned ? bind('/etc/passwd') : 0;
  for (const d of [SIGNED_DIR, KEYS_DIR]) { try { fs.mkdirSync(d, { mode: 0o770 }); fs.chownSync(d, 0, gid); fs.chmodSync(d, 0o770); } catch (e) { if (e.code !== 'EEXIST') throw e; } if (!fs.lstatSync(d).isDirectory()) throw httpError(500, `${d} is not a folder`); }
  if (text === undefined) return;
  fs.rmSync(`${file}.new`, { force: true }); const fd = fs.openSync(`${file}.new`, 'wx', mode);
  try { fs.writeFileSync(fd, text); fs.fchownSync(fd, uid, gid); fs.fchmodSync(fd, mode); } finally { fs.closeSync(fd); }
  if (path.dirname(file) === KEYS_DIR) fs.renameSync(`${file}.new`, file);
}
const isSigned = (store, zone) => !!store.get('SELECT 1 FROM dnssec_zones WHERE zone = ?', zone);
function dropSigned(zone) {
  for (const d of [SIGNED_DIR, KEYS_DIR]) { let all = []; try { all = fs.readdirSync(d); } catch { /* never used */ } for (const f of all) if (d === KEYS_DIR ? f.startsWith(`K${zone}.+`) : f === `${zone}.db` || f.startsWith(`${zone}.db.`)) fs.rmSync(path.join(d, f), { force: true }); }
}
async function writeZone(store, zone, { removed = false, moved = false } = {}) {
  if (!ZONE.test(zone)) throw httpError(400, 'Invalid zone');
  if (!(await available())) return;
  fs.mkdirSync(ZONES_DIR, { recursive: true, mode: 0o750 });
  const signed = !removed && isSigned(store, zone); const plain = path.join(ZONES_DIR, `${zone}.db`); const file = signed ? path.join(SIGNED_DIR, `${zone}.db`) : plain;
  const existed = fs.existsSync(file);
  if (removed) {
    fs.rmSync(file, { force: true });
    await writeZoneList(store);
    await rndc(['reconfig']); dropSigned(zone);
    return;
  }
  const z = store.get('SELECT * FROM dns_zones WHERE zone = ?', zone);
  const serial = nextSerial(z.serial);
  store.run('UPDATE dns_zones SET serial = ? WHERE zone = ?', serial, zone);
  const records = store.all('SELECT * FROM dns_records WHERE zone = ? ORDER BY CASE WHEN name = \'@\' THEN 0 ELSE 1 END, name, type, id', zone);
  // An account with an IPv6 address answers on it wherever its IPv4 address is named, unless the name has an AAAA of its own.
  const six = z.account && store.get('SELECT i.ip, a.ip ip4 FROM account_ipv6 i JOIN accounts a ON a.username = i.account WHERE i.account = ?', z.account);
  if (six) {
    const ip4 = six.ip4 || store.setting('shared_ip', require('../ops/system').primaryIp()); const has = new Set(records.filter((r) => r.type === 'AAAA').map((r) => r.name));
    for (const r of records.filter((x) => x.type === 'A' && x.value === ip4)) if (!has.has(r.name)) { has.add(r.name); records.push({ ...r, type: 'AAAA', value: six.ip }); }
  }
  const text = render(zone, serial, records, zoneParams(store));
  const tmp = `${file}.new`;
  if (signed) writeSigned(file, text, 0o640); else fs.writeFileSync(tmp, text, { mode: 0o640 });
  const chk = await run('named-checkzone', ['-q', zone, tmp]);
  if (!chk.ok) { fs.rmSync(tmp, { force: true }); throw httpError(400, `The zone is not valid: ${(await run('named-checkzone', [zone, tmp])).stdout.trim().split('\n')[0] || 'check failed'}`); }
  if (!signed) chownBind(tmp);
  fs.renameSync(tmp, file);
  if (moved) { await writeZoneList(store); await rndc(['reload']); if (signed) fs.rmSync(plain, { force: true }); } else if (!existed) { await writeZoneList(store); await rndc(['reconfig']); } else await rndc(['reload', zone]);
}
let catalogTimer = null;
async function writeZoneList(store) {
  const zones = store.all('SELECT zone FROM dns_zones ORDER BY zone').map((z) => z.zone).filter((z) => ZONE.test(z));
  const cluster = require('../ops/dnscluster'); const copies = cluster.zoneOptions(store);
  const text = `// Managed by the control panel.\n${zones.map((z) => `zone "${z}" { type master; ${isSigned(store, z) ? `file "${path.join(SIGNED_DIR, `${z}.db`)}"; key-directory "${KEYS_DIR}"; dnssec-policy default; inline-signing yes;` : `file "${path.join(ZONES_DIR, `${z}.db`)}";`} ${copies} };`).join('\n')}\n${fs.existsSync(cluster.CONF) ? `include "${cluster.CONF}";\n` : ''}`;
  fs.writeFileSync(`${ZONES_CONF}.new`, text, { mode: 0o644 });
  fs.renameSync(`${ZONES_CONF}.new`, ZONES_CONF);
  const chk = await run('named-checkconf', []);
  clearTimeout(catalogTimer); catalogTimer = setTimeout(() => cluster.zonesChanged(store).catch((e) => console.error('[cpd] dns cluster:', e.message)), 1500); catalogTimer.unref();
  if (!chk.ok) throw httpError(500, `BIND configuration error: ${(chk.stdout + chk.stderr).trim().split('\n')[0]}`);
}
function chownBind(file) {
  try { const gid = Number(fs.readFileSync('/etc/group', 'utf8').split('\n').find((l) => l.startsWith('bind:')).split(':')[2]); fs.chownSync(file, 0, gid); } catch { /* no bind group */ }
}
async function rndc(args) {
  const r = await run('rndc', args, { timeout: 30000 });
  if (!r.ok) await run('systemctl', ['reload-or-restart', 'named'], { timeout: 60000 });
}

function zoneParams(store) {
  const ns = store.setting('nameservers', ['ns1.example.com', 'ns2.example.com']);
  let contact = String(store.setting('contact_email', '') || '').toLowerCase();
  if (!/^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(contact)) contact = `hostmaster@${ns[0].split('.').slice(1).join('.') || 'localhost'}`;
  const [local, dom] = contact.split('@');
  // SOA RNAME: the mailbox as a name, with dots in the local part escaped.
  return { nameservers: ns, hostmaster: `${local.replace(/[^a-z0-9_-]/g, (c) => (c === '.' ? '\\.' : '-'))}.${dom}.` };
}

// Default records for a new zone, from the admin panel's zone template.
const DEFAULT_TEMPLATE = [
  { name: '@', type: 'NS', value: '%nameserver1%' }, { name: '@', type: 'NS', value: '%nameserver2%' },
  { name: '@', type: 'A', value: '%ip%' }, { name: 'www', type: 'CNAME', value: '%domain%' },
  { name: 'mail', type: 'A', value: '%ip%' }, { name: 'ftp', type: 'A', value: '%ip%' },
  { name: '@', type: 'MX', value: '0 %domain%' }, { name: '@', type: 'TXT', value: 'v=spf1 +a +mx ~all' },
  ...mailSetup('%hostname%'),
];
// Records that let mail programs find their settings.
function mailSetup(host) {
  return [{ name: 'autoconfig', type: 'CNAME', value: '%domain%' }, { name: 'autodiscover', type: 'CNAME', value: '%domain%' },
    { name: '_autodiscover._tcp', type: 'SRV', value: '0 0 443 autodiscover.%domain%' }, { name: '_imaps._tcp', type: 'SRV', value: `0 1 993 ${host}` },
    { name: '_pop3s._tcp', type: 'SRV', value: `10 1 995 ${host}` }, { name: '_submissions._tcp', type: 'SRV', value: `0 1 465 ${host}` }, { name: '_submission._tcp', type: 'SRV', value: `5 1 587 ${host}` }];
}
function template(store) { return store.setting('dns_template', DEFAULT_TEMPLATE); }
function expand(store, tplRecords, vars) {
  const ns = store.setting('nameservers', ['ns1.example.com', 'ns2.example.com']);
  const me = require('os').hostname().toLowerCase();
  const all = { ...vars, hostname: ZONE.test(me) ? me : `mail.${vars.domain}`, nameserver1: ns[0], nameserver2: ns[1] || ns[0], nameserver3: ns[2] || '', nameserver4: ns[3] || '' };
  return tplRecords.map((r) => ({ ...r, value: r.value.replace(/%(\w+)%/g, (_, k) => (k in all ? all[k] : `%${k}%`)) }))
    .filter((r) => !/%\w+%/.test(r.value) && r.value !== '');
}

// Creates a zone from the template (records validated like any other).
async function createZone(store, zone, account, ip) {
  if (!ZONE.test(zone)) throw httpError(400, 'Invalid domain', 'domain');
  if (store.get('SELECT 1 FROM dns_zones WHERE zone = ?', zone)) throw httpError(409, `A DNS zone for ${zone} already exists`, 'domain');
  const recs = expand(store, template(store), { domain: zone, ip });
  store.tx(() => {
    store.run('INSERT INTO dns_zones (zone, account, serial, created) VALUES (?,?,?,?)', zone, account || null, 0, Date.now());
    const added = [];
    for (const r of recs) {
      const rec = { name: relName(zone, r.name), type: r.type, value: normalize(r.type, r.value), ttl: Number(r.ttl) || ttlFor(store) };
      try { checkRecord(zone, rec, added); } catch { continue; }
      added.push(rec);
      store.run('INSERT INTO dns_records (zone, name, ttl, type, value) VALUES (?,?,?,?,?)', zone, rec.name, rec.ttl, rec.type, rec.value);
    }
  });
  try { await writeZone(store, zone); } catch (e) { store.run('DELETE FROM dns_zones WHERE zone = ?', zone); throw e; }
}
async function deleteZone(store, zone) {
  store.run('DELETE FROM dns_zones WHERE zone = ?', zone);
  await writeZone(store, zone, { removed: true });
}

// The zone that holds a name (the longest zone suffix), e.g. blog.example.com -> example.com.
function zoneFor(store, name) {
  const parts = name.split('.');
  for (let i = 0; i < parts.length - 1; i++) {
    const z = parts.slice(i).join('.');
    if (store.get('SELECT 1 FROM dns_zones WHERE zone = ?', z)) return z;
  }
  return null;
}

module.exports = { TYPES, DEFAULT_TTL, ttlFor, DEFAULT_TEMPLATE, available, relName, normalize, checkRecord, writeZone, writeZoneList, createZone, deleteZone,
  zoneFor, writeSigned, dropSigned, KEYS_DIR, mailSetup, template, expand, render, ZONES_DIR, ZONES_CONF, ZONE };
