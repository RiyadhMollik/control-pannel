'use strict';
// Reading of the per-domain web logs in /var/log/cp/domlogs: which files belong to a domain, safe opening,
// line readers (plain and gzip) and parsers for the nginx access, nginx error and Apache error formats.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { DOMLOGS } = require('./webconf');

const CHUNK = 1024 * 1024;
const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
const KINDS = { access: '.log', ssl: '-ssl.log', error: '.error.log', apache: '.apache-error.log' };
const FILE_RE = /^([a-z0-9.-]+?)(\.apache-error|\.error|-ssl)?\.log(?:\.(\d{1,4})(\.gz)?)?$/;

// "example.com.error" would log to the file that already holds the errors of example.com, so a name like
// that has no readable logs at all.
const usable = (domain) => !/\.(error|apache-error)$/.test(domain);

// Splits a log file name into { base, kind, n, gz }, or null for any other file.
function parseName(name) {
  const m = name.match(FILE_RE);
  if (!m) return null;
  const kind = { '.apache-error': 'apache', '.error': 'error', '-ssl': 'ssl' }[m[2]] || 'access';
  return { domain: m[1], kind, n: m[3] === undefined ? 0 : Number(m[3]), gz: !!m[4] };
}

// Log files of one domain, newest first: [{ name, kind, n, gz, size, mtime, ino }]
function filesOf(domain, kinds = ['access', 'ssl'], names = null) {
  if (!usable(domain)) return [];
  let list = names;
  if (!list) { try { list = fs.readdirSync(DOMLOGS); } catch { return []; } }
  const out = [];
  for (const name of list) {
    if (!name.startsWith(domain)) continue;
    const kind = kinds.find((k) => name.startsWith(domain + KINDS[k]));
    if (!kind) continue;
    const m = name.slice(domain.length + KINDS[kind].length).match(/^(?:\.(\d{1,4})(\.gz)?)?$/);
    if (!m) continue;
    let st; try { st = fs.lstatSync(path.join(DOMLOGS, name)); } catch { continue; }
    if (!st.isFile()) continue;
    out.push({ name, kind, n: m[1] === undefined ? 0 : Number(m[1]), gz: !!m[2], size: st.size, mtime: st.mtimeMs, ino: st.ino });
  }
  return out.sort((a, b) => a.n - b.n || (a.kind < b.kind ? -1 : 1));
}

// The directory is writable by the web server's user, so links are never followed.
async function open(name) {
  const fh = await fs.promises.open(path.join(DOMLOGS, name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  const st = await fh.stat();
  if (!st.isFile()) { await fh.close(); throw Object.assign(new Error('Not a log file'), { status: 400 }); }
  return { fh, st };
}

// A readable stream of the (decompressed) file, up to its size when opened. `raw` keeps gzip data as it is.
async function stream(name, { start = 0, raw = false } = {}) {
  const { fh, st } = await open(name);
  if (st.size <= start) { await fh.close(); return { size: 0, st, data: null }; }
  const src = fh.createReadStream({ start, end: st.size - 1, highWaterMark: CHUNK, autoClose: true });
  if (raw || !name.endsWith('.gz')) return { size: st.size - start, st, data: src };
  const gz = zlib.createGunzip({ chunkSize: 256 * 1024 });
  src.on('error', (e) => gz.destroy(e));
  gz.on('close', () => src.destroy());
  return { size: null, st, data: src.pipe(gz) };
}

// Yields arrays of complete lines. Between arrays other work of the agent can run.
async function* lines(name, opts = {}) {
  const { data } = await stream(name, opts);
  if (!data) return;
  let rest = Buffer.alloc(0); let skipFirst = !!opts.start;
  for await (const chunk of data) {
    const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    const i = buf.lastIndexOf(10);
    if (i < 0) { rest = buf.length > 4 * CHUNK ? Buffer.alloc(0) : buf; continue; }
    const list = buf.subarray(0, i).toString('utf8').split('\n');
    rest = Buffer.from(buf.subarray(i + 1));
    if (skipFirst) { list.shift(); skipFirst = false; } // started in the middle of a line
    yield list;
    await new Promise((r) => setImmediate(r));
  }
}
// The last `max` bytes of a plain log file as lines, oldest first.
async function tail(name, max) {
  const st = fs.lstatSync(path.join(DOMLOGS, name));
  const out = [];
  for await (const l of lines(name, { start: Math.max(0, st.size - max) })) for (const x of l) out.push(x);
  return out;
}

// ---------- parsers ----------
const ACCESS_RE = /^(\S+) - (.*?) \[(\d\d)\/(\w{3})\/(\d{4}):(\d\d):(\d\d):(\d\d) ([+-])(\d\d)(\d\d)\] "([^"]*)" (\d{3}) (\d+) "([^"]*)" "([^"]*)"(?: (\S+))?$/;
// nginx writes quotes and control characters inside values as \xNN, so a value cannot fake a field border.
function access(line) {
  const m = ACCESS_RE.exec(line);
  if (!m || !(m[4] in MONTHS)) return null;
  const off = (Number(m[10]) * 60 + Number(m[11])) * (m[9] === '-' ? -1 : 1);
  const month = MONTHS[m[4]];
  const req = m[12].split(' ');
  return {
    ip: m[1], user: m[2] === '-' ? null : m[2],
    time: Date.UTC(Number(m[5]), month, Number(m[3]), Number(m[6]), Number(m[7]), Number(m[8])) - off * 60000,
    day: `${m[5]}-${String(month + 1).padStart(2, '0')}-${m[3]}`, hour: Number(m[6]),
    method: req.length > 1 ? req[0] : '', url: req.length > 1 ? req[1] : m[12],
    status: Number(m[13]), bytes: Number(m[14]), referrer: m[15] === '-' ? '' : m[15], agent: m[16] === '-' ? '' : m[16], host: m[17] || '',
  };
}
function nginxError(line) {
  const m = line.match(/^(\d{4})\/(\d\d)\/(\d\d) (\d\d):(\d\d):(\d\d) \[(\w+)\] (?:\d+#\d+: )?(.*)$/);
  return m && { time: new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime(), level: m[7], message: m[8] };
}
function apacheError(line) {
  const m = line.match(/^\[\w{3} (\w{3}) (\d\d) (\d\d):(\d\d):(\d\d)(?:\.\d+)? (\d{4})\] \[([^\]]*)\] (?:\[pid [^\]]*\] )?(.*)$/);
  return m && m[1] in MONTHS ? { time: new Date(+m[6], MONTHS[m[1]], +m[2], +m[3], +m[4], +m[5]).getTime(), level: m[7].split(':').pop(), message: m[8] } : null;
}
function phpError(line) {
  const m = line.match(/^\[(\d\d)-(\w{3})-(\d{4}) (\d\d):(\d\d):(\d\d) ([^\]]+)\] (.*)$/);
  if (!m || !(m[2] in MONTHS)) return null;
  const p = [+m[3], MONTHS[m[2]], +m[1], +m[4], +m[5], +m[6]];
  return { time: m[7] === 'UTC' ? Date.UTC(...p) : new Date(...p).getTime(), level: (m[8].match(/^PHP (Fatal error|Parse error|Warning|Notice|Deprecated)/) || [])[1] || 'php', message: m[8] };
}

// ---------- visitor analysis ----------
function browser(ua) {
  if (!ua) return 'Unknown';
  if (/bot|crawl|spider|slurp|facebookexternalhit|monitor/i.test(ua)) return 'Robots and crawlers';
  if (/^(curl|wget|python|go-http|java|okhttp|axios|node|libwww|php)/i.test(ua)) return 'Scripts and tools';
  if (/Edg(e|A|iOS)?\//.test(ua)) return 'Edge';
  if (/OPR\/|Opera/.test(ua)) return 'Opera';
  if (/SamsungBrowser/.test(ua)) return 'Samsung Internet';
  if (/Firefox\/|FxiOS/.test(ua)) return 'Firefox';
  if (/Chrome\/|CriOS|Chromium/.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  if (/MSIE|Trident/.test(ua)) return 'Internet Explorer';
  return 'Other';
}
function platform(ua) {
  if (/Android/.test(ua)) return 'Android';
  if (/iPhone|iPad|iPod/.test(ua)) return 'iOS';
  if (/Windows/.test(ua)) return 'Windows';
  if (/Mac OS X|Macintosh/.test(ua)) return 'macOS';
  if (/CrOS/.test(ua)) return 'ChromeOS';
  if (/Linux|X11/.test(ua)) return 'Linux';
  return 'Other';
}
// Counts hits and bytes per key. Keys come from visitors, so their number is limited.
class Counter {
  constructor(max = 20000) { this.m = new Map(); this.max = max; }
  add(key, bytes = 0) {
    let e = this.m.get(key);
    if (!e) { if (this.m.size >= this.max) { key = '(other)'; e = this.m.get(key); } if (!e) this.m.set(key, e = { hits: 0, bytes: 0 }); }
    e.hits++; e.bytes += bytes;
  }
  top(n) { return [...this.m].map(([key, e]) => ({ key, ...e })).sort((a, b) => b.hits - a.hits || b.bytes - a.bytes).slice(0, n); }
}
// A page has no file extension, or that of a document or script.
const PAGE = /(^|\/)[^/.]*$|\.(html?|xhtml|shtml|php\d?|phtml|aspx?|jsp|cgi|pl)$/i;

// Report over the access logs of a domain for lines with since <= time. Reads at most `budget` bytes.
async function analyse(domain, { since, budget = 64 * 1024 * 1024, own = [] }) {
  const pages = new Counter(); const files = new Counter(); const refs = new Counter(); const browsers = new Counter(); const systems = new Counter();
  const statuses = new Counter(); const missing = new Counter(); const ips = new Counter(); const methods = new Counter(50);
  const days = new Map(); const hours = Array.from({ length: 24 }, () => 0);
  const total = { hits: 0, bytes: 0, pages: 0 }; const visitors = new Set(); let used = 0; let truncated = false;
  const ownHosts = new Set(own.flatMap((d) => [d, `www.${d}`]));
  for (const f of filesOf(domain)) {
    if (f.mtime < since) continue;
    if (used >= budget) { truncated = true; break; }
    for await (const list of lines(f.name)) {
      for (const line of list) {
        used += line.length + 1;
        const r = access(line);
        if (!r || r.time < since) continue;
        const url = r.url.split('?')[0].slice(0, 300);
        const isPage = PAGE.test(url) && r.status < 400;
        total.hits++; total.bytes += r.bytes;
        let d = days.get(r.day); if (!d) days.set(r.day, d = { hits: 0, bytes: 0, pages: 0, ips: new Set() });
        d.hits++; d.bytes += r.bytes; if (d.ips.size < 100000) d.ips.add(r.ip);
        hours[r.hour]++;
        if (visitors.size < 200000) visitors.add(r.ip);
        if (isPage) { pages.add(url, r.bytes); d.pages++; total.pages++; } else if (r.status < 400) files.add(url, r.bytes);
        if (r.status === 404) missing.add(url, r.bytes);
        statuses.add(String(r.status), r.bytes); methods.add(r.method || '-'); ips.add(r.ip, r.bytes);
        browsers.add(browser(r.agent)); systems.add(platform(r.agent));
        if (r.referrer) { const h = (r.referrer.match(/^https?:\/\/([^/:?#]+)/i) || [])[1]; if (h && !ownHosts.has(h.toLowerCase())) refs.add(h.toLowerCase()); }
      }
      if (used >= budget) { truncated = true; break; }
    }
  }
  return {
    total: { ...total, visitors: visitors.size }, truncated, hours,
    days: [...days].map(([day, d]) => ({ day, hits: d.hits, bytes: d.bytes, pages: d.pages, visitors: d.ips.size })).sort((a, b) => (a.day < b.day ? -1 : 1)),
    pages: pages.top(25), files: files.top(25), referrers: refs.top(25), browsers: browsers.top(15), systems: systems.top(15),
    statuses: statuses.top(30), notFound: missing.top(25), visitors: ips.top(25), methods: methods.top(10),
  };
}

module.exports = { DOMLOGS, usable, parseName, filesOf, open, stream, lines, tail, access, nginxError, apacheError, phpError, analyse };
