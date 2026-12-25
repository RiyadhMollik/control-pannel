'use strict';
// Panel languages: the default one, and translations the administrator uploads. The built-in ones are files in web/ui/common/locales.
const v = require('../../shared/validate');
const BUILT_IN = ['en', 'bn', 'es'];
const schema = 'CREATE TABLE IF NOT EXISTS locales (code TEXT PRIMARY KEY, name TEXT NOT NULL, rtl INTEGER NOT NULL DEFAULT 0, messages TEXT NOT NULL);';
const codeS = v.str({ re: /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/ });
const summary = (store) => ({ default: store.setting('panel_language', 'en'), custom: store.all('SELECT code, name, rtl, messages FROM locales ORDER BY name').map((r) => ({ code: r.code, name: r.name, rtl: !!r.rtl, count: Object.keys(JSON.parse(r.messages)).length })) });
const ops = {
  'locales.list': { role: 'public', read: true, schema: v.obj({}), handler: (_, { store }) => summary(store) }, // the login page needs it
  'locales.messages': { role: 'public', read: true, schema: v.obj({ code: codeS }), handler({ code }, { store, httpError }) { const r = store.get('SELECT messages FROM locales WHERE code = ?', code); if (!r) throw httpError(404, 'No such language'); return { messages: JSON.parse(r.messages) }; } },
  'locales.setDefault': { role: 'root', schema: v.obj({ code: codeS }), target: (a) => a.code, handler({ code }, { store, httpError }) { if (!BUILT_IN.includes(code) && !store.get('SELECT 1 FROM locales WHERE code = ?', code)) throw httpError(404, 'No such language'); store.setSetting('panel_language', code); } },
  'locales.save': {
    role: 'root', schema: v.obj({ code: codeS, name: v.str({ min: 1, max: 60 }), rtl: v.optional(v.bool(), false), json: v.str({ max: 1024 * 1024, oneLine: false }) }), target: (a) => a.code,
    handler({ code, name, rtl, json }, { store, httpError }) {
      if (code === 'en') throw httpError(400, 'English is the original and cannot be replaced');
      let m; try { m = JSON.parse(json); } catch { throw httpError(400, 'The file is not valid JSON'); }
      if (!m || typeof m !== 'object' || Array.isArray(m)) throw httpError(400, 'The file must be a list of texts and translations');
      const all = Object.entries(m); if (all.length > 5000 || all.some(([k, x]) => typeof x !== 'string' || k.length > 1000 || x.length > 1000)) throw httpError(400, 'Up to 5000 texts of up to 1000 characters are allowed');
      const kept = all.filter(([, x]) => x.trim()); if (!kept.length) throw httpError(400, 'The file has no translations yet');
      if (!store.get('SELECT 1 FROM locales WHERE code = ?', code) && store.get('SELECT COUNT(*) n FROM locales').n >= 50) throw httpError(409, 'Up to 50 languages are allowed');
      store.run('INSERT INTO locales (code, name, rtl, messages) VALUES (?,?,?,?) ON CONFLICT(code) DO UPDATE SET name = excluded.name, rtl = excluded.rtl, messages = excluded.messages', code, name, rtl ? 1 : 0, JSON.stringify(Object.fromEntries(kept)));
      return { count: kept.length };
    },
  },
  'locales.delete': { role: 'root', schema: v.obj({ code: codeS }), target: (a) => a.code, handler({ code }, { store }) { store.run('DELETE FROM locales WHERE code = ?', code); if (!BUILT_IN.includes(code) && store.setting('panel_language', 'en') === code) store.setSetting('panel_language', 'en'); } },
};
module.exports = { ops, schema };
