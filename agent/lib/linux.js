'use strict';
// Linux account management for hosting accounts.
const fs = require('fs');
const path = require('path');
const { run, must } = require('../../shared/exec');
const paths = require('../paths');

// Names that can never be hosting accounts (system users, services, panel internals).
const RESERVED = new Set(['root', 'admin', 'administrator', 'cpanel', 'whm', 'cp', 'cppanel', 'cp-panel', 'www', 'www-data', 'nobody', 'mysql',
  'postfix', 'dovecot', 'dovenull', 'bind', 'named', 'ftp', 'pure-ftpd', 'apache', 'nginx', 'mail', 'news', 'daemon', 'bin', 'sys', 'sync',
  'games', 'man', 'lp', 'uucp', 'proxy', 'backup', 'list', 'irc', 'gnats', 'systemd', 'messagebus', 'sshd', 'test', 'all', 'virtfs',
  'opendkim', 'debian', 'clamav', 'spamd', 'debian-spamd', 'syslog', 'ubuntu', 'lxd', 'snap', 'tcpdump', 'tss', 'uuidd', 'polkitd',
  'pma', 'roundcube']); // the panel's own FPM pools are cp-pma and cp-roundcube

function systemUserExists(name) {
  return fs.readFileSync('/etc/passwd', 'utf8').split('\n').some((l) => l.split(':')[0] === name);
}
function groupExists(name) {
  return fs.readFileSync('/etc/group', 'utf8').split('\n').some((l) => l.split(':')[0] === name);
}
function ids(name) {
  const line = fs.readFileSync('/etc/passwd', 'utf8').split('\n').find((l) => l.split(':')[0] === name);
  if (!line) return null;
  const p = line.split(':');
  return { uid: Number(p[2]), gid: Number(p[3]), home: p[5], shell: p[6] };
}
const homeOf = (user) => path.join(paths.homeBase, user);

async function createUser(user) { // without shell access; setShell gives it
  await must('useradd', ['--create-home', '--home-dir', homeOf(user), '--shell', '/usr/sbin/nologin',
    '--user-group', '--comment', 'hosting account', user]);
  const id = ids(user);
  const home = homeOf(user);
  // cPanel-style layout. Home 0711 lets the web server traverse; public_html is group www-data
  // with setgid so new files stay readable by Apache but not by other accounts.
  fs.chmodSync(home, 0o711);
  const dirs = [['public_html', 0o2750, 'www-data'], ['logs', 0o700], ['tmp', 0o700], ['etc', 0o750], ['mail', 0o750], ['.ssh', 0o700], ['ssl', 0o700], ['.htpasswds', 0o2750, 'www-data']];
  for (const [d, mode, group] of dirs) {
    const p = path.join(home, d);
    fs.mkdirSync(p, { recursive: true });
    fs.chownSync(p, id.uid, group ? groupGid(group) : id.gid);
    fs.chmodSync(p, mode);
  }
  // Starting files (Web Template Editor, admin panel). The home was just created, so nothing in it is the account's yet.
  for (const f of require('./webtemplates').skeleton()) {
    const file = path.join(home, 'public_html', f.name);
    if (fs.existsSync(file)) continue;
    fs.writeFileSync(file, f.content);
    fs.chownSync(file, id.uid, groupGid('www-data'));
    fs.chmodSync(file, 0o644);
  }
  return id;
}
function groupGid(name) {
  const line = fs.readFileSync('/etc/group', 'utf8').split('\n').find((l) => l.split(':')[0] === name);
  if (!line) throw new Error(`group ${name} not found`);
  return Number(line.split(':')[2]);
}
async function setPassword(user, password) {
  if (/[\r\n:]/.test(password)) { const e = new Error('Password cannot contain line breaks or ":"'); e.status = 400; throw e; }
  await must('chpasswd', [], { input: `${user}:${password}\n` });
}
// The crypt hash of an account's system password (for backups), and setting one back. Only the usual
// one-way formats are accepted, so a backup cannot carry an empty or plain-text password.
const HASH = /^\$(5|6|y)\$[./A-Za-z0-9$=,]{20,200}$/;
function passwordHash(user) {
  const l = fs.readFileSync('/etc/shadow', 'utf8').split('\n').find((x) => x.startsWith(`${user}:`));
  const h = l ? l.split(':')[1].replace(/^!+/, '') : '';
  return HASH.test(h) ? h : null;
}
async function setPasswordHash(user, hash) {
  if (!HASH.test(hash)) throw new Error('Unsupported password hash');
  await must('chpasswd', ['-e'], { input: `${user}:${hash}\n` });
}
// Puts back the owner and mode of the folders the web server reads. Opened without following links,
// because the account controls its own home directory.
function fixLayout(user) {
  const id = ids(user); const www = groupGid('www-data');
  for (const d of ['public_html', '.htpasswds']) {
    let fd;
    try { fd = fs.openSync(path.join(homeOf(user), d), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW); } catch { continue; }
    try { if (fs.fstatSync(fd).uid === id.uid) { fs.fchownSync(fd, id.uid, www); fs.fchmodSync(fd, 0o2750); } } finally { fs.closeSync(fd); }
  }
}
// Expired logins cannot use SSH, FTP or cron; the website keeps running (used by Demo Mode).
async function setLoginAllowed(user, allowed) {
  await must('usermod', ['--expiredate', allowed ? '' : '1', user]);
  if (!allowed) await run('pkill', ['-KILL', '-u', user, '-x', 'sshd|sshd-session|bash|sh|bwrap|pure-ftpd']);
}
// Shell access of an account: 0 none, 1 normal shell, 2 jailed shell (agent/helper/jailshell.sh).
const JAIL = '/usr/local/bin/cp-jailshell'; const JAIL_GROUP = 'cp-jail'; // only this group may run bwrap
const shellPath = (mode) => (Number(mode) === 2 ? JAIL : mode ? '/bin/bash' : '/usr/sbin/nologin');
const shellMode = (limits) => (!limits || !limits.shell ? 0 : limits.jail ? 2 : 1);
const jailReady = () => fs.existsSync(JAIL) && groupExists(JAIL_GROUP);
async function setShell(user, mode) {
  const jailed = Number(mode) === 2;
  if (jailed && !jailReady()) throw Object.assign(new Error('The jailed shell is not installed on this server. Run the installer again.'), { status: 409 });
  if (jailed) await must('gpasswd', ['-a', user, JAIL_GROUP]); else if (groupExists(JAIL_GROUP)) await run('gpasswd', ['-d', user, JAIL_GROUP]);
  await must('usermod', ['--shell', shellPath(mode), user]);
  await require('../ops/cron').useShell(user, jailed ? JAIL : null);
  // Shells that are already open keep the old rights, so they are closed.
  if (Number(mode) !== 1) await run('pkill', ['-KILL', '-u', user, '-x', 'sshd|sshd-session|bash|sh|sftp-server|bwrap']);
}
async function lock(user) { await must('usermod', ['--lock', '--expiredate', '1', user]); await run('pkill', ['-KILL', '-u', user]); }
async function unlock(user) { await must('usermod', ['--unlock', '--expiredate', '', user]); }
async function removeUser(user) {
  await run('pkill', ['-KILL', '-u', user]);
  await new Promise((r) => setTimeout(r, 300));
  await require('./homedisk').forget(user); // an account on another disk
  await run('crontab', ['-r', '-u', user]);
  const r = await run('userdel', ['--remove', user], { timeout: 120000 });
  // userdel exits 12 when the mail spool is missing — the user is still gone.
  if (!r.ok && r.code !== 12 && systemUserExists(user)) throw new Error(`userdel failed: ${r.stderr.trim()}`);
  fs.rmSync(homeOf(user), { recursive: true, force: true });
}
async function diskUsage(user) {
  const r = await run('du', ['-sb', '--', homeOf(user)], { timeout: 300000 });
  return r.ok ? Number(r.stdout.split(/\s/)[0]) || 0 : 0;
}

module.exports = { RESERVED, systemUserExists, groupExists, ids, homeOf, createUser, setPassword, passwordHash, setPasswordHash, HASH, fixLayout, setLoginAllowed, setShell, shellMode, jailReady, JAIL, lock, unlock, removeUser, diskUsage };
