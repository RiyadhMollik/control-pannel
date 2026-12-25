'use strict';
// Plugins and themes. A plugin is one page of its own, shown in a sandboxed frame without access to the panel's session;
// it can only ask the panel to run the operations named in its plugin.json, which root sees before installing it, and
// always with the rights of the person using it. A theme is a set of colours. Neither runs anything as root.
const v = require('../../shared/validate');
const pkg = require('../lib/pkgfile');

const schema = 'CREATE TABLE IF NOT EXISTS plugins (id TEXT PRIMARY KEY, kind TEXT NOT NULL, manifest TEXT NOT NULL, page TEXT NOT NULL DEFAULT \'\', enabled INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL);';
const COLORS = ['bg', 'panel', 'panel-head', 'border', 'border-strong', 'text', 'muted', 'link', 'link-hover', 'primary', 'primary-hover', 'focus', 'ok', 'ok-bg', 'warn', 'warn-bg', 'err', 'err-bg', 'info-bg'];
const BUILTIN = [
  { id: 'ocean', name: 'Ocean', base: 'light', colors: { bg: '#e8f3f6', 'panel-head': '#eef7f9', border: '#c4dde4', link: '#00607a', 'link-hover': '#00485c', primary: '#00607a', 'primary-hover': '#00485c' } },
  { id: 'forest', name: 'Forest', base: 'light', colors: { bg: '#eef4ec', 'panel-head': '#f3f8f1', border: '#cfdfca', link: '#1f6335', 'link-hover': '#154825', primary: '#1f6335', 'primary-hover': '#154825' } },
  { id: 'midnight', name: 'Midnight', base: 'dark', colors: { bg: '#000000', panel: '#0d1117', 'panel-head': '#161b22', border: '#30363d' } },
  { id: 'contrast', name: 'High Contrast', base: 'light', colors: { bg: '#ffffff', 'panel-head': '#ffffff', border: '#000000', 'border-strong': '#000000', text: '#000000', muted: '#222222', link: '#0000c8', 'link-hover': '#00007a', primary: '#0000c8', 'primary-hover': '#00007a' } },
];
const BASE = { light: { bg: '#f1f3f8', panel: '#ffffff', text: '#232a4d', muted: '#586080', link: '#003da6', primary: '#003da6' }, dark: { bg: '#121826', panel: '#1c2436', text: '#e1e6f3', muted: '#a3adc6', link: '#8ab8ff', primary: '#2b62cf' } };
const lum = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)).reduce((s, x, i) => s + x * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const ID = /^[a-z][a-z0-9-]{1,29}$/; const clean = (s, n) => String(s || '').replace(/[\x00-\x1f<>]/g, '').trim().slice(0, n);
const rowsOf = (store, kind) => store.all('SELECT id, kind, manifest, enabled, created FROM plugins WHERE kind = ? ORDER BY id', kind).map((r) => ({ ...JSON.parse(r.manifest), id: r.id, enabled: !!r.enabled, created: r.created }));

function readTheme(m) {
  const colors = {}; const base = m.base === 'dark' ? 'dark' : 'light';
  for (const [k, c] of Object.entries(m.colors && typeof m.colors === 'object' ? m.colors : {})) { if (!COLORS.includes(k)) throw pkg.bad(`Unknown colour "${clean(k, 40)}". Known: ${COLORS.join(', ')}`); if (!/^#[0-9a-f]{6}$/i.test(c)) throw pkg.bad(`${k} must be a colour such as #1d2357`); colors[k] = c.toLowerCase(); }
  const c = { ...BASE[base], ...colors }; for (const [a, b] of [['text', 'bg'], ['text', 'panel'], ['muted', 'panel'], ['link', 'panel']]) if (contrast(c[a], c[b]) < 4.5) throw pkg.bad(`${a} on ${b} is too hard to read (contrast ${contrast(c[a], c[b]).toFixed(1)}, at least 4.5 is needed)`);
  if (contrast(c.primary, '#ffffff') < 4.5) throw pkg.bad('primary is too light for the white text on buttons');
  return { base, colors };
}
function readPlugin(m, files) {
  const page = files.get('page.html'); if (!page) throw pkg.bad('page.html is missing in the package'); if (page.length > 1048576) throw pkg.bad('page.html is larger than 1 MB');
  const panels = [].concat(m.panels || ['cpanel']); if (!panels.length || panels.some((p) => p !== 'whm' && p !== 'cpanel')) throw pkg.bad('panels must hold "whm", "cpanel" or both');
  const all = require('../cpd').OPS; const never = require('./security-auth').never; const ops = [...new Set([].concat(m.operations || []))];
  if (ops.length > 100) throw pkg.bad('A plugin may use up to 100 operations');
  for (const o of ops) { const d = typeof o === 'string' && Object.hasOwn(all, o) ? all[o] : null; if (!d) throw pkg.bad(`There is no operation ${clean(o, 60)}`); if (never(o) || d.internal || d.stream || d.role === 'public' || /^plugins\./.test(o)) throw pkg.bad(`Plugins may not use ${o}`); }
  return { panels, rootOnly: m.rootOnly !== false, operations: ops.map((o) => ({ name: o, writes: !all[o].read })), page: page.toString('utf8') };
}
function read(data) {
  const files = pkg.unpack(data, { max: 4 * 1048576, files: 200 }); const kind = files.has('plugin.json') ? 'plugin' : 'theme'; const f = files.get(`${kind}.json`); if (!f) throw pkg.bad('The package has no plugin.json or theme.json');
  let m; try { m = JSON.parse(f.toString('utf8')); } catch { throw pkg.bad(`${kind}.json is not valid JSON`); } if (!m || typeof m !== 'object') throw pkg.bad(`${kind}.json is not valid`);
  if (!ID.test(m.id || '')) throw pkg.bad('id must be 2 to 30 lower-case letters, digits or hyphens'); if (['light', 'dark', ...BUILTIN.map((b) => b.id)].includes(m.id)) throw pkg.bad('That id is used by the panel'); const name = clean(m.name, 40); if (!name) throw pkg.bad('name is missing');
  const { page = '', ...rest } = kind === 'plugin' ? readPlugin(m, files) : readTheme(m); return { kind, page, manifest: { id: m.id, name, version: clean(m.version, 20), author: clean(m.author, 60), about: clean(m.description, 300), ...rest } };
}
const buffer = (s) => { const b = Buffer.from(s, 'base64'); if (!b.length) throw pkg.bad('Choose a package'); return b; };
const dataS = v.str({ min: 10, max: 1900000, re: /^[A-Za-z0-9+/]+={0,2}$/ });
const themes = (store) => [...BUILTIN, ...rowsOf(store, 'theme').filter((t) => t.enabled)].map(({ id, name, base, colors, author }) => ({ id, name, base, colors, author }));
const mayUse = (p, actor) => { const panel = actor.kind === 'account' ? 'cpanel' : 'whm'; return p.enabled && p.panels.includes(panel) && (panel === 'cpanel' || !p.rootOnly || actor.role === 'root'); };
const look = (store, id) => themes(store).find((t) => t.id === id) || { id: id === 'dark' ? 'dark' : 'light', base: id === 'dark' ? 'dark' : 'light', colors: {} };

const ops = {
  'plugins.list': { role: 'root', read: true, schema: v.obj({}), handler(_, { store }) { return { plugins: rowsOf(store, 'plugin'), themes: rowsOf(store, 'theme'), builtin: BUILTIN.map((b) => b.name) }; } },
  'plugins.check': { role: 'root', read: true, schema: v.obj({ fileData: dataS }), handler({ fileData }, { store }) { const { kind, manifest } = read(buffer(fileData)); return { kind, manifest, replaces: !!store.get('SELECT 1 FROM plugins WHERE id = ?', manifest.id) }; } },
  'plugins.install': {
    role: 'root', schema: v.obj({ fileData: dataS }),
    handler({ fileData }, ctx) {
      const p = read(buffer(fileData)); const old = ctx.store.get('SELECT kind FROM plugins WHERE id = ?', p.manifest.id); if (old && old.kind !== p.kind) throw pkg.bad(`${p.manifest.id} is already installed as a ${old.kind}`);
      ctx.store.run('INSERT INTO plugins (id, kind, manifest, page, created) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET manifest = excluded.manifest, page = excluded.page, created = excluded.created', p.manifest.id, p.kind, JSON.stringify(p.manifest), p.page, Date.now());
      return { id: p.manifest.id, kind: p.kind };
    },
  },
  'plugins.set': { role: 'root', target: (a) => a.id, schema: v.obj({ id: v.str({ re: ID }), enabled: v.bool() }), handler({ id, enabled }, { store, httpError }) { if (!store.run('UPDATE plugins SET enabled = ? WHERE id = ?', enabled ? 1 : 0, id).changes) throw httpError(404, 'No such plugin'); } },
  'plugins.delete': { role: 'root', target: (a) => a.id, schema: v.obj({ id: v.str({ re: ID }) }), handler({ id }, { store, httpError }) { if (!store.run('DELETE FROM plugins WHERE id = ?', id).changes) throw httpError(404, 'No such plugin'); store.run("UPDATE accounts SET theme = 'light' WHERE theme = ?", id); } },
  'plugins.mine': { role: 'any', read: true, schema: v.obj({}), handler(_, { store, actor }) { return rowsOf(store, 'plugin').filter((p) => mayUse(p, actor)).map(({ id, name, about, operations }) => ({ id, name, about, operations: operations.map((o) => o.name) })); } },
  'plugins.page': { // for the web service, which sends it with a sandbox policy
    role: 'any', read: true, schema: v.obj({ id: v.str({ re: ID }) }),
    handler({ id }, { store, actor, httpError }) { const p = rowsOf(store, 'plugin').find((x) => x.id === id); if (!p || !mayUse(p, actor)) throw httpError(404, 'No such plugin'); return { page: store.get('SELECT page FROM plugins WHERE id = ?', id).page }; },
  },
  'themes.list': { role: 'any', read: true, schema: v.obj({}), handler(_, { store, actor }) { const me = actor.kind === 'account' ? (store.get('SELECT theme FROM accounts WHERE username = ?', actor.name) || {}).theme : store.setting('admin_theme', 'light'); return { themes: themes(store), current: look(store, me) }; } },
  'themes.setAdmin': { role: 'root', target: (a) => a.theme, schema: v.obj({ theme: v.str({ re: ID }) }), handler({ theme }, { store, httpError }) { if (look(store, theme).id !== theme) throw httpError(404, 'No such theme'); store.setSetting('admin_theme', theme); return look(store, theme); } },
};
module.exports = { ops, schema, themes, look };
