'use strict';
// Tweak Settings: a catalog of server options. Two kinds: "store" values that the panel's own code reads from its
// settings table, and Postfix parameters, which are always shown as the mail server has them now.
const fs = require('fs');
const v = require('../../shared/validate');
const { run, must } = require('../../shared/exec');
const { serialize } = require('../lib/safeconf');

const int = (min, max) => ({ type: 'int', min, max });
const bool = { type: 'bool' };
const S = (id, group, title, help, kind, dflt, extra = {}) => ({ id, group, title, help, ...kind, dflt, ...extra });
const P = (key, title, help, kind, dflt) => S(`postfix_${key}`, 'Mail', title, help, kind, dflt, { postfix: key });

const CATALOG = [
  S('panel_session_minutes', 'Security', 'Log out idle sessions after', 'Minutes without a request before an admin or hosting panel session ends.', { ...int(5, 1440), unit: 'minutes' }, 60),
  S('panel_session_ip', 'Security', 'Tie sessions to one IP address', 'A session is refused when it is used from another address than the one that logged in. Visitors whose address changes often must log in again.', bool, false),
  S('bruteforce_max_failures', 'Security', 'Failed logins before an address is blocked', 'Counted per IP address over 15 minutes.', int(3, 100), 5),
  S('password_strength', 'Security', 'Minimum password strength', 'Applies to every new password, from 0 (any) to 100.', int(0, 100), 50),
  S('audit_days', 'Logging', 'Keep the audit log for', 'Older entries are removed once a day. 0 keeps them forever.', { ...int(0, 3650), unit: 'days' }, 365),
  S('default_php', 'Software', 'PHP version of new accounts', 'Used when an account is created.', { type: 'select', options: () => ['', ...require('../lib/webconf').phpVersions()], labels: { '': 'Newest installed' } }, ''),
  S('dns_default_ttl', 'Domains', 'TTL of new DNS records', 'Used for the records of new zones and for records added without a TTL.', { ...int(60, 604800), unit: 'seconds' }, 14400),
  S('domains_block_common', 'Domains', 'Refuse well-known domains', 'Accounts cannot add names such as google.com or paypal.com, or anything below them.', bool, true),
  S('autossl_renew_days', 'SSL/TLS', 'Renew certificates this long before they expire', 'AutoSSL asks for a new certificate when fewer days are left.', { ...int(7, 60), unit: 'days' }, 30),
  S('cert_warn_days', 'SSL/TLS', 'Warn about expiring certificates', 'Sends a notification when an installed certificate has fewer days left.', { ...int(1, 60), unit: 'days' }, 14),
  S('pma_session_minutes', 'SQL', 'Length of a phpMyAdmin session', 'The temporary database login is removed after this time.', { ...int(15, 1440), unit: 'minutes' }, 120),
  S('disk_alert_percent', 'Notifications', 'Warn when a disk is this full', 'Checked every hour.', { ...int(50, 99), unit: '%' }, 90),
  S('monitor_retries', 'Notifications', 'Restart attempts for a failed service', 'After this many restarts within an hour the panel stops trying and only notifies.', int(1, 20), 3),
  P('smtpd_client_connection_count_limit', 'Connections at once from one address', 'Simultaneous SMTP connections that one remote address may hold. 0 is no limit.', int(0, 1000), '50'),
  P('smtpd_client_connection_rate_limit', 'New connections per minute from one address', '0 is no limit.', int(0, 10000), '0'),
  P('smtpd_client_message_rate_limit', 'Messages per minute from one address', '0 is no limit.', int(0, 10000), '0'),
  P('smtpd_recipient_limit', 'Recipients per message', 'A message with more recipients is refused.', int(1, 10000), '1000'),
  P('smtpd_helo_required', 'Require a HELO greeting', 'Refuses clients that skip the greeting, which most spam senders do.', bool, 'yes'),
  P('disable_vrfy_command', 'Refuse the VRFY command', 'VRFY lets strangers test which addresses exist.', bool, 'yes'),
  P('recipient_delimiter', 'Address tags', 'With "+", mail for name+anything@example.com arrives at name@example.com.', { type: 'select', options: () => ['+', '-', ''], labels: { '+': 'name+tag', '-': 'name-tag', '': 'Off' } }, '+'),
  P('smtp_tls_security_level', 'Encryption of outgoing mail', 'Required encryption refuses to deliver to mail servers without TLS.', { type: 'select', options: () => ['may', 'encrypt'], labels: { may: 'Use it when offered', encrypt: 'Always require it' } }, 'may'),
  P('default_process_limit', 'Mail server processes', 'Upper limit of processes for each Postfix service.', int(20, 1000), '100'),
];
const byId = new Map(CATALOG.map((s) => [s.id, s]));
const hasPostfix = () => fs.existsSync('/usr/sbin/postfix');
const usable = () => CATALOG.filter((s) => !s.postfix || hasPostfix());

async function livePostfix() {
  const keys = CATALOG.filter((s) => s.postfix).map((s) => s.postfix);
  const out = (await must('postconf', keys)).stdout;
  return Object.fromEntries(out.split('\n').map((l) => l.match(/^(\w+) = ?(.*)$/)).filter(Boolean).map((m) => [m[1], m[2]]));
}
const show = (s, raw) => (s.type === 'int' ? Number(raw) : s.type === 'bool' ? raw === true || raw === 'yes' : raw);

function check(s, val) {
  const p = s.id;
  if (s.type === 'int') return v.int({ min: s.min, max: s.max })(val, p);
  if (s.type === 'bool') return v.bool()(val, p);
  return v.oneOf(s.options())(val, p);
}
async function setPostfix(values) {
  const keys = Object.keys(values);
  if (!keys.length) return;
  await serialize(async () => {
    const before = await livePostfix();
    const apply = (o) => must('postconf', ['-e', ...keys.map((k) => `${k}=${o[k]}`)]);
    try {
      await apply(values);
      await must('postfix', ['check']);
      await must('systemctl', ['reload', 'postfix'], { timeout: 60000 });
    } catch (e) { await apply(before).catch(() => {}); await run('systemctl', ['reload', 'postfix']); throw Object.assign(new Error(`The mail server did not accept the change: ${e.message}`), { status: 400 }); }
  });
}

const ops = {
  'tweaks.get': {
    role: 'root', read: true, schema: v.obj({}),
    async handler(_, { store }) {
      const live = hasPostfix() ? await livePostfix() : {};
      return { settings: usable().map((s) => ({ id: s.id, group: s.group, title: s.title, help: s.help, type: s.type, min: s.min, max: s.max, unit: s.unit || '',
        options: s.options ? s.options().map((o) => ({ value: o, label: (s.labels && s.labels[o]) || o })) : undefined,
        default: show(s, s.dflt), value: show(s, s.postfix ? live[s.postfix] : store.setting(s.id, s.dflt)) })) };
    },
  },
  'tweaks.set': {
    role: 'root',
    schema: v.obj({ values: v.arr(v.obj({ id: v.str({ max: 80 }), value: (x, p) => { if (!['string', 'number', 'boolean'].includes(typeof x)) throw new v.ValidationError(p, 'must be a simple value'); return x; } }), { min: 1, max: 100 }) }),
    async handler({ values }, { store, httpError }) {
      const mail = {}; const own = [];
      for (const { id, value } of values) {
        const s = byId.get(id);
        if (!s || !usable().includes(s)) throw httpError(400, `There is no setting called ${id}`);
        const val = check(s, value);
        if (s.postfix) mail[s.postfix] = s.type === 'bool' ? (val ? 'yes' : 'no') : String(val); else own.push([id, val]);
      }
      await setPostfix(mail); // the part that can fail goes first
      store.tx(() => {
        for (const [id, val] of own) store.setSetting(id, val);
        if (Object.keys(mail).length) store.setSetting('tweak_postfix', { ...store.setting('tweak_postfix', {}), ...mail });
      });
      return { changed: values.length };
    },
  },
};
async function restorePostfix(store) {
  // An installer update resets main.cf; bring back what was chosen here.
  const want = store.setting('tweak_postfix', {});
  if (!hasPostfix() || !Object.keys(want).length) return;
  const live = await livePostfix();
  await setPostfix(Object.fromEntries(Object.entries(want).filter(([k, x]) => k in live && live[k] !== x)));
}
function start({ store }) { restorePostfix(store).catch((e) => console.error('[cpd] mail settings:', e.message)); }

// Tweak "Refuse well-known domains": a zone for one of these on this server would misdirect its own mail and lookups.
const COMMON = new Set(['google.com', 'gmail.com', 'googlemail.com', 'youtube.com', 'facebook.com', 'instagram.com', 'whatsapp.com', 'microsoft.com', 'outlook.com', 'hotmail.com', 'live.com', 'office.com', 'yahoo.com', 'apple.com',
  'icloud.com', 'amazon.com', 'paypal.com', 'github.com', 'cloudflare.com', 'linkedin.com', 'netflix.com', 'x.com', 'twitter.com', 'tiktok.com', 'wikipedia.org', 'letsencrypt.org', 'ubuntu.com', 'debian.org', 'proton.me']);
const ADDS_DOMAIN = new Set(['accounts.create', 'domains.create', 'dns.addZone', 'dnsadmin.park']);
function guard(def, actor, args, { store, op, httpError }) {
  if (!ADDS_DOMAIN.has(op) || !args.domain || !store.setting('domains_block_common', true)) return;
  const parts = args.domain.split('.');
  if (parts.some((_, i) => COMMON.has(parts.slice(i).join('.')))) throw Object.assign(httpError(403, `${args.domain} is a well-known domain and cannot be added here`), { field: 'domain' });
}

module.exports = { ops, start, guard, CATALOG };
