'use strict';
// Configuration Cluster: sends packages, feature lists, Tweak Settings, the zone template and the panel's look to other
// servers with this panel, through an API token made there. The certificate seen when linking is the only one accepted.
const tls = require('tls');
const https = require('https');
const crypto = require('crypto');
const v = require('../../shared/validate');
const jobs = require('../lib/jobs');
const httpError = (s, m, field) => Object.assign(new Error(m), { status: s, field });
const get = (store) => store.setting('config_cluster', []); const find = (store, id) => { const s = get(store).find((x) => x.id === id); if (!s) throw httpError(404, 'No such server'); return s; };
const put = (store, s) => store.setSetting('config_cluster', [...get(store).filter((x) => x.id !== s.id), s].sort((a, b) => a.host.localeCompare(b.host)));
const idS = v.str({ re: /^[0-9a-f]{12}$/ }); const hostS = v.str({ re: /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/, lower: true }); const portS = v.optional(v.int({ min: 1, max: 65535 }), 2087);

// The token is only sent after the certificate has been compared.
const connect = (host, port) => new Promise((ok, bad) => { const s = tls.connect({ host, port, servername: /^[\d.]+$/.test(host) ? undefined : host, rejectUnauthorized: false, timeout: 10000 }, () => { s.setTimeout(0); ok(s); }); s.on('error', (e) => bad(httpError(502, `${host} does not answer: ${e.message}`, 'host'))); s.on('timeout', () => s.destroy(new Error('no answer'))); });
const print = (s) => s.getPeerCertificate().fingerprint256 || '';
async function rpc(srv, op, args) {
  const sock = await connect(srv.host, srv.port); if (print(sock) !== srv.fingerprint) { sock.destroy(); throw httpError(502, `The certificate of ${srv.host} has changed. Check that server, then link it again.`); }
  return new Promise((ok, bad) => {
    const body = JSON.stringify(args); const req = https.request({ createConnection: () => sock, method: 'POST', path: `/api/rpc/${op}`, headers: { Host: `${srv.host}:${srv.port}`, Authorization: `Bearer ${srv.token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Connection: 'close' }, timeout: 60000 }, (r) => {
      let t = ''; r.on('data', (d) => { t += d; if (t.length > 8e6) req.destroy(new Error('the answer is too long')); }); r.on('end', () => { let j; try { j = JSON.parse(t); } catch { bad(httpError(502, `${srv.host} is not a server with this panel`)); return; } if (r.statusCode !== 200) bad(httpError(502, `${srv.host}: ${String(j.error || r.statusCode).slice(0, 200)}`)); else ok(j); });
    }); req.on('timeout', () => req.destroy(new Error('no answer'))); req.on('error', (e) => bad(httpError(502, `${srv.host}: ${e.message}`))); req.end(body);
  });
}
const PARTS = {
  packages: { title: 'Packages and feature lists', ops: ['packages.list', 'packages.save', 'features.lists', 'features.save'], async send(local, far) {
    let n = 0; const names = new Set((await far('packages.list', {})).map((p) => p.name));
    for (const l of (await local('features.lists')).lists) { await far('features.save', { name: l.name, disabled: l.disabled }); n++; }
    for (const p of await local('packages.list')) { await far('packages.save', { name: p.name, ...(names.has(p.name) ? { original: p.name } : {}), featureList: p.featureList || p.feature_list || 'default', limits: p.limits }); n++; } return n; } },
  tweaks: { title: 'Tweak Settings', ops: ['tweaks.get', 'tweaks.set'], async send(local, far) { const there = new Set((await far('tweaks.get', {})).settings.map((s) => s.id)); const values = (await local('tweaks.get')).settings.filter((s) => there.has(s.id)).map((s) => ({ id: s.id, value: s.value })); await far('tweaks.set', { values }); return values.length; } },
  dns: { title: 'Zone template', ops: ['dns.setTemplate'], async send(local, far) { const { records } = await local('dns.template'); await far('dns.setTemplate', { records }); return records.length; } },
  look: { title: 'Name, colours, logo', ops: ['settings.setBranding', 'settings.setCustomization'], async send(local, far) { const b = await local('settings.branding'); await far('settings.setBranding', { name: b.name, short: b.short, accent: b.accent, header: b.header }); await far('settings.setCustomization', { logoData: b.logo || '', loginMessage: b.loginMessage || '', supportUrl: b.supportUrl || '' }); return 1; } },
};
const SCOPE = Object.values(PARTS).flatMap((p) => p.ops); const partsS = v.arr(v.oneOf(Object.keys(PARTS)), { min: 1, max: 10 });
async function push(store, srv, parts) {
  const { OPS } = require('../cpd'); const actor = { kind: 'admin', role: 'root', name: 'root' }; const local = async (op) => JSON.parse(JSON.stringify(await OPS[op].handler({}, { store, actor, httpError }))); const result = [];
  for (const id of parts) { try { result.push({ part: PARTS[id].title, ok: true, count: await PARTS[id].send(local, (op, a) => rpc(srv, op, a)) }); } catch (e) { result.push({ part: PARTS[id].title, ok: false, error: e.message.slice(0, 300) }); } }
  const now = get(store).find((x) => x.id === srv.id); if (now) put(store, { ...now, last: { time: Date.now(), result } }); return result;
}
const ops = {
  'configcluster.list': { role: 'root', read: true, schema: v.obj({}), handler: (_, { store }) => ({ servers: get(store).map(({ token, ...s }) => s), parts: Object.entries(PARTS).map(([id, p]) => ({ id, title: p.title })), scope: SCOPE }) },
  'configcluster.probe': { role: 'root', read: true, schema: v.obj({ host: hostS, port: portS }), async handler({ host, port }) { const s = await connect(host, port); const f = print(s); const c = s.getPeerCertificate(); s.destroy(); return { fingerprint: f, subject: String((c.subject && c.subject.CN) || '').slice(0, 200) }; } },
  'configcluster.add': {
    role: 'root', target: (a) => a.host, schema: v.obj({ host: hostS, port: portS, token: v.str({ min: 20, max: 200, re: /^[\w.-]+$/ }), fingerprint: v.str({ re: /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/ }) }),
    async handler(a, { store }) { const old = get(store).find((x) => x.host === a.host && x.port === a.port); const s = { parts: [], daily: false, ...old, ...a, id: old ? old.id : crypto.randomBytes(6).toString('hex') }; await rpc(s, 'packages.list', {}); if (!old && get(store).length >= 50) throw httpError(400, 'Up to 50 servers are possible'); put(store, s); return { id: s.id }; },
  },
  'configcluster.remove': { role: 'root', target: (a) => a.id, schema: v.obj({ id: idS }), handler({ id }, { store }) { find(store, id); store.setSetting('config_cluster', get(store).filter((x) => x.id !== id)); } },
  'configcluster.push': { role: 'root', target: (a) => a.id, schema: v.obj({ id: idS, parts: partsS, daily: v.optional(v.bool(), false) }), handler({ id, parts, daily }, { store }) { const s = { ...find(store, id), parts, daily }; put(store, s); return push(store, s, parts); } },
};
const start = () => jobs.register({ id: 'config_cluster', title: 'Send settings to linked servers', schedule: '25 3 * * *', help: 'Only to servers with daily sending switched on.', async fn(store) { let bad = 0; for (const s of get(store).filter((x) => x.daily && x.parts.length)) if ((await push(store, s, s.parts)).some((r) => !r.ok)) bad++; if (bad) throw new Error(`${bad} server(s) did not take the settings`); } });
module.exports = { ops, start };
