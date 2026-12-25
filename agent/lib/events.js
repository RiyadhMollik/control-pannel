'use strict';
// Runs after a successful operation: starts the hook scripts for its event and sends notifications.
// Scripts live in one fixed directory and must be root's own files, so no account can plant one.
const fs = require('fs');
const path = require('path');
const { run } = require('../../shared/exec');
const paths = require('../paths');
const { notify } = require('./notify');

const HOOKS_DIR = path.join(paths.etc, 'hooks');
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// op -> hook event
const EVENTS = {
  'accounts.create': 'account.created', 'accounts.modify': 'account.modified', 'accounts.suspend': 'account.suspended',
  'accounts.unsuspend': 'account.unsuspended', 'accounts.terminate': 'account.terminated', 'accounts.setPassword': 'account.password_changed',
  'domains.create': 'domain.created', 'domains.delete': 'domain.removed', 'dns.addZone': 'zone.created', 'dns.deleteZone': 'zone.removed',
  'ssl.install': 'certificate.installed', 'email.create': 'mailbox.created', 'email.delete': 'mailbox.removed',
  'mysql.createDb': 'database.created', 'mysql.deleteDb': 'database.removed', 'auth.login': 'user.login',
};
const NOTIFY = {
  'accounts.create': ['account_created', (a) => `Account ${a.username} (${a.domain}) was created`],
  'accounts.terminate': ['account_removed', (a) => `Account ${a.username} was terminated`],
  'accounts.suspend': ['account_suspended', (a) => `Account ${a.username} was suspended`],
  'accounts.unsuspend': ['account_suspended', (a) => `Account ${a.username} was unsuspended`],
};

// The owner of the directory chain matters as much as the file: whoever can write a parent can swap it.
function checkScript(name) {
  if (!NAME.test(name)) throw Object.assign(new Error('Invalid script name'), { status: 400, field: 'script' });
  const rootOnly = (p, st) => { if (st.uid !== 0 || st.mode & 0o022) throw Object.assign(new Error(`${p} must be owned by root and not writable by others`), { status: 400, field: 'script' }); };
  for (let d = HOOKS_DIR; ; d = path.dirname(d)) { rootOnly(d, fs.lstatSync(d)); if (d === '/') break; }
  const file = path.join(HOOKS_DIR, name);
  let st; try { st = fs.lstatSync(file); } catch { throw Object.assign(new Error(`There is no ${name} in ${HOOKS_DIR}`), { status: 404, field: 'script' }); }
  if (!st.isFile()) throw Object.assign(new Error(`${name} is not a regular file`), { status: 400, field: 'script' });
  rootOnly(file, st);
  if (!(st.mode & 0o100)) throw Object.assign(new Error(`${name} is not executable (chmod 700)`), { status: 400, field: 'script' });
  return file;
}
function safeArgs(args) {
  return Object.fromEntries(Object.entries(args || {}).filter(([k]) => !/pass|secret|token|key|content|data|otp|current|pem|cert|answer/i.test(k)));
}

async function runHook(store, hook, payload) {
  const t = Date.now(); let r;
  try { r = await run(checkScript(hook.script), [], { input: JSON.stringify(payload), timeout: 60000, maxBuffer: 1024 * 1024, cwd: '/', env: { CP_EVENT: payload.event } }); } catch (e) { r = { ok: false, code: -1, stdout: '', stderr: e.message }; }
  store.run('INSERT INTO hook_runs (hook, event, script, time, ms, code, output) VALUES (?,?,?,?,?,?,?)', hook.id, payload.event, hook.script, t, Date.now() - t, r.code, `${r.stdout}${r.stderr}`.slice(0, 8000));
  store.run('DELETE FROM hook_runs WHERE id <= (SELECT MAX(id) FROM hook_runs) - 500');
  if (!r.ok) notify(store, 'hook_failed', { subject: `Hook ${hook.script} failed for ${payload.event}`, body: `Exit code ${r.code}\n\n${`${r.stdout}${r.stderr}`.slice(0, 4000)}` });
  return r;
}

// Called by the agent for every successful operation; returns at once, never throws.
function after(store, op, args, actor, result) {
  const event = EVENTS[op];
  if (!event) return;
  setImmediate(async () => {
    try {
      let who = actor ? { kind: actor.kind, name: actor.name, ip: actor.ip || null } : null;
      if (op === 'auth.login') {
        if (!result || !result.actor) return; // asked for a security code: not logged in yet
        who = { kind: result.actor.kind, name: result.actor.name, ip: args.ip || null };
        if (who.kind === 'admin') await notify(store, 'admin_login', { subject: `${who.name} logged in to the admin panel`, body: `From ${who.ip || 'an unknown address'} at ${new Date().toString()}` });
      }
      const n = NOTIFY[op];
      if (n) await notify(store, n[0], { subject: n[1](args), body: `By ${who ? who.name : 'the system'}${who && who.ip ? ` from ${who.ip}` : ''}` });
      const payload = { event, time: new Date().toISOString(), actor: who, args: safeArgs(args) };
      for (const h of store.all('SELECT * FROM hooks WHERE event = ? AND enabled = 1 ORDER BY id', event)) await runHook(store, h, payload);
    } catch (e) { console.error(`[cpd] after ${op}:`, e.message); }
  });
}

const schema = `CREATE TABLE IF NOT EXISTS hooks (id INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL, script TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
    created INTEGER NOT NULL, UNIQUE (event, script));
  CREATE TABLE IF NOT EXISTS hook_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, hook INTEGER, event TEXT NOT NULL, script TEXT NOT NULL,
    time INTEGER NOT NULL, ms INTEGER, code INTEGER, output TEXT);`;

module.exports = { after, runHook, checkScript, EVENTS, HOOKS_DIR, NAME, schema };
