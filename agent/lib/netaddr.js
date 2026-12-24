'use strict';
// IP addresses of this server. Addresses added in the panel are kept in the panel database and put on the
// interface by the agent (at start and every minute), so the network configuration files are never touched and a
// mistake can always be undone by a restart without the agent.
const dgram = require('dgram');
const net = require('net');
const { run, must } = require('../../shared/exec');

const bad = (msg, field) => Object.assign(new Error(msg), { status: 400, field });
const toInt = (ip) => ip.split('.').reduce((n, x) => n * 256 + Number(x), 0);
const toIp = (n) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join('.');

async function json(args) { const r = await must('ip', ['-j', ...args]); return r.stdout.trim() ? JSON.parse(r.stdout) : []; }
async function addresses() {
  const out = [];
  for (const i of await json(['addr', 'show'])) {
    if (!i.ifname || i.link_type === 'loopback') continue;
    for (const a of i.addr_info || []) if (a.local && a.scope === 'global') out.push({ ip: a.local, prefix: a.prefixlen, iface: i.ifname, family: a.family === 'inet6' ? 6 : 4, dynamic: !!a.dynamic });
  }
  return out;
}
// The addresses the server itself uses to reach the internet: these can never be removed.
async function primaries() {
  const out = [];
  for (const [f, to] of [['-4', '192.0.2.1'], ['-6', '2001:db8::1']]) {
    const r = await run('ip', ['-j', f, 'route', 'get', to]);
    try { const [x] = JSON.parse(r.stdout); if (x.prefsrc) out.push({ ip: x.prefsrc, iface: x.dev }); } catch { /* no route */ }
  }
  if (!out.length) { const [a] = await addresses(); if (a) out.push({ ip: a.ip, iface: a.iface }); }
  return out;
}

// Does another machine on the same network use this address? Sending any packet makes the kernel ask for its
// hardware address, which works without extra tools and also finds machines that ignore ping.
async function answers(ip) {
  const r = await run('ip', ['-j', 'route', 'get', ip]);
  let route; try { [route] = JSON.parse(r.stdout); } catch { return false; }
  if (!route || route.gateway || route.type === 'local') return false; // not on this network: nothing to clash with
  await new Promise((done) => { const s = dgram.createSocket(net.isIPv6(ip) ? 'udp6' : 'udp4'); s.on('error', () => { s.close(); done(); }); s.send('', 9, ip, () => { s.close(); done(); }); });
  await new Promise((done) => setTimeout(done, 1200));
  const n = await run('ip', ['-j', 'neigh', 'show', ip]);
  try { return JSON.parse(n.stdout).some((x) => x.lladdr && !(x.state || []).includes('FAILED')); } catch { return false; }
}

const RESERVED4 = [['0.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16], ['224.0.0.0', 4], ['240.0.0.0', 4]];
const never = new net.BlockList(); for (const [a, n] of RESERVED4) never.addSubnet(a, n, 'ipv4');
for (const [a, n] of [['::', 128], ['::1', 128], ['fe80::', 10], ['ff00::', 8]]) never.addSubnet(a, n, 'ipv6');
// "192.0.2.5", "192.0.2.5-9", "192.0.2.5-192.0.2.9" or one IPv6 address -> list of addresses
function expand(text) {
  const t = text.replace(/\s+/g, '');
  let list;
  const m = t.match(/^((?:\d{1,3}\.){3}\d{1,3})-((?:\d{1,3}\.){3}\d{1,3}|\d{1,3})$/);
  if (m) {
    const end = m[2].includes('.') ? m[2] : `${m[1].split('.').slice(0, 3).join('.')}.${m[2]}`;
    if (!net.isIPv4(m[1]) || !net.isIPv4(end)) throw bad('That is not a valid address range', 'addresses');
    const a = toInt(m[1]); const b = toInt(end);
    if (b < a) throw bad('The range ends before it starts', 'addresses');
    if (b - a > 255) throw bad('Add at most 256 addresses at once', 'addresses');
    list = []; for (let i = a; i <= b; i++) list.push(toIp(i));
  } else if (net.isIP(t)) list = [net.isIPv6(t) ? new URL(`http://[${t}]`).hostname.slice(1, -1) : t];
  else throw bad('Enter an address, or a range such as 192.0.2.10-20', 'addresses');
  for (const ip of list) if (never.check(ip, net.isIPv4(ip) ? 'ipv4' : 'ipv6')) throw bad(`${ip} cannot be used as a server address`, 'addresses');
  return list;
}
const add = (a) => must('ip', ['addr', 'add', `${a.ip}/${a.prefix}`, 'dev', a.iface]);
const del = (a) => must('ip', ['addr', 'del', `${a.ip}/${a.prefix}`, 'dev', a.iface]);
async function reapply(store) {
  const want = store.all('SELECT * FROM panel_ips');
  if (!want.length) return 'No added addresses';
  const have = new Set((await addresses()).map((a) => a.ip));
  const missing = want.filter((a) => !have.has(a.ip)); const failed = [];
  for (const a of missing) await add(a).catch((e) => failed.push(`${a.ip}: ${e.message}`));
  if (failed.length) throw new Error(failed.join('; '));
  return missing.length ? `Put back ${missing.map((a) => a.ip).join(', ')}` : 'All added addresses are in place';
}
const schema = `CREATE TABLE IF NOT EXISTS panel_ips (ip TEXT PRIMARY KEY, prefix INTEGER NOT NULL, iface TEXT NOT NULL, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS reserved_ips (ip TEXT PRIMARY KEY, reason TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL);`;

module.exports = { answers, addresses, primaries, expand, add, del, reapply, schema };
