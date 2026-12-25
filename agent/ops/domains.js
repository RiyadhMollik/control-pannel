'use strict';
// Hosting panel Domains: Domains, Subdomains, Aliases, Redirects, Site Publisher, plus the .htaccess tools
// Hotlink Protection, Indexes, Error Pages and MIME Types. Web settings that the hosting panel keeps in .htaccess
// are written there as managed blocks, as the account, generated only from validated values.
const path = require('path');
const v = require('../../shared/validate');
const dns = require('../lib/dns');
const mailLib = require('../lib/mail');
const linux = require('../lib/linux');
const { runAs } = require('../lib/runas');

const accountsOps = () => require('./accounts');
const LABELS = /^(?=.{1,190}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const domainS = v.str({ re: v.RE.domain, lower: true });
const relDir = v.str({ min: 1, max: 1024, re: /^\/?[A-Za-z0-9._@~+ -][A-Za-z0-9._@~+/ -]*$/ });

function http(ctx, status, msg, field) { return Object.assign(ctx.httpError(status, msg), field ? { field } : {}); }
function acct(ctx) { return accountsOps().row(ctx.store, ctx.actor.name); }
function disabled(ctx) { const a = acct(ctx); return require('./packages').disabledFeatures(ctx.store, a.package); }
function needFeature(ctx, ...anyOf) { const off = disabled(ctx); if (anyOf.every((f) => off.has(f))) throw ctx.httpError(403, 'This feature is not enabled for your account'); }
const home = (user) => linux.homeOf(user);
const relOf = (user, abs) => (abs === home(user) ? '/' : abs.slice(home(user).length));
function myDomains(ctx) { return ctx.store.all('SELECT * FROM domains WHERE account = ? ORDER BY type, domain', ctx.actor.name); }
function mine(ctx, domain) {
  const d = ctx.store.get('SELECT * FROM domains WHERE domain = ? AND account = ?', domain, ctx.actor.name);
  if (!d) throw ctx.httpError(404, `${domain} is not on your account`);
  return d;
}
// Document roots stay inside public_html: it is group www-data and closed to other accounts.
function docrootOf(ctx, rel) {
  const clean = path.posix.normalize(`/${rel}`).replace(/\/+$/, '');
  if (clean !== '/public_html' && !clean.startsWith('/public_html/')) throw http(ctx, 400, 'The document root must be inside public_html', 'docroot');
  if (clean.split('/').includes('..')) throw http(ctx, 400, 'Invalid document root', 'docroot');
  return { rel: clean, abs: path.posix.join(home(ctx.actor.name), clean) };
}
// A new domain must not be (inside) anyone else's domain or DNS zone.
function assertFree(ctx, domain) {
  if (ctx.store.get('SELECT 1 FROM domains WHERE domain = ?', domain)) throw http(ctx, 409, `${domain} already exists on this server`, 'domain');
  const parts = domain.split('.');
  for (let i = 1; i < parts.length - 1; i++) {
    const up = parts.slice(i).join('.');
    const o = ctx.store.get('SELECT account FROM domains WHERE domain = ?', up) || ctx.store.get('SELECT account FROM dns_zones WHERE zone = ?', up);
    if (o && o.account !== ctx.actor.name) throw http(ctx, 409, `${domain} is part of a domain that belongs to another account`, 'domain');
  }
  const z = ctx.store.get('SELECT account FROM dns_zones WHERE zone = ?', domain);
  if (z && z.account !== ctx.actor.name) throw http(ctx, 409, `A DNS zone for ${domain} belongs to another account`, 'domain');
  if (domain === require('os').hostname()) throw http(ctx, 409, 'That is the server\'s own host name', 'domain');
}
function countLimit(ctx, type) {
  const key = { addon: 'addon_domains', sub: 'sub_domains', alias: 'alias_domains' }[type];
  const lim = accountsOps().limitsOf(ctx.store, acct(ctx))[key];
  const used = ctx.store.get('SELECT COUNT(*) n FROM domains WHERE account = ? AND type = ?', ctx.actor.name, type).n;
  if (lim !== null && used >= lim) throw ctx.httpError(403, `Your package allows ${lim} ${{ addon: 'addon domain', sub: 'subdomain', alias: 'alias' }[type]}(s)`);
}
const sync = (ctx, gone) => accountsOps().syncWeb(ctx.store, ctx.actor.name, gone);
const ipOf = (ctx) => acct(ctx).ip || ctx.store.setting('shared_ip', require('./system').primaryIp());

function view(ctx, d) {
  const cert = ctx.store.get('SELECT source, issuer, not_after, names FROM ssl_installed WHERE domain = ?', d.domain);
  const wild = ctx.store.get('SELECT docroot FROM wildcards WHERE parent = ?', d.domain);
  return { domain: d.domain, type: d.type, parent: d.parent, docroot: d.docroot ? relOf(ctx.actor.name, d.docroot) : null,
    wildcard: wild ? { docroot: relOf(ctx.actor.name, wild.docroot), https: !!d.ssl && !!cert && JSON.parse(cert.names).includes(`*.${d.domain}`) } : null,
    ssl: !!d.ssl, forceHttps: !!d.force_https, cert: cert ? { source: cert.source, issuer: cert.issuer, not_after: cert.not_after } : null, created: d.created };
}

// ---------- .htaccess block writers ----------
const webDocroots = (ctx) => [...new Set(myDomains(ctx).filter((d) => d.type !== 'alias' && d.docroot).map((d) => relOf(ctx.actor.name, d.docroot)))];
const setBlock = (ctx, dir, tag, body) => runAs(ctx.actor.name, 'htSet', { dir, tag }, { input: body || '' });
const getBlock = async (ctx, dir, tag) => (await runAs(ctx.actor.name, 'htGet', { dir, tag })).body;
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\/ ]/g, '\\$&');
const hostCond = (domain, www) => (www === 'only' ? `^www\\.${reEsc(domain)}$` : www === 'no' ? `^${reEsc(domain)}$` : `^(www\\.)?${reEsc(domain)}$`);

function setting(ctx, key, dflt) { const r = ctx.store.get('SELECT value FROM web_settings WHERE account = ? AND key = ?', ctx.actor.name, key); return r ? JSON.parse(r.value) : dflt; }
function saveSetting(ctx, key, val) { ctx.store.run('INSERT INTO web_settings (account, key, value) VALUES (?,?,?) ON CONFLICT(account, key) DO UPDATE SET value = excluded.value', ctx.actor.name, key, JSON.stringify(val)); }

// Redirects: one block per document root, rules for the domains served from it ("*" = all).
async function writeRedirects(ctx) {
  const doms = myDomains(ctx);
  const rules = ctx.store.all('SELECT * FROM redirects WHERE account = ? ORDER BY id', ctx.actor.name);
  for (const dir of webDocroots(ctx)) {
    const served = doms.filter((d) => (d.docroot && relOf(ctx.actor.name, d.docroot) === dir) || (d.type === 'alias' && doms.some((m) => m.type === 'main' && relOf(ctx.actor.name, m.docroot) === dir))).map((d) => d.domain);
    const lines = [];
    for (const r of rules.filter((x) => x.domain === '*' || served.includes(x.domain))) {
      if (r.domain !== '*') lines.push(`RewriteCond %{HTTP_HOST} ${hostCond(r.domain, r.www)} [NC]`);
      const p = reEsc(r.path.replace(/^\/+|\/+$/g, ''));
      const target = r.target.replace(/[$%\\]/g, '\\$&');
      lines.push(r.wildcard ? `RewriteRule ^${p}${p ? '/?' : ''}(.*)$ "${target}${target.endsWith('/') ? '' : '/'}$1" [R=${r.code},L]`
        : `RewriteRule ^${p}/?$ "${target}" [R=${r.code},L]`);
    }
    await setBlock(ctx, dir, 'redirects', lines.length ? `RewriteEngine On\n${lines.join('\n')}` : '');
  }
}
async function writeHotlink(ctx) {
  const h = setting(ctx, 'hotlink', null);
  let body = '';
  if (h && h.enabled) {
    const lines = ['RewriteEngine On'];
    if (h.allowDirect) lines.push('RewriteCond %{HTTP_REFERER} !^$');
    for (const u of h.urls) lines.push(`RewriteCond %{HTTP_REFERER} !^https?://${reEsc(u)}(:\\d+)?(/.*)?$ [NC]`);
    lines.push(`RewriteRule \\.(${h.exts.map(reEsc).join('|')})$ ${h.redirect ? `"${h.redirect.replace(/[$%\\]/g, '\\$&')}" [R,NC,L]` : '- [F,NC]'}`);
    body = lines.join('\n');
  }
  for (const dir of webDocroots(ctx)) await setBlock(ctx, dir, 'hotlink', body);
}
async function writeMime(ctx) {
  const list = setting(ctx, 'mime', []);
  const body = list.map((m) => `AddType ${m.type} ${m.exts.map((e) => `.${e}`).join(' ')}`).join('\n');
  for (const dir of webDocroots(ctx)) await setBlock(ctx, dir, 'mime', body);
}
const ERROR_CODES = { 400: 'Bad Request', 401: 'Authorization Required', 403: 'Forbidden', 404: 'Not Found', 500: 'Internal Server Error', 502: 'Bad Gateway', 503: 'Service Unavailable', 410: 'Gone' };
async function writeErrorDocs(ctx, dir) {
  const files = (await runAs(ctx.actor.name, 'list', { path: dir, hidden: false })).items.map((i) => i.name);
  const codes = Object.keys(ERROR_CODES).filter((c) => files.includes(`${c}.shtml`));
  await setBlock(ctx, dir, 'errorpages', codes.map((c) => `ErrorDocument ${c} /${c}.shtml`).join('\n'));
}
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const schema = `CREATE TABLE IF NOT EXISTS wildcards (parent TEXT PRIMARY KEY REFERENCES domains(domain) ON DELETE CASCADE ON UPDATE CASCADE,
  account TEXT NOT NULL REFERENCES accounts(username) ON DELETE CASCADE ON UPDATE CASCADE, docroot TEXT NOT NULL, created INTEGER NOT NULL);`;

const ops = {
  // Wildcard subdomain: one website for every name under a domain that has no site of its own.
  'domains.wildcard': {
    role: 'account',
    schema: v.obj({ domain: domainS, enabled: v.bool(), docroot: v.optional(relDir) }),
    target: (a) => `*.${a.domain}`,
    async handler({ domain, enabled, docroot }, ctx) {
      needFeature(ctx, 'domains', 'subdomains');
      const d = mine(ctx, domain); if (d.type !== 'main' && d.type !== 'addon') throw http(ctx, 400, 'Wildcards can only be added to your main or addon domains', 'domain');
      const old = ctx.store.get('SELECT * FROM wildcards WHERE parent = ?', domain); const notes = [];
      const put = (w) => { ctx.store.run('DELETE FROM wildcards WHERE parent = ?', domain); if (w) ctx.store.run('INSERT INTO wildcards (parent, account, docroot, created) VALUES (?,?,?,?)', w.parent, w.account, w.docroot, w.created); };
      if (enabled) {
        const dr = docrootOf(ctx, docroot || `/public_html/_wildcard.${domain}`);
        await runAs(ctx.actor.name, 'mkdirp', { path: dr.rel });
        put({ parent: domain, account: ctx.actor.name, docroot: dr.abs, created: old ? old.created : Date.now() });
      } else put(null);
      try { await sync(ctx); } catch (e) { put(old); await sync(ctx).catch(() => {}); throw e; }
      if (await dns.available() && !!old !== enabled) {
        const zone = dns.zoneFor(ctx.store, domain);
        if (zone && ctx.store.get('SELECT account FROM dns_zones WHERE zone = ?', zone).account === ctx.actor.name) {
          const name = dns.relName(zone, `*.${domain}.`);
          if (!enabled) ctx.store.run("DELETE FROM dns_records WHERE zone = ? AND name = ? AND type = 'A' AND value = ?", zone, name, ipOf(ctx));
          else if (!ctx.store.get('SELECT 1 FROM dns_records WHERE zone = ? AND name = ?', zone, name)) ctx.store.run('INSERT INTO dns_records (zone, name, ttl, type, value) VALUES (?,?,?,?,?)', zone, name, dns.ttlFor(ctx.store), 'A', ipOf(ctx));
          else notes.push(`DNS already has a record for *.${domain}, so it was not changed.`);
          await dns.writeZone(ctx.store, zone).catch((e) => notes.push(`DNS was not updated: ${e.message}`));
        } else notes.push(`Add a DNS record for *.${domain} where the domain's DNS is hosted.`);
      }
      return { ...view(ctx, mine(ctx, domain)), notes };
    },
  },
  // ---------------------------------------------------------------- Domains
  'domains.list': {
    role: 'account', read: true,
    schema: v.obj({}),
    handler(_, ctx) {
      const a = acct(ctx); const limits = accountsOps().limitsOf(ctx.store, a);
      const doms = myDomains(ctx).map((d) => view(ctx, d));
      const count = (t) => doms.filter((d) => d.type === t).length;
      return { main: a.domain, domains: doms, home: home(ctx.actor.name),
        usage: { addon: [count('addon'), limits.addon_domains], sub: [count('sub'), limits.sub_domains], alias: [count('alias'), limits.alias_domains] } };
    },
  },
  'domains.create': {
    role: 'account',
    schema: v.obj({
      type: v.oneOf(['addon', 'sub', 'alias']),
      domain: v.optional(domainS), sub: v.optional(v.str({ re: LABELS, lower: true })), parent: v.optional(domainS),
      docroot: v.optional(relDir),
    }),
    target: (a) => a.domain || `${a.sub}.${a.parent}`,
    async handler(args, ctx) {
      needFeature(ctx, 'domains', { addon: 'domains', sub: 'subdomains', alias: 'aliases' }[args.type]);
      const user = ctx.actor.name; let domain; let parent = null;
      if (args.type === 'sub') {
        if (!args.sub || !args.parent) throw http(ctx, 400, 'Enter the subdomain and choose its domain', 'sub');
        const p = mine(ctx, args.parent);
        if (p.type !== 'main' && p.type !== 'addon') throw http(ctx, 400, 'Subdomains can only be added to your main or addon domains', 'parent');
        domain = `${args.sub}.${p.domain}`; parent = p.domain;
        if (!v.RE.domain.test(domain)) throw http(ctx, 400, 'That subdomain is too long or invalid', 'sub');
      } else {
        if (!args.domain) throw http(ctx, 400, 'Enter a domain', 'domain');
        domain = args.domain;
        const own = myDomains(ctx).find((d) => domain.endsWith(`.${d.domain}`));
        if (own) throw http(ctx, 400, `${domain} is inside ${own.domain}: add it as a subdomain instead`, 'domain');
      }
      assertFree(ctx, domain);
      const docroot = args.type === 'alias' ? null : docrootOf(ctx, args.docroot || `/public_html/${domain}`);
      countLimit(ctx, args.type);
      if (docroot) await runAs(user, 'mkdirp', { path: docroot.rel });
      const main = ctx.store.get("SELECT php_version FROM domains WHERE account = ? AND type = 'main'", user);
      ctx.store.run('INSERT INTO domains (domain, account, type, docroot, php_version, parent, created) VALUES (?,?,?,?,?,?,?)',
        domain, user, args.type, docroot ? docroot.abs : null, main ? main.php_version : null, parent, Date.now());
      try { await sync(ctx); } catch (e) { ctx.store.run('DELETE FROM domains WHERE domain = ?', domain); await sync(ctx, [domain]).catch(() => {}); throw e; }
      // DNS: a new zone for addon domains and aliases, a record in the parent zone for subdomains.
      const notes = [];
      if (await dns.available()) {
        try {
          if (args.type === 'sub') {
            const zone = dns.zoneFor(ctx.store, domain);
            if (zone) {
              const name = dns.relName(zone, `${domain}.`);
              const others = ctx.store.all('SELECT * FROM dns_records WHERE zone = ?', zone);
              if (!others.some((r) => r.name === name)) {
                ctx.store.run('INSERT INTO dns_records (zone, name, ttl, type, value) VALUES (?,?,?,?,?)', zone, name, dns.ttlFor(ctx.store), 'A', ipOf(ctx));
                await dns.writeZone(ctx.store, zone);
              }
            }
          } else if (!ctx.store.get('SELECT 1 FROM dns_zones WHERE zone = ?', domain)) { await dns.createZone(ctx.store, domain, user, ipOf(ctx)); await require('./resellers').applyNameservers(ctx.store, domain, acct(ctx).owner); }
        } catch (e) { notes.push(`DNS was not updated: ${e.message}`); }
      }
      await writeRedirects(ctx).catch(() => {});
      await require('./security').afterDomainChange(ctx).catch(() => {});
      if (mailLib.available()) await mailLib.rebuild(ctx.store).catch((e) => notes.push(`Email was not set up: ${e.message}`));
      return { ...view(ctx, mine(ctx, domain)), notes };
    },
  },
  'domains.update': {
    role: 'account',
    schema: v.obj({ domain: domainS, docroot: v.optional(relDir), forceHttps: v.optional(v.bool()) }),
    target: (a) => a.domain,
    async handler({ domain, docroot, forceHttps }, ctx) {
      needFeature(ctx, 'domains', 'subdomains');
      const d = mine(ctx, domain);
      const before = { docroot: d.docroot, force: d.force_https };
      if (docroot !== undefined) {
        if (d.type === 'main' || d.type === 'alias') throw http(ctx, 400, 'The document root of the main domain and of aliases cannot be changed', 'docroot');
        const dr = docrootOf(ctx, docroot);
        await runAs(ctx.actor.name, 'mkdirp', { path: dr.rel });
        ctx.store.run('UPDATE domains SET docroot = ? WHERE domain = ?', dr.abs, domain);
      }
      if (forceHttps !== undefined) {
        if (forceHttps && !d.ssl) throw http(ctx, 400, `${domain} has no SSL certificate yet, so visitors cannot be sent to HTTPS`, 'forceHttps');
        ctx.store.run('UPDATE domains SET force_https = ? WHERE domain = ?', forceHttps ? 1 : 0, domain);
      }
      try { await sync(ctx); } catch (e) {
        ctx.store.run('UPDATE domains SET docroot = ?, force_https = ? WHERE domain = ?', before.docroot, before.force, domain); await sync(ctx).catch(() => {}); throw e;
      }
      await writeRedirects(ctx).catch(() => {});
      await require('./security').afterDomainChange(ctx).catch(() => {});
      return view(ctx, mine(ctx, domain));
    },
  },
  'domains.delete': {
    role: 'account',
    schema: v.obj({ domain: domainS }),
    target: (a) => a.domain,
    async handler({ domain }, ctx) {
      const d = mine(ctx, domain);
      needFeature(ctx, 'domains', { addon: 'domains', sub: 'subdomains', alias: 'aliases' }[d.type] || 'domains');
      if (d.type === 'main') throw ctx.httpError(400, 'The main domain cannot be removed. Ask your host to change it.');
      const subs = ctx.store.all('SELECT domain FROM domains WHERE parent = ? AND account = ?', domain, ctx.actor.name);
      if (subs.length) throw ctx.httpError(409, `Remove its subdomains first: ${subs.map((s) => s.domain).join(', ')}`);
      const boxes = ctx.store.get('SELECT COUNT(*) n FROM email_accounts WHERE domain = ?', domain).n;
      if (boxes) throw ctx.httpError(409, `${domain} has ${boxes} email account(s). Delete them first (Email Accounts).`);
      if (ctx.store.get('SELECT 1 FROM mail_lists WHERE domain = ?', domain)) throw ctx.httpError(409, `${domain} has mailing lists. Delete them first (Mailing Lists).`);
      ctx.store.run('DELETE FROM email_forwarders WHERE domain = ?', domain);
      ctx.store.run('DELETE FROM redirects WHERE account = ? AND domain = ?', ctx.actor.name, domain);
      const wild = ctx.store.get('SELECT * FROM wildcards WHERE parent = ?', domain);
      ctx.store.run('DELETE FROM domains WHERE domain = ?', domain);
      try { await sync(ctx, [domain]); } catch (e) {
        const cols = Object.keys(d);
        ctx.store.run(`INSERT INTO domains (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, ...cols.map((k) => d[k]));
        if (wild) ctx.store.run('INSERT INTO wildcards (parent, account, docroot, created) VALUES (?,?,?,?)', wild.parent, wild.account, wild.docroot, wild.created);
        await sync(ctx).catch(() => {}); throw e;
      }
      await require('./ssl').removeFiles(domain).catch(() => {});
      if (await dns.available()) {
        if (d.type === 'sub') {
          const zone = dns.zoneFor(ctx.store, domain);
          if (zone && ctx.store.get('SELECT account FROM dns_zones WHERE zone = ?', zone).account === ctx.actor.name) {
            const name = dns.relName(zone, `${domain}.`);
            ctx.store.run("DELETE FROM dns_records WHERE zone = ? AND (name = ? OR name LIKE ?) AND type IN ('A','AAAA','CNAME')", zone, name, `%.${name}`);
            await dns.writeZone(ctx.store, zone).catch(() => {});
          }
        } else if (ctx.store.get('SELECT 1 FROM dns_zones WHERE zone = ? AND account = ?', domain, ctx.actor.name)) await dns.deleteZone(ctx.store, domain).catch(() => {});
      }
      await writeRedirects(ctx).catch(() => {});
      await require('./security').afterDomainChange(ctx).catch(() => {});
      if (mailLib.available()) { await mailLib.rebuild(ctx.store).catch(() => {}); mailLib.removeDomain(domain); }
    },
  },

  // ---------------------------------------------------------------- Redirects
  'redirects.list': {
    role: 'account', feature: 'redirects', read: true,
    schema: v.obj({}),
    handler(_, ctx) { return ctx.store.all('SELECT id, domain, path, code, target, www, wildcard FROM redirects WHERE account = ? ORDER BY id', ctx.actor.name).map((r) => ({ ...r, wildcard: !!r.wildcard })); },
  },
  'redirects.add': {
    role: 'account', feature: 'redirects',
    schema: v.obj({
      domain: v.str({ re: /^(\*|[a-z0-9.-]{3,253})$/, lower: true }),
      path: v.str({ re: /^\/?[A-Za-z0-9._~!*'()@,;:+=/-]{0,500}$/ }),
      code: v.oneOf([301, 302]),
      target: v.str({ max: 2000, re: /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[^\s"'<>\\`]*)?$/ }),
      www: v.optional(v.oneOf(['both', 'only', 'no']), 'both'),
      wildcard: v.optional(v.bool(), false),
    }),
    target: (a) => `${a.domain}${a.path}`,
    async handler(a, ctx) {
      if (a.domain !== '*') mine(ctx, a.domain);
      const p = `/${a.path.replace(/^\/+/, '')}`;
      if (ctx.store.get('SELECT 1 FROM redirects WHERE account = ? AND domain = ? AND path = ?', ctx.actor.name, a.domain, p)) throw http(ctx, 409, 'A redirect for that address already exists', 'path');
      const id = ctx.store.run('INSERT INTO redirects (account, domain, path, code, target, www, wildcard) VALUES (?,?,?,?,?,?,?)',
        ctx.actor.name, a.domain, p, a.code, a.target, a.www, a.wildcard ? 1 : 0).lastInsertRowid;
      try { await writeRedirects(ctx); } catch (e) { ctx.store.run('DELETE FROM redirects WHERE id = ?', id); throw e; }
      return { id: Number(id) };
    },
  },
  'redirects.delete': {
    role: 'account', feature: 'redirects',
    schema: v.obj({ id: v.int({ min: 1 }) }),
    target: (a) => String(a.id),
    async handler({ id }, ctx) {
      if (!ctx.store.run('DELETE FROM redirects WHERE id = ? AND account = ?', id, ctx.actor.name).changes) throw ctx.httpError(404, 'No such redirect');
      await writeRedirects(ctx);
    },
  },

  // ---------------------------------------------------------------- Hotlink Protection
  'hotlink.get': {
    role: 'account', feature: 'hotlink', read: true,
    schema: v.obj({}),
    handler(_, ctx) {
      const d = myDomains(ctx).map((x) => x.domain);
      return setting(ctx, 'hotlink', { enabled: false, urls: d.flatMap((x) => [x, `www.${x}`]), exts: ['jpg', 'jpeg', 'gif', 'png', 'bmp', 'webp'], allowDirect: true, redirect: '' });
    },
  },
  'hotlink.set': {
    role: 'account', feature: 'hotlink',
    schema: v.obj({
      enabled: v.bool(),
      urls: v.arr(v.str({ re: /^(https?:\/\/)?[a-z0-9.-]{1,253}(:\d{1,5})?\/?$/, lower: true }), { max: 200 }),
      exts: v.arr(v.str({ re: /^\.?[a-z0-9]{1,10}$/, lower: true }), { min: 1, max: 50 }),
      allowDirect: v.bool(),
      redirect: v.optional(v.str({ max: 2000, re: /^(|https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[^\s"'<>\\`]*)?)$/ }), ''),
    }),
    async handler(a, ctx) {
      const val = { ...a, urls: [...new Set(a.urls.map((u) => u.replace(/^https?:\/\//, '').replace(/[:/].*$/, '')))], exts: [...new Set(a.exts.map((e) => e.replace(/^\./, '')))] };
      if (val.enabled && !val.urls.length) throw http(ctx, 400, 'List at least one site that may link to your files', 'urls');
      saveSetting(ctx, 'hotlink', val);
      await writeHotlink(ctx);
      return val;
    },
  },

  // ---------------------------------------------------------------- Indexes
  'indexes.get': {
    role: 'account', feature: 'indexes', read: true,
    schema: v.obj({ dir: relDir }),
    async handler({ dir }, ctx) {
      const body = await getBlock(ctx, dir, 'indexes');
      const mode = !body ? 'default' : /-Indexes/.test(body) ? 'none' : /\+FancyIndexing/.test(body) ? 'fancy' : 'standard';
      return { dir, mode };
    },
  },
  'indexes.set': {
    role: 'account', feature: 'indexes',
    schema: v.obj({ dir: relDir, mode: v.oneOf(['default', 'none', 'standard', 'fancy']) }),
    target: (a) => `${a.dir} ${a.mode}`,
    async handler({ dir, mode }, ctx) {
      await runAs(ctx.actor.name, 'stat', { path: dir }); // the folder must exist
      const body = { default: '', none: 'Options -Indexes', standard: 'Options +Indexes\nIndexOptions -FancyIndexing', fancy: 'Options +Indexes\nIndexOptions +FancyIndexing +HTMLTable' }[mode];
      await setBlock(ctx, dir, 'indexes', body);
      return { dir, mode };
    },
  },

  // ---------------------------------------------------------------- Error Pages
  'errorpages.get': {
    role: 'account', feature: 'error_pages', read: true,
    schema: v.obj({ domain: domainS }),
    async handler({ domain }, ctx) {
      const d = mine(ctx, domain);
      if (!d.docroot) throw ctx.httpError(400, 'Aliases use the main domain\'s error pages');
      const dir = relOf(ctx.actor.name, d.docroot);
      const files = (await runAs(ctx.actor.name, 'list', { path: dir, hidden: false })).items.map((i) => i.name);
      return { domain, codes: Object.entries(ERROR_CODES).map(([code, name]) => ({ code: Number(code), name, exists: files.includes(`${code}.shtml`) })) };
    },
  },
  'errorpages.read': {
    role: 'account', feature: 'error_pages', read: true,
    schema: v.obj({ domain: domainS, code: v.int({ min: 400, max: 599 }) }),
    async handler({ domain, code }, ctx) {
      const d = mine(ctx, domain);
      try { return { content: (await runAs(ctx.actor.name, 'read', { path: `${relOf(ctx.actor.name, d.docroot)}/${code}.shtml` })).content }; } catch { return { content: '' }; }
    },
  },
  'errorpages.save': {
    role: 'account', feature: 'error_pages',
    schema: v.obj({ domain: domainS, code: v.oneOf(Object.keys(ERROR_CODES).map(Number)), content: v.str({ max: 512 * 1024, trim: false, oneLine: false }) }),
    target: (a) => `${a.domain} ${a.code}`,
    async handler({ domain, code, content }, ctx) {
      const d = mine(ctx, domain);
      if (!d.docroot) throw ctx.httpError(400, 'Aliases use the main domain\'s error pages');
      const dir = relOf(ctx.actor.name, d.docroot);
      if (content.trim()) await runAs(ctx.actor.name, 'write', { path: `${dir}/${code}.shtml` }, { input: content });
      else await runAs(ctx.actor.name, 'trash', { paths: [`${dir}/${code}.shtml`], permanent: true }).catch(() => {});
      await writeErrorDocs(ctx, dir);
    },
  },

  // ---------------------------------------------------------------- MIME Types
  'mime.list': {
    role: 'account', feature: 'mime_types', read: true,
    schema: v.obj({}),
    handler(_, ctx) { return setting(ctx, 'mime', []); },
  },
  'mime.add': {
    role: 'account', feature: 'mime_types',
    schema: v.obj({ type: v.str({ re: /^[a-z0-9][a-z0-9.+-]{0,60}\/[a-z0-9][a-z0-9.+-]{0,120}$/, lower: true }), exts: v.str({ re: /^\s*\.?[a-z0-9]{1,15}(\s+\.?[a-z0-9]{1,15}){0,30}\s*$/, lower: true }) }),
    target: (a) => a.type,
    async handler({ type, exts }, ctx) {
      const list = setting(ctx, 'mime', []).filter((m) => m.type !== type);
      list.push({ type, exts: [...new Set(exts.trim().split(/\s+/).map((e) => e.replace(/^\./, '')))] });
      saveSetting(ctx, 'mime', list);
      await writeMime(ctx);
      return list;
    },
  },
  'mime.delete': {
    role: 'account', feature: 'mime_types',
    schema: v.obj({ type: v.str({ max: 200 }) }),
    target: (a) => a.type,
    async handler({ type }, ctx) {
      saveSetting(ctx, 'mime', setting(ctx, 'mime', []).filter((m) => m.type !== type));
      await writeMime(ctx);
    },
  },

  // ---------------------------------------------------------------- Site Publisher
  'publisher.publish': {
    role: 'account', feature: 'site_publisher',
    schema: v.obj({
      domain: domainS, template: v.oneOf(['coming-soon', 'personal', 'business']),
      title: v.str({ min: 1, max: 120 }), tagline: v.optional(v.str({ max: 200 }), ''), about: v.optional(v.str({ max: 4000, oneLine: false }), ''),
      email: v.optional(v.str({ re: v.RE.email }), ''), phone: v.optional(v.str({ re: /^[0-9+() .-]{0,30}$/ }), ''),
      overwrite: v.optional(v.bool(), false),
    }),
    target: (a) => a.domain,
    async handler(a, ctx) {
      const d = mine(ctx, a.domain);
      if (!d.docroot) throw ctx.httpError(400, 'Publish to the main domain instead of an alias');
      const dir = relOf(ctx.actor.name, d.docroot);
      const files = (await runAs(ctx.actor.name, 'list', { path: dir, hidden: false })).items.map((i) => i.name);
      if (files.includes('index.html') && !a.overwrite) {
        const cur = await runAs(ctx.actor.name, 'read', { path: `${dir}/index.html` });
        if (!/This site is ready|data-cp-publisher/.test(cur.content || '')) throw ctx.httpError(409, 'index.html already exists. Choose to overwrite it to publish.');
      }
      const html = publisherPage(a);
      await runAs(ctx.actor.name, 'write', { path: `${dir}/index.html` }, { input: html });
      return { url: `http://${a.domain}/` };
    },
  },
};

function publisherPage(a) {
  const e = escHtml; const theme = { 'coming-soon': ['#1b2a3a', '#ff6c2c'], personal: ['#24324a', '#3fa7d6'], business: ['#14342b', '#2e9d58'] }[a.template];
  const contact = [a.email && `<a href="mailto:${e(a.email)}">${e(a.email)}</a>`, a.phone && e(a.phone)].filter(Boolean).join(' · ');
  const about = a.about ? a.about.split(/\n{2,}/).map((p) => `<p>${e(p).replace(/\n/g, '<br>')}</p>`).join('') : '';
  return `<!DOCTYPE html>
<html lang="en" data-cp-publisher="${a.template}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(a.title)}</title>
<style>body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#2b3a49;background:#f4f6f9}
header{background:${theme[0]};color:#fff;padding:${a.template === 'coming-soon' ? '28vh' : '80px'} 20px 70px;text-align:center}
header h1{margin:0 0 10px;font-size:clamp(28px,5vw,48px);font-weight:600}header p{margin:0;opacity:.85;font-size:19px}
main{max-width:760px;margin:0 auto;padding:40px 20px;line-height:1.65}footer{text-align:center;padding:30px;color:#6b7c8d;font-size:14px}
a{color:${theme[1]}}.bar{height:4px;background:${theme[1]};width:80px;margin:22px auto 0}</style></head>
<body><header><h1>${e(a.title)}</h1>${a.tagline ? `<p>${e(a.tagline)}</p>` : ''}<div class="bar"></div></header>
${about || contact ? `<main>${about}${contact ? `<h2>Contact</h2><p>${contact}</p>` : ''}</main>` : ''}
<footer>&copy; ${new Date().getFullYear()} ${e(a.title)}</footer></body></html>
`;
}

module.exports = { ops, schema, writeRedirects, writeHotlink, writeMime, myDomains };
