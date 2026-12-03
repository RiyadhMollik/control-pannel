'use strict';
const os = require('os');
const v = require('../../shared/validate');

const DEFAULT_BRANDING = { name: 'Control Panel', short: 'CP', accent: '#ff6c2c', header: '#1b2a3a' };

const ops = {
  // Login pages need the brand before anyone is logged in.
  'settings.branding': {
    role: 'public', read: true,
    schema: v.obj({}),
    handler(_, { store }) { return { ...DEFAULT_BRANDING, ...store.setting('branding', {}) }; },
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

  // WHM "Basic WebHost Manager Setup".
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
    handler(args, { store }) {
      store.setSetting('contact_email', args.contactEmail);
      store.setSetting('shared_ip', args.sharedIp);
      store.setSetting('nameservers', args.nameservers);
    },
  },

  // WHM Security Center: brute force protection and password strength.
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

module.exports = { ops, DEFAULT_BRANDING };
