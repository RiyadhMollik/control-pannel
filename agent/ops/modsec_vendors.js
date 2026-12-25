'use strict';
// ModSecurity Vendors: more rule sets next to the OWASP one, each from the address of a .tar.gz file. Only rule files
// (*.conf) and their lists (*.data) are used, and a rule file may hold rules only, like the administrator's own rules.
const fs = require('fs');
const path = require('path');
const v = require('../../shared/validate');
const { run } = require('../../shared/exec');
const webconf = require('../lib/webconf');
const jobs = require('../lib/jobs');
const pkg = require('../lib/pkgfile');
const waf = require('./security-waf');

const DIR = '/etc/modsecurity/cp-vendors'; const INC = '/etc/modsecurity/zz-cp-vendors.conf'; const HEAD = '# Managed by the control panel. Changes are overwritten.\n';
const get = (store) => store.setting('modsec_vendors', []); const find = (store, id) => { const x = get(store).find((y) => y.id === id); if (!x) throw Object.assign(new Error('No such vendor'), { status: 404 }); return x; };
const put = (store, x) => store.setSetting('modsec_vendors', [...get(store).filter((y) => y.id !== x.id), x].sort((a, b) => a.id.localeCompare(b.id)));
const httpError = (status, m) => Object.assign(new Error(m), { status });
const idS = v.str({ re: /^[a-z0-9][a-z0-9-]{1,29}$/, lower: true });

function rulesOf(files) {
  const out = new Map(); const data = new Set();
  for (const [n, b] of files) { const base = path.basename(n); if (/\.data$/i.test(n) && /^[\w.-]+$/.test(base)) { out.set(base, b); data.add(base); } }
  let rules = 0;
  for (const [n, b] of files) {
    const base = path.basename(n); if (!/\.conf$/i.test(n) || !/^[\w.-]+$/.test(base) || /(^|\/)(tests?|docs?|util)\//i.test(n)) continue;
    const text = b.toString('utf8'); if (out.has(base)) throw httpError(400, `The package has two files named ${base}`);
    const bad = (m) => httpError(400, `${base}: ${m}`);
    waf.checkRules(text, (s, m) => httpError(s, `${base}: ${m}`));
    // Files a rule reads must be lists of the package itself; a rule could otherwise read anything Apache may read.
    for (const m of text.matchAll(/@(?:pmf|pmFromFile|ipMatchF|ipMatchFromFile)\s+([^"\n]+)/gi)) for (const f of m[1].trim().split(/\s+/)) if (!data.has(f.replace(/\\$/, ''))) throw bad(`it reads ${f.slice(0, 80)}, which is not in the package`);
    if (/@(?:geoLookup|rbl|gsbLookup|verifyCC\w*File|validateSchema|validateDTD)\b/i.test(text)) throw bad('it uses a lookup that is not available here');
    rules += (text.match(/^\s*SecRule\s/gim) || []).length; out.set(base, b);
  }
  if (!rules) throw httpError(400, 'The package holds no ModSecurity rules'); return { files: out, rules };
}
const incText = (list) => { const on = list.filter((x) => x.enabled); return on.length ? `${HEAD}${on.map((x) => `IncludeOptional ${DIR}/${x.id}/*.conf`).join('\n')}\n` : null; };
const refused = (e) => (/config test failed/.test(e.message) ? httpError(400, `Apache refused these rules, so nothing was changed. ${e.message.replace(/^apache config test failed: /, '')}`) : e);
let busy = Promise.resolve(); const lock = (fn) => { const p = busy.then(fn, fn); busy = p.catch(() => {}); return p; };

async function install(store, x, buf) {
  const { files, rules } = rulesOf(pkg.unpack(buf)); const dir = path.join(DIR, x.id); const old = `${dir}.old`; const rec = { ...x, rules, files: files.size, sha256: pkg.sha256(buf), updated: Date.now(), error: null };
  return lock(async () => {
    fs.mkdirSync(DIR, { recursive: true, mode: 0o755 }); fs.rmSync(old, { recursive: true, force: true }); fs.rmSync(`${dir}.new`, { recursive: true, force: true }); fs.mkdirSync(`${dir}.new`, { mode: 0o755 });
    for (const [n, b] of files) fs.writeFileSync(path.join(`${dir}.new`, n), b, { mode: 0o644 });
    if (fs.existsSync(dir)) fs.renameSync(dir, old); fs.renameSync(`${dir}.new`, dir);
    try { await webconf.apply([{ file: INC, content: incText([...get(store).filter((y) => y.id !== x.id), rec]) }], new Set(['apache'])); } catch (e) { fs.rmSync(dir, { recursive: true, force: true }); if (fs.existsSync(old)) fs.renameSync(old, dir); throw refused(e); }
    fs.rmSync(old, { recursive: true, force: true }); put(store, rec); return { rules, files: files.size };
  });
}
async function ready(store) { const s = await waf.state(store); if (!s.installed || !s.loaded) throw httpError(409, 'ModSecurity is not installed or not enabled in Apache.'); return s; }

const ops = {
  'modsecvendors.list': { role: 'root', read: true, schema: v.obj({}), async handler(_, { store }) { const s = await waf.state(store); return { installed: s.installed && s.loaded, engine: s.engine, crs: s.crs, vendors: get(store) }; } },
  'modsecvendors.add': {
    role: 'root', target: (a) => a.id, schema: v.obj({ id: idS, name: v.str({ min: 1, max: 60 }), url: v.str({ max: 500, re: /^https:\/\/[^\s"'<>\\]+$/ }), auto: v.optional(v.bool(), false) }),
    async handler(a, { store }) { await ready(store); const old = get(store).find((x) => x.id === a.id); if (get(store).length >= 20 && !old) throw httpError(400, 'Up to 20 vendors are possible'); return install(store, { enabled: true, ...old, ...a }, await pkg.fetchFile(a.url)); },
  },
  'modsecvendors.update': { role: 'root', target: (a) => a.id, schema: v.obj({ id: idS }), async handler({ id }, { store }) { await ready(store); const x = find(store, id); return install(store, x, await pkg.fetchFile(x.url)); } },
  'modsecvendors.set': {
    role: 'root', target: (a) => a.id, schema: v.obj({ id: idS, enabled: v.bool(), auto: v.bool() }),
    async handler({ id, enabled, auto }, { store }) {
      await ready(store); return lock(async () => { const x = { ...find(store, id), enabled, auto }; try { await webconf.apply([{ file: INC, content: incText([...get(store).filter((y) => y.id !== id), x]) }], new Set(['apache'])); } catch (e) { throw refused(e); } put(store, x); });
    },
  },
  'modsecvendors.delete': {
    role: 'root', target: (a) => a.id, schema: v.obj({ id: idS }),
    handler({ id }, { store }) { find(store, id); return lock(async () => { const rest = get(store).filter((y) => y.id !== id); await webconf.apply([{ file: INC, content: incText(rest) }], new Set(['apache'])); store.setSetting('modsec_vendors', rest); fs.rmSync(path.join(DIR, id), { recursive: true, force: true }); }); },
  },
};
const start = () => jobs.register({ id: 'modsec-vendors', title: 'Update ModSecurity rule sets', schedule: '40 4 * * *', help: 'Fetches rule sets that are updated automatically. A new version that Apache refuses is not used.',
  async fn(store) { for (const x of get(store).filter((y) => y.auto && y.enabled)) { try { const b = await pkg.fetchFile(x.url); if (pkg.sha256(b) !== x.sha256) await install(store, x, b); } catch (e) { put(store, { ...x, error: e.message.slice(0, 300) }); } } } });
module.exports = { ops, rulesOf, start };
