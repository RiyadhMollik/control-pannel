'use strict';
// Applies a set of config files as one unit: write, test, activate, verify. If any step fails the
// previous files come back (and are activated again), so a bad value can never leave a service down.
const fs = require('fs');
const path = require('path');
const { run } = require('../../shared/exec');

let chain = Promise.resolve();
// One change at a time: two half-applied changes could otherwise restore each other's files.
function serialize(fn) { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; }

function lastLines(r, n = 3) { return (r.stderr || r.stdout || '').trim().split('\n').slice(-n).join(' ').slice(0, 600); }

function writeFile(file, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let st = null; try { st = fs.statSync(file); } catch { /* new */ }
  const tmp = `${file}.cp-new`;
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(tmp, content, { mode: st ? st.mode & 0o777 : mode, flag: 'wx' });
  fs.chmodSync(tmp, st ? st.mode & 0o777 : mode);
  if (st) fs.chownSync(tmp, st.uid, st.gid);
  try { fs.renameSync(tmp, file); } catch (e) {
    fs.rmSync(tmp, { force: true });
    if (e.code !== 'EBUSY') throw e;
    fs.writeFileSync(file, content); // a bind-mounted file (containers) can only be rewritten in place
  }
}

// changes: [{ file, content (null = delete), mode? }]
// test / activate / verify: async () => void, throwing (or returning { ok:false }) on failure.
function applyFiles(changes, { test, activate, verify } = {}) {
  return serialize(async () => {
    const old = changes.map((c) => ({ file: c.file, mode: c.mode, content: fs.existsSync(c.file) ? fs.readFileSync(c.file) : null }));
    const put = (list) => { for (const c of list) { if (c.content === null) fs.rmSync(c.file, { force: true }); else writeFile(c.file, c.content, c.mode); } };
    const step = async (fn) => { if (!fn) return; const r = await fn(); if (r && r.ok === false) throw new Error(lastLines(r)); };
    let live = false;
    try {
      put(changes);
      await step(test);
      live = true;
      await step(activate);
      await step(verify);
    } catch (e) {
      put(old);
      if (live && activate) await Promise.resolve(activate()).catch(() => {});
      const err = new Error(`Nothing was changed. ${live ? 'The service did not accept the new settings' : 'The configuration test failed'}: ${e.message}`);
      err.status = 400; throw err;
    }
  });
}

// systemd reports "active" as soon as a daemon forks; give it a moment and look again.
async function waitActive(unit, ms = 1500) {
  await new Promise((r) => setTimeout(r, ms));
  const r = await run('systemctl', ['is-active', unit]);
  if (r.stdout.trim() !== 'active') throw new Error(`${unit} is not running`);
}

module.exports = { applyFiles, writeFile, waitActive, lastLines, serialize };
