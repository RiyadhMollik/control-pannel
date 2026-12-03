'use strict';
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const config = require('../lib/config');
const auth = require('../lib/auth');
const { run } = require('../lib/exec');
const { httpError } = require('../lib/safePath');

const MAX_LINES = 5000;

// Readable, uncompressed log files under /var/log (two levels deep).
async function varLogFiles() {
  const out = [];
  async function walk(dir, depth) {
    let names; try { names = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const d of names) {
      const full = path.join(dir, d.name);
      if (d.isDirectory() && depth < 2) await walk(full, depth + 1);
      else if (d.isFile() && !/\.(gz|xz|bz2|zst|journal|journal~)$|\.\d+$/.test(d.name)) {
        try { await fsp.access(full, fs.constants.R_OK); const st = await fsp.stat(full); if (st.size > 0) out.push({ id: `file:${full}`, label: full.replace('/var/log/', ''), group: 'System log files', size: st.size }); } catch { /* not readable */ }
      }
    }
  }
  await walk('/var/log', 0);
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

async function sources({ user }) {
  const list = [
    { id: 'journal:system', label: 'System journal (journalctl)', group: 'Journal' },
    { id: 'journal:user', label: 'My user services (journalctl --user)', group: 'Journal' },
  ];
  for (const a of require('./apps').load()) {
    if (['node', 'python', 'django'].includes(a.type)) list.push({ id: `app:${a.id}`, label: `${a.id} (${a.type})`, group: 'Applications' });
    if (a.domain) {
      list.push({ id: `file:/var/log/nginx/cp-${a.id}.access.log`, label: `${a.domain} access log`, group: 'Websites' });
      list.push({ id: `file:/var/log/nginx/cp-${a.id}.error.log`, label: `${a.domain} error log`, group: 'Websites' });
    }
  }
  list.push({ id: 'panel:backup', label: 'Scheduled backups', group: 'Control panel' });
  if (user.role === 'admin') list.push({ id: 'panel:audit', label: 'Audit log (who did what)', group: 'Control panel' });
  return { sources: [...list, ...await varLogFiles()] };
}

async function tailFile(file, lines) {
  const fh = await fsp.open(file, 'r');
  try {
    const { size } = await fh.stat();
    const want = Math.min(size, Math.max(64 * 1024, lines * 300), 8 * 1024 * 1024);
    const buf = Buffer.alloc(want);
    await fh.read(buf, 0, want, size - want);
    const text = buf.toString('utf8');
    const all = text.split('\n');
    if (want < size) all.shift(); // first line is probably partial
    if (all[all.length - 1] === '') all.pop();
    return all.slice(-lines);
  } finally { await fh.close(); }
}

async function read({ query, user }) {
  const lines = Math.min(Math.max(Number(query.lines) || 300, 10), MAX_LINES);
  const src = String(query.source || '');
  let out;
  if (src === 'journal:system' || src === 'journal:user' || src.startsWith('app:')) {
    const args = ['--no-pager', '-o', 'short-iso', '-n', String(lines)];
    if (src === 'journal:user') args.unshift('--user');
    if (src.startsWith('app:')) {
      const id = src.slice(4);
      if (!/^[a-z0-9-]+$/.test(id)) throw httpError(400, 'Bad app id');
      args.unshift('--user', '-u', `cp-app-${id}.service`);
    }
    if (query.priority && /^[0-7]$/.test(query.priority)) args.push('-p', query.priority);
    const r = await run('journalctl', args, { timeout: 20000 });
    out = (r.stdout || r.stderr).split('\n').filter(Boolean);
  } else if (src === 'panel:audit') {
    if (user.role !== 'admin') throw httpError(403, 'Admins only');
    out = fs.existsSync(auth.AUDIT) ? await tailFile(auth.AUDIT, lines) : [];
  } else if (src === 'panel:backup') {
    const f = path.join(config.DATA_DIR, 'backup.log');
    out = fs.existsSync(f) ? await tailFile(f, lines) : ['(no scheduled backups have run yet)'];
  } else if (src.startsWith('file:')) {
    const file = path.resolve(src.slice(5));
    // Only files under /var/log, and only after resolving symlinks.
    let real; try { real = fs.realpathSync(file); } catch { throw httpError(404, 'Log file does not exist (yet)'); }
    if (!real.startsWith('/var/log/')) throw httpError(403, 'Only files under /var/log can be viewed');
    try { out = await tailFile(real, lines); } catch (e) {
      if (e.code === 'EACCES') throw httpError(403, 'Permission denied. Add your user to the "adm" group to read this log.');
      throw e;
    }
  } else throw httpError(400, 'Unknown log source');

  const q = String(query.filter || '').toLowerCase();
  if (q) out = out.filter((l) => l.toLowerCase().includes(q));
  return { source: src, lines: out };
}

module.exports = {
  routes: [
    ['GET', '/api/logs/sources', sources],
    ['GET', '/api/logs/read', read],
  ],
};
