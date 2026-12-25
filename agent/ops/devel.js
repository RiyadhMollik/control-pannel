'use strict';
// Development: hook scripts that run on panel events, and the API reference built from the operation registry.
const fs = require('fs');
const v = require('../../shared/validate');
const ev = require('../lib/events');

const scriptS = v.str({ re: ev.NAME });
const eventNames = [...new Set(Object.values(ev.EVENTS))].sort();

function scripts() {
  let names = []; try { names = fs.readdirSync(ev.HOOKS_DIR); } catch { /* not there yet */ }
  return names.filter((n) => !n.startsWith('.')).sort().map((name) => { try { ev.checkScript(name); return { name, ok: true }; } catch (e) { return { name, ok: false, problem: e.message }; } });
}
const one = (store, id, httpError) => { const h = store.get('SELECT * FROM hooks WHERE id = ?', id); if (!h) throw httpError(404, 'No such hook'); return h; };
// Only call this at request time: the registry is still being filled while this file loads.
const registry = () => require('../cpd').OPS;

const ops = {
  'hooks.list': {
    role: 'root', read: true, schema: v.obj({}),
    handler(_, { store }) {
      return { dir: ev.HOOKS_DIR, events: eventNames, scripts: scripts(), hooks: store.all('SELECT * FROM hooks ORDER BY event, id').map((h) => ({ ...h, enabled: !!h.enabled })), runs: store.all('SELECT * FROM hook_runs ORDER BY id DESC LIMIT 50') };
    },
  },
  'hooks.add': {
    role: 'root', schema: v.obj({ event: v.oneOf(eventNames), script: scriptS }), target: (a) => `${a.event} ${a.script}`,
    handler({ event, script }, { store, httpError }) {
      ev.checkScript(script);
      if (store.get('SELECT 1 FROM hooks WHERE event = ? AND script = ?', event, script)) throw httpError(409, 'That script already runs on this event');
      return { id: Number(store.run('INSERT INTO hooks (event, script, created) VALUES (?,?,?)', event, script, Date.now()).lastInsertRowid) };
    },
  },
  'hooks.set': {
    role: 'root', schema: v.obj({ id: v.int({ min: 1 }), enabled: v.bool() }), target: (a) => `#${a.id}`,
    handler({ id, enabled }, { store, httpError }) { one(store, id, httpError); store.run('UPDATE hooks SET enabled = ? WHERE id = ?', enabled ? 1 : 0, id); },
  },
  'hooks.delete': {
    role: 'root', schema: v.obj({ id: v.int({ min: 1 }) }), target: (a) => `#${a.id}`,
    handler({ id }, { store, httpError }) { one(store, id, httpError); store.run('DELETE FROM hooks WHERE id = ?', id); },
  },
  'hooks.test': {
    role: 'root', schema: v.obj({ id: v.int({ min: 1 }) }), target: (a) => `#${a.id}`,
    async handler({ id }, { store, actor, httpError }) {
      const h = one(store, id, httpError);
      const r = await ev.runHook(store, h, { event: h.event, time: new Date().toISOString(), test: true, actor: { kind: actor.kind, name: actor.name, ip: actor.ip || null }, args: {} });
      return { code: r.code, output: `${r.stdout}${r.stderr}`.slice(0, 8000) };
    },
  },
  'devel.api': {
    role: 'root', read: true, schema: v.obj({}),
    handler() {
      return Object.entries(registry()).filter(([, d]) => !d.internal).sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([name, d]) => ({ name, role: d.role, read: !!d.read, stream: d.stream || null, feature: d.feature || null, args: v.describe(d.schema).fields || {} }));
    },
  },
};
function start() {
  try { fs.mkdirSync(ev.HOOKS_DIR, { recursive: true, mode: 0o700 }); } catch (e) { console.error('[cpd] hooks directory:', e.message); }
}

module.exports = { ops, start, schema: ev.schema };
