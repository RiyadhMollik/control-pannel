'use strict';
// Runs as cp-calendar (never as root) and works on the calendar files: {op, ...} as JSON on stdin, JSON on stdout.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BASE = process.env.CP_CALENDAR_DIR || '/var/lib/cp-calendar'; const ROOT = path.join(BASE, 'data', 'collection-root'); const OLD = path.join(BASE, 'removed');
const ADDRESS = /^[a-z0-9][a-z0-9._+-]{0,63}@[a-z0-9.-]{3,253}$/; const FOLDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/; const ITEM = /^(?!\.)[^/\0-\x1f]{1,240}\.(ics|vcf)$/;
const ls = (d) => { try { return fs.readdirSync(d); } catch { return []; } };
const isDir = (p) => { try { return fs.lstatSync(p).isDirectory(); } catch { return false; } };
const home = (a) => { if (!ADDRESS.test(a)) throw new Error('Invalid address'); return path.join(ROOT, a); };
const PROPS = ['tag', 'D:displayname', 'C:calendar-description', 'C:supported-calendar-component-set', 'C:calendar-timezone', 'CR:addressbook-description', 'ICAL:calendar-color', 'ICAL:calendar-order', '{http://inf-it.com/ns/ab/}addressbook-color'];
function size(d) { let n = 0; for (const f of ls(d)) { const p = path.join(d, f); const s = fs.lstatSync(p); if (f !== '.Radicale.cache') n += s.isDirectory() ? size(p) : s.size; } return n; }
const make = (a, folder, props) => { const d = path.join(home(a), folder); fs.mkdirSync(d, { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(d, '.Radicale.props'), JSON.stringify(props), { mode: 0o600 }); return d; };

const OPS = {
  // Ready for a first login: phones only show calendars that exist.
  open({ address }) {
    const h = home(address);
    if (!isDir(h)) { make(address, 'calendar', { tag: 'VCALENDAR', 'D:displayname': 'Calendar', 'C:supported-calendar-component-set': 'VEVENT,VTODO,VJOURNAL', 'ICAL:calendar-color': '#1a73e8ff' }); make(address, 'contacts', { tag: 'VADDRESSBOOK', 'D:displayname': 'Contacts' }); }
    return { bytes: size(h) };
  },
  list({ addresses }) { return Object.fromEntries(addresses.map((a) => { const h = home(a); const count = (ext) => ls(h).reduce((n, c) => n + ls(path.join(h, c)).filter((f) => f.endsWith(ext)).length, 0); return [a, isDir(h) ? { events: count('.ics'), contacts: count('.vcf'), bytes: size(h) } : null]; })); },
  // Data of a mailbox that no longer exists must not appear for somebody who gets the same address later.
  retire({ keep }) {
    const known = new Set(keep); let n = 0;
    for (const a of ls(ROOT)) if (!known.has(a)) { fs.mkdirSync(OLD, { recursive: true, mode: 0o700 }); fs.renameSync(path.join(ROOT, a), path.join(OLD, `${Date.now()}-${a}`)); n++; }
    return n;
  },
  purge({ days }) { let n = 0; for (const f of ls(OLD)) if (Number(f.split('-')[0]) < Date.now() - days * 86400000) { fs.rmSync(path.join(OLD, f), { recursive: true, force: true }); n++; } return n; },
  export({ addresses }) {
    const out = [];
    for (const a of addresses) for (const folder of ls(home(a))) {
      const d = path.join(home(a), folder); if (!isDir(d) || !FOLDER.test(folder)) continue;
      let props = {}; try { props = JSON.parse(fs.readFileSync(path.join(d, '.Radicale.props'), 'utf8')); } catch { /* none */ }
      out.push({ address: a, folder, props, items: ls(d).filter((f) => ITEM.test(f)).map((name) => ({ name, text: fs.readFileSync(path.join(d, name), 'utf8') })) });
    }
    return out;
  },
  import({ collections }) {
    let n = 0;
    for (const c of collections) {
      if (!FOLDER.test(c.folder) || !c.props || !['VCALENDAR', 'VADDRESSBOOK'].includes(c.props.tag)) continue;
      const d = make(c.address, c.folder, Object.fromEntries(PROPS.filter((k) => typeof c.props[k] === 'string' && c.props[k].length < 5000).map((k) => [k, c.props[k]])));
      for (const i of c.items) {
        if (!ITEM.test(i.name) || typeof i.text !== 'string' || !/^BEGIN:(VCALENDAR|VCARD)\r?\n/.test(i.text)) continue;
        const tmp = path.join(d, `.new-${crypto.randomUUID()}`); fs.writeFileSync(tmp, i.text, { mode: 0o600, flag: 'wx' }); fs.renameSync(tmp, path.join(d, i.name)); n++;
      }
    }
    return n;
  },
};
let text = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (c) => { text += c; });
process.stdin.on('end', () => {
  try { if (process.getuid() === 0) throw new Error('must not run as root'); const r = JSON.parse(text); process.umask(0o077); process.stdout.write(JSON.stringify({ result: OPS[r.op](r) })); } catch (e) { process.stderr.write(e.message); process.exitCode = 1; }
});
