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
  'opendkim', 'debian', 'clamav', 'spamd', 'debian-spamd', 'syslog', 'ubuntu', 'lxd', 'snap', 'tcpdump', 'tss', 'uuidd', 'polkitd']);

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

async function createUser(user, { shell }) {
  await must('useradd', ['--create-home', '--home-dir', homeOf(user), '--shell', shell ? '/bin/bash' : '/usr/sbin/nologin',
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
  const index = path.join(home, 'public_html', 'index.html');
  if (!fs.existsSync(index)) {
    fs.writeFileSync(index, fs.readFileSync(path.join(paths.templates, 'default-index.html'), 'utf8'));
    fs.chownSync(index, id.uid, groupGid('www-data'));
    fs.chmodSync(index, 0o644);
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
async function setShell(user, enabled) { await must('usermod', ['--shell', enabled ? '/bin/bash' : '/usr/sbin/nologin', user]); }
async function lock(user) { await must('usermod', ['--lock', '--expiredate', '1', user]); await run('pkill', ['-KILL', '-u', user]); }
async function unlock(user) { await must('usermod', ['--unlock', '--expiredate', '', user]); }
async function removeUser(user) {
  await run('pkill', ['-KILL', '-u', user]);
  await new Promise((r) => setTimeout(r, 300));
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

module.exports = { RESERVED, systemUserExists, groupExists, ids, homeOf, createUser, setPassword, setShell, lock, unlock, removeUser, diskUsage };
