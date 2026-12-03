'use strict';
// Backup logic shared by the panel (modules/backups.js) and the cron CLI (scripts/backup.js).
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const config = require('./config');
const { run } = require('./exec');

const NAME_RE = /^(files|db)-([a-zA-Z0-9_-]{1,64})-(\d{8}-\d{6})\.(tar\.gz|sql\.gz)$/;
const CNF = path.join(config.DATA_DIR, 'my.cnf');

function dir() {
  const d = config.get().backupDir || path.join(os.homedir(), 'backups');
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}
function stamp() {
  const d = new Date(); const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
// A name that does not exist yet (two backups in the same second would otherwise collide).
async function freshName(prefix, ext) {
  for (;;) {
    const out = path.join(dir(), `${prefix}-${stamp()}.${ext}`);
    if (!fs.existsSync(out)) return out;
    await new Promise((r) => setTimeout(r, 1000));
  }
}
function parse(name) {
  const m = NAME_RE.exec(name);
  return m ? { name, kind: m[1], label: m[2], stamp: m[3] } : null;
}
function fileOf(name) {
  if (!parse(name)) { const e = new Error('Invalid backup name'); e.status = 400; throw e; }
  return path.join(dir(), name);
}

async function list() {
  const names = await fsp.readdir(dir());
  const out = [];
  for (const n of names) {
    const p = parse(n); if (!p) continue;
    const st = await fsp.stat(path.join(dir(), n));
    out.push({ ...p, size: st.size, mtime: st.mtimeMs });
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

// Back up the whole sites root (label "sites") or one sub-folder (label = folder name).
async function backupFiles(sub, log = () => {}, { excludeDeps = true } = {}) {
  const root = fs.realpathSync(config.get().fileRoot);
  let cwd; let target; let label;
  if (sub) {
    const abs = path.resolve(root, sub);
    if (!abs.startsWith(root + path.sep) || !fs.existsSync(abs)) throw new Error('Folder not found in sites root');
    cwd = path.dirname(abs); target = path.basename(abs); label = target.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  } else { cwd = path.dirname(root); target = path.basename(root); label = 'sites'; }
  const out = await freshName(`files-${label}`, 'tar.gz');
  const args = ['-czf', out];
  if (excludeDeps) args.push('--exclude=node_modules', '--exclude=venv', '--exclude=__pycache__');
  args.push('-C', cwd, '--', target);
  log(`$ tar ${args.join(' ')}`);
  const r = await run('tar', args, { timeout: 60 * 60 * 1000 });
  // tar exit 1 = "some files changed while reading": the archive is still usable.
  if (!r.ok && r.code !== 1) { await fsp.rm(out, { force: true }); throw new Error(r.stderr || 'tar failed'); }
  await fsp.chmod(out, 0o600);
  log(`Saved ${path.basename(out)} (${(fs.statSync(out).size / 1048576).toFixed(1)} MB)`);
  return path.basename(out);
}

async function backupDatabase(db, log = () => {}) {
  if (!/^[a-zA-Z0-9_]{1,64}$/.test(db)) throw new Error('Invalid database name');
  const out = await freshName(`db-${db}`, 'sql.gz');
  log(`$ mysqldump ${db} | gzip > ${path.basename(out)}`);
  const child = spawn('mysqldump', [`--defaults-extra-file=${CNF}`, '--single-transaction', '--routines', '--triggers', '--no-tablespaces', '--databases', db]);
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const exited = new Promise((resolve) => child.on('close', resolve));
  const file = fs.createWriteStream(out, { mode: 0o600 });
  await pipeline(child.stdout, zlib.createGzip(), file);
  const code = await exited;
  if (code !== 0) { await fsp.rm(out, { force: true }); throw new Error(err.replace(/^mysqldump: \[Warning\].*\n?/m, '').trim() || 'mysqldump failed'); }
  log(`Saved ${path.basename(out)} (${(fs.statSync(out).size / 1024).toFixed(0)} KB)`);
  return path.basename(out);
}

async function restore(name, log = () => {}) {
  const p = parse(name); const file = fileOf(name);
  if (p.kind === 'files') {
    const listing = await run('tar', ['-tzf', file], { timeout: 600000, maxBuffer: 256 * 1024 * 1024 });
    if (!listing.ok) throw new Error(listing.stderr || 'Cannot read archive');
    const entries = listing.stdout.split('\n').filter(Boolean);
    if (entries.some((e) => e.startsWith('/') || e.split('/').includes('..'))) throw new Error('Archive contains unsafe paths');
    const root = fs.realpathSync(config.get().fileRoot);
    // "sites" archives contain the root folder itself; folder archives contain one sub-folder.
    const dest = p.label === 'sites' ? path.dirname(root) : root;
    const top = entries[0].split('/')[0];
    if (p.label === 'sites' && top !== path.basename(root)) throw new Error(`Archive is for a different sites root ("${top}")`);
    log(`Extracting ${entries.length} entries into ${dest} (existing files are overwritten)`);
    const r = await run('tar', ['-xzf', file, '-C', dest, '--no-same-owner'], { timeout: 60 * 60 * 1000 });
    if (!r.ok) throw new Error(r.stderr || 'tar failed');
  } else {
    log(`Restoring database ${p.label}`);
    const child = spawn('mysql', [`--defaults-extra-file=${CNF}`]);
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    const exited = new Promise((resolve) => child.on('close', resolve));
    // Dump was made with --databases, so it includes CREATE DATABASE / USE.
    await pipeline(fs.createReadStream(file), zlib.createGunzip(), child.stdin);
    if ((await exited) !== 0) throw new Error(err.trim() || 'mysql restore failed');
  }
  log('Restore complete');
}

// Keep the newest `keep` backups for each kind+label.
async function prune(keep, log = () => {}) {
  const groups = {};
  for (const b of await list()) (groups[`${b.kind}-${b.label}`] ||= []).push(b);
  for (const g of Object.values(groups)) {
    for (const b of g.slice(keep)) { await fsp.rm(path.join(dir(), b.name), { force: true }); log(`Pruned old backup ${b.name}`); }
  }
}

// Back up the whole sites folder plus every non-system database.
async function backupAll(log = () => {}) {
  const made = [await backupFiles('', log)];
  const r = await run('mysql', [`--defaults-extra-file=${CNF}`, '--batch', '--skip-column-names', '--connect-timeout=5', '-e', 'SHOW DATABASES']);
  if (r.ok) {
    for (const db of r.stdout.split('\n').filter((d) => d && !['information_schema', 'mysql', 'performance_schema', 'sys'].includes(d))) {
      try { made.push(await backupDatabase(db, log)); } catch (e) { log(`✘ ${db}: ${e.message}`); }
    }
  } else log('MySQL not reachable: databases skipped');
  await prune(Number(config.get().backupKeep) || 7, log);
  return made;
}

module.exports = { dir, list, fileOf, parse, backupFiles, backupDatabase, backupAll, restore, prune };
