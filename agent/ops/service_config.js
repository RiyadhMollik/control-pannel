'use strict';
// Apache, FTP Server and Mailserver Configuration. Every form is an allow-list: a value is checked against its own
// rule, written to one file the panel owns, tested with the service's checker, and rolled back if it fails.
const fs = require('fs');
const net = require('net');
const os = require('os');
const v = require('../../shared/validate');
const { run, must } = require('../../shared/exec');
const { applyFiles, waitActive } = require('../lib/safeconf');

const int = (min, max, unit = '') => ({ type: 'int', min, max, unit });
const pick = (...options) => ({ type: 'select', options });
const yes = { type: 'bool' };
const F = (id, title, help, kind, dflt) => ({ id, title, help, ...kind, dflt });
const bad = (msg, field) => Object.assign(new Error(msg), { status: 400, field });

function clean(fields, input) {
  const out = {};
  for (const [k, x] of Object.entries(input)) {
    const f = fields.find((y) => y.id === k);
    if (!f) throw bad(`There is no setting called ${k}`, k);
    out[k] = f.type === 'int' ? v.int({ min: f.min, max: f.max })(x, k) : f.type === 'bool' ? v.bool()(x, k) : f.type === 'text' ? v.str({ max: f.max, re: f.re })(x, k) : v.oneOf(f.options)(x, k);
  }
  return out;
}
const valuesS = v.map(v.str({ re: /^[A-Za-z0-9_]{1,60}$/ }), (x, p) => { if (!['string', 'number', 'boolean'].includes(typeof x)) throw new v.ValidationError(p, 'must be a simple value'); return x; }, { max: 60 });
const form = (fields, saved, live = {}) => fields.map(({ re, ...f }) => ({ ...f, value: saved[f.id] ?? live[f.id] ?? f.dflt }));

// Connects and returns the first line a server sends (FTP, IMAP).
function greeting(port) {
  return new Promise((ok, no) => {
    const s = net.connect(port, '127.0.0.1');
    s.setTimeout(5000, () => { s.destroy(); no(new Error(`port ${port} does not answer`)); });
    s.once('data', (d) => { s.destroy(); ok(d.toString('latin1').split('\n')[0]); });
    s.once('error', (e) => no(new Error(`port ${port}: ${e.message}`)));
  });
}

// ---------------------------------------------------------------- Apache
const APACHE_FILE = '/etc/apache2/conf-enabled/zz-cp-global.conf'; // sorted last, so it wins over the defaults
const INCLUDES = { pre: '/etc/apache2/conf-enabled/zzz-cp-include-pre.conf', post: '/etc/apache2/sites-enabled/zzz-cp-include-post.conf' };
const APACHE = [
  F('Timeout', 'Timeout', 'Seconds to wait for a slow client or PHP before giving up.', int(5, 3600, 'seconds'), 300),
  F('KeepAlive', 'Keep connections open', 'Lets nginx send several requests over one connection.', yes, true),
  F('KeepAliveTimeout', 'Keep-alive timeout', 'Seconds an idle connection stays open.', int(1, 300, 'seconds'), 5),
  F('MaxKeepAliveRequests', 'Requests per connection', '0 is no limit.', int(0, 100000), 100),
  F('MaxRequestWorkers', 'Requests at the same time', 'More requests than this wait in a queue. Each one needs memory.', int(25, 2000), 150),
  F('StartServers', 'Processes at start', '', int(1, 20), 2),
  F('MinSpareThreads', 'Minimum idle threads', '', int(5, 500), 25),
  F('MaxSpareThreads', 'Maximum idle threads', 'Must be at least 25 more than the minimum.', int(30, 1000), 75),
  F('MaxConnectionsPerChild', 'Connections before a process is replaced', 'Limits the effect of memory leaks. 0 never replaces it.', int(0, 1000000), 0),
  F('ServerTokens', 'Version shown to visitors', '"Prod" says only "Apache".', pick('Prod', 'Major', 'Minor', 'Min', 'OS', 'Full'), 'Prod'),
  F('ServerSignature', 'Server line on error pages', '', pick('Off', 'On', 'EMail'), 'Off'),
  F('TraceEnable', 'Allow TRACE requests', 'Only useful for debugging.', yes, false),
  F('FileETag', 'File ETag', 'What the cache tag of static files is made of.', pick('MTime Size', 'All', 'None'), 'MTime Size'),
  F('LogLevel', 'Error log detail', '', pick('error', 'warn', 'notice', 'info'), 'warn'),
];
function apacheText(c) {
  const lines = ['# Managed by the control panel (Apache Configuration).'];
  const val = (k) => (typeof c[k] === 'boolean' ? (c[k] ? 'On' : 'Off') : c[k]);
  const mpm = ['StartServers', 'MinSpareThreads', 'MaxSpareThreads', 'MaxRequestWorkers', 'MaxConnectionsPerChild'];
  for (const f of APACHE) if (!mpm.includes(f.id) && c[f.id] !== undefined) lines.push(`${f.id} ${val(f.id)}`);
  const set = mpm.filter((k) => c[k] !== undefined);
  if (set.length) {
    lines.push('<IfModule mpm_event_module>', '    ThreadsPerChild 25');
    // Apache silently caps MaxRequestWorkers at ServerLimit x ThreadsPerChild, so raise that with it.
    if (c.MaxRequestWorkers) lines.push(`    ServerLimit ${Math.max(16, Math.ceil(c.MaxRequestWorkers / 25))}`);
    for (const k of set) lines.push(`    ${k} ${c[k]}`);
    lines.push('</IfModule>');
  }
  return `${lines.join('\n')}\n`;
}
const apacheSteps = (restart) => ({
  test: async () => { const r = await run('apache2ctl', ['configtest']); if (!r.ok) throw new Error((r.stderr || r.stdout).trim().split('\n').filter((l) => !/^AH00558|Action 'configtest'|The Apache error log/.test(l)).slice(0, 3).join(' ')); },
  activate: () => must('systemctl', [restart ? 'restart' : 'reload', 'apache2'], { timeout: 60000 }),
  verify: async () => { await waitActive('apache2'); const r = await run('curl', ['-s', '-o', '/dev/null', '-m', '10', 'http://127.0.0.1:8080/']); if (!r.ok) throw new Error('Apache does not answer on port 8080'); },
});
const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };

// ---------------------------------------------------------------- Pure-FTPd
const FTP_DIR = '/etc/pure-ftpd/conf';
const FTP = [
  F('TLS', 'Encryption (TLS)', '', pick('0', '1', '2', '3'), '1'),
  F('MaxClientsNumber', 'Connections in total', '', int(1, 1000), 50),
  F('MaxClientsPerIP', 'Connections from one address', '', int(1, 200), 10),
  F('MaxIdleTime', 'Disconnect idle users after', '', int(1, 1440, 'minutes'), 15),
  F('PassivePortRange', 'Passive ports', 'First and last port for data connections. The firewall must allow the same range.', { type: 'text', max: 11, re: /^\d{4,5} \d{4,5}$/ }, '30000 30100'),
  F('ForcePassiveIP', 'Passive address', 'The public IPv4 address to announce when the server is behind NAT. Empty announces its own.', { type: 'text', max: 15, re: /^(|(\d{1,3}\.){3}\d{1,3})$/ }, ''),
  F('UnixAuthentication', 'Log in with the hosting account name', 'When off, only the FTP accounts made in the hosting panel can log in.', yes, true),
  F('ProhibitDotFilesWrite', 'Protect dot files', 'Files such as .htaccess can be read but not changed over FTP.', yes, false),
  F('Umask', 'Permissions of new files', '133:022 gives 644 files and 755 directories.', pick('133:022', '137:027', '177:077'), '133:022'),
  F('MaxDiskUsage', 'Refuse uploads when the disk is this full', '', int(50, 100, '%'), 99),
  F('TLSCipherSuite', 'Ciphers', '', pick('HIGH', 'HIGH:!aNULL:!MD5:!3DES', 'ECDHE+AESGCM:ECDHE+CHACHA20'), 'HIGH'),
];
const ftpText = (x) => (typeof x === 'boolean' ? (x ? 'yes' : 'no') : String(x));
function ftpLive() {
  const out = {};
  for (const f of FTP) {
    let t; try { t = fs.readFileSync(`${FTP_DIR}/${f.id}`, 'utf8').trim(); } catch { continue; }
    if (!t) continue;
    out[f.id] = f.type === 'int' ? Number(t) : f.type === 'bool' ? t === 'yes' : f.id === 'Umask' ? t.replace(' ', ':') : t.replace(/\s+/g, ' ');
  }
  return out;
}
async function applyFtp(c) {
  const [lo, hi] = (c.PassivePortRange || '30000 30100').split(' ').map(Number);
  if (lo < 1024 || hi > 65535 || hi - lo < 9) throw bad('Enter two ports between 1024 and 65535, at least 10 ports apart', 'PassivePortRange');
  if (c.ForcePassiveIP && !net.isIPv4(c.ForcePassiveIP)) throw bad('Enter an IPv4 address', 'ForcePassiveIP');
  const changes = Object.entries(c).map(([k, x]) => ({ file: `${FTP_DIR}/${k}`, content: x === '' ? null : `${k === 'Umask' ? x.replace(':', ' ') : ftpText(x)}\n` }));
  await applyFiles(changes, {
    activate: () => must('systemctl', ['restart', 'pure-ftpd'], { timeout: 60000 }),
    verify: async () => { await waitActive('pure-ftpd'); if (!/^220/.test(await greeting(21))) throw new Error('the FTP server does not greet clients'); },
  });
}

// ---------------------------------------------------------------- Dovecot
const DOVECOT_FILE = '/etc/dovecot/conf.d/zz-cp-tuned.conf';
const DOVECOT = [
  F('imap', 'IMAP', 'Webmail needs it too.', yes, true),
  F('pop3', 'POP3', '', yes, true),
  F('sieve', 'ManageSieve', 'Lets mail programs edit filters.', yes, true),
  F('ssl_min_protocol', 'Oldest TLS version', '', pick('TLSv1.2', 'TLSv1.3'), 'TLSv1.2'),
  F('imap_max_userip', 'IMAP connections per user and address', 'Phones and mail programs often open several.', int(1, 200), 10),
  F('pop3_max_userip', 'POP3 connections per user and address', '', int(1, 200), 10),
  F('login_process_limit', 'Login processes', 'Upper limit of logins handled at the same time, for each protocol.', int(10, 2000), 100),
  F('imap_process_limit', 'IMAP processes', 'Upper limit of open IMAP sessions.', int(50, 10000), 1024),
  F('vsz_limit', 'Memory limit per process', '', int(128, 4096, 'MB'), 256),
  F('auth_cache_size', 'Login cache', 'Remembers recent logins. 0 switches it off.', int(0, 512, 'MB'), 0),
  F('auth_cache_ttl', 'Login cache time', 'A changed password can still work for this long.', int(10, 3600, 'seconds'), 300),
  F('imap_idle_notify', 'IDLE keep-alive', 'How often waiting mail programs get a sign of life.', int(29, 1740, 'seconds'), 120),
  F('login_greeting', 'Greeting', 'Shown to mail programs when they connect.', { type: 'text', max: 60, re: /^[A-Za-z0-9 ._-]{1,60}$/ }, 'Mail server ready.'),
];
function dovecotText(c) {
  const p = ['imap', 'pop3', 'lmtp', 'sieve'].filter((x) => x === 'lmtp' || c[x]);
  return `# Managed by the control panel (Mailserver Configuration).
protocols = ${p.join(' ')}
ssl_min_protocol = ${c.ssl_min_protocol}
default_vsz_limit = ${c.vsz_limit}M
auth_cache_size = ${c.auth_cache_size}M
auth_cache_ttl = ${c.auth_cache_ttl} secs
auth_cache_negative_ttl = 0
imap_idle_notify_interval = ${c.imap_idle_notify} secs
login_greeting = ${c.login_greeting}
service imap-login {
  process_limit = ${c.login_process_limit}
}
service pop3-login {
  process_limit = ${c.login_process_limit}
}
service imap {
  process_limit = ${c.imap_process_limit}
}
protocol imap {
  mail_max_userip_connections = ${c.imap_max_userip}
}
protocol pop3 {
  mail_max_userip_connections = ${c.pop3_max_userip}
}
`;
}
const defaults = (fields) => Object.fromEntries(fields.map((f) => [f.id, f.dflt]));

const ops = {
  'conf.apache': {
    role: 'root', read: true, schema: v.obj({}),
    async handler(_, { store }) {
      const mods = (await run('apache2ctl', ['-M'])).stdout.split('\n').map((l) => l.trim().split(' ')[0]).filter((x) => /_module$/.test(x)).sort();
      return { fields: form(APACHE, store.setting('apache_config', {})), modules: mods, includes: { pre: readText(INCLUDES.pre), post: readText(INCLUDES.post) } };
    },
  },
  'conf.setApache': {
    role: 'root', schema: v.obj({ values: valuesS }),
    async handler({ values }, { store }) {
      const c = { ...store.setting('apache_config', {}), ...clean(APACHE, values) };
      const all = { ...defaults(APACHE), ...c };
      if (all.MaxSpareThreads < all.MinSpareThreads + 25) throw bad('Must be at least 25 more than the minimum of idle threads', 'MaxSpareThreads');
      await applyFiles([{ file: APACHE_FILE, content: apacheText(c) }], apacheSteps(true)); // process limits are only read at start
      store.setSetting('apache_config', c);
    },
  },
  'conf.setApacheInclude': {
    role: 'root', schema: v.obj({ place: v.oneOf(['pre', 'post']), content: v.str({ max: 65536, trim: false, oneLine: false }) }), target: (a) => a.place,
    async handler({ place, content }) {
      const text = content.replace(/\r\n?/g, '\n');
      await applyFiles([{ file: INCLUDES[place], content: text.trim() ? `${text.replace(/\n*$/, '')}\n` : null }], apacheSteps(false));
    },
  },
  'conf.ftp': {
    role: 'root', read: true, schema: v.obj({}),
    handler() { return { installed: fs.existsSync(FTP_DIR), fields: form(FTP, {}, ftpLive()) }; },
  },
  'conf.setFtp': {
    role: 'root', schema: v.obj({ values: valuesS }),
    async handler({ values }, { store, httpError }) {
      if (!fs.existsSync(FTP_DIR)) throw httpError(503, 'The FTP server is not installed');
      const c = clean(FTP, values);
      await applyFtp(c);
      store.setSetting('ftp_config', { ...store.setting('ftp_config', {}), ...c });
    },
  },
  'conf.mail': {
    role: 'root', read: true, schema: v.obj({}),
    handler(_, { store }) { return { installed: fs.existsSync('/usr/sbin/dovecot'), fields: form(DOVECOT, store.setting('dovecot_config', {})) }; },
  },
  'conf.setMail': {
    role: 'root', schema: v.obj({ values: valuesS }),
    async handler({ values }, { store, httpError }) {
      if (!fs.existsSync('/usr/sbin/dovecot')) throw httpError(503, 'The mail server is not installed');
      const c = { ...defaults(DOVECOT), ...store.setting('dovecot_config', {}), ...clean(DOVECOT, values) };
      if (c.vsz_limit * 1048576 * 2 > os.totalmem()) throw bad('That is more than half of the memory of this server', 'vsz_limit');
      await applyFiles([{ file: DOVECOT_FILE, content: dovecotText(c) }], {
        test: async () => { const r = await run('doveconf', ['-n']); if (!r.ok || /(Error|Fatal):/.test(r.stderr)) throw new Error(r.stderr.trim().split('\n')[0]); },
        activate: () => must('systemctl', ['restart', 'dovecot'], { timeout: 60000 }),
        verify: async () => { await waitActive('dovecot'); if (c.imap && !/^\* OK/.test(await greeting(143))) throw new Error('IMAP does not answer'); },
      });
      store.setSetting('dovecot_config', c);
    },
  },
};

function start({ store }) {
  // The installer writes the FTP defaults again on every update; bring back what was chosen here.
  const want = store.setting('ftp_config', {}); const live = ftpLive();
  const diff = Object.fromEntries(Object.entries(want).filter(([k, x]) => (live[k] ?? FTP.find((f) => f.id === k)?.dflt) !== x));
  if (fs.existsSync(FTP_DIR) && Object.keys(diff).length) applyFtp(diff).catch((e) => console.error('[cpd] FTP settings:', e.message));
}

module.exports = { ops, start, apacheText, dovecotText };
