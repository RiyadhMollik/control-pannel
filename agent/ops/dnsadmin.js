'use strict';
// DNS Functions of the admin panel beyond the zone editor: hostname record, email records, routing, DKIM/SPF for
// everyone, nameserver report, parked domains, cleanup, TTLs, domain forwarding and rebuilding BIND's files.
const fs = require('fs');
const os = require('os');
const path = require('path');
const v = require('../../shared/validate');
const { run } = require('../../shared/exec');
const dns = require('../lib/dns');
const mail = require('../lib/mail');

const domainS = v.str({ re: v.RE.domain, lower: true });
const userS = v.str({ re: v.RE.username, lower: true });
const bad = (msg, field, status = 400) => Object.assign(new Error(msg), { status, field });

// Resellers only reach what belongs to the accounts they own.
function ownAccount(ctx, username) {
  const a = ctx.store.get('SELECT username, owner FROM accounts WHERE username = ?', username);
  if (!a) throw ctx.httpError(404, `No account named ${username}`);
  if (ctx.actor.role !== 'root' && a.owner !== ctx.actor.name) throw ctx.httpError(403, 'That account belongs to another reseller');
  return a;
}
function ownDomain(ctx, domain) {
  const d = ctx.store.get('SELECT * FROM domains WHERE domain = ?', domain);
  if (!d) throw ctx.httpError(404, `${domain} is not on this server`);
  ownAccount(ctx, d.account);
  return d;
}
function ownZone(ctx, zone) {
  const z = ctx.store.get('SELECT * FROM dns_zones WHERE zone = ?', zone);
  if (!z) throw ctx.httpError(404, `No DNS zone for ${zone}`);
  if (z.account) ownAccount(ctx, z.account); else if (ctx.actor.role !== 'root') throw ctx.httpError(403, 'That zone belongs to the server');
  return z;
}
const visible = (ctx, sql) => ctx.store.all(sql).filter((r) => ctx.actor.role === 'root' || r.owner === ctx.actor.name);
// Runs an operation of the hosting panel for one account, with all of its own checks.
const asAccount = (ctx, username, op, args) => {
  ownAccount(ctx, username);
  const def = require('./domains').ops[op];
  return def.handler(v.validate(def.schema, args), { ...ctx, actor: { kind: 'account', name: username, role: 'account' } });
};
async function need() { if (!(await dns.available())) throw bad('The DNS server (BIND) is not installed on this server', undefined, 503); }
const dig = async (name, type, server) => {
  const r = await run('dig', [...(server ? [`@${server}`] : []), '+short', '+time=2', '+tries=1', name, type]);
  return r.ok ? r.stdout.trim().split('\n').filter((l) => l && !l.startsWith(';')).map((s) => s.toLowerCase()) : [];
};
// Replaces records of one zone and writes it; the old records come back if BIND refuses.
async function change(store, zone, fn) {
  const before = store.all('SELECT * FROM dns_records WHERE zone = ?', zone);
  store.tx(fn);
  try { await dns.writeZone(store, zone); } catch (e) {
    store.tx(() => { store.run('DELETE FROM dns_records WHERE zone = ?', zone); for (const r of before) store.run('INSERT INTO dns_records (id, zone, name, ttl, type, value) VALUES (?,?,?,?,?,?)', r.id, r.zone, r.name, r.ttl, r.type, r.value); });
    await dns.writeZone(store, zone).catch(() => {});
    throw e;
  }
}
const ttlOf = dns.ttlFor;

// ---------------------------------------------------------------- hostname record
async function hostnameState(store) {
  const host = os.hostname().toLowerCase(); const ip = store.setting('shared_ip', require('./system').primaryIp());
  const zone = dns.zoneFor(store, host);
  const records = zone ? store.all("SELECT value FROM dns_records WHERE zone = ? AND name = ? AND type = 'A'", zone, dns.relName(zone, `${host}.`)).map((r) => r.value) : [];
  return { hostname: host, ip, zone, records, valid: v.RE.domain.test(host), ok: records.includes(ip) };
}
async function addHostnameRecord(store) {
  await need();
  const s = await hostnameState(store);
  if (!s.valid) throw bad(`"${s.hostname}" is not a full domain name. Change the hostname first.`);
  if (s.ok) return { ...s, message: `${s.hostname} already points to ${s.ip}` };
  if (!s.zone) {
    // A zone of its own: creating one for the parent domain would take over names we know nothing about.
    await dns.createZone(store, s.hostname, null, s.ip);
    return { ...await hostnameState(store), message: `Created the zone ${s.hostname} with an A record for ${s.ip}` };
  }
  const name = dns.relName(s.zone, `${s.hostname}.`);
  if (store.get("SELECT 1 FROM dns_records WHERE zone = ? AND name = ? AND type = 'CNAME'", s.zone, name)) throw bad(`${s.hostname} is a CNAME in the zone ${s.zone}. Remove that record first.`);
  await change(store, s.zone, () => {
    store.run("DELETE FROM dns_records WHERE zone = ? AND name = ? AND type = 'A'", s.zone, name);
    store.run("INSERT INTO dns_records (zone, name, ttl, type, value) VALUES (?,?,?,'A',?)", s.zone, name, ttlOf(store), s.ip);
  });
  return { ...await hostnameState(store), message: `${s.hostname} now points to ${s.ip} in the zone ${s.zone}` };
}

// ---------------------------------------------------------------- email records
const norm = (s) => s.replace(/\s/g, '');
function emailRecords(store, domain) {
  const zone = dns.zoneFor(store, domain);
  if (!zone) return { zone: null };
  const at = dns.relName(zone, `${domain}.`); const sub = (p) => (at === '@' ? p : `${p}.${at}`);
  const get = (name, type) => store.all('SELECT value FROM dns_records WHERE zone = ? AND name = ? AND type = ? ORDER BY value', zone, name, type).map((r) => r.value);
  const spf = get(at, 'TXT').filter((x) => /^v=spf1/i.test(x)); const dkim = get(sub(`${mail.SELECTOR}._domainkey`), 'TXT'); const dmarc = get(sub('_dmarc'), 'TXT').filter((x) => /^v=DMARC1/i.test(x));
  const want = mail.available() ? mail.dkimRecord(domain) : null;
  return { zone, at, dmarcName: sub('_dmarc'), mx: get(at, 'MX'), spf, dmarc, dkim: { present: dkim.length > 0, matches: !!want && dkim.some((x) => norm(x) === norm(want)) }, expectedSpf: mail.expectedSpf(store, domain) };
}
const DMARC = /^v=DMARC1\s*;\s*p=(none|quarantine|reject)\s*(;[ -~]*)?$/;

const ops = {
  'dnsadmin.hostname': { role: 'root', read: true, schema: v.obj({}), async handler(_, { store }) { const s = await hostnameState(store); return { ...s, publicAnswer: await dig(s.hostname, 'A') }; } },
  'dnsadmin.addHostname': { role: 'root', schema: v.obj({}), handler(_, { store }) { return addHostnameRecord(store); } },

  'dnsadmin.emailDomains': {
    role: 'admin', read: true, schema: v.obj({}),
    handler(_, ctx) {
      return visible(ctx, "SELECT d.domain, d.account, d.type, a.owner FROM domains d JOIN accounts a ON a.username = d.account ORDER BY d.domain")
        .map(({ owner, ...d }) => ({ ...d, ...emailRecords(ctx.store, d.domain) }));
    },
  },
  'dnsadmin.setEmailRecords': {
    role: 'admin',
    schema: v.obj({ domain: domainS, mx: v.optional(v.arr(v.obj({ priority: v.int({ min: 0, max: 65535 }), host: v.str({ min: 1, max: 253, lower: true }) }), { max: 20 })),
      spf: v.optional(v.str({ max: 1000 })), dmarc: v.optional(v.str({ max: 1000 })), publishDkim: v.optional(v.bool(), false) }),
    target: (a) => a.domain,
    async handler({ domain, mx, spf, dmarc, publishDkim }, ctx) {
      await need(); ownDomain(ctx, domain);
      const { store } = ctx; const cur = emailRecords(store, domain);
      if (!cur.zone) throw bad(`The DNS for ${domain} is not hosted on this server`);
      ownZone(ctx, cur.zone);
      if (spf !== undefined && !/^v=spf1( [ -~]*)?$/i.test(spf)) throw bad('An SPF record starts with "v=spf1"', 'spf');
      if (dmarc !== undefined && !DMARC.test(dmarc)) throw bad('A DMARC record starts with "v=DMARC1; p=none", "p=quarantine" or "p=reject"', 'dmarc');
      const mxValues = mx && [...new Set(mx.map((m) => dns.normalize('MX', `${m.priority} ${m.host}`)))];
      const put = (name, type, values, where = '') => {
        store.run(`DELETE FROM dns_records WHERE zone = ? AND name = ? AND type = ?${where}`, cur.zone, name, type);
        for (const val of values) store.run('INSERT INTO dns_records (zone, name, ttl, type, value) VALUES (?,?,?,?,?)', cur.zone, name, ttlOf(store), type, val);
      };
      const clash = store.get("SELECT name FROM dns_records WHERE zone = ? AND type = 'CNAME' AND name IN (?, ?)", cur.zone, cur.at, cur.dmarcName);
      if (clash) throw bad(`${clash.name} is a CNAME in this zone, so it cannot have other records`);
      await change(store, cur.zone, () => {
        if (mxValues) put(cur.at, 'MX', mxValues);
        if (spf !== undefined) put(cur.at, 'TXT', [spf], " AND value LIKE 'v=spf1%'");
        if (dmarc !== undefined) put(cur.dmarcName, 'TXT', [dmarc], " AND value LIKE 'v=DMARC1%'");
      });
      if (publishDkim) {
        if (!mail.available()) throw bad('The mail server is not installed');
        if (!mail.dkimRecord(domain)) await mail.rebuild(store);
        if (!(await mail.publishDkim(store, domain))) throw bad(`There is no DKIM key for ${domain}. Its email may be routed to another server.`);
      }
      return { domain, ...emailRecords(store, domain) };
    },
  },

  // Adds the records mail programs look for to existing zones. Names that are already used are left alone.
  'dnsadmin.addMailSetup': {
    role: 'root', schema: v.obj({}),
    async handler(_, { store }) {
      const log = [];
      for (const { zone } of store.all("SELECT z.zone FROM dns_zones z JOIN domains d ON d.domain = z.zone LEFT JOIN mail_domains m ON m.domain = z.zone WHERE COALESCE(m.routing, 'local') != 'remote' AND d.type != 'sub' ORDER BY z.zone")) {
        const used = new Set(store.all('SELECT name FROM dns_records WHERE zone = ?', zone).map((r) => r.name));
        const add = dns.expand(store, dns.mailSetup('%hostname%'), { domain: zone }).filter((r) => !used.has(r.name));
        if (!add.length) continue;
        store.tx(() => { for (const r of add) store.run('INSERT INTO dns_records (zone, name, ttl, type, value) VALUES (?,?,?,?,?)', zone, r.name, dns.ttlFor(store), r.type, dns.normalize(r.type, r.value)); });
        try { await dns.writeZone(store, zone); log.push(`${zone}: added ${add.map((r) => r.name).join(', ')}`); } catch (e) { log.push(`${zone}: FAILED ${e.message}`); }
      }
      return { log: log.length ? log : ['Every domain already has these records.'] };
    },
  },
  'dnsadmin.routing': {
    role: 'admin', read: true, schema: v.obj({}),
    handler(_, ctx) {
      const owner = new Map(ctx.store.all('SELECT username, owner FROM accounts').map((a) => [a.username, a.owner]));
      return mail.mailDomains(ctx.store).filter((d) => ctx.actor.role === 'root' || owner.get(d.account) === ctx.actor.name)
        .map((d) => ({ domain: d.domain, account: d.account, routing: d.routing, mx: emailRecords(ctx.store, d.domain).mx || null }));
    },
  },
  'dnsadmin.setRouting': {
    role: 'admin', schema: v.obj({ domain: domainS, routing: v.oneOf(['local', 'remote', 'auto']) }), target: (a) => `${a.domain} ${a.routing}`,
    async handler({ domain, routing }, ctx) {
      if (!mail.available()) throw ctx.httpError(503, 'The mail server is not installed on this server');
      ownDomain(ctx, domain);
      const old = (ctx.store.get('SELECT routing FROM mail_domains WHERE domain = ?', domain) || { routing: 'local' }).routing;
      const set = (r) => ctx.store.run('INSERT INTO mail_domains (domain, routing) VALUES (?, ?) ON CONFLICT(domain) DO UPDATE SET routing = excluded.routing', domain, r);
      set(routing);
      try { await mail.rebuild(ctx.store); } catch (e) { set(old); throw e; }
    },
  },

  'dnsadmin.authStatus': {
    role: 'root', read: true, schema: v.obj({}),
    handler(_, { store }) {
      const rows = mail.mailDomains(store).filter((d) => d.routing !== 'remote').map((d) => { const r = emailRecords(store, d.domain); return { domain: d.domain, account: d.account, hosted: !!r.zone, dkim: !!r.zone && r.dkim.matches, spf: !!r.zone && r.spf.length === 1 }; });
      return { available: mail.available(), domains: rows };
    },
  },
  'dnsadmin.enableAuth': {
    role: 'root', schema: v.obj({}),
    async handler(_, { store, httpError }) {
      if (!mail.available()) throw httpError(503, 'The mail server is not installed on this server');
      await need(); await mail.rebuild(store); // makes any missing DKIM keys
      const log = []; let done = 0;
      for (const d of mail.mailDomains(store).filter((x) => x.routing !== 'remote')) {
        const r = emailRecords(store, d.domain);
        if (!r.zone) { log.push(`${d.domain}: skipped, its DNS is hosted elsewhere`); continue; }
        if (r.dkim.matches && r.spf.length) { log.push(`${d.domain}: already complete`); continue; }
        // An SPF record that exists was written on purpose, so only a missing one is added.
        try { await mail.publishDkim(store, d.domain, { spf: !r.spf.length }); done++; log.push(`${d.domain}: added ${[!r.dkim.matches && 'DKIM', !r.spf.length && 'SPF'].filter(Boolean).join(' and ')}`); } catch (e) { log.push(`${d.domain}: FAILED ${e.message}`); }
      }
      return { changed: done, log };
    },
  },

  'dnsadmin.nsReport': {
    role: 'root', read: true, schema: v.obj({ public: v.optional(v.bool(), false) }),
    async handler(a, { store }) {
      const mine = store.setting('nameservers', ['ns1.example.com', 'ns2.example.com']);
      const ips = new Set([store.setting('shared_ip', ''), ...(await require('../lib/netaddr').addresses()).map((x) => x.ip)]);
      const zones = store.all('SELECT zone, account FROM dns_zones ORDER BY zone').map((z) => ({ ...z, ns: store.all("SELECT value FROM dns_records WHERE zone = ? AND name = '@' AND type = 'NS' ORDER BY value", z.zone).map((r) => r.value.replace(/\.$/, '')) }));
      const names = [...new Set([...mine, ...zones.flatMap((z) => z.ns)])];
      const servers = await Promise.all(names.map(async (name) => {
        const zone = dns.zoneFor(store, name);
        const local = zone ? store.all("SELECT value FROM dns_records WHERE zone = ? AND name = ? AND type = 'A'", zone, dns.relName(zone, `${name}.`)).map((r) => r.value) : [];
        const addrs = await dig(name, 'A');
        return { name, configured: mine.includes(name), zones: zones.filter((z) => z.ns.includes(name)).length, local, public: addrs, here: [...local, ...addrs].some((ip) => ips.has(ip)) };
      }));
      if (a.public) {
        for (let i = 0; i < zones.length; i += 10) await Promise.all(zones.slice(i, i + 10).map(async (z) => { z.delegated = (await dig(z.zone, 'NS')).map((x) => x.replace(/\.$/, '')); }));
      }
      return { servers, zones };
    },
  },

  'dnsadmin.parked': {
    role: 'admin', read: true, schema: v.obj({}),
    handler(_, ctx) { return visible(ctx, "SELECT d.domain, d.account, d.created, a.domain AS main, a.owner FROM domains d JOIN accounts a ON a.username = d.account WHERE d.type = 'alias' ORDER BY d.domain").map(({ owner, ...d }) => d); },
  },
  'dnsadmin.park': {
    role: 'admin', schema: v.obj({ account: userS, domain: domainS }), target: (a) => `${a.domain} on ${a.account}`,
    handler({ account, domain }, ctx) { return asAccount(ctx, account, 'domains.create', { type: 'alias', domain }); },
  },
  'dnsadmin.unpark': {
    role: 'admin', schema: v.obj({ domain: domainS }), target: (a) => a.domain,
    handler({ domain }, ctx) {
      const d = ownDomain(ctx, domain);
      if (d.type !== 'alias') throw ctx.httpError(400, `${domain} is not a parked domain`);
      return asAccount(ctx, d.account, 'domains.delete', { domain });
    },
  },

  'dnsadmin.cleanupList': {
    role: 'root', read: true, schema: v.obj({}),
    handler(_, { store }) {
      const host = os.hostname().toLowerCase(); const ns = store.setting('nameservers', []);
      const zones = store.all('SELECT z.zone, z.account, z.created FROM dns_zones z LEFT JOIN domains d ON d.domain = z.zone WHERE d.domain IS NULL ORDER BY z.zone').map((z) => {
        // Zones that the server itself depends on are shown but not suggested.
        const keep = host === z.zone || host.endsWith(`.${z.zone}`) ? 'Holds the server\'s hostname' : ns.some((n) => n === z.zone || n.endsWith(`.${z.zone}`)) ? 'Holds a nameserver of this server' : null;
        return { ...z, keep, reason: z.account ? `Not a domain of the account ${z.account} any more` : 'No account uses it' };
      });
      const known = new Set(store.all('SELECT zone FROM dns_zones').map((z) => `${z.zone}.db`));
      let files = []; try { files = fs.readdirSync(dns.ZONES_DIR).filter((f) => !known.has(f)); } catch { /* no BIND */ }
      return { zones, files };
    },
  },
  'dnsadmin.cleanup': {
    role: 'root', schema: v.obj({ zones: v.optional(v.arr(domainS, { max: 1000 }), []), files: v.optional(v.bool(), false) }), target: (a) => `${a.zones.length} zones`,
    async handler({ zones, files }, ctx) {
      const list = ops['dnsadmin.cleanupList'].handler({}, ctx); const log = [];
      for (const z of zones) {
        const f = list.zones.find((x) => x.zone === z);
        if (!f || f.keep) { log.push(`${z}: kept${f ? ` (${f.keep})` : ', it is in use'}`); continue; }
        await dns.deleteZone(ctx.store, z); log.push(`${z}: deleted`);
      }
      if (files) for (const f of list.files) { fs.rmSync(path.join(dns.ZONES_DIR, f), { force: true }); log.push(`${f}: removed the unused file`); }
      return { log };
    },
  },

  'dnsadmin.ttls': {
    role: 'admin', read: true, schema: v.obj({}),
    handler(_, ctx) {
      return visible(ctx, 'SELECT z.zone, z.account, a.owner, MIN(r.ttl) lo, MAX(r.ttl) hi, COUNT(r.id) records FROM dns_zones z LEFT JOIN accounts a ON a.username = z.account LEFT JOIN dns_records r ON r.zone = z.zone GROUP BY z.zone ORDER BY z.zone')
        .map(({ owner, ...z }) => z);
    },
  },
  'dnsadmin.setTtl': {
    role: 'admin', schema: v.obj({ zones: v.arr(domainS, { min: 1, max: 5000 }), ttl: v.int({ min: 60, max: 604800 }), apexNs: v.optional(v.bool(), false) }), target: (a) => `${a.zones.length} zone(s) ${a.ttl}`,
    async handler({ zones, ttl, apexNs }, ctx) {
      await need();
      for (const z of zones) ownZone(ctx, z); // all of them, before anything changes
      const failed = [];
      for (const z of zones) await change(ctx.store, z, () => ctx.store.run(`UPDATE dns_records SET ttl = ? WHERE zone = ?${apexNs ? '' : " AND NOT (name = '@' AND type = 'NS')"}`, ttl, z)).catch((e) => failed.push(`${z}: ${e.message}`));
      return { changed: zones.length - failed.length, failed };
    },
  },

  'dnsadmin.forwards': {
    role: 'admin', read: true, schema: v.obj({}),
    handler(_, ctx) {
      return { redirects: visible(ctx, 'SELECT r.*, a.owner FROM redirects r JOIN accounts a ON a.username = r.account ORDER BY r.domain, r.path').map(({ owner, ...r }) => ({ ...r, wildcard: !!r.wildcard })),
        domains: visible(ctx, 'SELECT d.domain, d.account, a.owner FROM domains d JOIN accounts a ON a.username = d.account ORDER BY d.domain').map(({ owner, ...d }) => d) };
    },
  },
  'dnsadmin.addForward': {
    role: 'admin', schema: v.obj({ domain: domainS, url: v.str({ min: 8, max: 2000 }), code: v.optional(v.oneOf([301, 302]), 301), wholeDomain: v.optional(v.bool(), true) }), target: (a) => `${a.domain} → ${a.url}`,
    handler({ domain, url, code, wholeDomain }, ctx) {
      const d = ownDomain(ctx, domain);
      let u; try { u = new URL(url); } catch { throw bad('Enter a full address such as https://example.com', 'url'); }
      const host = u.hostname.replace(/^www\./, '');
      if (host === domain) throw bad('A domain cannot be forwarded to itself', 'url');
      if (ctx.store.get("SELECT 1 FROM redirects WHERE account = ? AND domain = ? AND path IN ('', '/')", d.account, domain)) throw bad(`${domain} is already forwarded. Remove the old rule first.`, 'domain', 409);
      return asAccount(ctx, d.account, 'redirects.add', { domain, path: '/', code, target: url, www: 'both', wildcard: wholeDomain });
    },
  },
  'dnsadmin.removeForward': {
    role: 'admin', schema: v.obj({ id: v.int({ min: 1 }) }), target: (a) => `#${a.id}`,
    handler({ id }, ctx) {
      const r = ctx.store.get('SELECT account FROM redirects WHERE id = ?', id);
      if (!r) throw ctx.httpError(404, 'No such redirect');
      return asAccount(ctx, r.account, 'redirects.delete', { id });
    },
  },

  'dnsadmin.sync': {
    role: 'root', schema: v.obj({ zones: v.optional(v.arr(domainS, { max: 5000 })) }),
    async handler({ zones }, { store }) {
      await need();
      const list = store.all('SELECT zone FROM dns_zones ORDER BY zone').map((z) => z.zone).filter((z) => !zones || zones.includes(z));
      const failed = []; const wrong = [];
      for (const z of list) await dns.writeZone(store, z).catch((e) => failed.push(`${z}: ${e.message}`));
      if (!zones) { await dns.writeZoneList(store); await run('rndc', ['reconfig'], { timeout: 60000 }); }
      // Ask BIND itself, so the result says what the server really answers.
      for (const z of list) { const want = store.get('SELECT serial FROM dns_zones WHERE zone = ?', z).serial; const got = (await dig(z, 'SOA', '127.0.0.1'))[0]; if (!got || Number(got.split(' ')[2]) !== want) wrong.push(z); }
      return { zones: list.length, failed, notServed: wrong };
    },
  },
};

module.exports = { ops, addHostnameRecord };
