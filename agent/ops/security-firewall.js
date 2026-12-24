'use strict';
// Host Access Control and SMTP Restrictions, on nftables. Each has its own table, so other firewalls on the server
// are never touched. The rules are stored in the panel and loaded again when the agent starts.
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const v = require('../../shared/validate');
const { run } = require('../../shared/exec');
const cidr = require('../lib/cidr');
const linux = require('../lib/linux');
const paths = require('../paths');

const DIR = path.join(paths.data, 'firewall');
const UNIT = 'cp-fw-rollback';
const WAIT = Number(process.env.CP_FW_WAIT || 90); // seconds to confirm before the old rules come back
const PANEL_PORTS = [2083, 2087, 2096];
const SERVICES = {
  all: { label: 'All services' }, ssh: { label: 'SSH and SFTP' }, admin: { label: 'Admin panel', tcp: '2087' }, panel: { label: 'Hosting panel', tcp: '2083' }, webmail: { label: 'Webmail', tcp: '2096' }, webdisk: { label: 'Web Disk', tcp: '2078' }, calendar: { label: 'Calendars and contacts', tcp: '2080' },
  web: { label: 'Websites (HTTP, HTTPS)', tcp: '80, 443', udp: '443' }, ftp: { label: 'FTP', tcp: '21, 30000-30100' }, mail: { label: 'Mail delivery and sending', tcp: '25, 465, 587' },
  imap: { label: 'Reading mail (IMAP, POP3)', tcp: '110, 143, 993, 995' }, dns: { label: 'DNS', tcp: '53', udp: '53' }, mysql: { label: 'MySQL', tcp: '3306' }, custom: { label: 'Custom TCP and UDP port' },
};

async function nft(args) {
  const r = await run('nft', args, { timeout: 15000 });
  if (r.ok) return r.stdout;
  const text = (r.stderr || r.stdout).trim();
  const e = new Error(/not permitted/i.test(text) ? 'This server does not allow the panel to change firewall rules (typical for containers without the NET_ADMIN capability).'
    : /command not found/.test(text) ? 'nftables is not installed on this server.' : `The firewall refused the rules: ${text.split('\n')[0]}`);
  e.status = /not permitted|not found/i.test(text) ? 409 : 500; throw e;
}
// nft only reads regular files, so rules go through one that nobody else can touch.
async function load(text, { check = false } = {}) {
  const f = writeFile(`load-${crypto.randomBytes(4).toString('hex')}.nft`, text);
  try { await nft([...(check ? ['-c'] : []), '-f', f]); } finally { fs.rmSync(f, { force: true }); }
}
const problem = () => nft(['list', 'tables']).then(() => null, (e) => e.message);
const wipe = (table) => `add table inet ${table}\ndelete table inet ${table}\n`; // works whether it exists or not

// ---------------------------------------------------------------- Host Access Control
const cleanIp = (ip) => { const s = String(ip || '').replace(/^::ffff:(?=\d+\.)/i, ''); return net.isIP(s) && !s.includes('%') ? s : ''; };
function hostRules({ rules, admins }, ssh, mark) {
  const L = [`table inet cp_host {`, ' chain input {', '  type filter hook input priority filter - 10; policy accept;'];
  if (mark) L.push(`  counter comment "cp-${mark}"`);
  L.push('  iifname "lo" accept', '  ct state established,related accept', '  meta l4proto ipv6-icmp accept', '  udp dport 68 accept');
  // The panel stays open to whoever set these rules, whatever the rules say.
  for (const ip of admins) L.push(`  ${cidr.isV6(ip) ? 'ip6' : 'ip'} saddr ${ip} tcp dport { ${PANEL_PORTS.join(', ')} } accept`);
  for (const r of rules) {
    const srcs = r.source === 'any' ? [''] : cidr.parse(r.source).map((c) => `${cidr.isV6(c) ? 'ip6' : 'ip'} saddr ${c} `);
    const s = r.service === 'ssh' ? { tcp: ssh.join(', ') } : r.service === 'custom' ? { tcp: r.port, udp: r.port } : SERVICES[r.service];
    const what = r.service === 'all' ? [''] : ['tcp', 'udp'].filter((p) => s[p]).map((p) => `${p} dport { ${s[p]} } `);
    for (const a of srcs) for (const b of what) L.push(`  ${a}${b}counter ${r.action === 'allow' ? 'accept' : 'drop'}`);
  }
  L.push(' }', '}');
  return `${wipe('cp_host')}${L.join('\n')}\n`;
}
const sshPorts = async () => (await require('./security-server').sshPorts()).ports;
const confirmed = (store) => store.setting('host_access', { rules: [], admins: [] });
const textOf = async (c, mark) => (c.rules.length ? hostRules(c, await sshPorts(), mark) : wipe('cp_host'));
function writeFile(name, text) { fs.mkdirSync(DIR, { recursive: true, mode: 0o700 }); const f = path.join(DIR, name); fs.writeFileSync(`${f}.new`, text, { mode: 0o600 }); fs.renameSync(`${f}.new`, f); return f; }
async function disarm() { await run('systemctl', ['stop', `${UNIT}.timer`]); await run('systemctl', ['reset-failed', `${UNIT}.service`]); }
function pending(store) { const p = store.setting('host_access_pending', null); return p && p.until > Date.now() ? p : null; }

// ---------------------------------------------------------------- SMTP Restrictions
const SMTP_PORTS = '25, 465, 587';
function smtpRules() {
  const uids = ['root', 'postfix'].map((u) => linux.ids(u)).filter(Boolean).map((i) => i.uid);
  return `${wipe('cp_smtp')}table inet cp_smtp {\n chain output {\n  type filter hook output priority filter; policy accept;\n  oifname "lo" accept\n  tcp dport { ${SMTP_PORTS} } meta skuid { ${[...new Set(uids)].join(', ')} } accept\n  tcp dport { ${SMTP_PORTS} } counter reject with tcp reset\n }\n}\n`;
}

const ruleS = v.obj({
  action: v.oneOf(['allow', 'deny']), source: v.str({ min: 1, max: 100, lower: true }), service: v.oneOf(Object.keys(SERVICES)),
  port: v.optional(v.str({ re: /^\d{1,5}(-\d{1,5})?$/ }), ''), comment: v.optional(v.str({ max: 100 }), ''),
});
const ops = {
  'hostaccess.get': {
    role: 'root', read: true, schema: v.obj({}),
    async handler(_, { store, actor }) {
      const p = pending(store); const c = confirmed(store);
      return { problem: await problem(), rules: c.rules, admins: c.admins, pending: p && { rules: p.rules, until: p.until, id: p.id }, now: Date.now(), yourIp: cleanIp(actor.ip), wait: WAIT,
        services: Object.entries(SERVICES).map(([id, s]) => ({ id, label: s.label })), sshPorts: await sshPorts() };
    },
  },
  // Applies the rules for a trial. A systemd timer, armed before anything changes, puts the previous rules back
  // unless hostaccess.confirm arrives in time. It does not depend on the panel, so a crash or a lock-out ends the same way.
  'hostaccess.apply': {
    role: 'root', schema: v.obj({ rules: v.arr(ruleS, { max: 200 }) }),
    async handler({ rules }, { store, actor, httpError }) {
      rules.forEach((r, i) => {
        const bad = (m, f) => Object.assign(httpError(400, `Rule ${i + 1}: ${m}`), { field: `rules[${i}].${f}` });
        if (r.source !== 'any') { const c = cidr.parse(r.source); if (!c) throw bad(`"${r.source}" is not an address, range or CIDR block`, 'source'); if (c.length > 64) throw bad('that range needs too many entries, use a CIDR block', 'source'); }
        if (r.service === 'custom') { const [a, b = a] = r.port.split('-').map(Number); if (!a || a > 65535 || b > 65535 || b < a) throw bad('enter a port from 1 to 65535, or a range', 'port'); } else r.port = '';
      });
      if (pending(store)) throw httpError(409, 'Other rules are waiting for confirmation. Keep or undo them first.');
      const me = cleanIp(actor.ip); const id = crypto.randomBytes(8).toString('hex');
      const next = { rules, admins: me ? [me] : [] };
      const text = await textOf(next, id);
      await load(text, { check: true });
      const back = writeFile('rollback.nft', await textOf(confirmed(store)));
      await disarm();
      const t = await run('systemd-run', [`--unit=${UNIT}`, `--on-active=${WAIT}s`, '--timer-property=AccuracySec=1s', '--collect', '/usr/sbin/nft', '-f', back]);
      if (!t.ok) throw httpError(500, `The automatic undo could not be set up, so nothing was changed: ${(t.stderr || t.stdout).trim().split('\n')[0]}`);
      store.setSetting('host_access_pending', { ...next, id, until: Date.now() + WAIT * 1000 });
      try { await load(text); } catch (e) { store.setSetting('host_access_pending', null); await disarm(); throw e; }
      return { id, until: Date.now() + WAIT * 1000, now: Date.now() };
    },
  },
  'hostaccess.confirm': {
    role: 'root', schema: v.obj({ id: v.str({ re: /^[a-f0-9]{16}$/ }) }),
    async handler({ id }, { store, httpError }) {
      const p = store.setting('host_access_pending', null); const late = httpError(409, 'Too late: the previous rules were already put back.');
      if (!p || p.id !== id) throw late;
      await disarm();
      // The timer may have fired a moment ago: the trial rules carry their id, so look for it.
      const live = p.rules.length ? await run('nft', ['list', 'table', 'inet', 'cp_host']) : { stdout: p.until > Date.now() ? `cp-${id}` : '' };
      if (!live.stdout.includes(`cp-${id}`)) { store.setSetting('host_access_pending', null); await restore(store); throw late; }
      store.setSetting('host_access', { rules: p.rules, admins: p.admins }); store.setSetting('host_access_pending', null);
    },
  },
  'hostaccess.revert': {
    role: 'root', schema: v.obj({}),
    async handler(_, { store }) { await restore(store); await disarm(); store.setSetting('host_access_pending', null); },
  },

  'smtprestrict.get': {
    role: 'root', read: true, schema: v.obj({}),
    async handler(_, { store }) {
      const r = await run('nft', ['list', 'table', 'inet', 'cp_smtp']); const m = r.stdout.match(/counter packets (\d+)/);
      return { problem: await problem(), enabled: store.setting('smtp_restrictions', false), active: r.ok, blocked: m ? Number(m[1]) : 0 };
    },
  },
  'smtprestrict.set': {
    role: 'root', schema: v.obj({ enabled: v.bool() }),
    async handler({ enabled }, { store }) { await load(enabled ? smtpRules() : wipe('cp_smtp')); store.setSetting('smtp_restrictions', enabled); },
  },
};
async function restore(store) { await load(await textOf(confirmed(store))); }

// Rules live in the kernel only: load the confirmed ones when the agent starts (also ends an unconfirmed trial).
function start({ store }) {
  (async () => {
    if (confirmed(store).rules.length || store.setting('host_access_pending', null)) { await restore(store); await disarm(); store.setSetting('host_access_pending', null); }
    if (store.setting('smtp_restrictions', false)) await load(smtpRules());
  })().catch((e) => console.error('[firewall]', e.message));
}

module.exports = { ops, start, hostRules, smtpRules };
