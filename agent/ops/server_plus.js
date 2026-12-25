'use strict';
// Forceful reboot, IP Migration Wizard, moving accounts between disks and the server's monitoring history.
const fs = require('fs');
const net = require('net');
const os = require('os');
const v = require('../../shared/validate');
const { run } = require('../../shared/exec');
const dns = require('../lib/dns');
const hd = require('../lib/homedisk');
const paths = require('../paths');
const { serialize } = require('../lib/safeconf');
const { notify } = require('../lib/notify');

const schema = `CREATE TABLE IF NOT EXISTS system_samples (time INTEGER PRIMARY KEY, cpu REAL NOT NULL, iowait REAL NOT NULL, mem REAL NOT NULL, swap REAL NOT NULL, load REAL NOT NULL,
  disk REAL NOT NULL, rx REAL NOT NULL, tx REAL NOT NULL, dread REAL NOT NULL, dwrite REAL NOT NULL);
CREATE TABLE IF NOT EXISTS home_moves (id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, disk TEXT NOT NULL, started INTEGER NOT NULL, finished INTEGER, ok INTEGER, log TEXT NOT NULL DEFAULT '');`;
const bad = (msg, field, status = 400) => Object.assign(new Error(msg), { status, field });
const ip4 = (x, p) => { const s = v.str({ max: 15 })(x, p); if (!net.isIPv4(s)) throw new v.ValidationError(p, 'must be an IPv4 address'); return s; };

// ---------------------------------------------------------------- monitoring
let prev = null;
function counters() {
  const c = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1, 9).map(Number); // user nice system idle iowait irq softirq steal
  let rx = 0; let tx = 0;
  for (const l of fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2)) {
    const [name, rest] = l.split(':'); if (!rest || !/^(e|wl|ww|bond|venet)/.test(name.trim())) continue;
    const f = rest.trim().split(/\s+/).map(Number); rx += f[0]; tx += f[8];
  }
  let dr = 0; let dw = 0;
  for (const l of fs.readFileSync('/proc/diskstats', 'utf8').split('\n')) { const f = l.trim().split(/\s+/); if (/^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/.test(f[2] || '')) { dr += Number(f[5]) * 512; dw += Number(f[9]) * 512; } }
  return { at: Date.now(), total: c.reduce((a, b) => a + b, 0), idle: c[3], wait: c[4], rx, tx, dr, dw };
}
function sample(store) {
  const c = counters(); const p = prev; prev = c; if (!p) return;
  const secs = (c.at - p.at) / 1000; const total = c.total - p.total; if (secs <= 0 || total <= 0) return;
  const rate = (k) => Math.max(0, (c[k] - p[k]) / secs); const pct = (a, b) => (b ? Math.max(0, Math.min(100, a / b * 100)) : 0);
  const m = Object.fromEntries(fs.readFileSync('/proc/meminfo', 'utf8').split('\n').map((l) => l.split(/:\s+/)).filter((x) => x[1]).map(([k, x]) => [k, parseInt(x, 10)]));
  const d = fs.statfsSync(paths.homeBase);
  store.run('INSERT OR REPLACE INTO system_samples VALUES (?,?,?,?,?,?,?,?,?,?,?)', c.at, pct(total - (c.idle - p.idle) - (c.wait - p.wait), total), pct(c.wait - p.wait, total),
    pct(m.MemTotal - m.MemAvailable, m.MemTotal), pct(m.SwapTotal - m.SwapFree, m.SwapTotal), os.loadavg()[0], pct(d.blocks - d.bfree, d.blocks - d.bfree + d.bavail), rate('rx'), rate('tx'), rate('dr'), rate('dw'));
}

// ---------------------------------------------------------------- IP migration
const shared = (store) => store.setting('shared_ip', require('./system').primaryIp());
async function plan(store, pairs) {
  const map = new Map();
  for (const { from, to } of pairs) {
    if (from === to) throw bad(`${from} is on both sides`, 'pairs'); if (map.has(from)) throw bad(`${from} is listed twice`, 'pairs');
    map.set(from, to);
  }
  const have = await require('./ip').overview(store); const warn = [];
  for (const to of new Set(map.values())) {
    const a = have.find((x) => x.ip === to);
    if (!a || a.missing) warn.push(`${to} is not on this server yet. Add it, or go on only if your provider forwards it to this server.`);
    else if (a.reserved) throw bad(`${to} is reserved`, 'pairs', 409);
  }
  const s = shared(store); const move = (x) => (map.has(x) ? map.get(x) : x);
  const accounts = store.all('SELECT username, domain, ip FROM accounts ORDER BY domain').map((a) => ({ ...a, now: a.ip || s })).filter((a) => map.has(a.now)).map((a) => ({ username: a.username, domain: a.domain, own: a.ip, from: a.now, to: move(a.now) }));
  const spf = (t) => t.split(' ').map((w) => w.replace(/^([+?~-]?ip4:)(.*)$/, (_, k, x) => k + move(x))).join(' ');
  const records = store.all("SELECT * FROM dns_records WHERE type IN ('A','TXT')").map((r) => ({ id: r.id, zone: r.zone, name: r.name, type: r.type, from: r.value, to: r.type === 'A' ? move(r.value) : /^v=spf1 /.test(r.value) ? spf(r.value) : r.value })).filter((r) => r.from !== r.to);
  return { map, accounts, records, warn, shared: map.has(s) ? { from: s, to: move(s) } : null, move };
}

// ---------------------------------------------------------------- moving homes
const moving = new Map(); // account -> row id
const nameS = v.str({ re: v.RE.username });
const pairsS = v.arr(v.obj({ from: ip4, to: ip4 }), { min: 1, max: 100 });

const ops = {
  'server.forceReboot': {
    role: 'root', schema: v.obj({ confirm: v.str({ max: 253 }) }),
    async handler({ confirm }, { store, actor }) {
      if (confirm !== os.hostname()) throw bad('Type the server hostname exactly to confirm', 'confirm');
      await Promise.race([notify(store, 'reboot', { subject: 'The server is being restarted by force', body: `Requested by ${actor.name} from ${actor.ip || 'the command line'}.` }), new Promise((r) => setTimeout(r, 5000))]);
      // Services are killed instead of stopped; systemd still writes and unmounts the disks.
      setTimeout(() => { run('sync', [], { timeout: 10000 }).then(() => run('systemctl', ['reboot', '--force'])).then((r) => { if (!r.ok) console.error('[cpd] reboot:', r.stderr); }); }, 2000);
      return { seconds: 2 };
    },
  },

  'monitor.history': {
    role: 'root', read: true, schema: v.obj({ hours: v.optional(v.int({ min: 1, max: 744 }), 24) }),
    handler({ hours }, { store }) {
      const from = Date.now() - hours * 3600000; const step = Math.max(60000, Math.ceil(hours * 3600000 / 240));
      const avg = ['cpu', 'iowait', 'mem', 'swap', 'load', 'disk', 'rx', 'tx', 'dread', 'dwrite'].map((k) => `AVG(${k}) ${k}`).join(', ');
      return { step, cores: os.cpus().length, points: store.all(`SELECT (time / ${step}) * ${step} t, ${avg}, MAX(cpu) cpu_max FROM system_samples WHERE time >= ? GROUP BY time / ${step} ORDER BY t`, from) };
    },
  },

  'ipmigrate.preview': {
    role: 'root', read: true, schema: v.obj({ pairs: pairsS }),
    async handler({ pairs }, { store }) { const p = await plan(store, pairs); return { accounts: p.accounts, records: p.records, warnings: p.warn, shared: p.shared }; },
  },
  'ipmigrate.run': {
    role: 'root', schema: v.obj({ pairs: pairsS, force: v.optional(v.bool(), false) }), target: (a) => a.pairs.map((p) => `${p.from}>${p.to}`).join(' ').slice(0, 200),
    handler({ pairs, force }, { store }) {
      return serialize(async () => {
        const p = await plan(store, pairs); if (p.warn.length && !force) throw bad(p.warn.join(' '), 'pairs', 409);
        const zones = [...new Set(p.records.map((r) => r.zone))]; const resellers = store.all('SELECT * FROM reseller_ips');
        const oldShared = store.setting('shared_ip', null);
        const putResellers = (list) => { store.run('DELETE FROM reseller_ips'); for (const r of list) store.run('INSERT INTO reseller_ips (username, ip, shared) VALUES (?,?,?) ON CONFLICT(username, ip) DO UPDATE SET shared = MAX(shared, excluded.shared)', r.username, r.ip, r.shared); };
        store.tx(() => {
          for (const a of p.accounts) if (a.own) store.run('UPDATE accounts SET ip = ? WHERE username = ?', a.to, a.username);
          for (const r of p.records) store.run('UPDATE dns_records SET value = ? WHERE id = ?', r.to, r.id);
          putResellers(resellers.map((r) => ({ ...r, ip: p.move(r.ip) })));
          if (p.shared) store.setSetting('shared_ip', p.shared.to);
        });
        try { for (const z of zones) await dns.writeZone(store, z); } catch (e) {
          store.tx(() => {
            for (const a of p.accounts) if (a.own) store.run('UPDATE accounts SET ip = ? WHERE username = ?', a.own, a.username);
            for (const r of p.records) store.run('UPDATE dns_records SET value = ? WHERE id = ?', r.from, r.id);
            putResellers(resellers); if (p.shared) { if (oldShared) store.setSetting('shared_ip', oldShared); else store.run("DELETE FROM settings WHERE key = 'shared_ip'"); }
          });
          for (const z of zones) await dns.writeZone(store, z).catch(() => {});
          throw bad(`Nothing was changed: ${e.message}`);
        }
        return { accounts: p.accounts.length, records: p.records.length, zones: zones.length, shared: p.shared };
      });
    },
  },

  'homes.list': {
    role: 'root', read: true, schema: v.obj({}),
    async handler(_, { store }) {
      return { disks: await hd.targets(), accounts: store.all('SELECT username, domain, disk_used FROM accounts ORDER BY username').map((a) => { const p = hd.placeOf(a.username); return { ...a, place: p, moving: moving.has(a.username), offline: !!p && !hd.mounted(hd.homeOf(a.username)) }; }),
        moves: store.all('SELECT * FROM home_moves ORDER BY id DESC LIMIT 30') };
    },
  },
  'homes.move': {
    role: 'root', schema: v.obj({ username: nameS, disk: v.str({ min: 1, max: 200 }) }), target: (a) => `${a.username} ${a.disk}`,
    async handler({ username, disk }, { store, httpError }) {
      if (!store.get('SELECT 1 FROM accounts WHERE username = ?', username)) throw httpError(404, 'No such account');
      if (moving.size) throw httpError(409, 'Another account is being moved. Wait until it is done.');
      if (!(await hd.targets()).some((t) => t.id === disk)) throw bad('Choose one of the listed disks', 'disk');
      const id = Number(store.run('INSERT INTO home_moves (account, disk, started) VALUES (?,?,?)', username, disk, Date.now()).lastInsertRowid); moving.set(username, id);
      const log = (l) => store.run('UPDATE home_moves SET log = log || ? WHERE id = ?', `${new Date().toLocaleTimeString('en-GB')} ${l}\n`, id);
      hd.move(username, disk, log).then(() => 1, (e) => { log(`Not moved: ${e.message}`); return 0; }).then((ok) => { moving.delete(username); store.run('UPDATE home_moves SET finished = ?, ok = ? WHERE id = ?', Date.now(), ok, id); }).catch((e) => console.error('[cpd] move:', e.message));
      return { id };
    },
  },
};
function start({ store }) {
  store.run("UPDATE home_moves SET finished = ?, ok = 0, log = log || 'The panel was restarted during the move.\n' WHERE finished IS NULL", Date.now());
  const tick = () => { try { sample(store); } catch (e) { console.error('[cpd] monitor:', e.message); } };
  tick(); setInterval(tick, 60000).unref();
  setInterval(() => store.run('DELETE FROM system_samples WHERE time < ?', Date.now() - 31 * 86400000), 6 * 3600000).unref();
}

module.exports = { ops, schema, start, busy: (user) => moving.has(user) };
