'use strict';
// Hosting panel Email (Email Accounts, Forwarders, Email Routing, Autoresponders, Default Address, Track Delivery,
// Global Email Filters, Email Filters, Email Deliverability, Address Importer, Spam Filters, Email Disk
// Usage, Webmail) and Admin panel Email (Mail Queue Manager, Mail Delivery Reports, Mail Configuration).
const crypto = require('crypto');
const v = require('../../shared/validate');
const { run, must } = require('../../shared/exec');
const mail = require('../lib/mail');
const { runAs } = require('../lib/runas');

const accounts = () => require('./accounts');
const domainS = v.str({ re: v.RE.domain, lower: true });
const localS = v.str({ max: 64, re: mail.LOCAL, lower: true });
const addrS = v.str({ max: 254, re: v.RE.email, lower: true });
const folderS = v.str({ max: 100, re: /^[A-Za-z0-9 ._&()-]{1,100}$/ });
const quotaS = v.optional(v.int({ min: 1, max: 10 * 1024 * 1024 }), null);
const DAY = 86400000;

async function need(ctx) { if (!mail.available()) throw ctx.httpError(503, 'The mail server is not installed on this server'); }
const acct = (ctx) => accounts().row(ctx.store, ctx.actor.name);
const limits = (ctx) => accounts().limitsOf(ctx.store, acct(ctx));
function myDomain(ctx, domain) {
  const d = ctx.store.get('SELECT * FROM domains WHERE domain = ? AND account = ?', domain, ctx.actor.name);
  if (!d) throw Object.assign(ctx.httpError(404, `${domain} is not on your account`), { field: 'domain' });
  return d;
}
function myBox(ctx, address) {
  const b = ctx.store.get('SELECT * FROM email_accounts WHERE address = ? AND account = ?', address, ctx.actor.name);
  if (!b) throw ctx.httpError(404, `${address} is not an email account on your account`);
  return b;
}
async function hash(password, store) {
  if (store) require('./auth').checkStrength(store, password);
  const r = await must('openssl', ['passwd', '-6', '-stdin'], { input: `${password}\n` });
  return `{SHA512-CRYPT}${r.stdout.trim()}`;
}
const count = (ctx, sql, ...a) => ctx.store.get(sql, ...a).n;
function checkQuota(ctx, quota) {
  const max = limits(ctx).email_quota_mb;
  if (max !== null && max !== undefined && (quota === null || quota > max)) throw Object.assign(ctx.httpError(400, `Your package allows mailboxes of up to ${max} MB`), { field: 'quota_mb' });
}
const rebuild = (ctx) => mail.rebuild(ctx.store);
function view(b, used) {
  return { address: b.address, domain: b.domain, local: b.local, quota_mb: b.quota_mb, used: used ?? null, created: b.created,
    suspendLogin: !!b.suspend_login, suspendIncoming: !!b.suspend_incoming, suspendOutgoing: !!b.suspend_outgoing };
}

// Creates a mailbox (also used by the Address Importer).
async function createBox(ctx, { local, domain, password, quota_mb }) {
  myDomain(ctx, domain);
  const address = `${local}@${domain}`;
  if (!v.RE.email.test(address)) throw Object.assign(ctx.httpError(400, 'That email address is not valid'), { field: 'local' });
  if (ctx.store.get('SELECT 1 FROM email_accounts WHERE address = ?', address)) throw Object.assign(ctx.httpError(409, `${address} already exists`), { field: 'local' });
  if (ctx.store.get("SELECT 1 FROM email_forwarders WHERE source = ? AND kind != 'address'", address)) throw Object.assign(ctx.httpError(409, `${address} is set to discard mail; remove that forwarder first`), { field: 'local' });
  if (require('./mailplus').exists(ctx.store, address)) throw Object.assign(ctx.httpError(409, `${address} is a mailing list`), { field: 'local' });
  const lim = limits(ctx).email_accounts;
  if (lim !== null && count(ctx, 'SELECT COUNT(*) n FROM email_accounts WHERE account = ?', ctx.actor.name) >= lim) throw ctx.httpError(403, `Your package allows ${lim} email account(s)`);
  checkQuota(ctx, quota_mb);
  const ph = await hash(password, ctx.store);
  await runAs(ctx.actor.name, 'mkdirp', { path: `/mail/${domain}/${local}` });
  ctx.store.run('INSERT INTO email_accounts (address, account, domain, local, password_hash, quota_mb, created) VALUES (?,?,?,?,?,?,?)', address, ctx.actor.name, domain, local, ph, quota_mb, Date.now());
  try { await mail.writeSieve(ctx.store, address); await rebuild(ctx); } catch (e) { ctx.store.run('DELETE FROM email_accounts WHERE address = ?', address); await rebuild(ctx).catch(() => {}); throw e; }
  return address;
}
async function addForwarder(ctx, { address, kind, dest }) {
  const [local, domain] = address.split('@');
  myDomain(ctx, domain);
  if (!mail.LOCAL.test(local)) throw Object.assign(ctx.httpError(400, 'That address is not valid'), { field: 'address' });
  if (require('./mailplus').exists(ctx.store, address)) throw Object.assign(ctx.httpError(409, `${address} is a mailing list`), { field: 'address' });
  const lim = limits(ctx).forwarders;
  if (lim !== null && count(ctx, 'SELECT COUNT(*) n FROM email_forwarders WHERE account = ?', ctx.actor.name) >= lim) throw ctx.httpError(403, `Your package allows ${lim} forwarder(s)`);
  if (kind === 'address') {
    if (!v.RE.email.test(dest)) throw Object.assign(ctx.httpError(400, 'Enter the address to forward to'), { field: 'dest' });
    if (dest === address) throw Object.assign(ctx.httpError(400, 'An address cannot forward to itself'), { field: 'dest' });
  } else if (ctx.store.get('SELECT 1 FROM email_accounts WHERE address = ?', address)) throw Object.assign(ctx.httpError(409, `${address} is a mailbox: delete it before discarding its mail`), { field: 'address' });
  if (ctx.store.get('SELECT 1 FROM email_forwarders WHERE source = ? AND dest = ? AND kind = ?', address, dest, kind)) throw ctx.httpError(409, 'That forwarder already exists');
  if (kind !== 'address' && ctx.store.get('SELECT 1 FROM email_forwarders WHERE source = ?', address)) throw ctx.httpError(409, `${address} already has forwarders; remove them first`);
  const id = ctx.store.run('INSERT INTO email_forwarders (account, domain, source, kind, dest, created) VALUES (?,?,?,?,?,?)', ctx.actor.name, domain, address, kind, dest, Date.now()).lastInsertRowid;
  try { await rebuild(ctx); } catch (e) { ctx.store.run('DELETE FROM email_forwarders WHERE id = ?', id); throw e; }
  return Number(id);
}

// ---------------------------------------------------------------- filters
const ruleS = v.obj({
  part: v.oneOf(['from', 'to', 'subject', 'reply', 'any', 'body', 'header', 'size', 'spam']),
  header: v.optional(v.str({ max: 60, re: /^[A-Za-z0-9-]{1,60}$/ }), ''),
  op: v.oneOf(['contains', 'notcontains', 'is', 'begins', 'ends', 'regex', 'over', 'under']),
  value: v.str({ max: 500 }),
});
const actionS = v.obj({ type: v.oneOf(['discard', 'fail', 'redirect', 'folder', 'stop']), value: v.optional(v.str({ max: 500 }), '') });
function checkFilter(ctx, f) {
  for (const r of f.rules) {
    if (r.part === 'header' && !r.header) throw ctx.httpError(400, 'Enter the header name');
    if ((r.part === 'size' || r.part === 'spam') && !/^\d{1,7}$/.test(r.value)) throw ctx.httpError(400, `Enter a number for the ${r.part === 'size' ? 'size (KB)' : 'spam score'}`);
    if (r.part === 'size' && !['over', 'under'].includes(r.op)) throw ctx.httpError(400, 'Size rules use "is over" or "is under"');
    if (r.op === 'regex') { try { new RegExp(r.value); } catch { throw ctx.httpError(400, 'The regular expression is not valid'); } }
  }
  for (const a of f.actions) {
    if (a.type === 'redirect' && !v.RE.email.test(a.value)) throw ctx.httpError(400, 'Enter the address to redirect to');
    if (a.type === 'folder' && !/^[A-Za-z0-9 ._&()-]{1,100}$/.test(a.value)) throw ctx.httpError(400, 'Enter a folder name (letters, numbers, spaces, . _ - & ( ))');
  }
}
async function rewriteSieve(ctx, scope) {
  if (scope === '*') await mail.writeAllSieve(ctx.store, ctx.actor.name);
  else { await mail.writeSieve(ctx.store, scope); await mail.checkSieve(ctx.store, scope); }
}

// ---------------------------------------------------------------- deliverability
async function lookup(name, type) {
  const r = await run('dig', ['+short', '+time=3', '+tries=1', name, type]);
  return r.ok ? r.stdout.trim().split('\n').filter(Boolean).map((s) => s.replace(/" "/g, '').replace(/^"|"$/g, '')) : [];
}
async function deliverability(ctx, domain) {
  const dns = require('../lib/dns');
  const zone = dns.zoneFor(ctx.store, domain);
  const local = (name, type) => {
    if (!zone) return null;
    const rel = dns.relName(zone, `${name}.`);
    return ctx.store.all('SELECT value FROM dns_records WHERE zone = ? AND name = ? AND type = ?', zone, rel, type).map((r) => r.value);
  };
  const get = async (name, type) => local(name, type) ?? lookup(name, type);
  const dkimWant = mail.dkimRecord(domain);
  const spfWant = mail.expectedSpf(ctx.store, domain);
  const spf = (await get(domain, 'TXT')).filter((x) => x.startsWith('v=spf1'));
  const dkim = (await get(`${mail.SELECTOR}._domainkey.${domain}`, 'TXT')).filter((x) => x.startsWith('v=DKIM1'));
  const ip = mail.expectedSpf(ctx.store, domain).match(/ip4:(\S+)/);
  const spfOk = spf.length === 1 && (spf[0].includes('+a') || (ip && spf[0].includes(ip[1])));
  return {
    domain, hostedHere: !!zone,
    spf: { ok: spfOk, found: spf, expected: spfWant, problem: !spf.length ? 'No SPF record' : spf.length > 1 ? 'More than one SPF record' : spfOk ? null : 'The SPF record does not authorize this server' },
    dkim: (() => {
      const ok = !!dkimWant && dkim.some((x) => x.replace(/\s/g, '') === dkimWant.replace(/\s/g, ''));
      return { ok, found: dkim, expected: dkimWant, problem: ok ? null : !dkimWant ? 'No DKIM key on this server' : !dkim.length ? 'No DKIM record' : 'The DKIM record does not match this server\'s key' };
    })(),
    dmarc: { found: (await get(`_dmarc.${domain}`, 'TXT')).filter((x) => x.startsWith('v=DMARC1')) },
  };
}

const ops = {
  // For mail programs that look up their settings (web/automail.js). Public: it only says which server handles a domain's mail.
  'mail.clientConfig': {
    role: 'public', read: true, schema: v.obj({ domain: v.str({ re: v.RE.domain, lower: true }) }),
    handler({ domain }, ctx) {
      const d = ctx.store.get("SELECT COALESCE(m.routing, 'local') routing FROM domains d LEFT JOIN mail_domains m ON m.domain = d.domain WHERE d.domain = ?", domain);
      if (!d || d.routing === 'remote') throw ctx.httpError(404, 'Mail for this domain is not handled here');
      return { host: require('os').hostname() };
    },
  },
  // ---------------------------------------------------------------- Email Accounts
  'email.list': {
    role: 'account', feature: 'email_accounts', read: true,
    schema: v.obj({ usage: v.optional(v.bool(), true) }),
    async handler({ usage }, ctx) {
      const boxes = ctx.store.all('SELECT * FROM email_accounts WHERE account = ? ORDER BY domain, local', ctx.actor.name);
      const out = [];
      for (const b of boxes) out.push(view(b, usage && mail.available() ? await mail.usage(ctx.actor.name, b.domain, b.local) : null));
      const lim = limits(ctx);
      return { available: mail.available(), accounts: out, domains: ctx.store.all('SELECT domain FROM domains WHERE account = ? ORDER BY type, domain', ctx.actor.name).map((d) => d.domain),
        limit: lim.email_accounts, maxQuota: lim.email_quota_mb, server: require('os').hostname() };
    },
  },
  'email.create': {
    role: 'account', feature: 'email_accounts',
    schema: v.obj({ local: localS, domain: domainS, password: v.password(), quota_mb: quotaS }),
    target: (a) => `${a.local}@${a.domain}`,
    async handler(a, ctx) { await need(ctx); return { address: await createBox(ctx, a) }; },
  },
  'email.update': {
    role: 'account', feature: 'email_accounts',
    schema: v.obj({ address: addrS, password: v.optional(v.password()), quota_mb: v.optional(v.int({ min: 0, max: 10 * 1024 * 1024 })),
      suspendLogin: v.optional(v.bool()), suspendIncoming: v.optional(v.bool()), suspendOutgoing: v.optional(v.bool()) }),
    target: (a) => a.address,
    async handler(a, ctx) {
      await need(ctx);
      const b = myBox(ctx, a.address);
      const set = {};
      if (a.password) set.password_hash = await hash(a.password, ctx.store);
      if (a.quota_mb !== undefined) { const q = a.quota_mb || null; checkQuota(ctx, q); set.quota_mb = q; }
      for (const [k, col] of [['suspendLogin', 'suspend_login'], ['suspendIncoming', 'suspend_incoming'], ['suspendOutgoing', 'suspend_outgoing']]) if (a[k] !== undefined) set[col] = a[k] ? 1 : 0;
      const cols = Object.keys(set);
      if (!cols.length) return view(b);
      ctx.store.run(`UPDATE email_accounts SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE address = ?`, ...cols.map((c) => set[c]), b.address);
      if (a.password) ctx.store.run('DELETE FROM webmail_sessions WHERE address = ?', b.address);
      await rebuild(ctx);
      if (a.password || a.suspendLogin) await mail.kick(b.address);
      return view(myBox(ctx, a.address));
    },
  },
  'email.delete': {
    role: 'account', feature: 'email_accounts',
    schema: v.obj({ address: addrS }),
    target: (a) => a.address,
    async handler({ address }, ctx) {
      await need(ctx);
      const b = myBox(ctx, address);
      ctx.store.tx(() => {
        ctx.store.run('DELETE FROM mail_filters WHERE account = ? AND scope = ?', ctx.actor.name, address);
        ctx.store.run('DELETE FROM email_accounts WHERE address = ?', address);
      });
      await rebuild(ctx);
      await mail.kick(address);
      await runAs(ctx.actor.name, 'trash', { paths: [`/mail/${b.domain}/${b.local}`, `/etc/${b.domain}/${b.local}`], permanent: true }).catch(() => {});
    },
  },
  'email.folders': {
    role: 'account', read: true,
    schema: v.obj({ address: addrS }),
    async handler({ address }, ctx) {
      const off = require('./packages').disabledFeatures(ctx.store, acct(ctx).package);
      if (off.has('email_disk_usage') && off.has('email_accounts')) throw ctx.httpError(403, 'This feature is not enabled for your account');
      myBox(ctx, address);
      return { address, folders: await mail.folders(ctx.actor.name, address) };
    },
  },
  'email.purge': {
    role: 'account', feature: 'email_disk_usage',
    schema: v.obj({ address: addrS, folder: folderS, olderThanDays: v.optional(v.int({ min: 0, max: 36500 }), 0), larger_kb: v.optional(v.int({ min: 0 }), 0) }),
    target: (a) => `${a.address} ${a.folder}`,
    async handler({ address, folder, olderThanDays, larger_kb }, ctx) {
      myBox(ctx, address);
      const q = ['mailbox', folder];
      if (olderThanDays) q.push('savedbefore', `${olderThanDays}d`);
      if (larger_kb) q.push('larger', `${larger_kb}k`);
      if (q.length === 2) q.push('all');
      await must('doveadm', ['expunge', '-u', address, ...q], { timeout: 300000 });
      return { folders: await mail.folders(ctx.actor.name, address) };
    },
  },

  // ---------------------------------------------------------------- Forwarders
  'fwd.list': {
    role: 'account', feature: 'forwarders', read: true,
    schema: v.obj({}),
    handler(_, ctx) {
      const rows = ctx.store.all('SELECT id, domain, source, kind, dest, created FROM email_forwarders WHERE account = ? ORDER BY source, id', ctx.actor.name);
      return { addresses: rows.filter((r) => r.kind !== 'domain'), domains: rows.filter((r) => r.kind === 'domain'), limit: limits(ctx).forwarders,
        myDomains: ctx.store.all('SELECT domain FROM domains WHERE account = ? ORDER BY type, domain', ctx.actor.name).map((d) => d.domain) };
    },
  },
  'fwd.add': {
    role: 'account', feature: 'forwarders',
    schema: v.obj({ address: addrS, kind: v.oneOf(['address', 'fail', 'blackhole']), dest: v.optional(v.str({ max: 254 }), '') }),
    target: (a) => `${a.address} → ${a.kind === 'address' ? a.dest : a.kind}`,
    async handler(a, ctx) {
      await need(ctx);
      const dest = a.kind === 'address' ? a.dest.toLowerCase() : a.kind === 'fail' ? (a.dest || 'No such person at this address').replace(/[\r\n]/g, ' ').slice(0, 200) : '';
      return { id: await addForwarder(ctx, { address: a.address, kind: a.kind, dest }) };
    },
  },
  'fwd.addDomain': {
    role: 'account', feature: 'forwarders',
    schema: v.obj({ domain: domainS, dest: domainS }),
    target: (a) => `${a.domain} → ${a.dest}`,
    async handler({ domain, dest }, ctx) {
      await need(ctx); myDomain(ctx, domain);
      if (domain === dest) throw Object.assign(ctx.httpError(400, 'A domain cannot forward to itself'), { field: 'dest' });
      if (ctx.store.get("SELECT 1 FROM email_forwarders WHERE domain = ? AND kind = 'domain'", domain)) throw ctx.httpError(409, `${domain} already has a domain forwarder`);
      const id = ctx.store.run("INSERT INTO email_forwarders (account, domain, source, kind, dest, created) VALUES (?,?,?,'domain',?,?)", ctx.actor.name, domain, `@${domain}`, `@${dest}`, Date.now()).lastInsertRowid;
      try { await rebuild(ctx); } catch (e) { ctx.store.run('DELETE FROM email_forwarders WHERE id = ?', id); throw e; }
      return { id: Number(id) };
    },
  },
  'fwd.delete': {
    role: 'account', feature: 'forwarders',
    schema: v.obj({ id: v.int({ min: 1 }) }),
    target: (a) => String(a.id),
    async handler({ id }, ctx) {
      if (!ctx.store.run('DELETE FROM email_forwarders WHERE id = ? AND account = ?', id, ctx.actor.name).changes) throw ctx.httpError(404, 'No such forwarder');
      await rebuild(ctx);
    },
  },

  // ---------------------------------------------------------------- Email Routing and Default Address
  'mailDomain.list': {
    role: 'account', read: true,
    schema: v.obj({}),
    async handler(_, ctx) {
      const off = require('./packages').disabledFeatures(ctx.store, acct(ctx).package);
      if (off.has('email_routing') && off.has('default_address')) throw ctx.httpError(403, 'This feature is not enabled for your account');
      const out = [];
      for (const d of mail.mailDomains(ctx.store).filter((x) => x.account === ctx.actor.name)) {
        const mx = await lookup(d.domain, 'MX');
        out.push({ domain: d.domain, routing: d.routing, defaultAction: d.default_action, defaultTarget: d.default_target, mx });
      }
      return { domains: out, hostname: require('os').hostname() };
    },
  },
  'mailDomain.setRouting': {
    role: 'account', feature: 'email_routing',
    schema: v.obj({ domain: domainS, routing: v.oneOf(['local', 'remote', 'auto']) }),
    target: (a) => `${a.domain} ${a.routing}`,
    async handler({ domain, routing }, ctx) {
      await need(ctx); myDomain(ctx, domain);
      ctx.store.run("INSERT INTO mail_domains (domain, routing) VALUES (?, ?) ON CONFLICT(domain) DO UPDATE SET routing = excluded.routing", domain, routing);
      await rebuild(ctx);
    },
  },
  'mailDomain.setDefault': {
    role: 'account', feature: 'default_address',
    schema: v.obj({ domain: domainS, action: v.oneOf(['fail', 'blackhole', 'forward']), target: v.optional(v.str({ max: 254, lower: true }), '') }),
    target: (a) => `${a.domain} ${a.action}`,
    async handler({ domain, action, target }, ctx) {
      await need(ctx); myDomain(ctx, domain);
      if (action === 'forward' && !v.RE.email.test(target)) throw Object.assign(ctx.httpError(400, 'Enter the address to send unrouted mail to'), { field: 'target' });
      ctx.store.run(`INSERT INTO mail_domains (domain, default_action, default_target) VALUES (?, ?, ?)
        ON CONFLICT(domain) DO UPDATE SET default_action = excluded.default_action, default_target = excluded.default_target`, domain, action, action === 'forward' ? target : null);
      await rebuild(ctx);
    },
  },

  // ---------------------------------------------------------------- Autoresponders
  'auto.list': {
    role: 'account', feature: 'autoresponders', read: true,
    schema: v.obj({}),
    handler(_, ctx) {
      return { autoresponders: ctx.store.all('SELECT * FROM autoresponders WHERE account = ? ORDER BY address', ctx.actor.name).map((r) => ({ ...r, html: !!r.html })),
        mailboxes: ctx.store.all('SELECT address FROM email_accounts WHERE account = ? ORDER BY address', ctx.actor.name).map((r) => r.address), limit: limits(ctx).autoresponders };
    },
  },
  'auto.save': {
    role: 'account', feature: 'autoresponders',
    schema: v.obj({ address: addrS, from_name: v.optional(v.str({ max: 100 }), ''), subject: v.str({ min: 1, max: 200 }), body: v.str({ min: 1, max: 20000, trim: false, oneLine: false }),
      html: v.optional(v.bool(), false), interval_hours: v.optional(v.int({ min: 0, max: 8760 }), 8), start: v.optional(v.int({ min: 0 }), null), stop: v.optional(v.int({ min: 0 }), null) }),
    target: (a) => a.address,
    async handler(a, ctx) {
      await need(ctx); myBox(ctx, a.address);
      if (a.start && a.stop && a.stop <= a.start) throw Object.assign(ctx.httpError(400, 'The stop time must be after the start time'), { field: 'stop' });
      const exists = ctx.store.get('SELECT 1 FROM autoresponders WHERE address = ?', a.address);
      const lim = limits(ctx).autoresponders;
      if (!exists && lim !== null && count(ctx, 'SELECT COUNT(*) n FROM autoresponders WHERE account = ?', ctx.actor.name) >= lim) throw ctx.httpError(403, `Your package allows ${lim} autoresponder(s)`);
      ctx.store.run(`INSERT INTO autoresponders (address, account, from_name, subject, body, html, interval_hours, start, stop, created) VALUES (?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(address) DO UPDATE SET from_name = excluded.from_name, subject = excluded.subject, body = excluded.body, html = excluded.html,
        interval_hours = excluded.interval_hours, start = excluded.start, stop = excluded.stop`,
      a.address, ctx.actor.name, a.from_name, a.subject, a.body, a.html ? 1 : 0, a.interval_hours, a.start || null, a.stop || null, Date.now());
      await rewriteSieve(ctx, a.address);
    },
  },
  'auto.delete': {
    role: 'account', feature: 'autoresponders',
    schema: v.obj({ address: addrS }),
    target: (a) => a.address,
    async handler({ address }, ctx) {
      if (!ctx.store.run('DELETE FROM autoresponders WHERE address = ? AND account = ?', address, ctx.actor.name).changes) throw ctx.httpError(404, 'No such autoresponder');
      await mail.writeSieve(ctx.store, address);
    },
  },

  // ---------------------------------------------------------------- Filters (global = scope "*")
  'filters.list': {
    role: 'account', read: true,
    schema: v.obj({ scope: v.str({ max: 254, lower: true }) }),
    handler({ scope }, ctx) {
      const off = require('./packages').disabledFeatures(ctx.store, acct(ctx).package);
      if (off.has(scope === '*' ? 'global_filters' : 'email_filters')) throw ctx.httpError(403, 'This feature is not enabled for your account');
      if (scope !== '*') myBox(ctx, scope);
      return { filters: ctx.store.all('SELECT * FROM mail_filters WHERE account = ? AND scope = ? ORDER BY position, id', ctx.actor.name, scope)
        .map((f) => ({ ...f, rules: JSON.parse(f.rules), actions: JSON.parse(f.actions), enabled: !!f.enabled })),
      mailboxes: ctx.store.all('SELECT address FROM email_accounts WHERE account = ? ORDER BY address', ctx.actor.name).map((r) => r.address) };
    },
  },
  'filters.save': {
    role: 'account',
    schema: v.obj({ scope: v.str({ max: 254, lower: true }), id: v.optional(v.int({ min: 1 })), name: v.str({ min: 1, max: 100 }), match: v.oneOf(['all', 'any']),
      rules: v.arr(ruleS, { min: 1, max: 20 }), actions: v.arr(actionS, { min: 1, max: 10 }), enabled: v.optional(v.bool(), true) }),
    target: (a) => `${a.scope} ${a.name}`,
    async handler(f, ctx) {
      await need(ctx);
      const off = require('./packages').disabledFeatures(ctx.store, acct(ctx).package);
      if (off.has(f.scope === '*' ? 'global_filters' : 'email_filters')) throw ctx.httpError(403, 'This feature is not enabled for your account');
      if (f.scope !== '*') myBox(ctx, f.scope);
      checkFilter(ctx, f);
      let old = null; let id = f.id;
      if (id) {
        old = ctx.store.get('SELECT * FROM mail_filters WHERE id = ? AND account = ? AND scope = ?', id, ctx.actor.name, f.scope);
        if (!old) throw ctx.httpError(404, 'No such filter');
        ctx.store.run('UPDATE mail_filters SET name = ?, match = ?, rules = ?, actions = ?, enabled = ? WHERE id = ?', f.name, f.match, JSON.stringify(f.rules), JSON.stringify(f.actions), f.enabled ? 1 : 0, id);
      } else {
        const pos = ctx.store.get('SELECT COALESCE(MAX(position), 0) + 1 p FROM mail_filters WHERE account = ? AND scope = ?', ctx.actor.name, f.scope).p;
        id = Number(ctx.store.run('INSERT INTO mail_filters (account, scope, name, match, rules, actions, enabled, position, created) VALUES (?,?,?,?,?,?,?,?,?)',
          ctx.actor.name, f.scope, f.name, f.match, JSON.stringify(f.rules), JSON.stringify(f.actions), f.enabled ? 1 : 0, pos, Date.now()).lastInsertRowid);
      }
      try { await rewriteSieve(ctx, f.scope); } catch (e) {
        if (old) ctx.store.run('UPDATE mail_filters SET name = ?, match = ?, rules = ?, actions = ?, enabled = ? WHERE id = ?', old.name, old.match, old.rules, old.actions, old.enabled, id);
        else ctx.store.run('DELETE FROM mail_filters WHERE id = ?', id);
        await rewriteSieve(ctx, f.scope).catch(() => {});
        throw e;
      }
      return { id };
    },
  },
  'filters.delete': {
    role: 'account',
    schema: v.obj({ id: v.int({ min: 1 }) }),
    target: (a) => String(a.id),
    async handler({ id }, ctx) {
      const f = ctx.store.get('SELECT * FROM mail_filters WHERE id = ? AND account = ?', id, ctx.actor.name);
      if (!f) throw ctx.httpError(404, 'No such filter');
      ctx.store.run('DELETE FROM mail_filters WHERE id = ?', id);
      await rewriteSieve(ctx, f.scope);
    },
  },
  'filters.move': {
    role: 'account',
    schema: v.obj({ id: v.int({ min: 1 }), dir: v.oneOf([-1, 1]) }),
    async handler({ id, dir }, ctx) {
      const f = ctx.store.get('SELECT * FROM mail_filters WHERE id = ? AND account = ?', id, ctx.actor.name);
      if (!f) throw ctx.httpError(404, 'No such filter');
      const list = ctx.store.all('SELECT id FROM mail_filters WHERE account = ? AND scope = ? ORDER BY position, id', ctx.actor.name, f.scope).map((r) => r.id);
      const i = list.indexOf(id); const j = i + dir;
      if (j < 0 || j >= list.length) return;
      [list[i], list[j]] = [list[j], list[i]];
      ctx.store.tx(() => list.forEach((x, k) => ctx.store.run('UPDATE mail_filters SET position = ? WHERE id = ?', k, x)));
      await rewriteSieve(ctx, f.scope);
    },
  },

  // ---------------------------------------------------------------- Spam Filters
  'spam.get': {
    role: 'account', feature: 'spam_filters', read: true,
    schema: v.obj({}),
    handler(_, ctx) {
      const r = ctx.store.get("SELECT value FROM web_settings WHERE account = ? AND key = 'spam'", ctx.actor.name);
      return { enabled: false, spamBox: true, autoDelete: false, deleteScore: 10, whitelist: [], blacklist: [], ...(r ? JSON.parse(r.value) : {}) };
    },
  },
  'spam.set': {
    role: 'account', feature: 'spam_filters',
    schema: v.obj({ enabled: v.bool(), spamBox: v.bool(), autoDelete: v.bool(), deleteScore: v.int({ min: 1, max: 20 }),
      whitelist: v.arr(v.str({ max: 254, re: /^(\*@)?[a-z0-9.!#$%&'*+/=?^_`{|}~-]*@?[a-z0-9.-]+$/, lower: true }), { max: 500 }),
      blacklist: v.arr(v.str({ max: 254, re: /^(\*@)?[a-z0-9.!#$%&'*+/=?^_`{|}~-]*@?[a-z0-9.-]+$/, lower: true }), { max: 500 }) }),
    async handler(s, ctx) {
      await need(ctx);
      ctx.store.run("INSERT INTO web_settings (account, key, value) VALUES (?, 'spam', ?) ON CONFLICT(account, key) DO UPDATE SET value = excluded.value", ctx.actor.name, JSON.stringify(s));
      await mail.writeAllSieve(ctx.store, ctx.actor.name);
    },
  },

  // ---------------------------------------------------------------- Email Deliverability
  'deliver.status': {
    role: 'account', feature: 'email_deliverability', read: true,
    schema: v.obj({ domain: v.optional(domainS) }),
    async handler({ domain }, ctx) {
      const list = domain ? [myDomain(ctx, domain).domain] : mail.mailDomains(ctx.store).filter((d) => d.account === ctx.actor.name && d.routing !== 'remote').map((d) => d.domain);
      const out = [];
      for (const d of list) out.push(await deliverability(ctx, d));
      return out;
    },
  },
  'deliver.repair': {
    role: 'account', feature: 'email_deliverability',
    schema: v.obj({ domain: domainS }),
    target: (a) => a.domain,
    async handler({ domain }, ctx) {
      await need(ctx); myDomain(ctx, domain);
      if (!mail.dkimRecord(domain)) await rebuild(ctx);
      if (!(await mail.publishDkim(ctx.store, domain, { spf: true }))) throw ctx.httpError(400, `The DNS for ${domain} is not hosted on this server. Add the records shown at your DNS provider.`);
      return deliverability(ctx, domain);
    },
  },

  // ---------------------------------------------------------------- Track Delivery
  'track.search': {
    role: 'account', feature: 'track_delivery', read: true,
    schema: v.obj({ q: v.optional(v.str({ max: 200, lower: true }), ''), status: v.optional(v.oneOf(['all', 'sent', 'deferred', 'bounced', 'rejected']), 'all'), limit: v.optional(v.int({ min: 1, max: 1000 }), 250) }),
    handler({ q, status, limit }, ctx) {
      const mine = new Set(ctx.store.all('SELECT domain FROM domains WHERE account = ?', ctx.actor.name).map((d) => d.domain));
      const dom = (a) => (a || '').split('@')[1] || '';
      return mail.parseLog(mail.readLog())
        .filter((e) => mine.has(dom(e.from)) || mine.has(dom(e.to)) || mine.has(dom(e.origTo)))
        .filter((e) => status === 'all' || e.status === status)
        .filter((e) => !q || `${e.from} ${e.to} ${e.result}`.toLowerCase().includes(q))
        .slice(0, limit)
        .map(({ client, ...e }) => e);
    },
  },

  // ---------------------------------------------------------------- Address Importer
  'import.run': {
    role: 'account', feature: 'address_importer',
    schema: v.obj({ kind: v.oneOf(['accounts', 'forwarders']), csv: v.str({ max: 1024 * 1024, trim: false, oneLine: false }), domain: v.optional(domainS), quota_mb: quotaS, header: v.optional(v.bool(), false) }),
    async handler({ kind, csv, domain, quota_mb, header }, ctx) {
      await need(ctx);
      const rows = csv.split(/\r?\n/).map((l) => l.split(/[,;\t]/).map((c) => c.trim().replace(/^"|"$/g, ''))).filter((r) => r.some(Boolean));
      if (header) rows.shift();
      if (rows.length > 500) throw ctx.httpError(400, 'Import at most 500 rows at a time');
      const results = [];
      for (const [i, r] of rows.entries()) {
        try {
          if (kind === 'accounts') {
            const [who, password, q] = r;
            const [local, dom] = who.includes('@') ? who.toLowerCase().split('@') : [who.toLowerCase(), domain];
            if (!dom) throw new Error('No domain: use full addresses or choose a domain');
            if (!password) throw new Error('No password');
            const pv = v.password()(password, 'password');
            const address = await createBox(ctx, { local, domain: dom, password: pv, quota_mb: q ? Number(q) : quota_mb });
            results.push({ row: i + 1, ok: true, item: address });
          } else {
            const [src, dst] = r.map((x) => (x || '').toLowerCase());
            if (!v.RE.email.test(src) || !v.RE.email.test(dst)) throw new Error('Use: source address, destination address');
            await addForwarder(ctx, { address: src, kind: 'address', dest: dst });
            results.push({ row: i + 1, ok: true, item: `${src} → ${dst}` });
          }
        } catch (e) { results.push({ row: i + 1, ok: false, item: r[0] || '', error: e.message }); }
      }
      return { results };
    },
  },

  // ---------------------------------------------------------------- Webmail (single sign-on)
  'webmail.session': {
    role: 'account', feature: 'webmail', audit: false,
    schema: v.obj({ address: addrS }),
    async handler({ address }, ctx) {
      await need(ctx);
      const b = myBox(ctx, address);
      if (b.suspend_login) throw ctx.httpError(403, 'Logins to this mailbox are suspended');
      const token = crypto.randomBytes(30).toString('base64url');
      ctx.store.run('INSERT INTO webmail_sessions (token, address, account, expires) VALUES (?,?,?,?)', token, address, ctx.actor.name, Date.now() + 2 * 3600 * 1000);
      mail.writeSso(ctx.store);
      ctx.audit(address, 'webmail session');
      return { address, token, expires: Date.now() + 2 * 3600 * 1000 };
    },
  },
  'webmail.end': {
    role: 'account', audit: false,
    schema: v.obj({ token: v.str({ re: /^[A-Za-z0-9_-]{20,80}$/ }) }),
    handler({ token }, ctx) {
      ctx.store.run('DELETE FROM webmail_sessions WHERE token = ? AND account = ?', token, ctx.actor.name);
      mail.writeSso(ctx.store);
    },
  },

  // ---------------------------------------------------------------- Admin panel: Mail Queue Manager
  'mailq.list': {
    role: 'root', read: true,
    schema: v.obj({ q: v.optional(v.str({ max: 200, lower: true }), '') }),
    async handler({ q }) {
      const r = await run('postqueue', ['-j'], { timeout: 60000 });
      const items = r.stdout.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
        .map((m) => ({ id: m.queue_id, queue: m.queue_name, time: m.arrival_time * 1000, size: m.message_size, from: m.sender,
          to: m.recipients.map((x) => x.address), reason: m.recipients.map((x) => x.delay_reason).filter(Boolean)[0] || '' }));
      return items.filter((m) => !q || `${m.from} ${m.to.join(' ')} ${m.reason}`.toLowerCase().includes(q)).slice(0, 2000);
    },
  },
  'mailq.action': {
    role: 'root',
    schema: v.obj({ ids: v.arr(v.str({ re: /^[0-9A-Za-z]{6,20}$/ }), { min: 1, max: 1000 }), action: v.oneOf(['delete', 'requeue', 'hold', 'release', 'deliver']) }),
    target: (a) => `${a.action} ${a.ids.length}`,
    async handler({ ids, action }) {
      if (action === 'deliver') { for (const id of ids) await run('postqueue', ['-i', id]); return; }
      const flag = { delete: '-d', requeue: '-r', hold: '-h', release: '-H' }[action];
      await must('postsuper', [flag, '-'], { input: `${ids.join('\n')}\n` });
    },
  },
  'mailq.flush': { role: 'root', schema: v.obj({}), async handler() { await must('postqueue', ['-f']); } },
  'mailq.view': {
    role: 'root', read: true, audit: true,
    schema: v.obj({ id: v.str({ re: /^[0-9A-Za-z]{6,20}$/ }) }),
    target: (a) => a.id,
    async handler({ id }, { httpError }) {
      const r = await run('postcat', ['-hb', '-q', id], { maxBuffer: 4 * 1024 * 1024 });
      if (!r.ok) throw httpError(404, 'That message is no longer in the queue');
      return { text: r.stdout.slice(0, 256 * 1024) };
    },
  },
  // ---------------------------------------------------------------- Admin panel: Mail Delivery Reports
  'maillog.search': {
    role: 'root', read: true,
    schema: v.obj({ q: v.optional(v.str({ max: 200, lower: true }), ''), status: v.optional(v.oneOf(['all', 'sent', 'deferred', 'bounced', 'rejected']), 'all'), limit: v.optional(v.int({ min: 1, max: 2000 }), 500) }),
    handler({ q, status, limit }) {
      return mail.parseLog(mail.readLog())
        .filter((e) => status === 'all' || e.status === status)
        .filter((e) => !q || `${e.from} ${e.to} ${e.user || ''} ${e.client || ''} ${e.result}`.toLowerCase().includes(q))
        .slice(0, limit);
    },
  },
  // ---------------------------------------------------------------- Admin panel: Mail Configuration
  'mailconf.get': {
    role: 'root', read: true,
    schema: v.obj({}),
    async handler(_, { store }) {
      const svc = {};
      for (const s of ['postfix', 'dovecot', 'opendkim', 'spamd', 'spamass-milter']) svc[s] = (await run('systemctl', ['is-active', s])).stdout.trim();
      return { installed: mail.available(), services: svc, config: { messageSizeMb: 50, queueLifetimeDays: 5, ...store.setting('mail_config', {}) } };
    },
  },
  'mailconf.set': {
    role: 'root',
    schema: v.obj({ messageSizeMb: v.int({ min: 1, max: 500 }), queueLifetimeDays: v.int({ min: 1, max: 30 }) }),
    async handler(c, { store }) {
      await must('postconf', ['-e', `message_size_limit=${c.messageSizeMb * 1024 * 1024}`, `maximal_queue_lifetime=${c.queueLifetimeDays}d`, `bounce_queue_lifetime=${c.queueLifetimeDays}d`]);
      await must('postconf', ['-e', `mailbox_size_limit=0`]);
      await run('systemctl', ['reload', 'postfix']);
      store.setSetting('mail_config', c);
    },
  },
};

function start({ store }) {
  if (!mail.available()) return;
  mail.startPolicy(store);
  mail.rebuild(store).catch((e) => console.error('[cpd] mail rebuild failed:', e.message));
  // Expired webmail sign-ins are removed every 10 minutes.
  setInterval(() => { try { mail.writeSso(store); } catch { /* ignore */ } }, 10 * 60 * 1000).unref();
}

module.exports = { ops, start, deliverability, checkFilter, lookup };
