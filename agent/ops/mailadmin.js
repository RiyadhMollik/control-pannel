'use strict';
// Admin panel Email tools: Mail Troubleshooter, Email Deliverability, Filter Incoming Emails by Domain,
// Greylisting, Repair Mailbox Permissions, Spamd Startup Configuration, Mail Statistics, View Sent Summary.
const fs = require('fs');
const net = require('net');
const path = require('path');
const v = require('../../shared/validate');
const { run, must } = require('../../shared/exec');
const mail = require('../lib/mail');
const linux = require('../lib/linux');
const cidr = require('../lib/cidr');
const { applyFiles, waitActive } = require('../lib/safeconf');
const mailOps = require('./mail');

const schema = `
CREATE TABLE IF NOT EXISTS greylist (net TEXT NOT NULL, sender TEXT NOT NULL, rcpt TEXT NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL, passed INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (net, sender, rcpt));
CREATE INDEX IF NOT EXISTS greylist_last ON greylist(last);`;

const CP = '/etc/postfix/cp';
const SENDERS = path.join(CP, 'sender_access');
const GREY_PORT = 10032;
const GREY = { enabled: false, delay: 300, window: 24, lifetime: 35, trusted: [], skipDomains: [] };
const greyConf = (store) => ({ ...GREY, ...store.setting('greylisting', {}) });
const installed = (ctx) => { if (!mail.available()) throw ctx.httpError(503, 'The mail server is not installed on this server'); };

// ---------------------------------------------------------------- our part of smtpd_recipient_restrictions
// Both checks go after the existing ones, so they only ever see mail from outside for a local domain;
// signed-in users and this server itself are accepted before them.
const TOKENS = { senders: `check_sender_access hash:${SENDERS}`, grey: `check_policy_service { inet:127.0.0.1:${GREY_PORT}, timeout=10s, default_action=DUNNO }` };
async function applySmtpd(store) {
  const geo = require('./mailgeo');
  const key = 'smtpd_recipient_restrictions';
  const old = (await must('postconf', ['-h', key])).stdout.trim();
  let base = old; for (const t of [...Object.values(TOKENS), geo.token]) base = base.split(t).join('');
  base = base.split(',').map((x) => x.trim()).filter(Boolean).join(',');
  // Without this rule in front, a later "accept" could turn the server into an open relay.
  if (!/reject_unauth_destination/.test(base)) throw Object.assign(new Error('The Postfix recipient rules were changed by hand (reject_unauth_destination is missing), so nothing was added'), { status: 409 });
  const want = [base, ...(store.setting('mail_blocked_domains', []).length ? [TOKENS.senders] : []), ...(geo.on(store) ? [geo.token] : []), ...(greyConf(store).enabled ? [TOKENS.grey] : [])].join(',');
  if (want === old) return;
  await must('postconf', ['-e', `${key}=${want}`]);
  const chk = await run('postfix', ['check']);
  if (!chk.ok) { await must('postconf', ['-e', `${key}=${old}`]); throw Object.assign(new Error(`Nothing was changed. Postfix refused the settings: ${chk.stderr.trim().split('\n').pop()}`), { status: 400 }); }
  await must('systemctl', ['reload', 'postfix']);
}
async function writeSenders(store) {
  const list = store.setting('mail_blocked_domains', []);
  fs.writeFileSync(`${SENDERS}.new`, `# Managed by the control panel.\n${list.map((d) => `${d.domain} REJECT Mail from this domain is not accepted here`).join('\n')}\n`, { mode: 0o644 });
  fs.renameSync(`${SENDERS}.new`, SENDERS);
  await must('postmap', [`hash:${SENDERS}`]);
}

// ---------------------------------------------------------------- greylisting policy service
const netOf = (ip) => { const c = cidr.parse(`${ip.replace(/^::ffff:(?=\d+\.)/i, '')}/${ip.includes(':') && !/^::ffff:\d+\./i.test(ip) ? 64 : 24}`); return c ? c[0] : null; };
function greyDecide(store, r) {
  const c = greyConf(store);
  if (!c.enabled || r.protocol_state !== 'RCPT' || r.sasl_username) return 'DUNNO';
  const block = netOf(r.client_address || ''); const rcpt = (r.recipient || '').toLowerCase(); const sender = (r.sender || '').toLowerCase().slice(0, 254);
  if (!block || !rcpt || c.skipDomains.includes(rcpt.split('@')[1]) || c.trusted.some((t) => cidr.contains(t.cidr, r.client_address))) return 'DUNNO';
  const now = Date.now(); const k = [block, sender, rcpt.slice(0, 254)];
  const g = store.get('SELECT * FROM greylist WHERE net = ? AND sender = ? AND rcpt = ?', ...k);
  const later = 'DEFER_IF_PERMIT Greylisted: please try again in a few minutes';
  if (g && g.passed) { store.run('UPDATE greylist SET last = ?, passed = passed + 1 WHERE net = ? AND sender = ? AND rcpt = ?', now, ...k); return 'DUNNO'; }
  if (g && now - g.first <= c.window * 3600000) {
    const ok = now - g.first >= c.delay * 1000;
    store.run('UPDATE greylist SET last = ?, tries = tries + 1, passed = ? WHERE net = ? AND sender = ? AND rcpt = ?', now, ok ? 1 : 0, ...k);
    return ok ? 'DUNNO' : later;
  }
  store.run('INSERT OR REPLACE INTO greylist (net, sender, rcpt, first, last) VALUES (?,?,?,?,?)', ...k, now, now);
  return later;
}
let grey = null;
function startGrey(store) {
  if (grey) return;
  grey = net.createServer((sock) => {
    let buf = ''; sock.setTimeout(300000, () => sock.destroy()); sock.on('error', () => {});
    sock.on('data', (d) => {
      buf += d; if (buf.length > 65536) { sock.destroy(); return; }
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const req = Object.fromEntries(buf.slice(0, i).split('\n').map((l) => { const j = l.indexOf('='); return [l.slice(0, j), l.slice(j + 1)]; })); buf = buf.slice(i + 2);
        let res = 'DUNNO'; try { res = greyDecide(store, req); } catch (e) { console.error('[cpd] greylisting:', e.message); } // a fault must never stop mail
        sock.write(`action=${res}\n\n`);
      }
    });
  });
  grey.on('error', (e) => { console.error('[cpd] greylisting:', e.message); grey = null; });
  grey.listen(GREY_PORT, '127.0.0.1');
}
function cleanGrey(store) {
  const c = greyConf(store); const now = Date.now();
  store.run('DELETE FROM greylist WHERE (passed = 0 AND first < ?) OR (passed > 0 AND last < ?)', now - c.window * 3600000, now - c.lifetime * 86400000);
}

// ---------------------------------------------------------------- Mail Troubleshooter
async function map(name, key) { const r = await run('postmap', ['-q', key, `hash:${path.join(CP, name)}`]); return r.ok ? r.stdout.trim() : null; }
async function route(store, address, seen = new Set(), depth = 0) {
  const node = { address, steps: [], children: [], result: null };
  if (seen.has(address) || depth > 10) { node.result = 'loop'; node.steps.push('This address was already visited: a forwarding loop'); return node; }
  seen.add(address);
  const [local, domain] = address.split('@');
  if (!(await map('vdomains', domain))) {
    const acct = store.get('SELECT account FROM domains WHERE domain = ?', domain);
    if (acct) node.steps.push(`${domain} is on this server (${acct.account}), but its Email Routing says a remote server handles its mail`);
    const mx = await mailOps.lookup(domain, 'MX'); node.result = 'remote'; node.mx = mx.sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    if (mx.length) node.steps.push(`Delivered over SMTP to the mail server(s) of ${domain}: ${node.mx.map((m) => m.replace(/^\d+ /, '').replace(/\.$/, '')).join(', ')}`);
    else { const a = await mailOps.lookup(domain, 'A'); if (a.length) node.steps.push(`${domain} has no MX record, so mail goes to its address ${a.join(', ')}`); else { node.result = 'failed'; node.steps.push(`${domain} has no MX or A record that this server can find: mail would be returned to the sender`); } }
    return node;
  }
  node.account = (store.get('SELECT account FROM domains WHERE domain = ?', domain) || {}).account || null;
  node.steps.push(`${domain} is delivered on this server${node.account ? ` (account ${node.account})` : ''}`);
  const deny = await map('recipient_access', address);
  if (deny && deny.startsWith('REJECT')) { node.result = 'rejected'; node.steps.push(`Refused by a forwarder: "${deny.slice(7)}"`); return node; }
  let hit = await map('valiases', address); let how = 'Forwarder';
  if (!hit && local.includes('+')) { const plain = `${local.split('+')[0]}@${domain}`; if (await map('valiases', plain) || await map('vmailbox', plain)) { node.steps.push(`The part after "+" is ignored: treated as ${plain}`); node.children.push(await route(store, plain, seen, depth + 1)); node.result = 'forwarded'; return node; } }
  const box = await map('vmailbox', address);
  if (!hit && !box) { hit = await map('valiases', `@${domain}`); how = 'Default address or domain forwarder'; if (hit && /^@/.test(hit)) hit = `${local}${hit}`; }
  const targets = hit ? hit.split(/,\s*/).filter((t) => t !== address) : [];
  if (targets.length) {
    node.result = 'forwarded';
    for (const t of targets) {
      if (t === 'cp-blackhole@localhost') { node.steps.push(`${how}: the message is accepted and thrown away`); if (targets.length === 1 && !box) node.result = 'discarded'; continue; }
      const list = t.match(/^l(\d+)@lists\.cp\.invalid$/);
      if (list) { const l = store.get('SELECT name, post, (SELECT COUNT(*) FROM mail_list_members WHERE list = id) n FROM mail_lists WHERE id = ?', Number(list[1])); node.result = 'list'; node.steps.push(l ? `Mailing list "${l.name}" with ${l.n} subscriber(s); posting: ${l.post}` : 'A mailing list that no longer exists'); continue; }
      node.steps.push(`${how}: sent on to ${t}`); node.children.push(await route(store, t, new Set(seen), depth + 1));
    }
  }
  if (box) {
    const b = store.get('SELECT * FROM email_accounts WHERE address = ?', address);
    if (!targets.length) node.result = 'mailbox';
    node.steps.push(`Delivered to the mailbox ${address}${b && b.quota_mb ? ` (quota ${b.quota_mb} MB)` : ''}`);
    if (b) {
      const n = store.get("SELECT COUNT(*) n FROM mail_filters WHERE account = ? AND scope IN ('*', ?) AND enabled = 1", b.account, address).n; if (n) node.steps.push(`${n} email filter(s) are applied before delivery and may move, forward or discard the message`);
      if (store.get('SELECT 1 FROM autoresponders WHERE address = ?', address)) node.steps.push('An autoresponder answers the sender');
    }
  } else if (!targets.length) {
    node.result = 'rejected'; const b = store.get('SELECT suspend_incoming FROM email_accounts WHERE address = ?', address);
    node.steps.push(b && b.suspend_incoming ? 'Refused: receiving mail is suspended for this mailbox' : 'Refused: there is no such mailbox, forwarder or default address');
  }
  return node;
}

// ---------------------------------------------------------------- statistics from the mail log
const domOf = (a) => (a || '').split('@')[1] || '';
function top(list, key, n = 15) {
  const m = new Map(); for (const e of list) { const k = key(e); if (!k) continue; const c = m.get(k) || { name: k, messages: 0, bytes: 0 }; c.messages++; c.bytes += e.size || 0; m.set(k, c); }
  return [...m.values()].sort((a, b) => b.messages - a.messages).slice(0, n);
}
const logSince = (days) => { const from = Date.now() - days * 86400000; const all = mail.parseLog(mail.readLog()); return { list: all.filter((e) => e.time && e.time >= from), oldest: all.length ? Math.min(...all.map((e) => e.time || Infinity)) : null }; };

const SPAMD = '/etc/default/spamd';
const SPAMD_OPTS = { maxChildren: '--max-children', minSpare: '--min-spare', maxSpare: '--max-spare', maxConnPerChild: '--max-conn-per-child', timeoutChild: '--timeout-child' };
function spamdLine() { const t = fs.readFileSync(SPAMD, 'utf8'); const m = t.match(/^OPTIONS="([^"\n]*)"/m); return { text: t, options: m ? m[1] : null }; }
const domainS = v.str({ re: v.RE.domain, lower: true });
const daysS = v.optional(v.int({ min: 1, max: 30 }), 7);

const ops = {
  'mailadm.trace': {
    role: 'root', read: true, schema: v.obj({ address: v.str({ max: 254, re: v.RE.email, lower: true }) }),
    async handler({ address }, ctx) {
      installed(ctx);
      const recent = mail.parseLog(mail.readLog()).filter((e) => e.to === address || e.origTo === address).slice(0, 20);
      return { route: await route(ctx.store, address), recent };
    },
  },

  // ---------- Email Deliverability ----------
  'mailadm.domains': {
    role: 'admin', read: true, schema: v.obj({}),
    handler(_, ctx) {
      const root = ctx.actor.role === 'root';
      return mail.mailDomains(ctx.store).filter((d) => d.routing !== 'remote').map((d) => ({ domain: d.domain, account: d.account, owner: ctx.store.get('SELECT owner FROM accounts WHERE username = ?', d.account).owner })).filter((d) => root || d.owner === ctx.actor.name);
    },
  },
  'mailadm.check': {
    role: 'admin', read: true, schema: v.obj({ domain: domainS }),
    async handler({ domain }, ctx) {
      installed(ctx); ownDomain(ctx, domain);
      const r = await mailOps.deliverability(ctx, domain); const host = require('os').hostname();
      const ip = ctx.store.setting('shared_ip', require('./system').primaryIp());
      const ptr = net.isIP(ip) ? (await run('dig', ['+short', '+time=3', '+tries=1', '-x', ip])).stdout.trim().split('\n').filter((l) => l && !l.startsWith(';')).map((x) => x.replace(/\.$/, '').toLowerCase()) : [];
      const back = ptr.length ? await mailOps.lookup(ptr[0], 'A') : [];
      const ok = ptr.length === 1 && ptr[0] === host && back.includes(ip);
      return { ...r, dmarc: { ...r.dmarc, ok: r.dmarc.found.length === 1, expected: 'v=DMARC1; p=none;', problem: !r.dmarc.found.length ? 'No DMARC record' : r.dmarc.found.length > 1 ? 'More than one DMARC record' : null },
        ptr: { ok, found: ptr, expected: host, ip, problem: ok ? null : !ptr.length ? `${ip} has no reverse DNS name` : ptr[0] !== host ? `${ip} points to ${ptr.join(', ')}, but this mail server calls itself ${host}` : `${ptr[0]} does not point back to ${ip}` } };
    },
  },
  'mailadm.repair': {
    role: 'admin', schema: v.obj({ domain: domainS, dmarc: v.optional(v.bool(), false) }), target: (a) => a.domain,
    async handler({ domain, dmarc }, ctx) {
      installed(ctx); ownDomain(ctx, domain); const dns = require('../lib/dns');
      if (!mail.dkimRecord(domain)) await mail.rebuild(ctx.store);
      if (!(await mail.publishDkim(ctx.store, domain, { spf: true }))) throw ctx.httpError(400, `The DNS for ${domain} is not hosted on this server. Add the records at its DNS provider.`);
      if (dmarc) {
        const zone = dns.zoneFor(ctx.store, domain); const name = dns.relName(zone, `_dmarc.${domain}.`);
        if (!ctx.store.get("SELECT 1 FROM dns_records WHERE zone = ? AND name = ? AND type = 'TXT'", zone, name)) { ctx.store.run("INSERT INTO dns_records (zone, name, ttl, type, value) VALUES (?,?,?,'TXT','v=DMARC1; p=none;')", zone, name, dns.DEFAULT_TTL); await dns.writeZone(ctx.store, zone); }
      }
    },
  },

  // ---------- Filter Incoming Emails by Domain ----------
  'mailadm.blocked': { role: 'root', read: true, schema: v.obj({}), handler: (_, { store }) => store.setting('mail_blocked_domains', []) },
  'mailadm.setBlocked': {
    role: 'root', schema: v.obj({ add: v.optional(v.arr(v.str({ re: /^(?=.{2,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z][a-z0-9-]{0,61}[a-z0-9]$/, lower: true }), { max: 1000 }), []), remove: v.optional(v.arr(v.str({ max: 253 }), { max: 5000 }), []) }),
    target: (a) => `+${a.add.length} -${a.remove.length}`,
    async handler({ add, remove }, ctx) {
      installed(ctx); const old = ctx.store.setting('mail_blocked_domains', []);
      const own = add.find((d) => ctx.store.get('SELECT 1 FROM domains WHERE domain = ? OR domain LIKE ?', d, `%.${d}`));
      if (own) throw ctx.httpError(400, `${own} is used by an account on this server`);
      const gone = new Set(remove); const m = new Map(old.filter((d) => !gone.has(d.domain)).map((d) => [d.domain, d]));
      for (const d of add) if (!m.has(d)) m.set(d, { domain: d, added: Date.now() });
      if (m.size > 5000) throw ctx.httpError(400, 'At most 5000 domains can be blocked');
      ctx.store.setSetting('mail_blocked_domains', [...m.values()].sort((a, b) => a.domain.localeCompare(b.domain)));
      try { await writeSenders(ctx.store); await applySmtpd(ctx.store); } catch (e) { ctx.store.setSetting('mail_blocked_domains', old); await writeSenders(ctx.store); throw e; }
      return ctx.store.setting('mail_blocked_domains', []);
    },
  },

  // ---------- Greylisting ----------
  'mailadm.grey': {
    role: 'root', read: true, schema: v.obj({ q: v.optional(v.str({ max: 100, lower: true }), '') }),
    handler({ q }, { store }) {
      const like = `%${q}%`;
      return { config: greyConf(store), running: !!grey, waiting: store.get('SELECT COUNT(*) n FROM greylist WHERE passed = 0').n, known: store.get('SELECT COUNT(*) n FROM greylist WHERE passed > 0').n,
        domains: mail.mailDomains(store).filter((d) => d.routing !== 'remote').map((d) => d.domain), entries: store.all('SELECT * FROM greylist WHERE net LIKE ? OR sender LIKE ? OR rcpt LIKE ? ORDER BY last DESC LIMIT 500', like, like, like) };
    },
  },
  'mailadm.setGrey': {
    role: 'root',
    schema: v.obj({ enabled: v.bool(), delay: v.int({ min: 10, max: 3600 }), window: v.int({ min: 1, max: 72 }), lifetime: v.int({ min: 1, max: 365 }), trusted: v.arr(v.obj({ ip: v.str({ max: 50 }), note: v.optional(v.str({ max: 100 }), '') }), { max: 1000 }), skipDomains: v.arr(domainS, { max: 5000 }) }),
    async handler(c, ctx) {
      installed(ctx); if (c.enabled && !grey) throw ctx.httpError(500, 'The greylisting service is not running');
      if (c.delay >= c.window * 3600) throw Object.assign(ctx.httpError(400, 'The retry window must be longer than the delay'), { field: 'window' });
      const trusted = c.trusted.flatMap((t) => { const l = cidr.parse(t.ip); if (!l) throw Object.assign(ctx.httpError(400, `Not an IP address or range: ${t.ip}`), { field: 'trusted' }); return l.map((x) => ({ cidr: x, note: t.note })); });
      const old = greyConf(ctx.store); ctx.store.setSetting('greylisting', { ...c, trusted });
      try { await applySmtpd(ctx.store); } catch (e) { ctx.store.setSetting('greylisting', old); throw e; }
    },
  },
  'mailadm.clearGrey': { role: 'root', schema: v.obj({}), handler(_, { store }) { store.run('DELETE FROM greylist'); } },

  // ---------- Repair Mailbox Permissions ----------
  'mailadm.repairPerms': {
    role: 'root', schema: v.obj({ usernames: v.optional(v.arr(v.str({ re: v.RE.username }), { min: 1, max: 5000 })) }), target: (a) => (a.usernames ? a.usernames.join(', ').slice(0, 200) : 'all accounts'),
    async handler({ usernames }, ctx) {
      const list = usernames ? usernames.map((u) => { if (!ctx.store.get('SELECT 1 FROM accounts WHERE username = ?', u)) throw ctx.httpError(404, `No account named ${u}`); return u; }) : ctx.store.all('SELECT username FROM accounts').map((a) => a.username);
      const results = [];
      for (const u of list) {
        const { uid, gid } = linux.ids(u); const home = linux.homeOf(u); const dir = path.join(home, 'mail');
        // Owner, as root. -execdir works from inside the opened folder and chown -h never follows a link, so a
        // link planted in the mailbox cannot redirect this to another file. Files with a second name are skipped.
        const wrong = ['-xdev', '(', '!', '-uid', String(uid), '-o', '!', '-gid', String(gid), ')', '!', '(', '-type', 'f', '-links', '+1', ')'];
        const own = await run('find', ['-P', dir, ...wrong, '-printf', 'x', '-execdir', 'chown', '-h', '--', `${uid}:${gid}`, '{}', ';'], { timeout: 600000, cwd: '/' });
        // Modes, as the account itself.
        const as = { uid, gid, cwd: home, timeout: 600000 };
        const dirs = await run('find', ['-P', dir, '-xdev', '-type', 'd', '!', '-perm', '700', '-printf', 'x', '-exec', 'chmod', '700', '{}', ';'], as);
        const files = await run('find', ['-P', dir, '-xdev', '-type', 'f', '-perm', '/177', '-printf', 'x', '-exec', 'chmod', '600', '{}', ';'], as);
        results.push({ username: u, owners: own.stdout.length, modes: dirs.stdout.length + files.stdout.length, ok: own.ok && dirs.ok && files.ok, error: own.ok && dirs.ok && files.ok ? null : (own.stderr || dirs.stderr || files.stderr).trim().split('\n')[0] });
      }
      return { results };
    },
  },

  // ---------- Spamd Startup Configuration ----------
  'mailadm.spamd': {
    role: 'root', read: true, schema: v.obj({}),
    async handler(_, ctx) {
      if (!fs.existsSync(SPAMD)) throw ctx.httpError(503, 'SpamAssassin is not installed on this server');
      const { options } = spamdLine(); const get = (f) => { const m = (options || '').match(new RegExp(`${f}[= ](\\d+)`)); return m ? Number(m[1]) : null; };
      return { active: (await run('systemctl', ['is-active', 'spamd'])).stdout.trim() === 'active', options, ...Object.fromEntries(Object.entries(SPAMD_OPTS).map(([k, f]) => [k, get(f)])) };
    },
  },
  'mailadm.setSpamd': {
    role: 'root', schema: v.obj({ maxChildren: v.int({ min: 1, max: 50 }), minSpare: v.optional(v.int({ min: 1, max: 50 }), null), maxSpare: v.optional(v.int({ min: 1, max: 50 }), null), maxConnPerChild: v.optional(v.int({ min: 1, max: 100000 }), null), timeoutChild: v.optional(v.int({ min: 10, max: 3600 }), null) }),
    async handler(a, ctx) {
      if (a.minSpare > a.maxChildren || a.maxSpare > a.maxChildren) throw ctx.httpError(400, 'Idle processes cannot be more than the maximum number of processes');
      if (a.minSpare && a.maxSpare && a.minSpare > a.maxSpare) throw ctx.httpError(400, 'The minimum idle processes cannot be more than the maximum');
      const { text, options } = spamdLine(); if (options === null) throw ctx.httpError(409, `No OPTIONS="…" line in ${SPAMD}`);
      let o = options; for (const [k, f] of Object.entries(SPAMD_OPTS)) { o = o.replace(new RegExp(`\\s*${f}[= ]\\d+`), ''); if (a[k]) o += ` ${f} ${a[k]}`; }
      await applyFiles([{ file: SPAMD, content: text.replace(/^OPTIONS="[^"\n]*"/m, () => `OPTIONS="${o.trim()}"`) }], { activate: () => must('systemctl', ['restart', 'spamd']), verify: () => waitActive('spamd', 3000) });
    },
  },

  // ---------- Mail Statistics and Sent Summary ----------
  'mailadm.stats': {
    role: 'root', read: true, schema: v.obj({ days: daysS }),
    async handler({ days }, ctx) {
      // Hops inside this server (to the mailing list service, to nowhere) are not messages of their own.
      const { list: all, oldest } = logSince(days); const list = all.filter((e) => !['lists.cp.invalid', 'localhost'].includes(domOf(e.to))); const local = new Set(mail.mailDomains(ctx.store).map((d) => d.domain));
      const byDay = new Map(); const hours = Array(24).fill(0); const total = { sent: 0, deferred: 0, bounced: 0, rejected: 0, received: 0, bytes: 0 };
      for (const e of list) {
        const d = new Date(e.time); const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        const c = byDay.get(k) || { day: k, sent: 0, deferred: 0, bounced: 0, rejected: 0 }; if (e.status in c) c[e.status]++; byDay.set(k, c); hours[d.getHours()]++;
        if (e.status in total) total[e.status]++; if (e.status === 'sent') { total.bytes += e.size || 0; if (local.has(domOf(e.to))) total.received++; }
      }
      const q = await run('postqueue', ['-j'], { timeout: 60000 }); const ok = list.filter((e) => e.status === 'sent');
      return { days, oldest, total, queue: q.stdout.split('\n').filter(Boolean).length, byDay: [...byDay.values()].sort((a, b) => b.day.localeCompare(a.day)), hours,
        senders: top(ok, (e) => e.from), recipients: top(ok, (e) => e.to), remote: top(ok.filter((e) => !local.has(domOf(e.to))), (e) => domOf(e.to)), rejects: top(list.filter((e) => e.status === 'rejected'), (e) => e.result.replace(/<[^>]*>/g, '').slice(0, 120)) };
    },
  },
  'mailadm.sent': {
    role: 'root', read: true, schema: v.obj({ days: daysS }),
    handler({ days }, ctx) {
      const { list, oldest } = logSince(days); const groups = new Map();
      for (const e of list) {
        if (!e.user && (e.uid === null || e.uid === undefined)) continue; // came from outside
        const box = e.user ? ctx.store.get('SELECT account FROM email_accounts WHERE address = ?', e.user) : null;
        const who = e.user ? box && ctx.store.get('SELECT username, domain, owner FROM accounts WHERE username = ?', box.account) : ctx.store.get('SELECT username, domain, owner FROM accounts WHERE uid = ?', e.uid);
        const name = who ? who.username : e.user || (e.uid === 0 ? 'root (this server)' : `system user ${e.uid}`);
        const g = groups.get(name) || { name, account: who ? who.username : null, domain: who ? who.domain : '', owner: who ? who.owner : '', sent: 0, failed: 0, deferred: 0, bytes: 0, senders: new Map() };
        if (e.status === 'sent') { g.sent++; g.bytes += e.size || 0; } else if (e.status === 'deferred') g.deferred++; else g.failed++;
        const s = `${e.user || e.from || '(empty)'}${e.user ? '' : ' (program)'}`; g.senders.set(s, (g.senders.get(s) || 0) + 1); groups.set(name, g);
      }
      return { days, oldest, groups: [...groups.values()].map((g) => ({ ...g, senders: [...g.senders].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([sender, messages]) => ({ sender, messages })) })).sort((a, b) => b.sent - a.sent) };
    },
  },
};
function ownDomain(ctx, domain) {
  const d = ctx.store.get('SELECT d.domain, a.owner FROM domains d JOIN accounts a ON a.username = d.account WHERE d.domain = ?', domain);
  if (!d) throw ctx.httpError(404, 'No such domain'); if (ctx.actor.role !== 'root' && d.owner !== ctx.actor.name) throw ctx.httpError(403, 'That domain belongs to another reseller');
}

function start({ store }) {
  if (!mail.available()) return;
  startGrey(store);
  (async () => { await writeSenders(store); await applySmtpd(store); })().catch((e) => console.error('[cpd] mail filters:', e.message));
  setInterval(() => { try { cleanGrey(store); } catch { /* next hour */ } }, 3600000).unref();
}
module.exports = { ops, schema, start, applySmtpd };
