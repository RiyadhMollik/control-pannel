'use strict';
// Hosting panel: Track DNS, Optimize Website and Apache Handlers.
const dnsp = require('dns').promises;
const net = require('net');
const v = require('../../shared/validate');
const { run } = require('../../shared/exec');
const linux = require('../lib/linux');
const { runAs } = require('../lib/runas');
const { syncAccounts } = require('../lib/websync');

const NOBODY = { uid: 65534, gid: 65534 };
const hostS = v.str({ re: v.RE.hostname, lower: true });
const busy = new Set(); // accounts with a trace running

// Addresses that are not on the public internet: tracing them would map the server's own network.
const PRIVATE = { ipv4: new net.BlockList(), ipv6: new net.BlockList() }; // two lists: one would also match IPv4 addresses against the IPv6 ranges
for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) PRIVATE.ipv4.addSubnet(a, n, 'ipv4');
for (const [a, n] of [['::', 3], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) PRIVATE.ipv6.addSubnet(a, n, 'ipv6');
const isPrivate = (ip) => { const f = net.isIPv6(ip) ? 'ipv6' : 'ipv4'; return PRIVATE[f].check(ip, f); };

function docroots(ctx) {
  const home = linux.homeOf(ctx.actor.name);
  return [...new Set(ctx.store.all("SELECT docroot FROM domains WHERE account = ? AND type != 'alias'", ctx.actor.name).map((d) => d.docroot.slice(home.length)))];
}
const setting = (ctx, key, dflt) => { const r = ctx.store.get('SELECT value FROM web_settings WHERE account = ? AND key = ?', ctx.actor.name, key); return r ? JSON.parse(r.value) : dflt; };
const save = (ctx, key, val) => ctx.store.run('INSERT INTO web_settings (account, key, value) VALUES (?,?,?) ON CONFLICT(account, key) DO UPDATE SET value = excluded.value', ctx.actor.name, key, JSON.stringify(val));

const DEFAULT_TYPES = ['text/html', 'text/plain', 'text/css', 'text/xml', 'text/javascript', 'application/javascript', 'application/json', 'application/xml', 'image/svg+xml'];
const extS = v.str({ re: /^\.?[a-z0-9]{1,15}$/, lower: true });

const ops = {
  'dnstrack.lookup': {
    role: 'account', feature: 'track_dns', read: true,
    schema: v.obj({ host: hostS }),
    async handler({ host }) {
      const types = ['A', 'AAAA', 'CNAME', 'MX', 'NS', 'TXT', 'SOA', 'CAA'];
      const out = await Promise.all(types.map(async (t) => {
        const r = await run('dig', ['+noall', '+answer', '+comments', '+time=3', '+tries=2', '-t', t, '-q', host], { ...NOBODY, timeout: 15000 });
        const status = (r.stdout.match(/status: ([A-Z]+)/) || [])[1] || 'TIMEOUT';
        return { status, records: r.stdout.split('\n').filter((l) => l && !l.startsWith(';')).map((l) => { const p = l.split(/\s+/); return { name: p[0], ttl: Number(p[1]), type: p[3], value: p.slice(4).join(' ') }; }) };
      }));
      const seen = new Set(); const records = out.flatMap((o) => o.records).filter((r) => { const k = `${r.name} ${r.type} ${r.value}`; return !seen.has(k) && seen.add(k); });
      return { host, status: out[0].status, records };
    },
  },
  'dnstrack.trace': {
    role: 'account', feature: 'track_dns', read: true,
    schema: v.obj({ host: v.str({ max: 253, lower: true }) }),
    async handler({ host }, ctx) {
      if (!net.isIP(host) && !v.RE.hostname.test(host)) throw Object.assign(ctx.httpError(400, 'Enter a domain or an IP address'), { field: 'host' });
      let ip = host;
      if (!net.isIP(host)) { try { ip = (await dnsp.lookup(host, { family: 4 })).address; } catch { throw Object.assign(ctx.httpError(400, `${host} has no address`), { field: 'host' }); } }
      if (isPrivate(ip)) throw Object.assign(ctx.httpError(400, `${ip} is a private address and cannot be traced`), { field: 'host' });
      if (busy.has(ctx.actor.name)) throw ctx.httpError(429, 'A trace is already running');
      busy.add(ctx.actor.name);
      try {
        const r = await run('traceroute', ['-m', '20', '-q', '1', '-w', '2', '-N', '10', '--', ip], { ...NOBODY, timeout: 60000 });
        if (!r.ok && !r.stdout) throw ctx.httpError(503, `The trace failed: ${r.stderr.trim()}`);
        const hops = r.stdout.split('\n').map((l) => l.match(/^\s*(\d+)\s+(?:\*|(\S+) \(([^)]+)\)\s+([\d.]+) ms)/)).filter(Boolean)
          .map((m) => (m[2] ? { hop: Number(m[1]), name: m[2], ip: isPrivate(m[3]) ? 'internal' : m[3], ms: Number(m[4]) } : { hop: Number(m[1]) }))
          .map((h) => (h.ip === 'internal' ? { ...h, name: 'internal network' } : h));
        return { host, ip, hops };
      } finally { busy.delete(ctx.actor.name); }
    },
  },

  'optimize.get': {
    role: 'account', feature: 'optimize', read: true,
    schema: v.obj({}),
    handler(_, ctx) { return { types: DEFAULT_TYPES, ...setting(ctx, 'optimize', { mode: 'default' }) }; },
  },
  'optimize.set': {
    role: 'account', feature: 'optimize',
    schema: v.obj({ mode: v.oneOf(['default', 'off', 'all', 'types']), types: v.optional(v.arr(v.str({ re: /^[a-z0-9][a-z0-9.+-]{0,60}\/[a-z0-9][a-z0-9.+-]{0,80}$/, lower: true }), { min: 1, max: 60 }), DEFAULT_TYPES) }),
    target: (a) => a.mode,
    async handler({ mode, types }, ctx) {
      const list = [...new Set(types)];
      const body = {
        default: '', off: 'SetEnv no-gzip 1',
        // Files that are compressed already only get slower.
        all: 'SetOutputFilter DEFLATE\nSetEnvIfNoCase Request_URI "\\.(?:gif|jpe?g|png|webp|avif|mp[34]|webm|ogg|woff2?|zip|gz|tgz|bz2|xz|rar|7z|pdf)$" no-gzip dont-vary',
        types: `AddOutputFilterByType DEFLATE ${list.join(' ')}`,
      }[mode];
      for (const dir of docroots(ctx)) await runAs(ctx.actor.name, 'htSet', { dir, tag: 'optimize' }, { input: body });
      save(ctx, 'optimize', { mode, types: list });
    },
  },

  // Handlers go into the site's own Apache config (lib/webconf.js), not .htaccess: PHP needs the account's pool.
  'handlers.list': {
    role: 'account', feature: 'apache_handlers', read: true,
    schema: v.obj({}),
    handler(_, ctx) { return { handlers: setting(ctx, 'handlers', []), system: [{ handler: 'php', exts: ['php', 'phtml'] }, { handler: 'static', exts: ['(everything else)'] }] }; },
  },
  'handlers.add': {
    role: 'account', feature: 'apache_handlers',
    schema: v.obj({ handler: v.oneOf(['php', 'static']), exts: v.arr(extS, { min: 1, max: 30 }) }),
    target: (a) => `${a.handler} ${a.exts.join(' ')}`,
    async handler({ handler, exts }, ctx) {
      const list = [...new Set(exts.map((e) => e.replace(/^\./, '')))];
      if (list.some((e) => ['php', 'phtml', 'htaccess', 'htpasswd', 'ini'].includes(e))) throw Object.assign(ctx.httpError(400, 'That extension has a fixed handler'), { field: 'exts' });
      const old = setting(ctx, 'handlers', []);
      if (list.some((e) => old.some((h) => h.handler !== handler && h.exts.includes(e)))) throw Object.assign(ctx.httpError(409, 'That extension already has another handler. Remove it first.'), { field: 'exts' });
      const same = old.find((h) => h.handler === handler);
      await put(ctx, [...old.filter((h) => h !== same), { handler, exts: [...new Set([...(same ? same.exts : []), ...list])] }], old);
    },
  },
  'handlers.delete': {
    role: 'account', feature: 'apache_handlers',
    schema: v.obj({ handler: v.oneOf(['php', 'static']), ext: extS }),
    target: (a) => `${a.handler} ${a.ext}`,
    async handler({ handler, ext }, ctx) {
      const old = setting(ctx, 'handlers', []);
      if (!old.some((h) => h.handler === handler && h.exts.includes(ext))) throw ctx.httpError(404, 'No such handler');
      await put(ctx, old.map((h) => (h.handler === handler ? { ...h, exts: h.exts.filter((e) => e !== ext) } : h)).filter((h) => h.exts.length), old);
    },
  },
};
async function put(ctx, list, old) {
  save(ctx, 'handlers', list);
  try { await syncAccounts(ctx.store, [ctx.actor.name]); } catch (e) { save(ctx, 'handlers', old); throw e; }
}

module.exports = { ops };
