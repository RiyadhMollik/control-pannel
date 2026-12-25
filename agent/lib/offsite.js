'use strict';
// Copies server backups to another place with rclone: S3-compatible storage, SFTP or FTP over TLS.
// Settings and secrets reach rclone through its environment (never its arguments), and only folders
// named like a backup date are ever listed or deleted.
const fs = require('fs');
const path = require('path');
const { run } = require('../../shared/exec');
const { tmpDir } = require('./acctbackup');
const { hostKeys } = require('./remote');

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const FILE = /^(\d{4}-\d{2}-\d{2})\/accounts\/([a-z][a-z0-9]{0,15})\.tar\.gz$/;
const HOURS = 3600 * 1000;
const fail = (msg, status = 502) => Object.assign(new Error(msg), { status });
const installed = () => fs.existsSync('/usr/bin/rclone');

async function obscure(text) {
  const r = await run('rclone', ['obscure', '-'], { input: text });
  if (!r.ok) throw fail('rclone could not prepare the password', 500);
  return r.stdout.trim();
}

async function open(d) {
  if (!installed()) throw fail('The package rclone is not installed. Run the installer again.', 409);
  const dir = tmpDir('offsite'); const env = { HOME: dir }; const set = (r, k, v) => { env[`RCLONE_CONFIG_${r}_${k}`] = String(v); };
  try {
    const folder = d.path.replace(/^\/+|\/+$/g, ''); let base;
    if (d.type === 's3') {
      set('DEST', 'TYPE', 's3'); set('DEST', 'PROVIDER', d.endpoint ? 'Other' : 'AWS'); set('DEST', 'ACCESS_KEY_ID', d.user); set('DEST', 'SECRET_ACCESS_KEY', d.password);
      if (d.endpoint) set('DEST', 'ENDPOINT', d.endpoint);
      if (d.region) set('DEST', 'REGION', d.region);
      set('DEST', 'ACL', 'private'); set('DEST', 'NO_CHECK_BUCKET', 'true');
      base = `${d.bucket}/${folder}`;
    } else {
      set('DEST', 'TYPE', d.type); set('DEST', 'HOST', d.host); set('DEST', 'PORT', d.port); set('DEST', 'USER', d.user);
      if (d.password) set('DEST', 'PASS', await obscure(d.password));
      if (d.type === 'ftp') set('DEST', 'EXPLICIT_TLS', 'true');
      else {
        const keys = (await hostKeys(d.host, d.port)).filter((k) => d.fingerprints.includes(k.fingerprint));
        if (!keys.length) throw fail('The server\'s host key is not the one you confirmed. Check it and save the destination again.', 409);
        fs.writeFileSync(path.join(dir, 'known_hosts'), `${keys.map((k) => k.line).join('\n')}\n`, { mode: 0o600 });
        set('DEST', 'KNOWN_HOSTS_FILE', path.join(dir, 'known_hosts')); set('DEST', 'SHELL_TYPE', 'none'); set('DEST', 'DISABLE_HASHCHECK', 'true');
        if (d.privatekey) { fs.writeFileSync(path.join(dir, 'id'), `${d.privatekey.replace(/\r/g, '').trim()}\n`, { mode: 0o600 }); set('DEST', 'KEY_FILE', path.join(dir, 'id')); }
      }
      base = d.path.startsWith('/') ? `/${folder}` : folder;
    }
    let root = `DEST:${base}`;
    if (d.encryptSecret) {
      set('ENC', 'TYPE', 'crypt'); set('ENC', 'REMOTE', root); set('ENC', 'PASSWORD', await obscure(d.encryptSecret));
      set('ENC', 'FILENAME_ENCRYPTION', 'off'); set('ENC', 'DIRECTORY_NAME_ENCRYPTION', 'false');
      root = 'ENC:';
    }
    const at = (p) => (root.endsWith(':') ? `${root}${p}` : `${root}/${p}`);
    const rc = async (args, timeout = 120000) => {
      const r = await run('rclone', ['--config', '', '--contimeout', '20s', '--timeout', '5m', '--retries', '2', '--low-level-retries', '4', '--log-level', 'ERROR', ...args], { env, timeout });
      if (!r.ok) {
        const line = r.stderr.trim().split('\n').filter(Boolean).pop() || 'no answer';
        if (/unable to authenticate|530 |InvalidAccessKeyId|SignatureDoesNotMatch|AccessDenied/i.test(line)) throw fail('The backup destination refused this login');
        throw fail(`The backup destination: ${line.replace(/^\d{4}\/\d\d\/\d\d [\d:]+ (ERROR|CRITICAL|NOTICE)?\s*:?\s*/i, '').replace(/^.*(NewFs|to wrap): /, '').slice(0, 300)}`);
      }
      return r.stdout;
    };
    const list = async () => {
      let out; try { out = await rc(['lsjson', '-R', '--files-only', '--max-depth', '3', '--include', '/*/accounts/*.tar.gz', at('')]); } catch (e) { if (/directory not found/i.test(e.message)) return []; throw e; }
      return JSON.parse(out || '[]').map((f) => ({ m: FILE.exec(f.Path), size: f.Size })).filter((f) => f.m).map((f) => ({ date: f.m[1], account: f.m[2], size: f.size }));
    };
    return {
      list,
      async upload(folderPath, day) {
        await rc(['copy', '--transfers', '2', '--include', '/accounts/*.tar.gz', folderPath, at(day)], 12 * HOURS);
        const there = new Map((await list()).filter((f) => f.date === day).map((f) => [f.account, f.size])); let n = 0; let bytes = 0;
        for (const f of fs.readdirSync(path.join(folderPath, 'accounts')).filter((x) => x.endsWith('.tar.gz'))) {
          const size = fs.statSync(path.join(folderPath, 'accounts', f)).size;
          if (there.get(f.slice(0, -7)) !== size) throw fail(`${f} did not arrive complete`);
          n++; bytes += size;
        }
        return { n, bytes };
      },
      async prune(keep) {
        const days = [...new Set((await list()).map((f) => f.date))].sort().reverse().slice(keep);
        for (const day of days) if (DAY.test(day)) await rc(['purge', at(day)], HOURS);
        return days;
      },
      async download(day, account, file) { await rc(['copyto', at(`${day}/accounts/${account}.tar.gz`), file], 12 * HOURS); fs.chmodSync(file, 0o600); },
      async test() {
        const name = `.dpanel-test-${process.pid}-${Date.now()}`; const f = path.join(dir, 'probe'); const back = path.join(dir, 'back');
        fs.writeFileSync(f, name);
        await rc(['copyto', f, at(name)]);
        try { await rc(['copyto', at(name), back]); if (fs.readFileSync(back, 'utf8') !== name) throw fail('The test file came back changed'); } finally { await rc(['deletefile', at(name)]); }
      },
      close() { fs.rmSync(dir, { recursive: true, force: true }); },
    };
  } catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
}
async function using(d, fn) { const c = await open(d); try { return await fn(c); } finally { c.close(); } }

module.exports = { installed, using, DAY };
