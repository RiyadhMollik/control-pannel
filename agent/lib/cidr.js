'use strict';
// IP address, range and CIDR parsing for the IP Blocker, Host Access Control and API token rules.
const net = require('net');

function toBig(ip) {
  if (net.isIPv4(ip)) return { v: 4, n: ip.split('.').reduce((a, x) => a * 256n + BigInt(x), 0n) };
  if (!net.isIPv6(ip) || ip.includes('%')) return null;
  let s = ip;
  const m = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (m) { const p = m[2].split('.').map(Number); s = `${m[1]}${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`; }
  const [a, b] = s.split('::'); const l = a ? a.split(':') : []; const r = b ? b.split(':') : [];
  const parts = s.includes('::') ? [...l, ...Array(8 - l.length - r.length).fill('0'), ...r] : l;
  return { v: 6, n: parts.reduce((x, h) => (x << 16n) | BigInt(parseInt(h || '0', 16)), 0n) };
}
function fromBig(v, n) {
  if (v === 4) return [24n, 16n, 8n, 0n].map((s) => String((n >> s) & 255n)).join('.');
  const h = []; for (let i = 7n; i >= 0n; i--) h.push(((n >> (i * 16n)) & 0xffffn).toString(16));
  return new URL(`http://[${h.join(':')}]/`).hostname.slice(1, -1);
}
const bits = (v) => (v === 4 ? 32 : 128);

// "1.2.3.4", "1.2.3.0/24", "1.2.3.4-1.2.3.9", "1.2.3.4-9", "1.2.3." -> list of CIDRs, or null if invalid.
function parse(text) {
  const s = String(text).trim().toLowerCase();
  let m = s.match(/^(\d{1,3}(?:\.\d{1,3}){0,2})\.$/);
  if (m) { const p = m[1].split('.'); return parse(`${[...p, 0, 0, 0].slice(0, 4).join('.')}/${p.length * 8}`); }
  m = s.match(/^([^/]+)\/(\d{1,3})$/);
  if (m) {
    const a = toBig(m[1]); const len = Number(m[2]); if (!a || len > bits(a.v)) return null;
    const host = BigInt(bits(a.v) - len); return [`${fromBig(a.v, (a.n >> host) << host)}/${len}`];
  }
  m = s.match(/^(\S+?)\s*-\s*(\S+)$/);
  if (m) {
    const a = toBig(m[1]); if (!a) return null;
    const b = toBig(a.v === 4 && /^\d{1,3}$/.test(m[2]) ? m[1].replace(/\d+$/, m[2]) : m[2]);
    if (!b || b.v !== a.v || b.n < a.n) return null;
    const out = []; let cur = a.n;
    while (cur <= b.n) {
      let k = 0n; const w = BigInt(bits(a.v));
      while (k < w && ((cur >> k) & 1n) === 0n && cur + (1n << (k + 1n)) - 1n <= b.n) k++;
      out.push(`${fromBig(a.v, cur)}/${w - k}`); cur += 1n << k;
    }
    return out;
  }
  const a = toBig(s); return a ? [`${fromBig(a.v, a.n)}/${bits(a.v)}`] : null;
}
function contains(cidr, ip) {
  const [base, len] = cidr.split('/'); const a = toBig(base); const b = toBig(String(ip).replace(/^::ffff:(?=\d+\.)/i, ''));
  if (!a || !b || a.v !== b.v) return false;
  const host = BigInt(bits(a.v) - Number(len)); return (a.n >> host) === (b.n >> host);
}
const isV6 = (cidr) => cidr.includes(':');

module.exports = { parse, contains, isV6 };
