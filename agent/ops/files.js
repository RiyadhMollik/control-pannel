'use strict';
// Hosting panel Files: File Manager, Images, Directory Privacy, Disk Usage.
// Every file operation runs as the account (agent/helper/userop.js), never as root.
const fs = require('fs');
const path = require('path');
const v = require('../../shared/validate');
const { runAs, spawnAs } = require('../lib/runas');
const linux = require('../lib/linux');
const mysql = require('../lib/mysql');

const relPath = v.str({ min: 1, max: 4096, trim: false });
const name = v.str({ min: 1, max: 255, trim: false });
const paths = v.arr(relPath, { min: 1, max: 1000 });

// Soft quota: refuse new data once an account is over its disk limit.
function assertQuota(ctx) {
  const a = ctx.store.get('SELECT * FROM accounts WHERE username = ?', ctx.actor.name);
  const limits = require('./accounts').limitsOf(ctx.store, a);
  if (limits.disk_mb !== null && a.disk_used > limits.disk_mb * 1024 * 1024) {
    throw ctx.httpError(507, 'Your account is over its disk quota. Delete some files or ask your host for more space.');
  }
}

// Directories the web server must read (group www-data, setgid) are created by root.
function ensureLayout(user) {
  const id = linux.ids(user);
  const www = Number(fs.readFileSync('/etc/group', 'utf8').split('\n').find((l) => l.startsWith('www-data:')).split(':')[2]);
  const dir = path.join(linux.homeOf(user), '.htpasswds');
  try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code === 'EEXIST') return; throw e; }
  // The account can swap the new folder for a link at any moment, so change what was opened, never the name.
  let fd; try { fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW); } catch { return; }
  try { fs.fchownSync(fd, id.uid, www); fs.fchmodSync(fd, 0o2750); } finally { fs.closeSync(fd); }
}

const call = (op, feature, schema, { write = false, read = true, quota = false, prep } = {}) => ({
  role: 'account', feature, read: read && !write, schema,
  target: (a) => a.path || a.dir || (a.paths && a.paths.join(', ')) || null,
  async handler(args, ctx) {
    if (quota) assertQuota(ctx);
    if (prep) prep(ctx.actor.name);
    return runAs(ctx.actor.name, op, args);
  },
});
const FM = 'file_manager';

const ops = {
  'files.list': call('list', FM, v.obj({ path: relPath, hidden: v.optional(v.bool(), true) })),
  'files.tree': call('tree', FM, v.obj({ path: relPath })),
  'files.stat': call('stat', FM, v.obj({ path: relPath })),
  'files.read': call('read', FM, v.obj({ path: relPath })),
  'files.search': call('search', FM, v.obj({ path: relPath, query: v.str({ min: 1, max: 200 }) })),
  'files.mkdir': call('mkdir', FM, v.obj({ dir: relPath, name }), { write: true, quota: true }),
  'files.touch': call('touch', FM, v.obj({ dir: relPath, name }), { write: true, quota: true }),
  'files.rename': call('rename', FM, v.obj({ path: relPath, name }), { write: true }),
  'files.copy': call('copy', FM, v.obj({ paths, dest: relPath }), { write: true, quota: true }),
  'files.move': call('move', FM, v.obj({ paths, dest: relPath }), { write: true }),
  'files.trash': call('trash', FM, v.obj({ paths, permanent: v.optional(v.bool(), false) }), { write: true }),
  'files.restore': call('restore', FM, v.obj({ names: v.arr(name, { min: 1, max: 1000 }) }), { write: true }),
  'files.emptyTrash': call('emptyTrash', FM, v.obj({}), { write: true }),
  'files.chmod': call('chmod', FM, v.obj({ paths, mode: v.str({ re: /^[0-7]{3,4}$/ }) }), { write: true }),
  'files.compress': call('compress', FM, v.obj({ dir: relPath, paths, name, type: v.oneOf(['zip', 'tgz', 'tar', 'bz2']) }), { write: true, quota: true }),
  'files.extract': call('extract', FM, v.obj({ path: relPath, dest: relPath }), { write: true, quota: true }),
  'files.write': {
    role: 'account', feature: FM,
    schema: v.obj({ path: relPath, content: v.str({ max: 10 * 1024 * 1024, trim: false, oneLine: false }), mtime: v.optional(v.int({ min: 0 })) }),
    target: (a) => a.path,
    handler({ path: p, content, mtime }, ctx) {
      assertQuota(ctx);
      return runAs(ctx.actor.name, 'write', { path: p, mtime }, { input: content });
    },
  },

  // Raw upload: the web layer streams the request body; this pipes it into the helper as the account.
  'files.upload': {
    role: 'account', feature: FM, stream: 'in',
    schema: v.obj({ dir: relPath, name, overwrite: v.optional(v.bool(), false) }),
    target: (a) => `${a.dir}/${a.name}`,
    async handler(args, ctx) {
      assertQuota(ctx);
      const { sock, leftover } = ctx.stream;
      const child = spawnAs(ctx.actor.name, 'upload', args);
      const out = [];
      child.stdout.on('data', (d) => out.push(d));
      child.stdin.on('error', () => {});
      if (leftover.length) child.stdin.write(leftover);
      sock.pipe(child.stdin);
      sock.resume();
      await child.done;
      return JSON.parse(Buffer.concat(out).toString('utf8')).result;
    },
  },
  'files.download': {
    role: 'account', feature: FM, stream: 'out', read: true,
    schema: v.obj({ path: relPath }),
    async handler({ path: p }, ctx) {
      const st = await runAs(ctx.actor.name, 'stat', { path: p });
      if (st.type !== 'file') throw ctx.httpError(400, 'Only files can be downloaded');
      return streamOut(ctx, spawnAs(ctx.actor.name, 'download', { path: p }), { name: st.name, size: st.size, mime: st.mime });
    },
  },
  // Home directory backup as a download (tar.gz made as the account).
  'files.homeArchive': {
    role: 'account', feature: 'backup', stream: 'out', read: true,
    schema: v.obj({}),
    handler(_, ctx) {
      const d = new Date().toISOString().slice(0, 10);
      return streamOut(ctx, spawnAs(ctx.actor.name, 'homeArchive', {}), { name: `backup-${d}_${ctx.actor.name}.tar.gz`, mime: 'application/gzip' });
    },
  },
  'files.homeRestore': {
    role: 'account', feature: 'backup', stream: 'in',
    schema: v.obj({}),
    async handler(_, ctx) {
      assertQuota(ctx);
      const restore = require('../lib/restore'); const tar = require('../lib/tar');
      const s = await restore.writeHome(ctx.actor.name, tar.entries(tar.gunzip(require('./backups').streamBody(ctx)), restore.limits()));
      return { ok: true, files: s.files, skipped: s.skipped, htaccess: s.htaccess.length };
    },
  },

  // ---------- Images ----------
  'images.info': call('imageInfo', 'images', v.obj({ path: relPath })),
  'images.scale': call('imageScale', 'images', v.obj({ path: relPath, width: v.int({ min: 1, max: 20000 }), height: v.int({ min: 1, max: 20000 }), keepOld: v.optional(v.bool(), true) }), { write: true, quota: true }),
  'images.convert': call('imageConvert', 'images', v.obj({ path: relPath, format: v.oneOf(['jpg', 'png', 'gif', 'webp', 'bmp', 'tiff']) }), { write: true, quota: true }),
  'images.thumbnails': call('thumbnails', 'images', v.obj({ path: relPath, percent: v.int({ min: 1, max: 100 }) }), { write: true, quota: true }),

  // ---------- Directory Privacy ----------
  'privacy.list': call('privacyList', 'directory_privacy', v.obj({}), { prep: ensureLayout }),
  'privacy.get': call('privacyGet', 'directory_privacy', v.obj({ path: relPath }), { prep: ensureLayout }),
  'privacy.set': call('privacySet', 'directory_privacy', v.obj({ path: relPath, enabled: v.bool(), name: v.optional(v.str({ max: 100 }), 'Protected') }), { write: true, prep: ensureLayout }),
  'privacy.addUser': {
    role: 'account', feature: 'directory_privacy',
    schema: v.obj({ path: relPath, user: v.str({ re: /^[A-Za-z0-9._@-]{1,64}$/ }), password: v.password({ min: 6 }) }),
    target: (a) => `${a.path} ${a.user}`,
    handler({ path: p, user, password }, ctx) { ensureLayout(ctx.actor.name); return runAs(ctx.actor.name, 'privacyUser', { path: p, user }, { input: password }); },
  },
  'privacy.removeUser': call('privacyUser', 'directory_privacy', v.obj({ path: relPath, user: v.str({ re: /^[A-Za-z0-9._@-]{1,64}$/ }), remove: v.bool() }), { write: true, prep: ensureLayout }),

  // ---------- Disk Usage ----------
  'disk.usage': {
    role: 'account', feature: 'disk_usage', read: true,
    schema: v.obj({ path: v.optional(relPath, '/') }),
    async handler({ path: p }, ctx) {
      const files = await runAs(ctx.actor.name, 'du', { path: p });
      let databases = [];
      if (await mysql.available()) {
        databases = (await mysql.sql(`SELECT table_schema, COALESCE(SUM(data_length + index_length), 0) FROM information_schema.tables
          WHERE table_schema LIKE ${mysql.lit(`${ctx.actor.name}\\_%`)} GROUP BY table_schema`)).map(([db, size]) => ({ name: db, size: Number(size) }));
      }
      const a = ctx.store.get('SELECT * FROM accounts WHERE username = ?', ctx.actor.name);
      const limits = require('./accounts').limitsOf(ctx.store, a);
      return { ...files, databases, quota: limits.disk_mb === null ? null : limits.disk_mb * 1024 * 1024, used: a.disk_used };
    },
  },
};

// Writes a header line, then the child's stdout, to the stream connection. If the helper fails before
// producing any data, the error is sent as JSON instead of the header.
async function streamOut(ctx, child, meta) {
  const { sock, reply } = ctx.stream;
  child.stdin.end();
  const it = child.stdout[Symbol.asyncIterator]();
  const first = await it.next();
  if (first.done) await child.done; // no output: an empty file, or the helper's error (thrown)
  reply({ ok: true, header: meta });
  const write = async (chunk) => { if (!sock.write(chunk)) await new Promise((r) => sock.once('drain', r)); };
  try {
    if (!first.done) await write(first.value);
    for (let n = await it.next(); !n.done; n = await it.next()) await write(n.value);
    await child.done;
  } catch { sock.destroy(); }
  return undefined;
}

module.exports = { ops, ensureLayout, assertQuota, streamOut };
