'use strict';
// Terminal: a shell in the browser. Hosting accounts get a shell as themselves (only with shell access),
// the admin root gets a root shell. cp-web connects a WebSocket to `terminal.open`; the shell runs on a
// pseudo-terminal inside its own systemd unit, and the whole unit is killed when the connection ends.
const crypto = require('crypto');
const path = require('path');
const v = require('../../shared/validate');
const linux = require('../lib/linux');
const { spawnConfined } = require('../lib/confined');

const PTY = path.join(__dirname, '..', 'helper', 'pty.py');
const TOKEN_LIFE = 30 * 1000;
const IDLE = 20 * 60 * 1000; // no typing for this long closes the shell
const MAX_OPEN = 4; // per login
const tokens = new Map(); // token -> { who, expires }
const open = new Map(); // who -> number of open shells

const who = (actor) => `${actor.kind}:${actor.name}`;

function assertAllowed(ctx) {
  const { actor, store, httpError } = ctx;
  if (actor.kind === 'admin') {
    if (actor.role !== 'root') throw httpError(403, 'Only root can open a terminal in the admin panel');
    return null;
  }
  const a = store.get('SELECT * FROM accounts WHERE username = ?', actor.name);
  if (!a || a.suspended) throw httpError(403, 'This account is suspended');
  const id = linux.ids(actor.name);
  if (!a.shell || !id || /(nologin|false)$/.test(id.shell) || require('./packages').disabledFeatures(store, a.package, a.username).has('terminal')) {
    throw httpError(403, 'Shell access is not enabled for your account. Ask your host to enable it.');
  }
  return actor.name;
}

const ops = {
  // A single-use token ties the WebSocket (which cannot carry the CSRF header) to a checked request.
  'terminal.token': {
    role: 'any', feature: 'terminal', audit: false,
    schema: v.obj({}),
    handler(_, ctx) {
      assertAllowed(ctx);
      const now = Date.now();
      for (const [t, x] of tokens) if (x.expires < now) tokens.delete(t);
      if (tokens.size > 1000) throw ctx.httpError(429, 'Too many terminal requests. Try again in a minute.');
      const token = crypto.randomBytes(32).toString('hex');
      tokens.set(token, { who: who(ctx.actor), expires: now + TOKEN_LIFE });
      return { token, idleMinutes: IDLE / 60000 };
    },
  },
  // cp-web asks this while a shell is open, so it closes as soon as the right to it is gone.
  'terminal.allowed': {
    role: 'any', feature: 'terminal', read: true,
    schema: v.obj({}),
    handler(_, ctx) { assertAllowed(ctx); return { ok: true }; },
  },
  'terminal.open': {
    role: 'any', feature: 'terminal', stream: 'duplex', audit: false,
    schema: v.obj({ token: v.str({ re: /^[a-f0-9]{64}$/ }), cols: v.int({ min: 2, max: 500 }), rows: v.int({ min: 2, max: 200 }) }),
    async handler({ token, cols, rows }, ctx) {
      const t = tokens.get(token); tokens.delete(token);
      const me = who(ctx.actor);
      if (!t || t.who !== me || t.expires < Date.now()) { ctx.audit(null, 'refused: bad or used token', false); throw ctx.httpError(403, 'This terminal link has expired'); }
      const account = assertAllowed(ctx);
      if ((open.get(me) || 0) >= MAX_OPEN) throw ctx.httpError(429, `You already have ${MAX_OPEN} terminals open`);
      const { sock, leftover, reply } = ctx.stream;
      const started = Date.now();
      const jailed = !!account && linux.ids(account).shell === linux.JAIL;
      const child = spawnConfined(account, 'term', ['/usr/bin/python3', '-I', PTY, String(cols), String(rows), ...(jailed ? [linux.JAIL, '-l'] : ['/bin/bash', '-l'])], {
        env: { TERM: 'xterm-256color', COLORTERM: 'truecolor', SHELL: '/bin/bash' }, memoryMb: 1024, tasks: 150, jail: jailed,
      });
      open.set(me, (open.get(me) || 0) + 1);
      ctx.audit(account || 'root', 'terminal opened');
      let idle; let why = 'closed';
      const end = (reason) => { why = reason; child.stdin.destroy(); child.stop().catch(() => {}); };
      const touch = () => { clearTimeout(idle); idle = setTimeout(() => { if (!sock.destroyed) sock.write('\r\n\x1b[33m[Closed: no activity for 20 minutes]\x1b[0m\r\n'); end('idle timeout'); }, IDLE); };
      child.stdin.on('error', () => {});
      sock.on('error', () => {});
      reply({ id: 1, ok: true });
      if (leftover.length) child.stdin.write(leftover);
      sock.on('data', touch);
      sock.pipe(child.stdin); // ends the helper's stdin when the browser goes away
      sock.on('close', () => end(why));
      sock.on('end', () => end(why));
      child.stdout.pipe(sock, { end: false });
      child.stderr.on('data', () => {}); // systemd-run's own messages
      touch();
      sock.resume();
      const code = await new Promise((done) => { child.on('error', () => done(-1)); child.on('close', done); });
      clearTimeout(idle);
      open.set(me, Math.max(0, open.get(me) - 1));
      ctx.audit(account || 'root', `terminal ${why === 'closed' ? 'closed' : `closed: ${why}`} after ${Math.round((Date.now() - started) / 1000)} s (exit ${code})`);
      sock.end();
    },
  },
};

module.exports = { ops };
