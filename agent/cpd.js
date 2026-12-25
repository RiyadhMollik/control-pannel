#!/usr/bin/env node
'use strict';
// cpd: the privileged agent. Runs as root. Speaks newline-delimited JSON over a Unix socket
// that only root and the `cp-panel` group can open. It exposes a fixed set of operations;
// every argument is schema-validated and every state-changing call is audited.
//
// Request:  {"id":1,"op":"system.overview","args":{},"actor":{"kind":"admin","name":"root","role":"root","panel":"whm","ip":"1.2.3.4"}}
// Response: {"id":1,"ok":true,"result":{...}}  or  {"id":1,"ok":false,"error":"...","status":400}

const net = require('net');
const fs = require('fs');
const path = require('path');
const { Store } = require('../shared/store');
const { validate, ValidationError } = require('../shared/validate');
const paths = require('./paths');

const OPS = Object.create(null); // no inherited names such as "constructor"
const GUARDS = []; // modules may export `guard(def, actor, args, { store, op, httpError })`: a rule that can refuse any call (demo mode, reseller privileges)
const SCHEMAS = []; // each ops module may export `schema`: idempotent DDL (CREATE ... IF NOT EXISTS) for its own tables
for (const f of fs.readdirSync(path.join(__dirname, 'ops')).filter((x) => x.endsWith('.js')).sort()) {
  const mod = require(`./ops/${f}`);
  if (mod.schema) SCHEMAS.push(mod.schema);
  if (mod.guard) GUARDS.push(mod.guard);
  for (const [name, def] of Object.entries(mod.ops || {})) {
    if (OPS[name]) throw new Error(`duplicate op ${name}`);
    if (!def.schema || !def.handler || !def.role) throw new Error(`op ${name} needs schema, handler and role`);
    OPS[name] = def;
  }
}

let store;
function openStore() {
  if (!store) { const st = new Store(paths.db); for (const sql of SCHEMAS) st.db.exec(sql); store = st; }
  return store;
}

function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

// Who may call what. Agent-side check, in addition to the web layer's.
function authorize(def, actor) {
  const role = def.role;
  if (role === 'public') return;
  if (!['root', 'admin', 'account', 'any'].includes(role)) throw httpError(403, 'Not allowed');
  if (!actor || typeof actor !== 'object') throw httpError(401, 'Not authenticated');
  const isAdmin = actor.kind === 'admin' && (actor.role === 'root' || actor.role === 'reseller');
  if (role === 'root' && !(actor.kind === 'admin' && actor.role === 'root')) throw httpError(403, 'Root access required');
  if (role === 'admin' && !isAdmin) throw httpError(403, 'Admin panel access required');
  if (role === 'account' && actor.kind !== 'account') throw httpError(403, 'Hosting account access required');
  if (role === 'any' && !isAdmin && actor.kind !== 'account') throw httpError(403, 'Not allowed');
}

function redactValue(v, depth = 0) {
  if (typeof v === 'string') return (v.length > 200 ? `${v.slice(0, 200)}…` : v).replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s\/@]+@/gi, '$1…@'); // https://user:password@host
  if (!v || typeof v !== 'object') return v;
  if (depth > 5) return '…';
  if (Array.isArray(v)) return v.map((x) => redactValue(x, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, /pass|secret|token|key|content|data|pem|answer|^current$|^otp$/i.test(k) ? '…' : redactValue(x, depth + 1)]));
}
const redact = (args) => JSON.stringify(redactValue(args || {}));

async function dispatch(msg, stream = null) {
  const def = OPS[msg.op];
  if (!def) throw httpError(404, `Unknown operation ${msg.op}`);
  if (!!def.stream !== !!stream) throw httpError(400, `${msg.op} ${def.stream ? 'needs' : 'cannot use'} a stream connection`);
  if (stream && msg.stream !== def.stream) throw httpError(400, `${msg.op} is a${def.stream === 'in' ? 'n upload' : ' download'} operation`);
  if (def.internal && msg.actor) throw httpError(404, `Unknown operation ${msg.op}`); // for cp-web itself, never for a logged-in user
  authorize(def, msg.actor);
  const args = validate(def.schema, msg.args || {}, '');
  const actor = msg.actor || null;
  // Hosting panel tools switched off by the account's feature list are refused here, not just hidden.
  if (def.feature && actor && actor.kind === 'account') {
    const a = openStore().get('SELECT package FROM accounts WHERE username = ?', actor.name);
    if (!a) throw httpError(401, 'Account removed');
    if (require('./ops/packages').disabledFeatures(openStore(), a.package, actor.name).has(def.feature)) throw httpError(403, 'This feature is not enabled for your account');
  }
  for (const guard of GUARDS) guard(def, actor, args, { store: openStore(), op: msg.op, httpError });
  const ctx = {
    store: openStore(), actor, op: msg.op, paths, httpError, stream,
    audit: (target, detail, ok = true) => openStore().run(
      'INSERT INTO audit (time, actor, panel, ip, op, target, detail, ok) VALUES (?,?,?,?,?,?,?,?)',
      Date.now(), actor ? `${actor.kind}:${actor.name}` : '-', actor ? actor.panel || '-' : '-', actor ? actor.ip || null : null,
      msg.op, target || null, detail || null, ok ? 1 : 0),
  };
  try {
    const result = await def.handler(args, ctx);
    if (!def.read && def.audit !== false) ctx.audit(def.target ? def.target(args) : null, redact(args), true);
    require('./lib/events').after(ctx.store, msg.op, args, actor, result); // hook scripts and notifications
    return result === undefined ? { ok: true } : result;
  } catch (e) {
    if (!def.read && def.audit !== false && e.status !== 400) ctx.audit(def.target ? def.target(args) : null, `${redact(args)} -> ${e.message}`, false);
    throw e;
  }
}

function serve() {
  fs.mkdirSync(path.dirname(paths.socket), { recursive: true, mode: 0o750 });
  try { fs.unlinkSync(paths.socket); } catch { /* not there */ }
  openStore();
  process.on('unhandledRejection', (e) => console.error('[cpd] unhandled:', (e && e.stack) || e));
  const server = net.createServer({ allowHalfOpen: true }, (sock) => {
    // Normal connections: newline-delimited JSON requests/responses.
    // Stream connections: the first JSON line has "stream": true; after it the connection carries raw
    // bytes for that one operation (upload data in, or a header line + file data out).
    let buf = Buffer.alloc(0);
    let streaming = false;
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length > 64 * 1024 * 1024) { sock.destroy(); return; }
      let i;
      while ((i = buf.indexOf(10)) >= 0) {
        const line = buf.subarray(0, i).toString('utf8'); buf = buf.subarray(i + 1);
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { sock.write(`${JSON.stringify({ id: null, ok: false, error: 'Bad JSON', status: 400 })}\n`); continue; }
        if (msg.stream) {
          streaming = true;
          sock.off('data', onData);
          sock.pause();
          const leftover = buf; buf = Buffer.alloc(0);
          // Once a handler has sent its header line, the rest of the connection is raw data: nothing
          // more may be written to it, and a later failure can only cut the connection short.
          let replied = false;
          const reply = (obj) => { replied = true; if (!sock.destroyed) sock.write(`${JSON.stringify(obj)}\n`); };
          dispatch(msg, { sock, leftover, reply }).then(
            (result) => { if (!replied && !sock.destroyed) reply({ id: msg.id, ok: true, result }); sock.end(); },
            (e) => {
              if (!e.status || e.status >= 500) console.error(`[cpd] ${msg.op}:`, e.stack || e.message);
              if (replied) { sock.destroy(); return; }
              reply({ id: msg.id, ok: false, error: e.message, status: e.status || 500 }); sock.end();
            },
          );
          return;
        }
        dispatch(msg).then(
          (result) => { if (!sock.destroyed) sock.write(`${JSON.stringify({ id: msg.id, ok: true, result })}\n`); },
          (e) => {
            if (!e.status || e.status >= 500) console.error(`[cpd] ${msg.op}:`, e.stack || e.message);
            if (!sock.destroyed) sock.write(`${JSON.stringify({ id: msg.id, ok: false, error: e.message, status: e.status || 500, field: e.field })}\n`);
          },
        );
      }
    };
    sock.on('data', onData);
    sock.on('end', () => { if (!streaming) sock.end(); });
    sock.on('error', () => {});
  });
  server.listen(paths.socket, () => {
    // root:cp-panel 0660 — only the panel's service user can talk to the agent.
    const gid = groupId('cp-panel');
    if (gid !== null) fs.chownSync(paths.socket, 0, gid);
    fs.chmodSync(paths.socket, gid !== null ? 0o660 : 0o600);
    console.log(`[cpd] listening on ${paths.socket} with ${Object.keys(OPS).length} operations`);
  });
  for (const m of fs.readdirSync(path.join(__dirname, 'ops')).filter((x) => x.endsWith('.js')).sort()) {
    const mod = require(`./ops/${m}`);
    if (mod.start) mod.start({ store: openStore(), paths });
  }
  const stop = () => { server.close(); try { fs.unlinkSync(paths.socket); } catch { /* gone */ } process.exit(0); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}

function groupId(name) {
  try {
    const line = fs.readFileSync('/etc/group', 'utf8').split('\n').find((l) => l.startsWith(`${name}:`));
    return line ? Number(line.split(':')[2]) : null;
  } catch { return null; }
}

// ---------- command line (used by install.sh, as root) ----------
async function cli(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'serve' || !cmd) return serve();
  if (cmd === 'set-root-password') {
    // Password on stdin so it never appears in the process list or shell history.
    const pw = fs.readFileSync(0, 'utf8').replace(/\r?\n$/, '');
    await dispatch({ op: 'auth.bootstrapRoot', args: { password: pw }, actor: { kind: 'admin', name: 'root', role: 'root', panel: 'cli' } });
    console.log('Admin root password set.');
    return undefined;
  }
  if (cmd === 'secure-pools') { await require('./lib/webconf').secureSharedPools(); return undefined; } // install.sh, before PHP restarts
  if (cmd === 'has-root') {
    // exit 0 if the admin root login exists (used by install.sh); waits for locks via busy_timeout
    process.exitCode = openStore().get("SELECT 1 AS x FROM admins WHERE username = 'root'") ? 0 : 1;
    return undefined;
  }
  if (cmd === 'call') {
    // Debug helper for root: cpd call <op> '<json args>'
    const r = await dispatch({ op: rest[0], args: rest[1] ? JSON.parse(rest[1]) : {}, actor: { kind: 'admin', name: 'root', role: 'root', panel: 'cli' } });
    console.log(JSON.stringify(r, null, 2));
    return undefined;
  }
  if (cmd === 'ops') { console.log(Object.entries(OPS).map(([n, d]) => `${d.role.padEnd(8)} ${n}`).join('\n')); return undefined; }
  console.error('usage: cpd [serve | set-root-password | call <op> <json> | ops]');
  process.exitCode = 2;
  return undefined;
}

if (require.main === module) {
  cli(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exit(1); });
}
module.exports = { dispatch, OPS, ValidationError };
