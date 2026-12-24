'use strict';
// Small QR Code encoder (byte mode, error correction level M, versions 1-14), so the two-factor secret
// never has to leave the server to be drawn. encode(text) -> array of strings of '0'/'1', one per row.
// Per version: [error correction codewords per block, [blocks, data codewords per block], ...]
const M = [null, [10, [1, 16]], [16, [1, 28]], [26, [1, 44]], [18, [2, 32]], [24, [2, 43]], [16, [4, 27]], [18, [4, 31]],
  [22, [2, 38], [2, 39]], [22, [3, 36], [2, 37]], [26, [4, 43], [1, 44]], [30, [1, 50], [4, 51]], [22, [6, 36], [2, 37]],
  [22, [8, 37], [1, 38]], [24, [4, 40], [5, 41]]];
const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50], [6, 30, 54], [6, 32, 58], [6, 34, 62], [6, 26, 46, 66]];

const EXP = []; const LOG = [];
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; }
const mul = (a, b) => (a && b ? EXP[(LOG[a] + LOG[b]) % 255] : 0);
function ecc(data, n) {
  let g = [1];
  for (let i = 0; i < n; i++) { const next = Array(g.length + 1).fill(0); g.forEach((c, j) => { next[j] ^= c; next[j + 1] ^= mul(c, EXP[i]); }); g = next; }
  const rem = [...data, ...Array(n).fill(0)];
  for (let i = 0; i < data.length; i++) { const f = rem[i]; if (f) for (let j = 0; j < g.length; j++) rem[i + j] ^= mul(g[j], f); }
  return rem.slice(data.length);
}
function bch(value, poly, len) { let r = value << len; const top = 31 - Math.clz32(poly); for (let i = 31 - Math.clz32(r || 1); i >= top; i = 31 - Math.clz32(r || 1)) r ^= poly << (i - top); return (value << len) | r; }
const MASKS = [(r, c) => (r + c) % 2, (r) => r % 2, (r, c) => c % 3, (r, c) => (r + c) % 3, (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2,
  (r, c) => ((r * c) % 2) + ((r * c) % 3), (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2, (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2];

function codewords(bytes) {
  let ver = 1; let cap;
  for (; ; ver++) {
    if (ver >= M.length) throw new Error('Text too long for a QR code');
    cap = M[ver].slice(1).reduce((s, [n, d]) => s + n * d, 0);
    if (bytes.length + (ver < 10 ? 2 : 3) <= cap) break;
  }
  let bitsOut = '0100' + bytes.length.toString(2).padStart(ver < 10 ? 8 : 16, '0');
  for (const b of bytes) bitsOut += b.toString(2).padStart(8, '0');
  bitsOut += '0'.repeat(Math.min(4, cap * 8 - bitsOut.length)); bitsOut += '0'.repeat((8 - (bitsOut.length % 8)) % 8);
  const data = bitsOut.match(/.{8}/g).map((x) => parseInt(x, 2));
  for (let i = 0; data.length < cap; i++) data.push(i % 2 ? 0x11 : 0xec);
  const blocks = []; let p = 0;
  for (const [n, d] of M[ver].slice(1)) for (let i = 0; i < n; i++) { blocks.push(data.slice(p, p + d)); p += d; }
  const ec = blocks.map((b) => ecc(b, M[ver][0])); const out = [];
  for (let i = 0; i < Math.max(...blocks.map((b) => b.length)); i++) for (const b of blocks) if (i < b.length) out.push(b[i]);
  for (let i = 0; i < M[ver][0]; i++) for (const e of ec) out.push(e[i]);
  return { ver, out };
}
function penalty(m) {
  const n = m.length; let s = 0; let dark = 0;
  const lines = [...m.map((r) => r.join('')), ...m.map((_, c) => m.map((r) => r[c]).join(''))];
  for (const l of lines) {
    for (const run of l.match(/0{5,}|1{5,}/g) || []) s += run.length - 2;
    for (let i = 0; i + 11 <= n; i++) { const x = l.slice(i, i + 11); if (x === '10111010000' || x === '00001011101') s += 40; }
  }
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) { dark += m[r][c]; if (r && c && m[r][c] === m[r - 1][c] && m[r][c] === m[r][c - 1] && m[r][c] === m[r - 1][c - 1]) s += 3; }
  return s + Math.floor(Math.abs((dark * 20) / (n * n) - 10)) * 10;
}
function encode(text) {
  const { ver, out } = codewords([...Buffer.from(text, 'utf8')]);
  const n = 17 + 4 * ver; const base = Array.from({ length: n }, () => Array(n).fill(null));
  const finder = (r0, c0) => { for (let r = -1; r < 8; r++) for (let c = -1; c < 8; c++) { if (base[r0 + r] === undefined || base[r0 + r][c0 + c] === undefined) continue; const d = Math.max(Math.abs(r - 3), Math.abs(c - 3)); base[r0 + r][c0 + c] = d === 2 || d === 4 ? 0 : 1; } };
  finder(0, 0); finder(0, n - 7); finder(n - 7, 0);
  for (const r of ALIGN[ver]) for (const c of ALIGN[ver]) if (base[r][c] === null) for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) base[r + i][c + j] = Math.max(Math.abs(i), Math.abs(j)) === 1 ? 0 : 1;
  for (let i = 8; i < n - 8; i++) { base[6][i] = 1 - (i % 2); base[i][6] = 1 - (i % 2); }
  // Format and version areas are reserved now and filled per mask.
  const fmt = [[], []];
  for (let i = 0; i < 15; i++) { fmt[0].push(i < 6 ? [i, 8] : i < 8 ? [i + 1, 8] : i === 8 ? [8, 7] : [8, 14 - i]); fmt[1].push(i < 8 ? [8, n - 1 - i] : [n - 15 + i, 8]); }
  for (const l of fmt) for (const [r, c] of l) base[r][c] = 0;
  base[n - 8][8] = 1;
  if (ver >= 7) { const v = bch(ver, 0x1f25, 12); for (let i = 0; i < 18; i++) { const b = (v >> i) & 1; base[Math.floor(i / 3)][n - 11 + (i % 3)] = b; base[n - 11 + (i % 3)][Math.floor(i / 3)] = b; } }
  const cells = [];
  for (let c = n - 1, up = true; c > 0; c -= 2, up = !up) { if (c === 6) c--; for (let i = 0; i < n; i++) { const r = up ? n - 1 - i : i; for (const x of [c, c - 1]) if (base[r][x] === null) cells.push([r, x]); } }
  let best = null;
  MASKS.forEach((fn, k) => {
    const m = base.map((r) => [...r]);
    cells.forEach(([r, c], i) => { const b = i >> 3 < out.length ? (out[i >> 3] >> (7 - (i & 7))) & 1 : 0; m[r][c] = fn(r, c) === 0 ? b ^ 1 : b; });
    const f = bch(k, 0x537, 10) ^ 0x5412; // level M = 00
    for (const l of fmt) l.forEach(([r, c], i) => { m[r][c] = (f >> i) & 1; });
    m[n - 8][8] = 1;
    const p = penalty(m); if (!best || p < best.p) best = { p, m };
  });
  return best.m.map((r) => r.join(''));
}

module.exports = { encode };
