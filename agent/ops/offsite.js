'use strict';
// Backup Configuration, additional destinations: copies of the server backups in another place.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const v = require('../../shared/validate');
const offsite = require('../lib/offsite');

const all = (store) => store.setting('backup_offsite', []);
const SECRETS = ['password', 'privatekey', 'encryptSecret'];
const shown = (d) => ({ ...Object.fromEntries(Object.entries(d).filter(([k]) => !SECRETS.includes(k))), hasKey: !!d.privatekey, encrypted: !!d.encryptSecret });
const idS = v.str({ re: /^[a-f0-9]{12}$/ });
const dateS = v.str({ re: offsite.DAY });
const text = (max, re) => v.optional(v.str({ max, re }), '');
function one(ctx, id) { const d = all(ctx.store).find((x) => x.id === id); if (!d) throw ctx.httpError(404, 'No such backup destination'); return d; }
function patch(store, id, change) { store.setSetting('backup_offsite', all(store).map((d) => (d.id === id ? { ...d, ...change } : d))); }

const ops = {
  'offsite.list': {
    role: 'root', read: true, schema: v.obj({}),
    handler: (_, { store }) => ({ installed: offsite.installed(), destinations: all(store).map(shown) }),
  },
  'offsite.save': {
    role: 'root',
    schema: v.obj({
      id: v.optional(idS), name: v.str({ min: 1, max: 60 }), type: v.oneOf(['s3', 'sftp', 'ftp']), enabled: v.bool(), retention: v.int({ min: 1, max: 365 }),
      host: text(253, /^$|^[A-Za-z0-9][A-Za-z0-9.:-]*$/), port: v.optional(v.int({ min: 1, max: 65535 }), 22), user: v.str({ min: 1, max: 200, re: /^[^\s:]+$/ }),
      path: text(300, /^$|^\/?[A-Za-z0-9._@-]+(\/[A-Za-z0-9._@-]+)*\/?$/), bucket: text(63, /^$|^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/), region: text(60, /^$|^[a-z0-9-]+$/),
      endpoint: text(300, /^$|^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?\/?$/), fingerprints: v.optional(v.arr(v.str({ re: /^SHA256:[A-Za-z0-9+/]{43}$/ }), { max: 5 }), []),
      password: v.optional(v.str({ max: 1000, trim: false }), ''), privatekey: v.optional(v.str({ max: 20000, trim: false, oneLine: false }), ''),
      encrypt: v.bool(), encryptSecret: v.optional(v.str({ max: 200, trim: false }), ''),
    }),
    target: (a) => a.name,
    async handler({ encrypt, ...a }, ctx) {
      const bad = (msg, field) => Object.assign(ctx.httpError(400, msg), { field });
      const list = all(ctx.store); const old = a.id ? one(ctx, a.id) : null;
      if (!old && list.length >= 10) throw bad('Ten destinations is the most');
      if (a.path.split('/').some((p) => p === '..' || p === '.')) throw bad('Use a plain folder path', 'path');
      if (!a.path.replace(/\//g, '')) throw bad('Enter a folder that is used only for these backups', 'path');
      if (a.type === 's3') { if (!a.bucket) throw bad('Enter the bucket name', 'bucket'); a.host = ''; a.fingerprints = []; a.privatekey = ''; } else { if (!a.host) throw bad('Enter the server name', 'host'); a.bucket = a.region = a.endpoint = ''; }
      if (a.type === 'sftp' && !a.fingerprints.length) throw bad('Confirm the server\'s host key first', 'host');
      if (a.type === 'ftp') { a.fingerprints = []; a.privatekey = ''; }
      // A saved secret is only reused for the same server and login, so it cannot be sent anywhere else.
      const same = old && ['type', 'host', 'port', 'user', 'endpoint'].every((k) => old[k] === a[k]);
      if (!a.password && !a.privatekey) { if (!same) throw bad('Enter the password or key', 'password'); a.password = old.password; a.privatekey = old.privatekey; }
      if (!encrypt) a.encryptSecret = '';
      else if (!a.encryptSecret) { if (!old || !old.encryptSecret) throw bad('Choose an encryption password', 'encryptSecret'); a.encryptSecret = old.encryptSecret; } else if (a.encryptSecret.length < 12) throw bad('Use at least 12 characters', 'encryptSecret');
      const d = { ...a, id: old ? old.id : crypto.randomBytes(6).toString('hex'), last: old ? old.last || null : null };
      await offsite.using(d, (c) => c.test()); // refuses settings that cannot write and read back a file
      ctx.store.setSetting('backup_offsite', old ? list.map((x) => (x.id === d.id ? d : x)) : [...all(ctx.store), d]);
      return { id: d.id };
    },
  },
  'offsite.delete': {
    role: 'root', schema: v.obj({ id: idS }), target: (a) => a.id,
    handler({ id }, ctx) { one(ctx, id); ctx.store.setSetting('backup_offsite', all(ctx.store).filter((d) => d.id !== id)); },
  },
  'offsite.test': { role: 'root', schema: v.obj({ id: idS }), target: (a) => a.id, async handler({ id }, ctx) { await offsite.using(one(ctx, id), (c) => c.test()); } },
  'offsite.files': { role: 'root', read: true, schema: v.obj({ id: idS }), handler: ({ id }, ctx) => offsite.using(one(ctx, id), (c) => c.list()) },
  // Brings one backup back into the local backup folder, where the restore tools find it.
  'offsite.fetch': {
    role: 'root', schema: v.obj({ id: idS, date: dateS, account: v.str({ re: v.RE.username }) }), target: (a) => `${a.account} from ${a.date}`,
    async handler({ id, date, account }, ctx) {
      const d = one(ctx, id); const dir = path.join(require('./backups').config(ctx.store).destination, date, 'accounts'); const file = path.join(dir, `${account}.tar.gz`);
      if (fs.existsSync(file)) throw ctx.httpError(409, 'That backup is already in the local backup folder');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const part = `${file}.part`;
      try { await offsite.using(d, (c) => c.download(date, account, part)); fs.renameSync(part, file); } finally { fs.rmSync(part, { force: true }); }
      // Without encryption the other side could have changed the file: such a backup is restored like an uploaded one.
      const marks = new Set(ctx.store.setting('backup_foreign', [])); marks[d.encryptSecret ? 'delete' : 'add'](`${date}/${account}`);
      ctx.store.setSetting('backup_foreign', [...marks].slice(-5000));
    },
  },
};

// After a server backup: copies the day to every enabled destination. Returns false when one failed.
async function sendAll(store, destination, day, log) {
  let ok = true;
  for (const d of all(store).filter((x) => x.enabled)) {
    let last;
    try {
      const r = await offsite.using(d, async (c) => {
        const sent = await c.upload(path.join(destination, day), day);
        for (const old of await c.prune(d.retention)) log(`${d.name}: removed old backup ${old}`);
        return sent;
      });
      log(`${d.name}: ${r.n} backup(s) copied (${(r.bytes / 1048576).toFixed(1)} MB)`); last = { time: Date.now(), ok: true };
    } catch (e) { ok = false; log(`${d.name}: FAILED ${e.message}`); last = { time: Date.now(), ok: false, error: e.message.slice(0, 300) }; }
    patch(store, d.id, { last });
  }
  return ok;
}

module.exports = { ops, sendAll };
