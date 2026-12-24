'use strict';
// ModSecurity (configuration, hits, custom rules) and the admin side of ClamAV.
const fs = require('fs');
const path = require('path');
const v = require('../../shared/validate');
const { run, runLogged } = require('../../shared/exec');
const webconf = require('../lib/webconf');
const clam = require('../lib/clam');

const ETC = '/etc/modsecurity';
const BASE = `${ETC}/modsecurity.conf`;
const MAIN = `${ETC}/zz-cp.conf`; // after modsecurity.conf, before the OWASP rules
const CUSTOM = `${ETC}/zz-cp-rules.conf`;
const AFTER = '/etc/apache2/conf-enabled/cp-modsec-after.conf'; // after every rule file: switches single rules off
const LOG = '/var/log/apache2/cp-modsec-audit.log';
const HEAD = '# Managed by the control panel. Changes are overwritten.\n';
const DEFAULTS = { engine: 'Off', paranoia: 1, threshold: 5, bodyLimitMb: 128, disabled: [] };

const installed = () => fs.existsSync('/usr/lib/apache2/modules/mod_security2.so');
const loaded = () => fs.existsSync('/etc/apache2/mods-enabled/security2.load');
async function state(store) {
  const c = { ...DEFAULTS, ...store.setting('modsecurity', {}) };
  return { ...c, installed: installed(), loaded: loaded(), engine: installed() && loaded() && fs.existsSync(MAIN) ? c.engine : 'Off', crs: fs.existsSync('/usr/share/modsecurity-crs/owasp-crs.load') };
}
const readOr = (f, d = '') => { try { return fs.readFileSync(f, 'utf8'); } catch { return d; } };

// The audit log leaves out request headers and bodies (parts B, C, I): they hold passwords and cookies.
function mainConf(c) {
  return `${HEAD}SecRuleEngine ${c.engine}\nSecRequestBodyAccess On\nSecResponseBodyAccess Off\nSecRequestBodyLimit ${c.bodyLimitMb * 1048576}\nSecRequestBodyLimitAction ProcessPartial
SecAuditEngine RelevantOnly\nSecAuditLogRelevantStatus "^$"\nSecAuditLogParts AHZ\nSecAuditLogType Serial\nSecAuditLogFormat JSON\nSecAuditLog ${LOG}
SecAction "id:9900100,phase:1,nolog,pass,t:none,setvar:tx.paranoia_level=${c.paranoia},setvar:tx.inbound_anomaly_score_threshold=${c.threshold}"\n`;
}
const afterConf = (ids) => (ids.length ? `${HEAD}<IfModule security2_module>\n${ids.map((i) => `    SecRuleRemoveById ${i}`).join('\n')}\n</IfModule>\n` : null);
async function applyConf(changes) { await webconf.apply(changes, new Set(['apache'])); }
function needModule(httpError) { if (!installed()) throw httpError(409, 'ModSecurity is not installed (package libapache2-mod-security2).'); if (!loaded()) throw httpError(409, 'The ModSecurity module is not enabled in Apache (a2enmod security2).'); }

// Custom rules may hold rule directives only: no other Apache settings, and nothing that runs programs or scripts.
function checkRules(text, httpError) {
  const ids = new Set(); let line = 0;
  const logical = text.replace(/\r/g, '').split('\n'); 
  for (let i = 0; i < logical.length; i++) {
    line = i + 1; let l = logical[i];
    while (/\\$/.test(l) && i + 1 < logical.length) l = l.slice(0, -1) + logical[++i];
    const s = l.trim(); if (!s || s.startsWith('#')) continue;
    const bad = (m) => Object.assign(httpError(400, `Line ${line}: ${m}`), { field: 'rules' });
    if (!/^(SecRule|SecAction|SecMarker|SecRuleRemoveById|SecRuleRemoveByTag|SecRuleRemoveByMsg|SecRuleUpdateTargetById|SecRuleUpdateTargetByTag|SecRuleUpdateActionById)\s/i.test(s)) throw bad('only SecRule, SecAction, SecMarker, SecRuleRemove… and SecRuleUpdate… are allowed');
    if (/\bexec\s*:|@inspectFile|@rsub|@fuzzyHash|\bproxy\s*:|\bprepend\s*:|\bappend\s*:/i.test(s)) throw bad('rules that run programs, proxy requests or change pages are not allowed');
    for (const m of s.matchAll(/\bid:'?(\d+)/gi)) { if (/^SecRule(Remove|Update)/i.test(s)) continue; if (ids.has(m[1])) throw bad(`rule id ${m[1]} is used twice`); ids.add(m[1]); if (Number(m[1]) >= 9900100 && Number(m[1]) <= 9900199) throw bad('ids 9900100 to 9900199 are reserved'); }
  }
}

function tail(file, max) {
  let fd; try { fd = fs.openSync(file, 'r'); } catch { return []; }
  try {
    const st = fs.fstatSync(fd); const pos = Math.max(0, st.size - max); const b = Buffer.alloc(st.size - pos); fs.readSync(fd, b, 0, b.length, pos);
    const lines = b.toString('utf8').split('\n'); if (pos) lines.shift(); return lines.filter(Boolean);
  } finally { fs.closeSync(fd); }
}
const tag = (m, k) => { const x = m.match(new RegExp(`\\[${k} "((?:[^"\\\\]|\\\\.)*)"\\]`)); return x ? x[1] : ''; };
function parseHit(line) {
  let j; try { j = JSON.parse(line); } catch { return null; }
  const t = j.transaction || {}; const a = j.audit_data || {}; const all = [...(a.messages || []), ...(a.error_messages || [])].map(String);
  const rules = []; const seen = new Set();
  for (const m of a.messages || []) { const id = tag(m, 'id'); if (!id || seen.has(id)) continue; seen.add(id); rules.push({ id, msg: tag(m, 'msg') || m.slice(0, 200), severity: tag(m, 'severity'), data: tag(m, 'data').slice(0, 200) }); }
  if (!rules.length) return null;
  const em = all.find((m) => tag(m, 'hostname')) || '';
  const d = t.time && t.time.match(/^(\d+)\/(\w+)\/(\d+):(\d+:\d+:\d+)[ .\d-]*([+-]\d{4})?/);
  return { time: d ? Date.parse(`${d[1]} ${d[2]} ${d[3]} ${d[4]} ${d[5] || '+0000'}`) || null : null, ip: t.remote_address || '', host: tag(em, 'hostname'), uri: tag(em, 'uri').slice(0, 300), status: (j.response || {}).status || null,
    blocked: !!(a.action && a.action.intercepted), rules };
}

let update = null; // freshclam run: { started, finished, ok, log }
const ops = {
  'modsec.config': {
    role: 'root', read: true, schema: v.obj({}),
    async handler(_, { store }) { return { ...await state(store), offDomains: store.all('SELECT domain, account FROM modsec_off ORDER BY domain') }; },
  },
  'modsec.setConfig': {
    role: 'root', schema: v.obj({ engine: v.oneOf(['On', 'DetectionOnly', 'Off']), paranoia: v.int({ min: 1, max: 4 }), threshold: v.int({ min: 3, max: 100 }), bodyLimitMb: v.int({ min: 1, max: 1024 }) }), target: (a) => a.engine,
    async handler(a, { store, httpError }) {
      needModule(httpError);
      const c = { ...await state(store), ...a };
      const changes = [{ file: MAIN, content: mainConf(c) }];
      if (!fs.existsSync(BASE) && fs.existsSync(`${BASE}-recommended`)) changes.unshift({ file: BASE, content: readOr(`${BASE}-recommended`) });
      await applyConf(changes);
      store.setSetting('modsecurity', { ...a, disabled: c.disabled });
    },
  },
  'modsec.hits': {
    role: 'root', read: true, schema: v.obj({ limit: v.optional(v.int({ min: 1, max: 2000 }), 300) }),
    async handler({ limit }, { store }) { const s = await state(store); return { engine: s.engine, disabled: s.disabled, hits: tail(LOG, 8 * 1048576).map(parseHit).filter(Boolean).reverse().slice(0, limit) }; },
  },
  'modsec.setRule': { // switch one rule off (or on again) for the whole server
    role: 'root', schema: v.obj({ id: v.int({ min: 1, max: 99999999 }), on: v.bool() }), target: (a) => `${a.id} ${a.on ? 'on' : 'off'}`,
    async handler({ id, on }, { store, httpError }) {
      needModule(httpError);
      const c = { ...DEFAULTS, ...store.setting('modsecurity', {}) }; const list = on ? c.disabled.filter((x) => x !== id) : [...new Set([...c.disabled, id])].sort((a, b) => a - b);
      await applyConf([{ file: AFTER, content: afterConf(list) }]);
      store.setSetting('modsecurity', { ...c, disabled: list });
      return { disabled: list };
    },
  },
  'modsec.rules': { role: 'root', read: true, schema: v.obj({}), handler: () => ({ rules: readOr(CUSTOM).replace(HEAD, '') }) },
  'modsec.setRules': {
    role: 'root', schema: v.obj({ rules: v.str({ max: 256 * 1024, oneLine: false }) }),
    async handler({ rules }, { httpError }) {
      needModule(httpError); checkRules(rules, httpError);
      try { await applyConf([{ file: CUSTOM, content: rules ? `${HEAD}${rules.replace(/\r/g, '')}\n` : null }]); } catch (e) { throw /config test failed/.test(e.message) ? Object.assign(httpError(400, `Apache refused the rules, so nothing was changed. ${e.message.replace(/^apache config test failed: /, '')}`), { field: 'rules' }) : e; }
    },
  },

  // ---------------------------------------------------------------- ClamAV
  'clamav.status': {
    role: 'root', read: true, schema: v.obj({}),
    async handler(_, { store }) {
      const ver = await run('clamscan', ['--version']); const s = await run('systemctl', ['show', 'clamav-freshclam', '-p', 'LoadState,ActiveState,UnitFileState']); const kv = Object.fromEntries(s.stdout.trim().split('\n').map((l) => l.split('=')));
      const dbs = [];
      for (const d of clam.databases()) { const r = /\.(cvd|cld)$/.test(d.name) ? await run('sigtool', ['--info', path.join('/var/lib/clamav', d.name)], { timeout: 60000 }) : { stdout: '' }; const g = (k) => (r.stdout.match(new RegExp(`^${k}: (.*)$`, 'm')) || [])[1] || ''; dbs.push({ ...d, version: g('Version'), built: g('Build time'), signatures: Number(g('Signatures')) || null }); }
      return { installed: ver.ok, version: ver.stdout.trim().split('/')[0], problem: clam.ready(), databases: dbs, auto: { installed: kv.LoadState === 'loaded', active: kv.ActiveState === 'active', enabled: kv.UnitFileState === 'enabled' }, update,
        scans: store.all('SELECT * FROM virus_scans ORDER BY id DESC LIMIT 50').map(clam.view) };
    },
  },
  'clamav.update': { // runs in the background; follow it with clamav.status
    role: 'root', schema: v.obj({}),
    async handler(_, { httpError }) {
      if (update && !update.finished) throw httpError(409, 'An update is already running');
      if ((await run('systemctl', ['is-active', 'clamav-freshclam'])).ok) throw httpError(409, 'Automatic updates are on and already keep the database current. Turn them off to update by hand.');
      const u = update = { started: Date.now(), finished: null, ok: null, log: [] };
      runLogged('timeout', ['1800', 'freshclam', '--stdout'], {}, (l) => { u.log.push(l.replace(/.*\r/, '').slice(0, 300)); if (u.log.length > 200) u.log.shift(); }).then((ok) => { u.ok = ok; u.finished = Date.now(); });
    },
  },
  'clamav.auto': {
    role: 'root', schema: v.obj({ on: v.bool() }),
    async handler({ on }, { httpError }) {
      const r = await run('systemctl', [on ? 'enable' : 'disable', '--now', 'clamav-freshclam'], { timeout: 60000 });
      if (!r.ok) throw httpError(500, (r.stderr || r.stdout).trim().split('\n').pop());
    },
  },
  'clamav.scan': {
    role: 'root', schema: v.obj({ username: v.str({ re: v.RE.username, lower: true }), scope: v.oneOf(Object.keys(clam.SCOPES)) }), target: (a) => a.username,
    handler({ username, scope }, { store, httpError }) {
      if (!store.get('SELECT 1 FROM accounts WHERE username = ?', username)) throw httpError(404, `No account named ${username}`);
      return { id: clam.start(store, username, scope, true, httpError) };
    },
  },
  'clamav.cancel': { role: 'root', schema: v.obj({ id: v.int({ min: 1 }) }), handler({ id }, { httpError }) { if (!clam.cancel(id)) throw httpError(404, 'That scan is not running'); } },
};

module.exports = { ops, state, checkRules, parseHit };
