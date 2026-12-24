'use strict';
// Restores hosting accounts from this panel's backups and from cPanel account archives (cpmove-*.tar.gz,
// backup-*_user.tar.gz). Every archive is treated as hostile: it is read by agent/lib/tar.js, only known
// files are kept, every setting goes back through the checks it had when it was first entered, and files
// are written by the account itself, never by root.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const v = require('../../shared/validate');
const tar = require('./tar');
const mysql = require('./mysql');
const linux = require('./linux');
const dns = require('./dns');
const paths = require('../paths');
const { spawnAs, runAs } = require('./runas');
const { tmpDir, importSql } = require('./acctbackup');

const { bad } = tar;
const CONTROL_MAX = 32 * 1024 * 1024;
const LAYOUT = new Set(['public_html', 'logs', 'tmp', 'etc', 'mail', '.ssh', 'ssl', '.htpasswds']);
const free = (dir) => { const s = fs.statfsSync(dir); return s.bavail * s.bsize; };
// Unpacked data may use at most the free space, keeping 1 GB for the server.
const limits = () => { const room = Math.min(free(paths.homeBase), free(paths.data)) - 1024 ** 3; if (room <= 0) throw Object.assign(new Error('Not enough free disk space to restore'), { status: 507 }); return { maxBytes: room, maxEntries: 3e6 }; };
const asBad = (e) => (e.status ? e : e.code && /^(Z_|ERR_)/.test(e.code) ? bad(`The archive is damaged (${e.message})`) : e);

// ---------------------------------------------------------------- reading an archive
class HomeWriter { // collects home directory entries into a staged tar.gz
  constructor(file) { this.gz = zlib.createGzip({ level: 1 }); this.done = pipeline(this.gz, fs.createWriteStream(file, { mode: 0o600 })); this.done.catch(() => {}); }
  async write(b) { if (!this.gz.write(b)) await Promise.race([new Promise((r) => this.gz.once('drain', r)), this.done]); }
  async add(e) { await this.write(tar.header(e)); if (e.type === 'file') { for await (const c of e.chunks()) await this.write(Buffer.from(c)); await this.write(tar.padding(e.size)); } }
  async end() { this.gz.end(tar.END); await this.done; }
}
async function toFile(e, file) { await pipeline(Readable.from(e.chunks()), fs.createWriteStream(file, { mode: 0o600 })); }

// Reads the whole archive once. With `dir`, databases and the home directory are staged there under
// names chosen here; without it, only the summary is collected.
async function read(file, dir = null) {
  const out = { format: null, top: null, meta: null, cp: new Map(), sql: new Map(), homeFile: null, homeFiles: 0, homeBytes: 0, skipped: 0 };
  let writer = null; let control = 0;
  const keep = async (name, e) => { control += e.size; if (control > CONTROL_MAX * 2) throw bad('The archive has too much configuration data'); out.cp.set(name, (await e.buffer(CONTROL_MAX)).toString('utf8')); };
  const home = async (e, name) => {
    if (!name) return;
    if (/^etc\/[^/]+\/(shadow|quota)$/.test(name) && e.type === 'file' && e.size < CONTROL_MAX) { await keep(`homedir/${name}`, e); return; }
    if (e.type === 'file') { out.homeFiles++; out.homeBytes += e.size; }
    if (!['file', 'dir', 'symlink', 'hardlink'].includes(e.type)) { out.skipped++; return; }
    if (writer) await writer.add({ ...e, name, link: e.type === 'hardlink' ? e.link.replace(/^(\.\/)?[^/]+\/homedir\//, '').replace(/^\.\//, '') : e.link });
  };
  const lim = limits();
  try {
    for await (const e of tar.entries(tar.openArchive(file), lim)) {
      const [top, ...restParts] = e.name.split('/'); const rest = restParts.join('/');
      if (!top) continue;
      if (out.top === null) {
        out.top = top;
        if (/^[a-z][a-z0-9]{0,15}$/.test(top)) out.format = 'panel';
        else if (/^(cpmove-[a-z][a-z0-9_]{0,15}|backup-[\d._-]+_[a-z][a-z0-9_]{0,15})$/.test(top)) out.format = 'cpmove';
        else throw bad('This is not an account backup (expected a full backup of this panel or a cPanel cpmove/backup archive)');
        if (dir && out.format === 'cpmove') { out.homeFile = path.join(dir, 'home.tar.gz'); writer = new HomeWriter(out.homeFile); }
      }
      if (top !== out.top) throw bad('This is not an account backup');
      const sql = rest.match(/^mysql\/([A-Za-z0-9_-]{1,64})\.sql$/);
      if (sql && e.type === 'file') {
        const f = dir ? path.join(dir, `db${out.sql.size}.sql`) : null; if (f) await toFile(e, f);
        out.sql.set(sql[1], { file: f, size: e.size });
      } else if (out.format === 'panel') {
        if (rest === 'meta.json' && e.type === 'file') { try { out.meta = JSON.parse((await e.buffer(CONTROL_MAX)).toString('utf8')); } catch (er) { throw er.status ? er : bad('The backup\'s settings file is damaged'); } }
        if (rest === 'homedir.tar.gz' && e.type === 'file') { out.homeBytes = e.size; if (dir) { out.homeFile = path.join(dir, 'home.tar.gz'); await toFile(e, out.homeFile); } }
      } else if (rest === 'homedir.tar' && e.type === 'file') {
        for await (const h of tar.entries(Readable.from(e.chunks()), lim)) await home(h, h.name.replace(/^homedir\/?/, ''));
      } else if (rest.startsWith('homedir/')) await home(e, rest.slice(8));
      else if (e.type === 'file' && e.size < CONTROL_MAX && /^(cp\/[^/]+|userdata\/[^/]+|dnszones\/[^/]+\.db|va\/[^/]+|apache_tls\/[^/]+|mysql\.sql|shadow)$/.test(rest)) await keep(rest, e);
    }
    if (writer) await writer.end();
  } catch (e) { if (writer) writer.gz.destroy(); throw asBad(e); }
  if (!out.format || (out.format === 'panel' && !out.meta)) throw bad('This is not an account backup (its settings are missing)');
  return out;
}

// ---------------------------------------------------------------- cPanel archives -> this panel's format
function yaml(text) { // the small subset used by userdata files: scalars, one level of lists and maps
  const out = {}; let key = null;
  for (const l of String(text || '').split('\n')) {
    let m;
    if ((m = l.match(/^([\w-]+):\s*(.*)$/))) { const val = m[2].replace(/^(['"])(.*)\1$/, '$2'); key = m[1]; out[key] = val === '' || val === '[]' || val === '{}' ? null : val; } else if (key && (m = l.match(/^\s*-\s+['"]?([^'"]+)['"]?\s*$/))) { if (!Array.isArray(out[key])) out[key] = []; out[key].push(m[1]); } else if (key && (m = l.match(/^\s+['"]?([^:'"]+)['"]?:\s+['"]?([^'"]+)['"]?\s*$/))) { if (!out[key] || typeof out[key] !== 'object') out[key] = Object.create(null); out[key][m[1]] = m[2]; }
  }
  return out;
}
const SERVICE_NAMES = /^(cpanel|whm|webdisk|webmail|cpcontacts|cpcalendars|autodiscover|autoconfig|_autodiscover\._tcp|_cald?a?vs?\._tcp|_carddavs?\._tcp|_cpanel-dcv-test-record|_acme-challenge)(\.|$)/;
function parseZone(text, zone, oldIp, newIp) {
  const clean = []; let depth = 0; let cur = '';
  for (const line of String(text).split('\n')) {
    let q = false; let s = '';
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '\\' && q) { s += c + (line[++i] || ''); continue; }
      if (c === '"') q = !q;
      if (!q && c === ';') break;
      if (!q && c === '(') { depth++; s += ' '; continue; }
      if (!q && c === ')') { depth--; s += ' '; continue; }
      s += c;
    }
    cur += depth > 0 && cur ? ` ${s}` : s;
    if (depth <= 0) { if (cur.trim()) clean.push(cur); cur = ''; depth = 0; }
  }
  const recs = []; let last = '@'; let ttlDefault = dns.DEFAULT_TTL;
  for (const l of clean) {
    if (l.startsWith('$')) { const t = l.match(/^\$TTL\s+(\d+)/); if (t) ttlDefault = Number(t[1]); continue; }
    const m = l.match(/^(\S*)\s+(?:(\d+)\s+)?(?:IN\s+)?(?:(\d+)\s+)?(A|AAAA|CNAME|MX|TXT|SRV|CAA)\s+(.+)$/i);
    if (m && m[1]) last = m[1]; else if (/^\S/.test(l)) last = l.split(/\s/)[0];
    if (!m) continue;
    const type = m[4].toUpperCase(); let value = m[5].trim();
    let name; try { name = dns.relName(zone, last); } catch { continue; }
    if (SERVICE_NAMES.test(name) || /^default\._domainkey(\.|$)/.test(name)) continue;
    if (type === 'TXT') value = [...value.matchAll(/"((?:\\.|[^"\\])*)"/g)].map((x) => x[1].replace(/\\(.)/g, '$1')).join('') || value;
    if (type === 'A' && value === oldIp) value = newIp;
    if (type === 'TXT' && /^v=spf1/i.test(value) && oldIp) value = value.split(oldIp).join(newIp);
    recs.push({ name, type, ttl: Math.max(60, Math.min(Number(m[2] || m[3]) || ttlDefault, 604800)), value });
  }
  return recs;
}
function fromCpmove(store, r) {
  const user = r.top.replace(/^cpmove-/, '').replace(/^backup-[\d._-]+_/, ''); const notes = [];
  if (!v.RE.username.test(user)) throw bad(`The account name ${user} cannot be used here`);
  const conf = Object.fromEntries((r.cp.get(`cp/${user}`) || '').split('\n').map((l) => l.match(/^([\w-]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2]]));
  const ud = yaml(r.cp.get('userdata/main'));
  const main = String(ud.main_domain || conf.DNS || '').toLowerCase();
  if (!v.RE.domain.test(main)) throw bad('The archive does not name a main domain');
  const newHome = linux.homeOf(user); const remap = [];
  const docOf = (d) => yaml(r.cp.get(`userdata/${d}`)).documentroot || '';
  const mainDoc = docOf(main); const oldHome = /^\/[^\0]+\/public_html$/.test(mainDoc) ? path.posix.dirname(mainDoc) : `/home/${user}`;
  const place = (d, source) => {
    const old = docOf(source); const rel = old.startsWith(`${oldHome}/`) ? path.posix.normalize(old.slice(oldHome.length + 1)) : '';
    if (rel === 'public_html' || rel.startsWith('public_html/')) return `${newHome}/${rel}`;
    const to = `public_html/${d}`;
    if (rel && !rel.startsWith('..') && !LAYOUT.has(rel.split('/')[0])) { remap.push([rel, to]); notes.push(`The files of ${d} move from ~/${rel} to ~/${to}`); }
    return `${newHome}/${to}`;
  };
  const addons = ud.addon_domains && !Array.isArray(ud.addon_domains) && typeof ud.addon_domains === 'object' ? Object.entries(ud.addon_domains) : [];
  const lists = (x) => (Array.isArray(x) ? x : []).map((d) => String(d).toLowerCase());
  const backing = new Set(addons.map(([, s]) => s));
  const domains = [{ domain: main, type: 'main', docroot: `${newHome}/public_html` },
    ...addons.map(([d, s]) => ({ domain: d.toLowerCase(), type: 'addon', docroot: place(d.toLowerCase(), s) })),
    ...lists(ud.parked_domains).map((d) => ({ domain: d, type: 'alias', docroot: null }))];
  const parents = domains.filter((d) => d.type !== 'alias').map((d) => d.domain).sort((a, b) => b.length - a.length);
  for (const d of lists(ud.sub_domains)) if (!backing.has(d)) { const parent = parents.find((p) => d.endsWith(`.${p}`)); if (parent) domains.push({ domain: d, type: 'sub', parent, docroot: place(d, d) }); }

  const newIp = store.setting('shared_ip', require('../ops/system').primaryIp()); const oldIp = conf.IP || '';
  const ns = store.setting('nameservers', ['ns1.example.com', 'ns2.example.com']);
  const dnsZones = []; const sslInstalled = [];
  const email = { accounts: [], forwarders: [], domains: [], autoresponders: [], filters: [], dkim: [] };
  for (const { domain } of domains) {
    const z = r.cp.get(`dnszones/${domain}.db`);
    if (z) dnsZones.push({ zone: domain, records: [...ns.map((n) => ({ name: '@', type: 'NS', ttl: 86400, value: n })), ...parseZone(z, domain, oldIp, newIp)] });
    const quota = Object.fromEntries((r.cp.get(`homedir/etc/${domain}/quota`) || '').split('\n').map((l) => l.split(':')).filter((x) => /^\d+$/.test(x[1] || '')));
    for (const l of (r.cp.get(`homedir/etc/${domain}/shadow`) || '').split('\n').filter(Boolean)) {
      const [local, hash] = l.split(':');
      const ok = /^\$6\$[./A-Za-z0-9$]+$/.test(hash || '');
      if (!ok) notes.push(`${local}@${domain}: its password format is not supported here; set a new password for it`);
      const bytes = Number(quota[local]) || 0;
      email.accounts.push({ address: `${local}@${domain}`, domain, local, password_hash: `{SHA512-CRYPT}${ok ? hash : `$6$${require('crypto').randomBytes(8).toString('hex')}$${'x'.repeat(86)}`}`, quota_mb: bytes ? Math.max(1, Math.round(bytes / 1048576)) : null });
    }
    for (const l of (r.cp.get(`va/${domain}`) || '').split('\n').filter((x) => x && !x.startsWith('#'))) {
      const i = l.indexOf(':'); if (i < 1) continue;
      const src = l.slice(0, i).trim().toLowerCase(); const dst = l.slice(i + 1).trim().replace(/^"|"$/g, '');
      if (src === '*') {
        const act = /^:blackhole:/.test(dst) ? 'blackhole' : v.RE.email.test(dst) ? 'forward' : 'fail';
        email.domains.push({ domain, routing: 'local', default_action: act, default_target: act === 'forward' ? dst : null }); continue;
      }
      const source = src.includes('@') ? src : `${src}@${domain}`;
      if (/^:blackhole:/.test(dst)) email.forwarders.push({ domain, source, kind: 'blackhole', dest: '' });
      else if (/^:fail:/.test(dst)) email.forwarders.push({ domain, source, kind: 'fail', dest: dst.slice(6).trim().slice(0, 200) });
      else for (const t of dst.split(',').map((x) => x.trim().toLowerCase())) {
        if (v.RE.email.test(t)) email.forwarders.push({ domain, source, kind: 'address', dest: t }); else notes.push(`${source}: a forwarder to a program or folder was not imported`);
      }
    }
    const tls = r.cp.get(`apache_tls/${domain}`);
    if (tls) {
      const pick = (re) => (tls.match(re) || []).join('\n');
      const key = pick(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----/g); const cert = pick(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
      if (key && cert) sslInstalled.push({ domain, source: 'upload', key, cert });
    }
  }
  // Databases: names must start with "<user>_" here, so other prefixes are renamed.
  const sql = new Map(); const names = {};
  const rename = (n) => { const low = n.toLowerCase().replace(/-/g, '_'); return low.startsWith(`${user}_`) ? low : `${user}_${low.includes('_') ? low.slice(low.indexOf('_') + 1) : low}`; };
  for (const [db, f] of r.sql) {
    const to = rename(db).slice(0, 64); if (sql.has(to)) { notes.push(`Database ${db} was skipped: its name clashes with another`); continue; }
    if (to !== db) notes.push(`Database ${db} is renamed to ${to}: update the site's configuration`);
    names[db] = to; sql.set(to, f);
  }
  const users = new Map(); const grants = r.cp.get('mysql.sql') || '';
  for (const l of grants.split('\n')) {
    let m = l.match(/^(?:GRANT USAGE ON \*\.\*|CREATE USER(?: IF NOT EXISTS)?) (?:TO )?['`]([^'`]+)['`]@['`]([^'`]+)['`] IDENTIFIED (?:BY PASSWORD|WITH ['`]?(mysql_native_password|caching_sha2_password)['`]? AS) (0x[0-9A-Fa-f]+|'(?:\\.|[^'\\])*')/);
    if (m) {
      if (m[1].toLowerCase() === user) continue;
      const u = rename(m[1]).slice(0, 32); const plugin = m[3] || 'mysql_native_password';
      if (u !== m[1]) notes.push(`Database user ${m[1]} is renamed to ${u}`);
      users.set(`${m[1]}@${m[2]}`, { user: u, host: m[2], create: `CREATE USER \`${u}\`@\`${m[2]}\` IDENTIFIED WITH '${plugin}' AS ${m[4]}`, grants: [] }); continue;
    }
    m = l.match(/^GRANT ([A-Z ,]+) ON [`']?([^`'.]+)[`']?\.\* TO ['`]([^'`]+)['`]@['`]([^'`]+)['`]/);
    const who = m && users.get(`${m[3]}@${m[4]}`); const db = m && m[2].replace(/\\/g, '');
    if (who && names[db]) who.grants.push(`GRANT ${m[1].trim()} ON \`${names[db]}\`.* TO \`${who.user}\`@\`${who.host}\``);
  }
  const shadow = (r.cp.get('shadow') || '').trim().split(':'); const hash = shadow.find((x) => linux.HASH.test(x)) || null;
  const meta = { account: { username: user, domain: main, email: conf.CONTACTEMAIL || conf.CONTACTEMAIL2 || '', package: conf.PLAN || '' }, systemPassword: hash, domains, dnsZones, email, sslInstalled, databases: [...sql.keys()], mysqlUsers: [...users.values()] };
  return { meta, sql, remap, oldHome, notes };
}

// ---------------------------------------------------------------- checking settings from a backup
// Returns a copy in which every value has passed the same checks as when entered in the panel; anything
// else is dropped and counted. `trusted` is only for the server's own backup folder (root-only).
function sanitize(ctx, raw, { trusted = false } = {}) {
  const op = (file, name) => require(`../ops/${file}`).ops[name].schema;
  const notes = []; let dropped = 0;
  const list = (x, max = 5000) => (Array.isArray(x) ? x.slice(0, max) : []);
  const pick = (items, fn, max) => { const out = []; for (const x of list(items, max)) { try { const y = fn(x); if (y) out.push(y); else dropped++; } catch { dropped++; } } return out; };
  const str = (x, max, re) => (typeof x === 'string' && x.length <= max && !x.includes('\0') && (!re || re.test(x)) ? x : null);
  const when = (x) => (Number.isSafeInteger(x) && x > 0 ? x : Date.now());
  const a = raw && typeof raw.account === 'object' && raw.account ? raw.account : {};
  const user = str(a.username, 16, v.RE.username); const main = str(a.domain, 253, v.RE.domain);
  if (!user || !main) throw bad('This is not a valid account backup');
  const home = linux.homeOf(user);
  let overrides = {};
  if (trusted) { try { const o = JSON.parse(a.overrides || '{}'); for (const k of ['disk_mb', 'bw_mb']) if (k in o && (o[k] === null || Number.isInteger(o[k]))) overrides[k] = o[k]; } catch { overrides = {}; } }
  const account = { username: user, domain: main, email: str(a.email, 254, v.RE.email) || '', package: str(a.package, 64, v.RE.packageName) || 'default', theme: a.theme === 'dark' ? 'dark' : 'light',
    password_hash: str(a.password_hash, 200, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/), overrides: JSON.stringify(overrides), owner: trusted ? str(a.owner, 32, v.RE.panelUser) || 'root' : 'root', created: trusted && Number.isSafeInteger(a.created) && a.created > 0 && a.created < Date.now() ? a.created : null };
  const php = new Set(require('./webconf').phpVersions());
  const owned = new Set([main]);
  const others = (d) => { const p = d.split('.'); for (let i = 1; i < p.length - 1; i++) { const o = ctx.store.get('SELECT account FROM domains WHERE domain = ?', p.slice(i).join('.')); if (o && o.account !== user) return true; } return false; };
  const domains = pick(raw.domains, (d) => {
    if (!v.RE.domain.test(d.domain) || !['main', 'addon', 'sub', 'alias'].includes(d.type) || others(d.domain)) return null;
    if (d.type === 'main') return { domain: main, type: 'main', docroot: `${home}/public_html` };
    if (d.type !== 'alias' && !(d.docroot === `${home}/public_html` || (typeof d.docroot === 'string' && d.docroot.startsWith(`${home}/public_html/`) && !/[^A-Za-z0-9._@~+/ -]/.test(d.docroot) && !d.docroot.split('/').includes('..')))) return null;
    owned.add(d.domain);
    return { domain: d.domain, type: d.type, docroot: d.type === 'alias' ? null : d.docroot, php_version: php.has(d.php_version) ? d.php_version : null, parent: str(d.parent, 253, v.RE.domain), created: when(d.created) };
  });
  const em = raw.email && typeof raw.email === 'object' ? raw.email : {};
  const mailOps = require('../ops/mail');
  const boxes = pick(em.accounts, (b) => (v.RE.email.test(b.address) && owned.has(b.domain) && require('./mail').LOCAL.test(b.local) && b.address === `${b.local}@${b.domain}` && /^\{SHA512-CRYPT\}\$6\$[./A-Za-z0-9$]{20,200}$/.test(b.password_hash)
    ? { ...b, quota_mb: Number.isInteger(b.quota_mb) && b.quota_mb > 0 ? b.quota_mb : null, created: when(b.created) } : null));
  const addr = new Set(boxes.map((b) => b.address));
  const known = { spam: (x) => op('mail', 'spam.set')(x, ''), hotlink: (x) => op('domains', 'hotlink.set')(x, ''), mime: (x) => list(x, 200).map((m) => { const c = op('domains', 'mime.add')({ type: m.type, exts: m.exts.join(' ') }, ''); return { type: c.type, exts: c.exts.trim().split(/\s+/) }; }) };
  const lib = raw.sslLibrary && typeof raw.sslLibrary === 'object' ? raw.sslLibrary : {};
  const clean = {
    account, systemPassword: str(raw.systemPassword, 300, linux.HASH), domains,
    ftp: pick(raw.ftp, (f) => (owned.has(String(f.login).split('@')[1]) && /^[a-z0-9][a-z0-9._-]{0,31}@[a-z0-9.-]{3,253}$/.test(f.login) && str(f.dir, 1024) !== null && !/[:\n]/.test(f.dir) && !f.dir.split('/').includes('..') && /^\$6\$[./A-Za-z0-9$]+$/.test(f.hash)
      ? { login: f.login, dir: path.posix.normalize(`/${f.dir}`), hash: f.hash, quota_mb: Number.isInteger(f.quota_mb) ? f.quota_mb : null, created: when(f.created) } : null)),
    calendars: pick(raw.calendars, (c) => (owned.has(String(c.address).split('@')[1]) && typeof c.folder === 'string' && c.props && Array.isArray(c.items) ? { address: c.address, folder: c.folder, props: c.props, items: c.items.filter((i) => i && typeof i.name === 'string' && typeof i.text === 'string').slice(0, 50000).map((i) => ({ name: i.name, text: i.text })) } : null)),
    // Keys only from the server's own backups: BIND reads these files.
    dnssec: !trusted ? [] : pick(raw.dnssec, (z) => (dns.ZONE.test(z.zone) && owned.has(z.zone) ? { zone: z.zone, files: pick(z.files, (f) => (typeof f.text === 'string' && f.text.length < 10000 && f.name.startsWith(`K${z.zone}.+`) && /^\d{3}\+\d{5}\.(key|private|state)$/.test(f.name.slice(z.zone.length + 3)) ? { name: f.name, text: f.text } : null)) } : null)),
    webdisk: pick(raw.webdisk, (w) => (owned.has(String(w.login).split('@')[1]) && /^[a-z0-9][a-z0-9._-]{0,31}@[a-z0-9.-]{3,253}$/.test(w.login) && str(w.dir, 1024) !== null && !/[\0-\x1f]/.test(w.dir) && !w.dir.split('/').includes('..') && /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/.test(w.hash)
      ? { login: w.login, dir: path.posix.normalize(`/${w.dir}`), readonly: !!w.readonly, enabled: !!w.enabled, hash: w.hash, created: when(w.created) } : null)),
    git: pick(raw.git, (g) => (str(g.path, 1024) && str(g.name, 200) ? { path: g.path, name: g.name, clone_url: str(g.clone_url, 1000), created: when(g.created) } : null)),
    remoteMysql: pick(raw.remoteMysql, (r) => op('databases', 'mysql.remoteAdd')({ host: r.host, comment: r.comment || '' }, '')),
    dnsZones: pick(raw.dnsZones, (z) => (dns.ZONE.test(z.zone) && owned.has(z.zone) ? { zone: z.zone, records: pick(z.records, (r) => (dns.TYPES.includes(r.type) ? { name: String(r.name), type: r.type, ttl: Math.max(60, Math.min(Number(r.ttl) || dns.DEFAULT_TTL, 604800)), value: String(r.value) } : null), 5000) } : null)),
    wildcards: pick(raw.wildcards, (w) => { const d = domains.find((k) => k.domain === w.parent && ['main', 'addon'].includes(k.type)); return d && typeof w.docroot === 'string' && w.docroot.startsWith(`${home}/public_html/`) && /^\/[A-Za-z0-9._/-]+$/.test(w.docroot) && !w.docroot.split('/').includes('..') ? { parent: d.domain, docroot: w.docroot } : null; }),
    redirects: pick(raw.redirects, (r) => { const c = op('domains', 'redirects.add')({ domain: r.domain, path: r.path, code: r.code, target: r.target, www: r.www, wildcard: !!r.wildcard }, ''); return c.domain === '*' || owned.has(c.domain) ? { ...c, path: `/${c.path.replace(/^\/+/, '')}`, wildcard: c.wildcard ? 1 : 0 } : null; }),
    webSettings: pick(raw.webSettings, (w) => {
      if (known[w.key]) return { key: w.key, value: JSON.stringify(known[w.key](JSON.parse(w.value))) };
      return trusted && str(w.key, 60) && str(w.value, 1024 * 1024) ? { key: w.key, value: w.value } : null;
    }),
    sslLibrary: {
      keys: pick(lib.keys, (k) => { const p = require('./certs').parseKey(k.pem); return { label: str(k.label, 200, /^[^\r\n]*$/) || 'Restored key', type: str(k.type, 30, /^[\w -]+$/) || 'RSA', pem: p.pem, created: when(k.created) }; }, 500),
      certs: pick(lib.certs, (c) => { const p = require('./certs').parseCert(c.pem); return { pem: str(c.pem, 65536), names: JSON.stringify(p.names), issuer: p.issuer, not_after: p.notAfter, self_signed: p.selfSigned ? 1 : 0, created: when(c.created) }; }, 500),
    },
    sslInstalled: pick(raw.sslInstalled, (s) => (owned.has(s.domain) && str(s.cert, 65536) && str(s.key, 65536) ? { domain: s.domain, cert: s.cert, key: s.key, source: str(s.source, 30, /^[a-z-]+$/) || 'upload' } : null)),
    email: {
      accounts: boxes,
      domains: pick(em.domains, (m) => (owned.has(m.domain) ? m : null)),
      forwarders: pick(em.forwarders, (f) => (owned.has(f.domain) ? { domain: f.domain, source: String(f.source), kind: f.kind, dest: String(f.dest || '').slice(0, 254), created: when(f.created) } : null)),
      autoresponders: pick(em.autoresponders, (r) => { const { created, account: _a, ...x } = r; const c = op('mail', 'auto.save')({ ...x, html: !!x.html }, ''); return addr.has(c.address) ? { ...c, created: when(created) } : null; }),
      filters: pick(em.filters, (f) => { const c = op('mail', 'filters.save')({ scope: f.scope, name: f.name, match: f.match, rules: JSON.parse(f.rules), actions: JSON.parse(f.actions), enabled: !!f.enabled }, ''); mailOps.checkFilter(ctx, c); return c.scope === '*' || addr.has(c.scope) ? { ...c, rules: JSON.stringify(c.rules), actions: JSON.stringify(c.actions), enabled: c.enabled ? 1 : 0, position: Number.isInteger(f.position) ? f.position : 0, created: when(f.created) } : null; }),
      dkim: pick(em.dkim, (k) => (owned.has(k.domain) && str(k.key, 16384) ? { domain: k.domain, key: k.key } : null)),
    },
    lists: pick(raw.lists, (l) => require('../ops/mailplus').checkList(l, owned)),
    databases: pick(raw.databases, (d) => str(d, 64, /^[a-z0-9_]+$/) && d.startsWith(`${user}_`) && d, 5000),
    mysqlUsers: pick(raw.mysqlUsers, (u) => mysqlUser(user, u)),
  };
  if (dropped) notes.push(`${dropped} setting(s) in the backup were not valid here and were left out`);
  return { meta: clean, notes };
}
// Takes a saved CREATE USER and its GRANT statements apart; statements are later built again from the
// parts, so nothing from the archive is ever run as SQL.
function mysqlUser(account, u) {
  if (!/^[a-z0-9_]{1,32}$/.test(u.user) || (u.user !== account && !u.user.startsWith(`${account}_`)) || !/^[A-Za-z0-9.%:_/-]{1,255}$/.test(u.host)) return null;
  const c = String(u.create).match(/^CREATE USER [^ ]+ IDENTIFIED WITH '?(caching_sha2_password|mysql_native_password)'? AS (0x[0-9A-Fa-f]{2,1024}|'\*[0-9A-F]{40}'|'\$A\$[\x20-\x7e]{10,200}?')(?= |$)/);
  if (!c) return null;
  const grants = [];
  for (const g of Array.isArray(u.grants) ? u.grants.slice(0, 1000) : []) {
    const m = String(g).match(/^GRANT ([A-Z ,]{2,600}) ON `([^`]+)`\.\* TO /); if (!m) continue;
    const privs = m[1].split(',').map((x) => x.trim()).filter((x) => /^(ALL PRIVILEGES|ALL|SELECT|INSERT|UPDATE|DELETE|CREATE|DROP|INDEX|ALTER|REFERENCES|EVENT|TRIGGER|EXECUTE|LOCK TABLES|CREATE TEMPORARY TABLES|CREATE VIEW|SHOW VIEW|CREATE ROUTINE|ALTER ROUTINE)$/.test(x));
    const db = m[2].replace(/\\/g, '');
    if (privs.length && (db === `${account}_%` || (/^[a-z0-9_]{1,64}$/.test(db) && db.startsWith(`${account}_`)))) grants.push({ privs, db });
  }
  return { user: u.user, host: u.host, plugin: c[1], hash: c[2].startsWith('0x') ? c[2] : mysql.lit(c[2].slice(1, -1)), grants };
}
async function applyMysqlUsers(account, users, { replace }) {
  const { grantDb } = require('../ops/databases');
  for (const u of users) {
    const who = `${mysql.lit(u.user)}@${mysql.lit(u.host)}`; const auth = `IDENTIFIED WITH ${mysql.lit(u.plugin)} AS ${u.hash}`;
    await mysql.sql(`CREATE USER IF NOT EXISTS ${who} ${auth}`, { allowFail: true });
    if (replace) await mysql.sql(`ALTER USER ${who} ${auth}`, { allowFail: true });
    for (const g of u.grants) await mysql.sql(`GRANT ${g.privs.join(', ')} ON ${g.db === `${account}_%` ? mysql.prefixPattern(account) : grantDb(g.db)}.* TO ${who}`, { allowFail: true });
  }
}

// ---------------------------------------------------------------- files, written as the account
// Rebuilds a safe tar from archive entries: ordinary permissions only, and links only when they stay
// inside the home directory. `only`: paths to restore; `remap`: [[from, to]] for moved folders.
// Apache here refuses FollowSymLinks in .htaccess (templates/apache-vhost.conf): the whole site would
// answer 500. Such lines ask for SymLinksIfOwnerMatch instead. Returns null when nothing changes.
// The other options an account may not set (CGI programs, server-side includes) are taken out.
const NOT_ALLOWED = new Set(['followsymlinks', 'all', 'execcgi', 'includes', 'includesnoexec']);
function fixHtaccess(text) {
  let changed = false;
  const out = text.replace(/^([ \t]*Options[ \t]+)([^\r\n#]*)/gim, (line, head, rest) => {
    const all = rest.trim().split(/\s+/).map((t) => ({ t, sign: /^[+-]/.test(t) ? t[0] : '', name: t.replace(/^[+-]/, '').toLowerCase() }));
    if (!all.some((o) => NOT_ALLOWED.has(o.name))) return line;
    changed = true;
    const keep = new Map(); const put = (sign, name) => { keep.delete(name.toLowerCase()); keep.set(name.toLowerCase(), `${sign}${name}`); };
    for (const { t, sign, name } of all) {
      if (!NOT_ALLOWED.has(name)) put(sign, t.slice(sign.length));
      else if (name === 'followsymlinks') { if (sign !== '-') put(sign, 'SymLinksIfOwnerMatch'); } // "-" only takes the unsafe kind away
      else if (name === 'all') { put(sign, 'Indexes'); put(sign, 'SymLinksIfOwnerMatch'); }
    }
    return keep.size ? head + [...keep.values()].join(' ') : `# ${line.trim()}`;
  });
  return changed ? out : null;
}
async function* homeTar(source, { only = null, remap = [], oldHome = null, skipEtc = false, stats }) {
  const seen = new Set();
  const inside = (link, from) => {
    let l = link; if (oldHome && l.startsWith(`${oldHome}/`)) return null; if (l.startsWith('/')) return null;
    l = path.posix.normalize(path.posix.join(path.posix.dirname(from), l)); return l === '..' || l.startsWith('../') ? null : l;
  };
  const move = (n) => { for (const [a, b] of remap) if (n === a || n.startsWith(`${a}/`)) return b + n.slice(a.length); return n; };
  for await (const e of source) {
    if (!e.name || (only && !only.some((p) => p === '' || e.name === p || e.name.startsWith(`${p}/`)))) continue;
    if (skipEtc && /^(etc|logs|tmp|access-logs|www|\.cpanel|\.cagefs|\.cl\.selector)(\/|$)/.test(e.name)) continue;
    const name = move(e.name); const base = { name, mtime: e.mtime, size: e.size };
    if (e.type === 'dir') { if (!LAYOUT.has(name)) yield tar.header({ ...base, type: 'dir', mode: e.mode | 0o700 }); continue; }
    if (e.type === 'file' && path.posix.basename(name) === '.htaccess' && e.size <= 1024 * 1024) {
      // latin1 keeps every byte of the rest of the file as it was.
      const old = await e.buffer(1024 * 1024); const text = fixHtaccess(old.toString('latin1')); const data = text === null ? old : Buffer.from(text, 'latin1');
      if (text !== null) stats.htaccess.push(name);
      yield tar.header({ ...base, size: data.length, type: 'file', mode: e.mode | 0o600 }); yield data; yield tar.padding(data.length); seen.add(name); stats.files++; stats.bytes += data.length; continue;
    }
    if (e.type === 'file') { yield tar.header({ ...base, type: 'file', mode: e.mode | 0o600 }); yield* e.chunks(); yield tar.padding(e.size); seen.add(name); stats.files++; stats.bytes += e.size; continue; }
    if (e.type === 'symlink' && inside(e.link, name) !== null) { yield tar.header({ ...base, type: 'symlink', mode: 0o777, link: e.link }); stats.files++; continue; }
    if (e.type === 'hardlink') { let t = null; try { t = move(tar.cleanName(e.link)); } catch { /* unsafe */ } if (t && seen.has(t)) { yield tar.header({ ...base, type: 'hardlink', mode: 0o644, link: t }); stats.files++; continue; } }
    stats.skipped++;
  }
  yield tar.END;
}
async function writeHome(user, source, opts = {}) {
  const stats = { files: 0, bytes: 0, skipped: 0, htaccess: [] };
  const child = spawnAs(user, 'homeRestore', { plain: true }, { timeout: 6 * 3600 * 1000 });
  child.stdout.resume();
  const done = child.done.then(() => null, (e) => e);
  let inErr = null;
  try { await pipeline(Readable.from(homeTar(source, { ...opts, stats })), child.stdin); } catch (e) { if (e.code !== 'EPIPE' && e.code !== 'ERR_STREAM_PREMATURE_CLOSE') { inErr = asBad(e); child.kill('SIGKILL'); } }
  const outErr = await done;
  if (inErr || outErr) throw inErr || outErr;
  linux.fixLayout(user);
  return stats;
}

const htaccessNote = ({ htaccess: l }, log) => { if (l.length) log(`Changed the Options lines of ${l.length} .htaccess file(s) to what this server allows (SymLinksIfOwnerMatch instead of FollowSymLinks; no CGI or server-side includes): ${l.slice(0, 20).join(', ')}${l.length > 20 ? ', …' : ''}`); };

// ---------------------------------------------------------------- whole accounts
async function inspect(ctx, file) {
  const r = await read(file); let c;
  if (r.format === 'cpmove') c = fromCpmove(ctx.store, r); else c = { meta: r.meta, notes: [], sql: r.sql };
  const s = sanitize(ctx, c.meta); const m = s.meta;
  return { format: r.format, username: m.account.username, domain: m.account.domain, email: m.account.email, package: m.account.package, created: r.meta && Number.isSafeInteger(r.meta.created) ? r.meta.created : null,
    exists: !!ctx.store.get('SELECT 1 FROM accounts WHERE username = ?', m.account.username), domainTaken: !!ctx.store.get('SELECT 1 FROM domains WHERE domain = ? AND account != ?', m.account.domain, m.account.username),
    domains: m.domains.map((d) => ({ domain: d.domain, type: d.type })), databases: [...c.sql].map(([name, x]) => ({ name, size: x.size })), mailboxes: m.email.accounts.map((b) => b.address), zones: m.dnsZones.map((z) => z.zone),
    homeBytes: r.homeBytes, homeFiles: r.homeFiles || null, notes: [...c.notes, ...s.notes] };
}
async function restoreAccount(ctx, file, { trusted = false, overwrite = false, expect = null, pkg = null, owner = null, password = null, log = () => {} } = {}) {
  const dir = tmpDir('restore'); let problems = 0;
  const fail = (l) => { problems++; log(`FAILED ${l}`); };
  try {
    log('Reading the archive');
    const r = await read(file, dir);
    const c = r.format === 'cpmove' ? fromCpmove(ctx.store, r) : { meta: r.meta, sql: r.sql, notes: [], remap: [], oldHome: null };
    const { meta, notes } = sanitize(ctx, c.meta, { trusted });
    const user = meta.account.username;
    if (r.format === 'panel' && user !== r.top) throw bad('Not a valid account backup');
    if (expect && expect !== user) throw bad(`This archive holds the account ${user}, not ${expect}`);
    const exists = !!ctx.store.get('SELECT 1 FROM accounts WHERE username = ?', user);
    if (exists && (!overwrite || r.format === 'cpmove')) throw Object.assign(new Error(`The account ${user} already exists on this server${r.format === 'cpmove' ? '. Terminate it first to import this archive' : ''}`), { status: 409 });
    for (const n of [...c.notes, ...notes]) log(n);
    if (!exists) {
      if (pkg) meta.account.package = pkg;
      if (owner) meta.account.owner = owner;
      if (password) { meta.account.password_hash = null; meta.systemPassword = null; }
      await require('../ops/backups').recreate(ctx, meta, { password });
      log(`Created the account ${user} (${meta.account.domain})`);
      if (!password && !meta.account.password_hash) log('The panel password could not be carried over: set one in Password Modification');
    }
    if (r.homeFile) {
      // The placeholder page of a new account would hide an index.php from the archive.
      if (!exists) await runAs(user, 'trash', { paths: ['/public_html/index.html'], permanent: true }).catch(() => {});
      const s = await writeHome(user, tar.entries(tar.openArchive(r.homeFile), limits()), { remap: c.remap, oldHome: c.oldHome, skipEtc: r.format === 'cpmove' });
      log(`Restored the home directory: ${s.files} file(s), ${(s.bytes / 1048576).toFixed(1)} MB${s.skipped ? `; ${s.skipped} unsafe or unsupported item(s) left out` : ''}`);
      htaccessNote(s, log);
    }
    if (await mysql.available()) {
      for (const [db, f] of c.sql) {
        if (!meta.databases.includes(db)) continue;
        try {
          await mysql.sql(`CREATE DATABASE IF NOT EXISTS ${mysql.ident(db)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
          await importSql(db, fs.createReadStream(f.file)); log(`Restored the database ${db}`);
        } catch (e) { fail(`database ${db}: ${e.message}`); }
      }
      await applyMysqlUsers(user, meta.mysqlUsers, { replace: !exists });
      if (meta.mysqlUsers.length) log(`Restored ${meta.mysqlUsers.length} MySQL user(s)`);
    }
    await require('../ops/ftp').rebuild(ctx.store).catch((e) => fail(`FTP accounts: ${e.message}`));
    if (require('./mail').available()) {
      await require('./mail').rebuild(ctx.store).catch((e) => fail(`email: ${e.message}`));
      await require('./mail').writeAllSieve(ctx.store, user).catch((e) => fail(`email filters: ${e.message}`));
      await require('../ops/calendar').importAll(ctx.store, user, meta.calendars).catch((e) => fail(`calendars: ${e.message}`));
    }
    ctx.store.run('UPDATE accounts SET disk_used = ? WHERE username = ?', await linux.diskUsage(user), user);
    return { username: user, domain: meta.account.domain, problems };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// ---------------------------------------------------------------- parts of a backup (made by this panel)
async function* homeEntries(file) {
  for await (const e of tar.entries(tar.openArchive(file))) {
    if (e.type === 'file' && /^[^/]+\/homedir\.tar\.gz$/.test(e.name)) { yield* tar.entries(tar.gunzip(Readable.from(e.chunks())), limits()); return; }
  }
  throw bad('This backup has no home directory');
}
const cache = new Map(); // file -> { key, dirs, meta, databases }
async function index(file) {
  const st = fs.statSync(file); const key = `${st.mtimeMs}:${st.size}`;
  const hit = cache.get(file); if (hit && hit.key === key) return hit;
  const dirs = new Map([['', new Map()]]); let n = 0; let meta = null; const databases = [];
  const put = (p, info) => {
    const i = p.lastIndexOf('/'); const parent = i < 0 ? '' : p.slice(0, i); const name = p.slice(i + 1);
    if (!dirs.has(parent)) { dirs.set(parent, new Map()); if (parent) put(parent, { type: 'dir', size: 0, mtime: 0 }); }
    dirs.get(parent).set(name, info);
    if (info.type === 'dir' && !dirs.has(p)) dirs.set(p, new Map());
  };
  try {
    for await (const e of tar.entries(tar.openArchive(file))) {
      if (e.type !== 'file') continue;
      const db = e.name.match(/^[^/]+\/mysql\/([a-z0-9_]{1,64})\.sql$/);
      if (db) databases.push({ name: db[1], size: e.size });
      else if (/^[^/]+\/meta\.json$/.test(e.name)) meta = JSON.parse((await e.buffer(CONTROL_MAX)).toString('utf8'));
      else if (/^[^/]+\/homedir\.tar\.gz$/.test(e.name)) {
        for await (const h of tar.entries(tar.gunzip(Readable.from(e.chunks())))) if (h.name) { if (++n > 1e6) throw bad('This backup has too many files to browse'); put(h.name, { type: h.type, size: h.size, mtime: h.mtime * 1000 }); }
      }
    }
  } catch (e) { throw asBad(e); }
  const val = { key, dirs, meta, databases };
  cache.delete(file); cache.set(file, val); while (cache.size > 3) cache.delete(cache.keys().next().value);
  return val;
}
const relPath = (p) => tar.cleanName(String(p).replace(/^\/+/, ''));
async function listDir(file, dir) {
  const ix = await index(file); const d = ix.dirs.get(relPath(dir));
  if (!d) throw Object.assign(new Error('That folder is not in the backup'), { status: 404 });
  const items = [...d].map(([name, i]) => ({ name, ...i })).sort((a, b) => (a.type === 'dir') - (b.type === 'dir') ? (a.type === 'dir' ? -1 : 1) : a.name.localeCompare(b.name));
  return { path: `/${relPath(dir)}`, items: items.slice(0, 5000), truncated: items.length > 5000 };
}
async function restorePaths(user, file, list) {
  const only = list.map(relPath);
  const stats = await writeHome(user, homeEntries(file), { only });
  if (!stats.files && !stats.skipped) { const ix = await index(file); if (!only.some((p) => ix.dirs.has(p))) throw Object.assign(new Error('Those files are not in the backup'), { status: 404 }); }
  return stats;
}
async function restoreDatabase(user, file, db) {
  if (!db.startsWith(`${user}_`)) throw Object.assign(new Error(`${db} does not belong to ${user}`), { status: 403 });
  for await (const e of tar.entries(tar.openArchive(file))) {
    if (e.type !== 'file' || e.name !== `${user}/mysql/${db}.sql`) continue;
    await mysql.sql(`CREATE DATABASE IF NOT EXISTS ${mysql.ident(db)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await importSql(db, Readable.from(e.chunks())); return { db, size: e.size };
  }
  throw Object.assign(new Error('That database is not in the backup'), { status: 404 });
}

module.exports = { fixHtaccess, htaccessNote, inspect, restoreAccount, sanitize, writeHome, index, listDir, restorePaths, restoreDatabase, limits, free };
