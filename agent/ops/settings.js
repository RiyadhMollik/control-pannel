'use strict';
const os = require('os');
const v = require('../../shared/validate');
const changelog = require('../../shared/changelog');

const DEFAULT_BRANDING = { name: 'Devtosoft', short: 'DS', accent: '#ff6c2c', header: '#1d2357' };

const ops = {
  // Login pages need the brand before anyone is logged in.
  'settings.branding': {
    role: 'public', read: true,
    schema: v.obj({}),
    handler(_, { store }) { return { ...DEFAULT_BRANDING, ...store.setting('branding', {}), ...store.setting('customization', {}) }; },
  },
  'settings.setBranding': {
    role: 'root',
    schema: v.obj({
      name: v.str({ min: 1, max: 40 }),
      short: v.str({ min: 1, max: 4 }),
      accent: v.str({ re: v.RE.color }),
      header: v.str({ re: v.RE.color }),
    }),
    handler(args, { store }) { store.setSetting('branding', args); return args; },
  },

  // Admin panel "Customization": what the login pages and headers show besides the name and colours.
  'settings.setCustomization': {
    role: 'root',
    schema: v.obj({
      logoData: v.optional(v.str({ max: 90000, re: /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/ }), ''),
      loginMessage: v.optional(v.str({ max: 500 }), ''),
      supportUrl: v.optional(v.str({ max: 300, re: /^(https?:\/\/|mailto:)[^\s"'<>\\]+$/ }), ''),
    }),
    handler({ logoData, loginMessage, supportUrl }, { store, httpError }) {
      if (logoData && !isImage(logoData)) throw Object.assign(httpError(400, 'That file is not a PNG, JPEG or WebP picture'), { field: 'logoData' });
      store.setSetting('customization', { logo: logoData, loginMessage, supportUrl });
    },
  },

  // Panel News: announcements on the home page of the admin panel, the hosting panel, or both.
  'settings.news': {
    role: 'any', read: true,
    schema: v.obj({}),
    handler(_, { store, actor }) {
      return store.all("SELECT id, title, body, kind, created FROM panel_news WHERE audience IN ('both', ?) AND (expires IS NULL OR expires > ?) ORDER BY id DESC LIMIT 5", actor.kind === 'account' ? 'cpanel' : 'whm', Date.now());
    },
  },
  'settings.newsAll': { role: 'root', read: true, schema: v.obj({}), handler(_, { store }) { return store.all('SELECT * FROM panel_news ORDER BY id DESC'); } },
  'settings.saveNews': {
    role: 'root',
    schema: v.obj({ id: v.optional(v.int({ min: 1 })), title: v.str({ min: 1, max: 120 }), body: v.optional(v.str({ max: 4000, oneLine: false }), ''), audience: v.oneOf(['both', 'whm', 'cpanel']), kind: v.oneOf(['info', 'warn']), days: v.optional(v.int({ min: 1, max: 365 })) }),
    target: (a) => a.title,
    handler({ id, title, body, audience, kind, days }, { store, httpError }) {
      const expires = days ? Date.now() + days * 86400000 : null;
      if (!id) return { id: Number(store.run('INSERT INTO panel_news (title, body, audience, kind, expires, created) VALUES (?,?,?,?,?,?)', title, body, audience, kind, expires, Date.now()).lastInsertRowid) };
      if (!store.run('UPDATE panel_news SET title = ?, body = ?, audience = ?, kind = ?, expires = ? WHERE id = ?', title, body, audience, kind, expires, id).changes) throw httpError(404, 'No such announcement');
      return { id };
    },
  },
  'settings.deleteNews': {
    role: 'root', schema: v.obj({ id: v.int({ min: 1 }) }), target: (a) => `#${a.id}`,
    handler({ id }, { store, httpError }) { if (!store.run('DELETE FROM panel_news WHERE id = ?', id).changes) throw httpError(404, 'No such announcement'); },
  },
  'settings.changelog': { role: 'admin', read: true, schema: v.obj({}), handler() { return changelog; } },

  // Session rules for the web process, which has no access to the database.
  'settings.web': {
    role: 'public', read: true, schema: v.obj({}),
    handler(_, { store }) { return { sessionMinutes: store.setting('panel_session_minutes', 60), sessionIp: store.setting('panel_session_ip', false) }; },
  },

  // Admin panel "Basic Setup".
  'settings.basic': {
    role: 'admin', read: true,
    schema: v.obj({}),
    handler(_, { store }) {
      return {
        hostname: os.hostname(),
        contactEmail: store.setting('contact_email', ''),
        sharedIp: store.setting('shared_ip', require('./system').primaryIp()),
        nameservers: store.setting('nameservers', ['ns1.example.com', 'ns2.example.com']),
        defaultPhp: store.setting('default_php', ''),
      };
    },
  },
  'settings.setBasic': {
    role: 'root',
    schema: v.obj({
      contactEmail: v.optional(v.str({ re: v.RE.email }), ''),
      sharedIp: v.str({ re: v.RE.ipv4 }),
      nameservers: v.arr(v.str({ re: v.RE.hostname, lower: true }), { min: 2, max: 4 }),
    }),
    handler(args, { store, httpError }) {
      if (store.get('SELECT 1 FROM reserved_ips WHERE ip = ?', args.sharedIp)) throw Object.assign(httpError(409, 'That address is reserved (IP Functions)'), { field: 'sharedIp' });
      store.setSetting('contact_email', args.contactEmail);
      store.setSetting('shared_ip', args.sharedIp);
      store.setSetting('nameservers', args.nameservers);
    },
  },

  // Admin panel Security Center: brute force protection and password strength.
  'settings.security': {
    role: 'admin', read: true,
    schema: v.obj({}),
    handler(_, { store }) {
      return { maxFailures: store.setting('bruteforce_max_failures', 5), passwordStrength: store.setting('password_strength', 50) };
    },
  },
  'settings.setSecurity': {
    role: 'root',
    schema: v.obj({ maxFailures: v.int({ min: 3, max: 100 }), passwordStrength: v.int({ min: 0, max: 100 }) }),
    handler({ maxFailures, passwordStrength }, { store }) {
      store.setSetting('bruteforce_max_failures', maxFailures);
      store.setSetting('password_strength', passwordStrength);
    },
  },

  'audit.list': {
    role: 'root', read: true,
    schema: v.obj({
      limit: v.optional(v.int({ min: 1, max: 5000 }), 300),
      actor: v.optional(v.str({ max: 80 })),
      op: v.optional(v.str({ max: 80 })),
    }),
    handler({ limit, actor, op }, { store }) {
      const where = []; const p = [];
      if (actor) { where.push('actor LIKE ?'); p.push(`%${actor}%`); }
      if (op) { where.push('op LIKE ?'); p.push(`%${op}%`); }
      return store.all(`SELECT * FROM audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`, ...p, limit);
    },
  },
};

// The declared type must match the first bytes, so nothing else can be stored as a picture.
function isImage(uri) {
  const [, type, b64] = uri.match(/^data:image\/(\w+);base64,(.*)$/); const b = Buffer.from(b64, 'base64');
  if (type === 'png') return b.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
  if (type === 'jpeg') return b.subarray(0, 3).toString('hex') === 'ffd8ff';
  return b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP';
}
const schema = `CREATE TABLE IF NOT EXISTS panel_news (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
    audience TEXT NOT NULL, kind TEXT NOT NULL, expires INTEGER, created INTEGER NOT NULL);`;

module.exports = { ops, DEFAULT_BRANDING, schema };
