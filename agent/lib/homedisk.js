'use strict';
// Accounts on another disk. The files live in <disk>/cp-home/<user> and are bind-mounted on /home/<user>, so every
// path in the web server, mail, FTP and PHP configuration stays the same. /etc/fstab brings the mount back at boot.
const fs = require('fs');
const path = require('path');
const { run, must } = require('../../shared/exec');
const paths = require('../paths');
const { writeFile, serialize } = require('./safeconf');

const RAW = '/run/cp-homes'; // the home disk without the mounts on top of it
const FSTAB = '/etc/fstab';
const TAG = 'x-cp-home';
const TYPES = new Set(['ext4', 'ext3', 'xfs', 'btrfs', ...(process.env.CP_DISK_TYPES || '').split(',').filter(Boolean)]); // the variable is for tests
const homeOf = (user) => path.join(paths.homeBase, user);
const bad = (status, msg, field) => Object.assign(new Error(msg), { status, field });
const unq = (s) => s.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
const mounts = () => fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').filter(Boolean).map((l) => {
  const [a, b] = l.split(' - '); const f = a.split(' '); const g = b.split(' ');
  return { root: unq(f[3]), at: unq(f[4]), options: f[5].split(','), shared: f.slice(6).some((x) => x.startsWith('shared:')), type: g[0], source: unq(g[1]) };
});
const mounted = (dir) => mounts().filter((m) => m.at === dir).length;
const entries = () => fs.readFileSync(FSTAB, 'utf8').split('\n').map((l) => l.trim().split(/\s+/)).filter((f) => f.length >= 4 && f[3].split(',').includes(TAG)).map((f) => ({ source: f[0], at: f[1] }));
const placeOf = (user) => { const e = entries().find((x) => x.at === homeOf(user)); return e ? e.source : null; };
const free = (dir) => { const s = fs.statfsSync(dir); return { size: s.blocks * s.bsize, avail: s.bavail * s.bsize }; };

// Disks that can hold accounts: real local filesystems, mounted whole and writable.
async function targets() {
  const r = await run('findmnt', ['-n', '-o', 'TARGET', '-T', paths.homeBase]); const own = r.stdout.trim() || '/';
  const list = mounts().filter((m) => TYPES.has(m.type) && m.root === '/' && m.options.includes('rw') && m.at !== own && !/^\/(boot|run|proc|sys|dev|etc|usr|var\/lib\/docker)(\/|$)/.test(m.at)
    && !m.at.startsWith(`${paths.homeBase}/`) && /^\/[A-Za-z0-9._/-]+$/.test(m.at));
  const seen = new Set();
  return [{ id: 'home', at: own, source: paths.homeBase, ...free(paths.homeBase) }, ...list.filter((m) => !seen.has(m.source) && seen.add(m.source)).map((m) => ({ id: m.at, at: m.at, source: m.source, type: m.type, ...free(m.at) }))];
}
function setFstab(user, source) {
  const at = homeOf(user);
  const lines = fs.readFileSync(FSTAB, 'utf8').split('\n').filter((l) => { const f = l.trim().split(/\s+/); return !(f[1] === at && (f[3] || '').split(',').includes(TAG)); });
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (source) lines.push(`${source} ${at} none bind,nofail,${TAG},x-systemd.requires-mounts-for=${path.dirname(path.dirname(source))} 0 0`);
  writeFile(FSTAB, `${lines.join('\n')}\n`);
}
// Apache, PHP and Dovecot run in mount namespaces of their own. New mounts only reach them when the home filesystem is shared.
function reachable() {
  const m = mounts().filter((x) => paths.homeBase === x.at || x.at === '/' || paths.homeBase.startsWith(`${x.at}/`)).sort((a, b) => a.at.length - b.at.length).pop();
  return !!m && m.shared;
}
// The services that read homes must see the same folder as this process.
async function seenBy(at) {
  const want = fs.statSync(at);
  for (const u of ['apache2', 'nginx', 'dovecot', 'pure-ftpd']) {
    const pid = Number((await run('systemctl', ['show', '-p', 'MainPID', '--value', u])).stdout.trim()); if (!pid) continue;
    let st = null; try { st = fs.statSync(`/proc/${pid}/root${at}`); } catch { /* hidden from it */ }
    if (st && (st.ino !== want.ino || st.dev !== want.dev)) throw new Error(`${u} does not see the new place`);
  }
}
async function raw() {
  fs.mkdirSync(RAW, { recursive: true, mode: 0o700 }); fs.chmodSync(RAW, 0o700);
  if (!mounted(`${RAW}/fs`)) { fs.mkdirSync(`${RAW}/fs`, { recursive: true }); await must('mount', ['--bind', paths.homeBase, `${RAW}/fs`]); await must('mount', ['--make-private', `${RAW}/fs`]); }
  return `${RAW}/fs`;
}
async function unmountAll(dir) { for (let i = 0; i < 10 && mounted(dir); i++) await must('umount', ['--lazy', dir]); if (mounted(dir)) throw new Error(`${dir} could not be unmounted`); }
const copy = (from, to, extra = []) => must('rsync', ['-aHAX', '--numeric-ids', '--delete', ...extra, '--', `${from}/`, `${to}/`], { timeout: 6 * 3600000 });
async function empty(dir) { // keeps the folder itself as the mount point; root owns it, so nothing can be written while a disk is missing
  for (const n of fs.readdirSync(dir)) fs.rmSync(path.join(dir, n), { recursive: true, force: true });
  fs.chownSync(dir, 0, 0); fs.chmodSync(dir, 0o711);
}

async function move(user, id, log) {
  return serialize(async () => {
    const t = (await targets()).find((x) => x.id === id); if (!t) throw bad(400, 'Choose one of the listed disks', 'disk');
    if (!reachable()) throw bad(409, 'On this server, the web server would not see the new place (the home filesystem is not mounted as shared), so the account was not moved');
    const at = homeOf(user); const now = placeOf(user); const base = id === 'home' ? null : path.join(t.at, 'cp-home');
    if (now ? base && now === path.join(base, user) : !base) throw bad(409, 'The account is already on that disk');
    if (now && !mounted(at)) throw bad(409, 'The disk that holds this account is not mounted');
    const used = Number((await must('du', ['-s', '-B1', '--', at], { timeout: 1800000 })).stdout.split(/\s/)[0]);
    if (t.avail < used * 1.05 + 512 * 1048576) throw bad(409, `${t.at} does not have enough free space: ${Math.ceil(used / 1048576)} MB are needed, plus a reserve`, 'disk');
    const inner = await raw(); const old = now || path.join(inner, user); const dest = base ? path.join(base, user) : path.join(inner, user);
    if (base) { fs.mkdirSync(base, { recursive: true, mode: 0o700 }); const s = fs.lstatSync(base); if (!s.isDirectory() || s.uid !== 0) throw bad(409, `${base} must be a folder owned by root`); fs.chmodSync(base, 0o700); if (fs.existsSync(dest)) throw bad(409, `${dest} already exists. Look at it and remove it first.`); fs.mkdirSync(dest, { mode: 0o700 }); }
    let locked = false; let switched = false;
    try {
      log(`Copying ${Math.ceil(used / 1048576)} MB to ${t.at} while the account keeps working`); await copy(at, dest);
      // For the last changes the account is read-only: mail waits in the queue, sites keep answering.
      log('Read-only for a moment, copying the last changes');
      if (!mounted(at)) await must('mount', ['--bind', at, at]);
      await must('mount', ['-o', 'remount,bind,ro', at]); locked = true;
      await copy(at, dest);
      const diff = (await must('rsync', ['-aHAXn', '--numeric-ids', '--delete', '--itemize-changes', '--', `${at}/`, `${dest}/`], { timeout: 6 * 3600000 })).stdout.trim();
      if (diff) throw new Error(`The copy is not complete: ${diff.split('\n')[0].slice(0, 200)}`);
      setFstab(user, base && dest); switched = true;
      if (base) await must('mount', ['--bind', dest, at]); else await unmountAll(at);
      if (fs.statSync(at).ino !== fs.statSync(dest).ino) throw new Error('The new place was not put in use');
      await seenBy(at);
    } catch (e) {
      if (switched) setFstab(user, now);
      if (locked) { await unmountAll(at).catch(() => {}); if (now) await run('mount', ['--bind', now, at]); }
      if (base) fs.rmSync(dest, { recursive: true, force: true }); else if (now) await empty(dest);
      throw e;
    }
    await run('systemctl', ['daemon-reload']);
    // Programs that were started before the switch still hold files of the old place.
    await run('pkill', ['-TERM', '-u', user]); await new Promise((r) => setTimeout(r, 1500));
    log('Removing the old copy');
    if (now) fs.rmSync(old, { recursive: true, force: true }); else await empty(old);
    log('Done');
    return { place: base ? dest : at };
  });
}
// Called before a user is deleted: the files on the other disk go too.
async function forget(user) {
  const src = placeOf(user); const at = homeOf(user);
  if (!src && !mounted(at)) return;
  await unmountAll(at); setFstab(user, null); await run('systemctl', ['daemon-reload']);
  if (src && path.basename(src) === user && path.basename(path.dirname(src)) === 'cp-home') fs.rmSync(src, { recursive: true, force: true });
}

module.exports = { targets, move, forget, placeOf, mounted, homeOf };
