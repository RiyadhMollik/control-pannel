'use strict';
// Admin Security Center: root's SSH keys, SSH password logins, sudo users, compiler access, fork bomb protection
// and the Security Advisor.
const fs = require('fs');
const path = require('path');
const v = require('../../shared/validate');
const { run, must } = require('../../shared/exec');
const { runSec } = require('../lib/runsec');

const SSHD_FILE = '/etc/ssh/sshd_config.d/00-cp-panel.conf';
const LIMITS_FILE = '/etc/security/limits.d/60-cp-forkbomb.conf';
const COMPILER_GROUP = 'cp-compiler';
const COMPILERS = ['gcc', 'g++', 'cc', 'c++', 'cpp', 'clang', 'clang++', 'tcc', 'c89-gcc', 'c99-gcc', 'as', 'ld', 'ld.bfd', 'ld.gold', 'ld.lld', 'gfortran', 'rustc', 'go', 'x86_64-linux-gnu-gcc', 'aarch64-linux-gnu-gcc'];
const sysUser = v.str({ re: /^[a-z_][a-z0-9_-]{0,31}$/ });
const keyName = v.str({ re: /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/ });
const passwd = () => fs.readFileSync('/etc/passwd', 'utf8').split('\n').filter(Boolean).map((l) => { const p = l.split(':'); return { name: p[0], uid: Number(p[2]), home: p[5], shell: p[6] }; });
function members(group) { const l = fs.readFileSync('/etc/group', 'utf8').split('\n').find((x) => x.startsWith(`${group}:`)); return l ? l.split(':')[3].split(',').filter(Boolean) : null; }

// ---------------------------------------------------------------- sshd
async function sshd() {
  if (!fs.existsSync('/usr/sbin/sshd')) return null;
  fs.mkdirSync('/run/sshd', { recursive: true, mode: 0o755 }); // sshd -t needs it even when the service is off
  const r = await run('/usr/sbin/sshd', ['-T', '-C', 'user=root,host=localhost,addr=192.0.2.1']); if (!r.ok) return null;
  const o = {}; for (const l of r.stdout.split('\n')) { const i = l.indexOf(' '); if (i < 0) continue; const k = l.slice(0, i); (o[k] = o[k] || []).push(l.slice(i + 1)); }
  return o;
}
async function sshPorts() {
  const c = await sshd(); const run1 = (await run('systemctl', ['is-active', 'ssh.service', 'ssh.socket'])).stdout.split('\n');
  return { ports: c && c.port ? c.port.map(Number) : [22], running: run1.includes('active'), passwords: c ? c.passwordauthentication[0] === 'yes' : null };
}
// People who could still log in with a key if passwords were off.
function keyHolders(conf) {
  const out = []; const all = passwd();
  for (const name of ['root', ...(members('sudo') || [])]) {
    const u = all.find((x) => x.name === name); if (!u || /nologin|false$/.test(u.shell)) continue;
    if (name === 'root' && conf && conf.permitrootlogin[0] === 'no') continue;
    let n = 0;
    for (const dir of [path.join(u.home, '.ssh')]) {
      try {
        const fd = fs.openSync(path.join(dir, 'authorized_keys'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try { const st = fs.fstatSync(fd); if (st.isFile() && st.size < 1048576 && (st.uid === 0 || st.uid === u.uid) && !(st.mode & 0o022)) n += fs.readFileSync(fd, 'utf8').split('\n').filter((l) => /^(ssh-|ecdsa-|sk-)\S+ [A-Za-z0-9+/]{40,}/.test(l.trim())).length; } finally { fs.closeSync(fd); }
      } catch { /* no keys */ }
    }
    if (n) out.push({ user: name, keys: n });
  }
  return out;
}
const yn = (b) => (b ? 'yes' : 'no');
async function applySshd({ passwords, forwarding }, httpError) {
  const old = fs.existsSync(SSHD_FILE) ? fs.readFileSync(SSHD_FILE) : null;
  const back = () => { if (old === null) fs.rmSync(SSHD_FILE, { force: true }); else fs.writeFileSync(SSHD_FILE, old); };
  fs.mkdirSync(path.dirname(SSHD_FILE), { recursive: true });
  fs.writeFileSync(SSHD_FILE, `# Managed by the control panel (SSH Password Authorization Tweak).\nPasswordAuthentication ${yn(passwords)}\nKbdInteractiveAuthentication ${yn(passwords)}\nAllowTcpForwarding ${yn(forwarding)}\n`, { mode: 0o644 });
  fs.mkdirSync('/run/sshd', { recursive: true, mode: 0o755 });
  const t = await run('/usr/sbin/sshd', ['-t']);
  if (!t.ok) { back(); throw httpError(500, `The SSH server refused the change, so nothing was changed: ${(t.stderr || t.stdout).trim().split('\n').pop()}`); }
  // The first value sshd reads wins, so another file could overrule ours: check what is really in effect.
  const c = await sshd();
  if (!c || c.passwordauthentication[0] !== yn(passwords) || c.kbdinteractiveauthentication[0] !== yn(passwords) || c.allowtcpforwarding[0] !== yn(forwarding)) { back(); throw httpError(409, 'Another setting in /etc/ssh/sshd_config overrules this one. Nothing was changed.'); }
  if ((await run('systemctl', ['is-active', 'ssh.service'])).ok) { const r = await run('systemctl', ['reload', 'ssh.service']); if (!r.ok) { back(); await run('systemctl', ['reload', 'ssh.service']); throw httpError(500, 'The SSH server could not be reloaded. Nothing was changed.'); } }
}

// ---------------------------------------------------------------- compilers
function compilerFiles() {
  const out = new Set();
  let names = []; try { names = fs.readdirSync('/usr/bin'); } catch { /* none */ }
  const re = new RegExp(`^(${COMPILERS.map((c) => c.replace(/[+.]/g, '\\$&')).join('|')})(-[0-9.]+)?$`);
  for (const n of names.filter((x) => re.test(x))) { try { const r = fs.realpathSync(path.join('/usr/bin', n)); if (fs.statSync(r).isFile() && r.startsWith('/usr/')) out.add(r); } catch { /* broken link */ } }
  return [...out].sort();
}
const fileMode = (f) => { const s = fs.statSync(f); return { path: f, mode: (s.mode & 0o7777).toString(8), restricted: !(s.mode & 0o001) }; };

// ---------------------------------------------------------------- Security Advisor
async function advise(store) {
  const out = []; const add = (level, title, text, tool = null) => out.push({ level, title, text, tool }); // level: high | medium | low | ok
  const conf = await sshd(); const sp = await sshPorts(); const waf = await require('./security-waf').state(store); const clam = require('../lib/clam');
  const g = (s, ...p) => store.get(s, ...p).n;
  if (g("SELECT COUNT(*) n FROM admins WHERE role = 'root' AND totp_secret IS NULL")) add('high', 'The admin root login has no two-factor authentication', 'One leaked password is enough to control the server.', 'two_factor_whm'); else add('ok', 'The admin root login uses two-factor authentication', '');
  const res = g("SELECT COUNT(*) n FROM admins WHERE role = 'reseller' AND totp_secret IS NULL"); if (res) add('medium', `${res} reseller login(s) have no two-factor authentication`, 'You can require it.', 'security_policies');
  if (conf && sp.running) {
    if (conf.permitrootlogin[0] === 'yes' && sp.passwords) add('high', 'Root can log in over SSH with a password', 'Attackers try root passwords constantly. Use keys and turn password logins off.', 'ssh_password_auth');
    else if (sp.passwords) add('medium', 'SSH accepts passwords', 'Keys cannot be guessed. Turn password logins off once everyone who needs SSH has a key.', 'ssh_password_auth'); else add('ok', 'SSH accepts keys only', '');
    if (conf.allowtcpforwarding[0] !== 'no') add('medium', 'SSH port forwarding is on', 'Any account that can log in over SSH, even without a shell, can reach services that listen only inside this server.', 'ssh_password_auth');
  }
  if (!waf.installed) add('medium', 'ModSecurity is not installed', 'Install the libapache2-mod-security2 and modsecurity-crs packages to filter attacks on websites.');
  else if (waf.engine === 'On') add('ok', 'ModSecurity blocks attacks on websites', ''); else add('medium', waf.engine === 'DetectionOnly' ? 'ModSecurity only records attacks' : 'ModSecurity is off', 'Turn it on to block common attacks on websites.', 'modsecurity_whm');
  const dbs = clam.databases(); const newest = Math.max(0, ...dbs.map((d) => d.mtime));
  if (clam.ready()) add('medium', 'Virus scanning is not available', clam.ready(), 'clamav'); else if (Date.now() - newest > 7 * 86400000) add('medium', 'The virus database is more than a week old', 'Turn automatic updates on.', 'clamav'); else add('ok', 'The virus database is current', '');
  if (store.setting('smtp_restrictions', false)) add('ok', 'Accounts cannot send mail around the mail server', ''); else add('medium', 'Accounts can send mail directly to other servers', 'A hacked site can send spam past your sending limits and get your address blacklisted.', 'smtp_restrictions');
  if (!store.setting('host_access', { rules: [] }).rules.length) add('low', 'No host access rules', 'You can limit SSH and the admin panel to known addresses.', 'host_access');
  if (fs.existsSync(LIMITS_FILE)) add('ok', 'Fork bomb protection is on', ''); else add('medium', 'Fork bomb protection is off', 'One shell user can use up all process slots.', 'fork_bomb');
  const open = compilerFiles().map(fileMode).filter((f) => !f.restricted); if (open.length) add('low', 'Every account can use the compilers', 'Many exploits are compiled on the server they attack.', 'compiler_access'); else add('ok', 'Accounts cannot use compilers', '');
  if (store.setting('password_strength', 50) < 50) add('medium', 'Weak passwords are allowed', 'Raise the minimum strength to 50 or more.', 'password_strength'); else add('ok', 'New passwords must be reasonably strong', '');
  if (store.setting('bruteforce_max_failures', 5) > 10) add('medium', 'Many failed logins are allowed before a block', 'Use 10 or fewer.', 'bruteforce');
  const forever = g('SELECT COUNT(*) n FROM api_tokens WHERE admin IS NOT NULL AND expires IS NULL'); if (forever) add('low', `${forever} admin API token(s) never expire`, 'Give tokens an end date, and revoke those not in use.', 'api_tokens_whm');
  const stale = g('SELECT COUNT(*) n FROM api_tokens WHERE created < ? AND (last_used IS NULL OR last_used < ?)', Date.now() - 90 * 86400000, Date.now() - 90 * 86400000); if (stale) add('low', `${stale} API token(s) were not used for 90 days`, 'Revoke tokens nobody needs.', 'api_tokens_whm');
  const roots = passwd().filter((u) => u.uid === 0 && u.name !== 'root'); if (roots.length) add('high', `Other users have root rights: ${roots.map((u) => u.name).join(', ')}`, 'Only root should have user id 0. This can be a sign of a break-in.');
  const empty = fs.readFileSync('/etc/shadow', 'utf8').split('\n').filter((l) => l.split(':')[1] === '' && l).map((l) => l.split(':')[0]); if (empty.length) add('high', `Users without a password: ${empty.join(', ')}`, 'Set a password or lock these users (passwd -l).');
  const hosted = new Set(store.all('SELECT username FROM accounts').map((a) => a.username)); const hs = (members('sudo') || []).filter((m) => hosted.has(m)); if (hs.length) add('high', `Hosting accounts can become root: ${hs.join(', ')}`, 'Remove them from the sudo group.', 'sudo_users');
  const ss = await run('ss', ['-Hltn']); if (/(?:^|\s)(?:0\.0\.0\.0|\*|\[::\]):3306\s/m.test(ss.stdout)) add('medium', 'MySQL listens on every network address', 'Limit it to known addresses, unless remote databases are in use.', 'host_access');
  if (fs.existsSync('/var/run/reboot-required')) add('medium', 'The server needs a restart to finish updates', 'Until then it keeps running the old, vulnerable version.');
  const up = await run('apt-get', ['-s', '-qq', '-o', 'Debug::NoLocking=1', 'dist-upgrade'], { timeout: 60000 }); const sec = up.stdout.split('\n').filter((l) => /^Inst .*-security/.test(l)).length;
  if (up.ok) { if (sec) add('high', `${sec} security update(s) are waiting`, 'Install them with your usual update process.'); else add('ok', 'No known security updates are waiting', 'Based on the last time package lists were refreshed.'); }
  const crt = await run('openssl', ['x509', '-in', '/etc/cp/ssl/panel.crt', '-noout', '-issuer', '-subject', '-checkend', '1209600']); const iss = (crt.stdout.match(/issuer=(.*)/) || [])[1]; if (iss && iss === (crt.stdout.match(/subject=(.*)/) || [])[1]) add('low', 'The panel uses a self-signed certificate', 'Browsers warn about it, and people learn to click warnings away.'); if (iss && !crt.ok) add('high', 'The panel certificate expires within two weeks', 'Renew it.');
  const rank = { high: 0, medium: 1, low: 2, ok: 3 };
  return out.sort((a, b) => rank[a.level] - rank[b.level]);
}

const root = { role: 'root' };
const ops = {
  // ---------------------------------------------------------------- root's SSH keys (private keys are never returned)
  'rootssh.list': { ...root, read: true, schema: v.obj({}), async handler() { const s = await sshPorts(); return { ...await runSec('root', 'list'), passwords: s.passwords, running: s.running }; } },
  'rootssh.generate': {
    ...root, schema: v.obj({ name: keyName, type: v.oneOf(['ed25519', 'ecdsa', 'rsa']), passphrase: v.optional(v.str({ min: 5, max: 256, trim: false }), '') }), target: (a) => a.name,
    handler: ({ name, type, passphrase }) => runSec('root', 'generate', { name, type }, { input: { passphrase } }),
  },
  'rootssh.import': { ...root, schema: v.obj({ name: keyName, publicKey: v.str({ min: 1, max: 16384 }) }), target: (a) => a.name, handler: ({ name, publicKey }) => runSec('root', 'import', { name }, { input: { public: publicKey } }) },
  'rootssh.view': { ...root, read: true, schema: v.obj({ name: keyName }), handler: ({ name }) => runSec('root', 'read', { name, part: 'public' }) },
  'rootssh.authorize': { ...root, schema: v.obj({ name: keyName, on: v.bool() }), target: (a) => a.name, async handler(a, { httpError }) { if (!a.on) await keepOneKey(httpError, (k) => k.name === a.name); return runSec('root', 'authorize', a); } },
  'rootssh.deauthorizeOther': { ...root, schema: v.obj({ fingerprint: v.str({ re: /^SHA256:[A-Za-z0-9+/]{43}$/ }) }), async handler(a, { httpError }) { await keepOneKey(httpError, (k) => k.fingerprint === a.fingerprint); return runSec('root', 'deauthorizeOther', a); } },
  'rootssh.delete': { ...root, schema: v.obj({ name: keyName }), target: (a) => a.name, async handler(a, { httpError }) { await keepOneKey(httpError, (k) => k.name === a.name); return runSec('root', 'delete', a); } },

  // ---------------------------------------------------------------- SSH Password Authorization Tweak
  'sshauth.get': {
    ...root, read: true, schema: v.obj({}),
    async handler() { const c = await sshd(); const p = await sshPorts(); return { installed: !!c, running: p.running, ports: p.ports, enabled: p.passwords, forwarding: c ? c.allowtcpforwarding[0] !== 'no' : null, rootLogin: c ? c.permitrootlogin[0] : null, keyHolders: keyHolders(c) }; },
  },
  'sshauth.set': {
    ...root, schema: v.obj({ enabled: v.bool(), forwarding: v.bool(), force: v.optional(v.bool(), false) }), target: (a) => (a.enabled ? 'passwords on' : 'passwords off'),
    async handler({ enabled, forwarding, force }, { httpError }) {
      const c = await sshd(); if (!c) throw httpError(409, 'The SSH server is not installed, or its configuration is broken (check with sshd -t).');
      if (!enabled && !force && !keyHolders(c).length) throw httpError(409, 'Neither root nor any sudo user has an authorized SSH key, so turning passwords off would lock everyone out of SSH. Add a key first.');
      await applySshd({ passwords: enabled, forwarding }, httpError);
    },
  },

  // ---------------------------------------------------------------- Sudo group
  'sudousers.list': {
    ...root, read: true, schema: v.obj({}),
    handler(_, { store }) {
      const hosted = new Set(store.all('SELECT username FROM accounts').map((a) => a.username)); const m = members('sudo');
      return { installed: fs.existsSync('/usr/bin/sudo'), members: (m || []).map((name) => ({ name, hosting: hosted.has(name) })),
        candidates: passwd().filter((u) => u.uid >= 1000 && u.uid < 60000 && !hosted.has(u.name) && !(m || []).includes(u.name) && !/nologin|false$/.test(u.shell)).map((u) => u.name) };
    },
  },
  'sudousers.set': {
    ...root, schema: v.obj({ user: sysUser, on: v.bool() }), target: (a) => `${a.user} ${a.on ? 'added' : 'removed'}`,
    async handler({ user, on }, { store, httpError }) {
      const m = members('sudo'); if (!m) throw httpError(409, 'This server has no sudo group');
      if (on) {
        const u = passwd().find((x) => x.name === user); if (!u) throw httpError(404, 'No such user');
        if (store.get('SELECT 1 FROM accounts WHERE username = ?', user)) throw httpError(400, 'A hosting account cannot become a sudo user: anyone who breaks into its website would be one password away from root. Create a separate user on the server.');
        if (u.uid < 1000 || u.uid >= 60000) throw httpError(400, 'That is a system user');
        await must('gpasswd', ['-a', user, 'sudo']);
      } else {
        if (!m.includes(user)) throw httpError(404, 'That user is not in the sudo group');
        const c = await sshd();
        if (c && c.permitrootlogin[0] === 'no' && m.length === 1) throw httpError(409, 'This is the last sudo user and root cannot log in over SSH. Add another one first.');
        await must('gpasswd', ['-d', user, 'sudo']);
      }
    },
  },

  // ---------------------------------------------------------------- Compiler Access
  'compilers.get': {
    ...root, read: true, schema: v.obj({}),
    handler(_, { store }) { const files = compilerFiles().map(fileMode); return { files, restricted: store.setting('compiler_restricted', false), allowed: members(COMPILER_GROUP) || [], accounts: store.all('SELECT username FROM accounts ORDER BY username').map((a) => a.username) }; },
  },
  'compilers.set': { // dpkg-statoverride keeps the setting when packages are updated
    ...root, schema: v.obj({ restricted: v.bool() }), target: (a) => (a.restricted ? 'restricted' : 'open'),
    async handler({ restricted }, { store }) { await setCompilers(restricted); store.setSetting('compiler_restricted', restricted); },
  },
  'compilers.user': {
    ...root, schema: v.obj({ username: v.str({ re: v.RE.username }), allow: v.bool() }), target: (a) => `${a.username} ${a.allow}`,
    async handler({ username, allow }, { store, httpError }) {
      if (!store.get('SELECT 1 FROM accounts WHERE username = ?', username)) throw httpError(404, `No account named ${username}`);
      if (!members(COMPILER_GROUP)) await must('groupadd', ['--system', COMPILER_GROUP]);
      if (members(COMPILER_GROUP).includes(username) !== allow) await must('gpasswd', [allow ? '-a' : '-d', username, COMPILER_GROUP]);
    },
  },

  // ---------------------------------------------------------------- Shell Fork Bomb Protection
  'forkbomb.get': {
    ...root, read: true, schema: v.obj({}),
    handler(_, { store }) { return { enabled: fs.existsSync(LIMITS_FILE), nproc: 200, nofile: 4096, ...store.setting('fork_bomb', {}) }; },
  },
  'forkbomb.set': {
    ...root, schema: v.obj({ enabled: v.bool(), nproc: v.int({ min: 35, max: 10000 }), nofile: v.int({ min: 256, max: 1048576 }) }),
    handler({ enabled, nproc, nofile }, { store }) {
      // Users 1000-59999 (hosting accounts and people); root and system services keep their own limits.
      if (enabled) fs.writeFileSync(LIMITS_FILE, `# Managed by the control panel (Shell Fork Bomb Protection).\n1000:59999 hard nproc ${nproc}\n1000:59999 soft nproc ${nproc}\n1000:59999 hard nofile ${nofile}\n1000:59999 soft nofile ${Math.min(nofile, 1024)}\n1000:59999 hard core 0\n`, { mode: 0o644 });
      else fs.rmSync(LIMITS_FILE, { force: true });
      store.setSetting('fork_bomb', { nproc, nofile });
    },
  },

  'advisor.run': { ...root, read: true, schema: v.obj({}), async handler(_, { store }) { return { checks: await advise(store), time: Date.now() }; } },
};

// With SSH passwords off, the last authorized root key must stay (unless a sudo user can still get in).
async function keepOneKey(httpError, match) {
  const s = await sshPorts(); if (s.passwords !== false || keyHolders(await sshd()).some((h) => h.user !== 'root')) return;
  const l = await runSec('root', 'list'); const on = [...l.keys.filter((k) => k.authorized), ...l.others];
  if (on.length === 1 && match(on[0])) throw httpError(409, 'This is the last key that can log in as root, and SSH passwords are off. Authorize another key first.');
}
async function setCompilers(restricted) {
  if (restricted && !members(COMPILER_GROUP)) await must('groupadd', ['--system', COMPILER_GROUP]);
  for (const f of compilerFiles()) {
    const has = (await run('dpkg-statoverride', ['--list', f])).stdout.trim();
    if (restricted) { if (has && !has.includes(COMPILER_GROUP)) continue; if (!has) await must('dpkg-statoverride', ['--update', '--add', 'root', COMPILER_GROUP, '0750', f]); else { await must('chown', [`root:${COMPILER_GROUP}`, f]); fs.chmodSync(f, 0o750); } } else if (has.includes(COMPILER_GROUP)) { await must('dpkg-statoverride', ['--remove', f]); fs.chownSync(f, 0, 0); fs.chmodSync(f, 0o755); }
  }
}
// Compilers installed later are covered too.
function start({ store }) { const t = () => { if (store.setting('compiler_restricted', false)) setCompilers(true).catch((e) => console.error('[compilers]', e.message)); }; t(); setInterval(t, 6 * 3600000).unref(); }

module.exports = { ops, start, sshPorts };
