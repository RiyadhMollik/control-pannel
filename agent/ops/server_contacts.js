'use strict';
// Server Contacts: Contact Manager (who hears about which event) and Edit System Mail Preferences.
const fs = require('fs');
const os = require('os');
const v = require('../../shared/validate');
const { run, must } = require('../../shared/exec');
const n = require('../lib/notify');
const { writeFile, serialize } = require('../lib/safeconf');

const SYS_USERS = ['root', 'postmaster', 'nobody', 'www-data'];
const MAP = '/etc/postfix/cp/system_aliases';
const BLACKHOLE = 'cp-blackhole@localhost';
const emailS = v.str({ re: v.RE.email, max: 254 });

const prefs = (store) => ({ root: '', postmaster: '', nobody: '', 'www-data': '', ...store.setting('system_mail', {}) });

// System mail goes to user@hostname, which is no local mail domain here, so it is redirected in Postfix's virtual
// alias map. The panel's mail files are generated elsewhere; this map is separate and added next to them.
async function applySystemMail(store) {
  if (!fs.existsSync('/usr/sbin/postfix')) throw Object.assign(new Error('The mail server is not installed'), { status: 503 });
  return serialize(async () => {
    const host = os.hostname().toLowerCase(); const p = prefs(store); const lines = [];
    for (const u of SYS_USERS) {
      if (!p[u]) continue;
      const to = p[u] === 'discard' ? BLACKHOLE : p[u];
      for (const key of [`${u}@${host}`, `${u}@localhost`]) lines.push(`${key} ${to}`);
    }
    writeFile(MAP, `# Managed by the control panel.\n${lines.join('\n')}\n`);
    await must('postmap', [`hash:${MAP}`]);
    const cur = (await must('postconf', ['-h', 'virtual_alias_maps'])).stdout.trim();
    if (!cur.split(/[\s,]+/).includes(`hash:${MAP}`)) {
      await must('postconf', ['-e', `virtual_alias_maps=${cur ? `${cur}, ` : ''}hash:${MAP}`]);
      await run('systemctl', ['reload', 'postfix']);
    }
  });
}

const ops = {
  'contacts.get': {
    role: 'root', read: true, schema: v.obj({}),
    handler(_, { store }) {
      const c = n.config(store);
      return { contactEmail: store.setting('contact_email', ''), emails: c.emails, urls: c.urls, events: n.routes(store),
        log: store.all('SELECT * FROM notify_log ORDER BY id DESC LIMIT 100') };
    },
  },
  'contacts.set': {
    role: 'root',
    // "secretUrls": webhook addresses contain access keys, so the audit log must not show them.
    schema: v.obj({ contactEmail: v.optional(emailS, ''), emails: v.arr(emailS, { max: 20 }), secretUrls: v.arr(v.str({ min: 8, max: 1000 }), { max: 10 }),
      events: v.arr(v.obj({ id: v.str({ re: /^[a-z_]{1,40}$/ }), email: v.bool(), webhook: v.bool() }), { max: 100 }) }),
    async handler({ contactEmail, emails, secretUrls, events }, { store, httpError }) {
      for (const [i, u] of secretUrls.entries()) { try { await n.resolvePublic(u); } catch (e) { throw Object.assign(httpError(400, `Webhook ${i + 1}: ${e.message}`), { field: 'secretUrls' }); } }
      const known = new Set(n.routes(store).map((r) => r.id));
      store.setSetting('contact_email', contactEmail);
      store.setSetting('notify', { emails: [...new Set(emails)], urls: [...new Set(secretUrls)], events: Object.fromEntries(events.filter((e) => known.has(e.id)).map((e) => [e.id, { email: e.email, webhook: e.webhook }])) });
    },
  },
  'contacts.test': {
    role: 'root', schema: v.obj({}),
    async handler(_, { store }) {
      const out = [];
      const to = n.recipients(store);
      if (to.length) await n.sendMail(to, `[${os.hostname()}] Test notification`, 'This is a test from Contact Manager.').then(() => out.push({ to: to.join(', '), ok: true, message: 'Handed to the mail server' }), (e) => out.push({ to: to.join(', '), ok: false, message: e.message }));
      for (const u of n.config(store).urls) {
        const name = new URL(u).host;
        await n.postWebhook(u, { event: 'test', server: os.hostname(), time: new Date().toISOString(), subject: 'Test notification', body: '', text: `[${os.hostname()}] Test notification`, content: `[${os.hostname()}] Test notification` }).then(() => out.push({ to: name, ok: true, message: 'Accepted' }), (e) => out.push({ to: name, ok: false, message: e.message }));
      }
      return { results: out };
    },
  },
  'contacts.systemMail': {
    role: 'root', read: true, schema: v.obj({}),
    handler(_, { store }) { return { hostname: os.hostname(), users: SYS_USERS, prefs: prefs(store) }; },
  },
  'contacts.setSystemMail': {
    role: 'root',
    schema: v.obj(Object.fromEntries(SYS_USERS.map((u) => [u, v.optional(v.str({ max: 254 }), '')]))),
    async handler(a, { store, httpError }) {
      const own = os.hostname().toLowerCase();
      for (const [u, to] of Object.entries(a)) {
        if (!to || to === 'discard') continue;
        if (!v.RE.email.test(to)) throw Object.assign(httpError(400, 'Enter an email address'), { field: u });
        if (to.toLowerCase().endsWith(`@${own}`)) throw Object.assign(httpError(400, 'Use an address outside this server\'s hostname, or the mail would loop'), { field: u });
      }
      const old = prefs(store);
      store.setSetting('system_mail', a);
      try { await applySystemMail(store); } catch (e) { store.setSetting('system_mail', old); throw e; }
    },
  },
};
function start({ store }) {
  // The installer rewrites virtual_alias_maps, so the map is put back when the agent starts.
  if (store.setting('system_mail', null) && fs.existsSync('/usr/sbin/postfix')) applySystemMail(store).catch((e) => console.error('[cpd] system mail:', e.message));
}

module.exports = { ops, start, applySystemMail, schema: n.schema };
