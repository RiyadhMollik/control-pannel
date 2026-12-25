'use strict';
// Mail: Postfix (receives and sends), Dovecot (IMAP/POP3, delivery over LMTP, Sieve), OpenDKIM (signing),
// SpamAssassin (scoring, via spamass-milter). The panel's database is the source of truth; every change
// regenerates the maps below. Mailboxes are Maildirs in /home/<account>/mail/<domain>/<user>/ owned by
// the account, so one account can never read another's mail.
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { run, must } = require('../../shared/exec');
const linux = require('./linux');

const POSTFIX_DIR = '/etc/postfix/cp';
const DOVECOT_DIR = '/etc/dovecot/cp';
const DKIM_DIR = '/etc/opendkim/cp';
const MAIL_LOG = '/var/log/cp-mail.log';
const SELECTOR = 'default';
const POLICY_PORT = 10031;
const LOCAL = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const httpError = (status, msg, field) => Object.assign(new Error(msg), { status, field });

const available = () => fs.existsSync('/usr/sbin/postfix') && fs.existsSync('/usr/sbin/dovecot');
const mailHome = (user, domain, local) => path.join(linux.homeOf(user), 'mail', domain, local);
// While a mailbox is converted, its other copy belongs to this user, which nobody can log in as.
const CONVERT = 'cp-convert@conversion.invalid'; const second = { box: null, location: null };
// A mailbox is mdbox when its folder says so (Mailbox Conversion); that also holds after a restore.
const isMdbox = (user, domain, local) => fs.existsSync(path.join(mailHome(user, domain, local), 'mdbox', 'storage'));
const sieveRel = (domain, local) => `/etc/${domain}/${local}/filter.sieve`;
const sievePath = (user, domain, local) => path.join(linux.homeOf(user), sieveRel(domain, local));
const ids = (user) => { const st = fs.statSync(linux.homeOf(user)); return { uid: st.uid, gid: st.gid }; };

function writeAtomic(file, content, mode = 0o640, group = null) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.cp-new`;
  fs.writeFileSync(tmp, content, { mode });
  fs.chmodSync(tmp, mode);
  if (group !== null) fs.chownSync(tmp, 0, group);
  fs.renameSync(tmp, file);
}
function gidOf(group) {
  const line = fs.readFileSync('/etc/group', 'utf8').split('\n').find((l) => l.startsWith(`${group}:`));
  return line ? Number(line.split(':')[2]) : null;
}

// ---------------------------------------------------------------- what the database says
// Mail domains: every domain of every account, with its routing and default address.
function mailDomains(store) {
  return store.all(`SELECT d.domain, d.account, a.suspended, COALESCE(m.routing, 'local') routing, COALESCE(m.default_action, 'fail') default_action, m.default_target
    FROM domains d JOIN accounts a ON a.username = d.account LEFT JOIN mail_domains m ON m.domain = d.domain ORDER BY d.domain`);
}
const isLocal = (d) => d.routing !== 'remote';

// ---------------------------------------------------------------- Postfix / Dovecot / OpenDKIM files
async function rebuild(store) {
  if (!available()) return { skipped: true };
  const domains = mailDomains(store);
  const local = domains.filter(isLocal);
  const localSet = new Set(local.map((d) => d.domain));
  const boxes = store.all('SELECT e.*, a.suspended acct_suspended FROM email_accounts e JOIN accounts a ON a.username = e.account ORDER BY e.address');
  const fwd = store.all('SELECT * FROM email_forwarders ORDER BY id');

  const vdomains = local.map((d) => `${d.domain} OK`);
  const vmailbox = boxes.filter((b) => localSet.has(b.domain) && !b.suspend_incoming).map((b) => `${b.address} OK`);
  // Virtual aliases: forwarders (a mailbox that also forwards keeps its own copy), domain forwarders,
  // and the default (catch-all) address of each domain.
  const aliases = new Map();
  const add = (src, dst) => { if (!aliases.has(src)) aliases.set(src, []); if (!aliases.get(src).includes(dst)) aliases.get(src).push(dst); };
  const access = [];
  for (const f of fwd) {
    if (!localSet.has(f.domain)) continue;
    if (f.kind === 'fail') { access.push(`${f.source} REJECT ${f.dest.replace(/[\r\n]/g, ' ') || 'No such user here'}`); continue; }
    if (f.kind === 'blackhole') { add(f.source, 'cp-blackhole@localhost'); continue; }
    add(f.source === `@${f.domain}` ? `@${f.domain}` : f.source, f.dest);
  }
  for (const [src, list] of aliases) if (!src.startsWith('@') && vmailbox.includes(`${src} OK`) && !list.includes(src)) list.unshift(src);
  for (const [src, dst] of require('../ops/mailplus').aliases(store, localSet)) if (!aliases.has(src)) add(src, dst); // mailing lists
  for (const d of local) {
    if (d.default_action === 'blackhole') add(`@${d.domain}`, 'cp-blackhole@localhost');
    else if (d.default_action === 'forward' && d.default_target) add(`@${d.domain}`, d.default_target);
  }
  // With a catch-all, real mailboxes must map to themselves or the catch-all would take their mail.
  for (const b of boxes) if (aliases.has(`@${b.domain}`) && !aliases.has(b.address) && vmailbox.includes(`${b.address} OK`)) add(b.address, b.address);
  const senders = boxes.map((b) => `${b.address} ${b.address}`);

  const files = {
    vdomains: vdomains.join('\n'), vmailbox: vmailbox.join('\n'), recipient_access: access.join('\n'), sender_login: senders.join('\n'),
    valiases: [...aliases].map(([s, d]) => `${s} ${d.join(', ')}`).join('\n'),
  };
  for (const [name, body] of Object.entries(files)) {
    writeAtomic(path.join(POSTFIX_DIR, name), `# Managed by the control panel.\n${body}\n`, 0o644);
    await must('postmap', [`hash:${path.join(POSTFIX_DIR, name)}`]);
  }

  // Dovecot users: address:hash:uid:gid::home::extra
  const pw = [];
  for (const b of boxes) {
    let id; try { id = ids(b.account); } catch { continue; }
    const extra = [`userdb_quota_rule=*:storage=${b.quota_mb ? `${b.quota_mb}M` : '0'}`, `userdb_sieve=${sievePath(b.account, b.domain, b.local)}`];
    if (isMdbox(b.account, b.domain, b.local)) extra.push('userdb_mail=mdbox:~/mdbox', 'userdb_quota=count:mailbox', 'userdb_quota_vsizes=yes');
    if (b.suspend_login || b.acct_suspended) extra.push('nologin', 'reason=Login to this mailbox is suspended.');
    pw.push(`${b.address}:${b.password_hash}:${id.uid}:${id.gid}::${mailHome(b.account, b.domain, b.local)}::${extra.join(' ')}`);
  }
  if (second.box) { const id = ids(second.box.account); pw.push(`${CONVERT}:{SHA512-CRYPT}!:${id.uid}:${id.gid}::${mailHome(second.box.account, second.box.domain, second.box.local)}::userdb_mail=${second.location} userdb_quota=count:mailbox userdb_quota_vsizes=yes nologin`); }
  const dovecotGid = gidOf('dovecot');
  writeAtomic(path.join(DOVECOT_DIR, 'passwd'), `${pw.join('\n')}\n`, 0o640, dovecotGid);
  await require('../ops/calendar').sync(store).catch((e) => console.error('[cpd]', e.message));
  writeSso(store);

  // OpenDKIM: a key for every local domain (created once), signing for the domain and its subdomains.
  const keys = []; const signing = [];
  let newKeys = [];
  for (const d of local) {
    const keyFile = path.join(DKIM_DIR, 'keys', `${d.domain}.private`);
    if (!fs.existsSync(keyFile)) { dkimKey(d.domain); newKeys.push(d.domain); }
    keys.push(`${SELECTOR}._domainkey.${d.domain} ${d.domain}:${SELECTOR}:${keyFile}`);
    signing.push(`*@${d.domain} ${SELECTOR}._domainkey.${d.domain}`);
  }
  const dk = gidOf('opendkim');
  writeAtomic(path.join(DKIM_DIR, 'KeyTable'), `${keys.join('\n')}\n`, 0o640, dk);
  writeAtomic(path.join(DKIM_DIR, 'SigningTable'), `${signing.join('\n')}\n`, 0o640, dk);
  writeAtomic(path.join(DKIM_DIR, 'TrustedHosts'), '127.0.0.1\n::1\nlocalhost\n', 0o644, dk);
  await run('systemctl', ['reload-or-restart', 'opendkim']);
  // Publish new DKIM keys in zones served here.
  for (const domain of newKeys) await publishDkim(store, domain).catch(() => {});
  return { domains: local.length, mailboxes: boxes.length };
}

// ---------------------------------------------------------------- DKIM
function dkimKey(domain, pem) {
  // pem: a key from a backup (must be an RSA private key); otherwise a new 2048-bit key.
  const privateKey = pem ? crypto.createPrivateKey(pem) : crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  if (privateKey.asymmetricKeyType !== 'rsa') throw new Error('Not an RSA key');
  const file = path.join(DKIM_DIR, 'keys', `${domain}.private`);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o750 });
  const g = gidOf('opendkim'); if (g !== null) fs.chownSync(path.dirname(file), 0, g);
  writeAtomic(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), 0o640, g);
}
function readDkimKey(domain) { try { return fs.readFileSync(path.join(DKIM_DIR, 'keys', `${domain}.private`), 'utf8'); } catch { return null; } }
// Restores a domain's DKIM key from a backup, so records published at outside DNS providers stay valid.
function restoreDkimKey(domain, pem) {
  if (typeof pem !== 'string' || pem.length > 16384 || !/^-----BEGIN (RSA )?PRIVATE KEY-----/.test(pem)) return false;
  try { dkimKey(domain, pem); return true; } catch { return false; }
}
function dkimRecord(domain) {
  const file = path.join(DKIM_DIR, 'keys', `${domain}.private`);
  if (!fs.existsSync(file)) return null;
  const pub = crypto.createPublicKey(fs.readFileSync(file)).export({ type: 'spki', format: 'der' }).toString('base64');
  return `v=DKIM1; k=rsa; p=${pub}`;
}
function expectedSpf(store, domain) {
  const a = store.get('SELECT a.ip FROM domains d JOIN accounts a ON a.username = d.account WHERE d.domain = ?', domain);
  const ip = (a && a.ip) || store.setting('shared_ip', '');
  return `v=spf1 +a +mx${ip ? ` +ip4:${ip}` : ''} ~all`;
}
// Adds or replaces the DKIM (and, when missing, SPF) records in a zone this server hosts.
async function publishDkim(store, domain, { spf = false } = {}) {
  const dns = require('./dns');
  if (!(await dns.available())) return false;
  const zone = dns.zoneFor(store, domain);
  if (!zone) return false;
  const rec = dkimRecord(domain); if (!rec) return false;
  const name = dns.relName(zone, `${SELECTOR}._domainkey.${domain}.`);
  store.tx(() => {
    store.run("DELETE FROM dns_records WHERE zone = ? AND name = ? AND type = 'TXT'", zone, name);
    store.run("INSERT INTO dns_records (zone, name, ttl, type, value) VALUES (?, ?, ?, 'TXT', ?)", zone, name, dns.ttlFor(store), rec);
    if (spf) {
      const at = dns.relName(zone, `${domain}.`);
      store.run("DELETE FROM dns_records WHERE zone = ? AND name = ? AND type = 'TXT' AND value LIKE 'v=spf1%'", zone, at);
      store.run("INSERT INTO dns_records (zone, name, ttl, type, value) VALUES (?, ?, ?, 'TXT', ?)", zone, at, dns.ttlFor(store), expectedSpf(store, domain));
    }
  });
  await dns.writeZone(store, zone);
  return true;
}
function removeDomain(domain) { fs.rmSync(path.join(DKIM_DIR, 'keys', `${domain}.private`), { force: true }); }

// ---------------------------------------------------------------- webmail sign-in tokens
function writeSso(store) {
  store.run('DELETE FROM webmail_sessions WHERE expires < ?', Date.now());
  const rows = store.all('SELECT address, token FROM webmail_sessions');
  const lines = rows.map((r) => `${r.address}:{PLAIN}${r.token}::::::allow_nets=127.0.0.1/32,::1/128`);
  writeAtomic(path.join(DOVECOT_DIR, 'sso'), `${lines.join('\n')}\n`, 0o640, gidOf('dovecot'));
}

// ---------------------------------------------------------------- Sieve (filters, autoresponder, spam)
const q = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
function test(r) {
  const hdr = { from: ['From'], to: ['To', 'Cc'], subject: ['Subject'], reply: ['Reply-To'], any: null }[r.part];
  const match = { contains: ':contains', is: ':is', begins: ':matches', ends: ':matches', regex: ':regex', notcontains: ':contains' }[r.op];
  let val = r.value;
  if (r.op === 'begins') val = `${r.value.replace(/[*?\\]/g, '\\$&')}*`;
  if (r.op === 'ends') val = `*${r.value.replace(/[*?\\]/g, '\\$&')}`;
  let t;
  if (r.part === 'body') t = `body :text ${match} ${q(val)}`;
  else if (r.part === 'any') t = `header ${match} ["From","To","Cc","Subject","Reply-To"] ${q(val)}`;
  else if (r.part === 'header') t = `header ${match} ${q(r.header)} ${q(val)}`;
  else if (r.part === 'size') return `size :${r.op === 'over' ? 'over' : 'under'} ${Number(r.value)}K`;
  else if (r.part === 'spam') return `header :contains "X-Spam-Level" ${q('*'.repeat(Math.max(1, Math.min(20, Number(r.value)))))}`;
  else t = `header ${match} ${JSON.stringify(hdr)} ${q(val)}`;
  return r.op === 'notcontains' ? `not ${t}` : t;
}
function action(a) {
  switch (a.type) {
    case 'discard': return 'discard;';
    case 'fail': return `reject ${q(a.value || 'Message rejected')};`;
    case 'redirect': return `redirect ${q(a.value)};`;
    case 'folder': return `fileinto :create ${q(a.value)};`;
    case 'stop': return 'stop;';
    default: return '';
  }
}
function filterBlock(f) {
  const tests = f.rules.map(test);
  const cond = tests.length === 1 ? tests[0] : `${f.match === 'any' ? 'anyof' : 'allof'}(${tests.join(', ')})`;
  return `# ${f.name.replace(/[\r\n]/g, ' ')}\nif ${cond} {\n${f.actions.map((a) => `  ${action(a)}`).join('\n')}\n}`;
}
function sieveScript(store, box) {
  const out = [];
  const spam = { enabled: false, autoDelete: false, deleteScore: 10, spamBox: true, whitelist: [], blacklist: [], ...JSON.parse((store.get("SELECT value FROM web_settings WHERE account = ? AND key = 'spam'", box.account) || { value: '{}' }).value) };
  const glob = store.all("SELECT * FROM mail_filters WHERE account = ? AND scope = '*' AND enabled = 1 ORDER BY position, id", box.account);
  const mine = store.all('SELECT * FROM mail_filters WHERE account = ? AND scope = ? AND enabled = 1 ORDER BY position, id', box.account, box.address);
  const auto = store.get('SELECT * FROM autoresponders WHERE address = ?', box.address);
  const parse = (f) => ({ ...f, rules: JSON.parse(f.rules), actions: JSON.parse(f.actions) });
  if (spam.enabled && spam.blacklist.length) out.push(`if address :is "from" ${JSON.stringify(spam.blacklist)} { discard; stop; }`);
  for (const f of glob.map(parse)) out.push(filterBlock(f));
  for (const f of mine.map(parse)) out.push(filterBlock(f));
  if (spam.enabled) {
    const rules = [];
    if (spam.autoDelete) rules.push(`if header :contains "X-Spam-Level" ${q('*'.repeat(Math.max(1, Math.min(20, spam.deleteScore))))} { discard; stop; }`);
    if (spam.spamBox) rules.push('if header :is "X-Spam-Flag" "YES" { fileinto :create "Junk"; stop; }');
    if (rules.length) out.push(spam.whitelist.length ? `if not address :is "from" ${JSON.stringify(spam.whitelist)} {\n${rules.join('\n')}\n}` : rules.join('\n'));
  }
  out.push(...require('../ops/boxtrapper').sieve(store, box));
  if (auto) {
    const now = [];
    if (auto.start) now.push(`currentdate :value "ge" "iso8601" ${q(new Date(auto.start).toISOString())}`);
    if (auto.stop) now.push(`currentdate :value "lt" "iso8601" ${q(new Date(auto.stop).toISOString())}`);
    const vac = `vacation :seconds ${Math.max(0, auto.interval_hours) * 3600} :subject ${q(auto.subject)} :from ${q(auto.from_name ? `"${auto.from_name.replace(/["\\]/g, '')}" <${box.address}>` : box.address)}${auto.html ? ' :mime' : ''} ${q(auto.html ? `MIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${auto.body}` : auto.body)};`;
    out.push(now.length ? `if allof(${now.join(', ')}) {\n  ${vac}\n}` : vac);
  }
  if (!out.length) return '# No filters.\nkeep;\n';
  return `require ["fileinto", "mailbox", "reject", "vacation", "vacation-seconds", "body", "date", "relational", "regex"];\n# Generated by the control panel. Edit filters in the hosting panel.\n${out.join('\n')}\n`;
}
// Writes the Sieve script of a mailbox as the account (the account owns its mail settings).
async function writeSieve(store, address) {
  const box = store.get('SELECT * FROM email_accounts WHERE address = ?', address);
  if (!box) return;
  const { runAs } = require('./runas');
  const rel = sieveRel(box.domain, box.local);
  await runAs(box.account, 'mkdirp', { path: path.posix.dirname(rel) });
  await runAs(box.account, 'write', { path: rel }, { input: sieveScript(store, box) });
  // A stale compiled copy would be used until it is older than the script; remove it.
  await runAs(box.account, 'trash', { paths: [rel.replace(/\.sieve$/, '.svbin')], permanent: true }).catch(() => {});
}
async function writeAllSieve(store, account) {
  for (const b of store.all('SELECT address FROM email_accounts WHERE account = ?', account)) await writeSieve(store, b.address);
}
async function checkSieve(store, address) {
  const box = store.get('SELECT * FROM email_accounts WHERE address = ?', address);
  if (!box || !fs.existsSync('/usr/bin/sievec')) return;
  const { uid, gid } = ids(box.account);
  const r = await run('sievec', [sievePath(box.account, box.domain, box.local), '-'], { uid, gid });
  if (!r.ok) throw httpError(400, `The filter is not valid: ${(r.stderr || r.stdout).trim().split('\n').slice(-1)[0]}`);
}

// ---------------------------------------------------------------- disk usage (as the account)
async function usage(user, domain, local) {
  const dir = mailHome(user, domain, local);
  const { uid, gid } = ids(user);
  const r = await run('du', ['-sb', '--', dir], { uid, gid, timeout: 120000 });
  return r.ok ? Number(r.stdout.split('\t')[0]) || 0 : 0;
}
async function folders(user, address) {
  const r = await run('doveadm', ['-f', 'flow', 'mailbox', 'status', '-u', address, 'messages vsize', '*']);
  if (!r.ok) return [];
  return r.stdout.trim().split('\n').filter(Boolean).map((l) => {
    const m = l.match(/^(.*?) messages=(\d+) vsize=(\d+)/);
    return m ? { name: m[1], messages: Number(m[2]), size: Number(m[3]) } : null;
  }).filter((f) => f && !/^dovecot[.-]/.test(f.name)); // Dovecot's own lock/index dirs are not mail folders
}

// ---------------------------------------------------------------- mail log
// Postfix writes to MAIL_LOG (maillog_file). Lines are joined by queue id into deliveries.
function readLog(maxBytes = 8 * 1024 * 1024) {
  let text = '';
  for (const f of [`${MAIL_LOG}.1`, MAIL_LOG]) {
    try {
      const st = fs.statSync(f); const fd = fs.openSync(f, 'r');
      const len = Math.min(st.size, maxBytes); const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len); fs.closeSync(fd);
      text += buf.toString('utf8');
    } catch { /* missing */ }
  }
  return text.split('\n');
}
function parseLog(lines) {
  const byId = new Map(); const out = [];
  const timeOf = (l) => { const m = l.match(/^(\d{4}-\d\d-\d\dT[\d:.]+[+-]\d\d:?\d\d|\w{3} [ \d]\d \d\d:\d\d:\d\d)/); return m ? Date.parse(/^\d{4}/.test(m[1]) ? m[1] : `${m[1]} ${new Date().getFullYear()}`) : null; };
  for (const l of lines) {
    const m = l.match(/postfix\/([\w/-]+)\[\d+\]: ([0-9A-F]{6,}|[0-9B-DF-HJ-NP-TV-Zb-df-hj-np-tv-z]{10,}|NOQUEUE): (.*)$/);
    if (!m) continue;
    const [, svc, id, rest] = m; const t = timeOf(l);
    if (id === 'NOQUEUE') {
      const r = rest.match(/reject: \w+ from ([^:]+): (\d{3}[^;]*); from=<([^>]*)> to=<([^>]*)>/);
      if (r) out.push({ id: null, time: t, from: r[3], to: r[4], status: 'rejected', result: r[2].trim(), relay: r[1], service: svc });
      continue;
    }
    const e = byId.get(id) || { from: '', client: '', size: 0, subject: '' };
    byId.set(id, e);
    let x;
    if ((x = rest.match(/^client=(.*)$/))) { e.client = x[1]; const u = rest.match(/sasl_username=([^,\s]+)/); if (u) e.user = u[1]; }
    else if ((x = rest.match(/^uid=(\d+) from=</))) e.uid = Number(x[1]); // sent by a program on this server
    else if ((x = rest.match(/^from=<([^>]*)>, size=(\d+)/))) { e.from = x[1]; e.size = Number(x[2]); }
    else if ((x = rest.match(/sasl_username=(\S+)/))) e.user = x[1];
    else if ((x = rest.match(/^to=<([^>]*)>,(?: orig_to=<([^>]*)>,)? relay=([^,]+),.*? status=(\w+) \((.*)\)$/))) {
      out.push({ id, time: t, from: e.from, to: x[1], origTo: x[2] || null, relay: x[3], status: x[4], result: x[5], size: e.size, client: e.client, user: e.user || null, uid: e.uid ?? null, service: svc });
    }
  }
  return out.sort((a, b) => (b.time || 0) - (a.time || 0));
}

// ---------------------------------------------------------------- sending limits (Postfix policy service)
// Postfix asks at end of message for authenticated senders; we count messages per hour per mailbox and
// per account, and refuse mailboxes whose sending is suspended.
let policyServer = null;
const sent = new Map(); // key -> [timestamps of messages sent in the last hour]
const resetSending = (account) => sent.delete(`acct:${account}`);
// Ends open IMAP/POP3 sessions of a mailbox (after a password change, suspension or removal).
const kick = (address) => run('doveadm', ['kick', address]);
const recent = (k) => { const now = Date.now(); const a = (sent.get(k) || []).filter((t) => now - t < 3600000); sent.set(k, a); return a; };
// Counts n messages sent by the server for an account (mailing lists). false: over the hourly limit, nothing counted.
function countSending(store, account, n) {
  const max = require('../ops/accounts').limitsOf(store, store.get('SELECT * FROM accounts WHERE username = ?', account)).max_email_per_hour;
  const a = recent(`acct:${account}`);
  if (max !== null && max !== undefined && a.length + n > max) return false;
  for (let i = 0; i < n; i++) a.push(Date.now());
  return true;
}
function startPolicy(store) {
  if (policyServer) return;
  policyServer = net.createServer((sock) => {
    let buf = '';
    sock.setTimeout(30000, () => sock.destroy());
    sock.on('error', () => {});
    sock.on('data', (d) => {
      buf += d;
      if (buf.length > 64 * 1024) { sock.destroy(); return; }
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const req = Object.fromEntries(buf.slice(0, i).split('\n').map((l) => { const j = l.indexOf('='); return [l.slice(0, j), l.slice(j + 1)]; }));
        buf = buf.slice(i + 2);
        let res = 'DUNNO';
        try { res = decide(store, req, recent); } catch { res = 'DUNNO'; }
        sock.write(`action=${res}\n\n`);
      }
    });
  });
  policyServer.on('error', () => { policyServer = null; });
  policyServer.listen(POLICY_PORT, '127.0.0.1');
}
function decide(store, req, recent) {
  const user = (req.sasl_username || '').toLowerCase();
  if (!user) return 'DUNNO';
  const box = store.get('SELECT e.*, a.suspended acct_suspended, a.package FROM email_accounts e JOIN accounts a ON a.username = e.account WHERE e.address = ?', user);
  if (!box) return 'DUNNO';
  if (box.suspend_outgoing || box.acct_suspended) return 'REJECT Sending mail from this address is suspended';
  const limits = require('../ops/accounts').limitsOf(store, store.get('SELECT * FROM accounts WHERE username = ?', box.account));
  const perHour = limits.max_email_per_hour;
  const rcpt = Math.max(1, Number(req.recipient_count) || 1);
  const a = recent(`acct:${box.account}`);
  if (perHour !== null && perHour !== undefined && a.length + rcpt > perHour) return `DEFER_IF_PERMIT Your account may send ${perHour} messages per hour; try again later`;
  for (let k = 0; k < rcpt; k++) a.push(Date.now());
  return 'DUNNO';
}

module.exports = {
  mailHome, isMdbox, CONVERT, second, available, rebuild, writeSieve, writeAllSieve, checkSieve, sieveScript, publishDkim, dkimRecord, readDkimKey, restoreDkimKey, expectedSpf, removeDomain, writeSso,
  usage, folders, readLog, parseLog, startPolicy, countSending, resetSending, kick, mailHome, sievePath, mailDomains, LOCAL, SELECTOR, POLICY_PORT, MAIL_LOG,
};
