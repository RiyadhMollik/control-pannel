'use strict';
// Networking Setup: Change Hostname and Resolver Configuration.
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const v = require('../../shared/validate');
const { run, must } = require('../../shared/exec');
const { writeFile, applyFiles, waitActive, serialize } = require('../lib/safeconf');
const { notify } = require('../lib/notify');

const bad = (msg, field) => Object.assign(new Error(msg), { status: 400, field });

// ---------------------------------------------------------------- hostname
// Replaces the old name in /etc/hosts and makes sure the new one resolves locally.
function hostsWith(text, oldName, newName) {
  const short = newName.split('.')[0]; const drop = new Set([oldName, oldName.split('.')[0], newName, short]);
  let done = false;
  const out = text.split('\n').map((l) => {
    const m = l.match(/^\s*([0-9a-fA-F.:]+)\s+([^#]*)(#.*)?$/);
    if (!m) return l;
    const names = m[2].trim().split(/\s+/);
    if (names.includes('localhost')) return l;
    const rest = names.filter((n) => !drop.has(n));
    if (rest.length === names.length) return l;
    done = true;
    return `${m[1]}\t${[newName, short, ...rest].join(' ')}${m[3] ? ` ${m[3]}` : ''}`;
  });
  if (!done) { while (out.length && !out[out.length - 1].trim()) out.pop(); out.push(`127.0.1.1\t${newName} ${short}`, ''); }
  return out.join('\n');
}
async function setSystemHostname(name) {
  const r = await run('hostnamectl', ['set-hostname', name]);
  if (!r.ok || os.hostname() !== name) { await must('hostname', [name]); writeFile('/etc/hostname', `${name}\n`); }
}

// ---------------------------------------------------------------- resolvers
const RESOLV = '/etc/resolv.conf';
const DROPIN = '/etc/systemd/resolved.conf.d/cp.conf';
// systemd-resolved owns /etc/resolv.conf when it is a link into its run directory.
function usesResolved() { try { return fs.lstatSync(RESOLV).isSymbolicLink() && fs.realpathSync(RESOLV).startsWith('/run/systemd/resolve/'); } catch { return false; } }
function parseResolv(text) {
  const list = (k) => text.split('\n').map((l) => l.trim().split(/\s+/)).filter((p) => p[0] === k).flatMap((p) => p.slice(1));
  return { servers: list('nameserver'), search: list('search') };
}
function current() {
  if (usesResolved()) {
    try {
      const t = fs.readFileSync(DROPIN, 'utf8'); const get = (k) => ((t.match(new RegExp(`^${k}=(.*)$`, 'm')) || [])[1] || '').split(/\s+/).filter((x) => x && x !== '~.');
      return { servers: get('DNS'), search: get('Domains') };
    } catch { try { return parseResolv(fs.readFileSync('/run/systemd/resolve/resolv.conf', 'utf8')); } catch { return { servers: [], search: [] }; } }
  }
  try { return parseResolv(fs.readFileSync(RESOLV, 'utf8')); } catch { return { servers: [], search: [] }; }
}
// A usable resolver answers for names of others: ask for the root's nameservers and check the answer.
async function probe(ip) {
  const t = Date.now();
  const r = await run('dig', [`@${ip}`, '+time=3', '+tries=2', '.', 'NS']);
  const ok = r.ok && /status: NOERROR/.test(r.stdout) && /ANSWER: [1-9]/.test(r.stdout);
  const why = ok ? '' : /REFUSED/.test(r.stdout) ? 'it refuses to look up names for this server' : /status: (\w+)/.test(r.stdout) ? `it answered ${r.stdout.match(/status: (\w+)/)[1]}` : 'no answer';
  return { server: ip, ok, ms: Date.now() - t, why };
}
const ipS = (x, p) => { const s = v.str({ max: 45 })(x, p); if (!net.isIP(s) || s === '0.0.0.0' || s === '::') throw new v.ValidationError(p, 'must be an IP address'); return s; };

const ops = {
  'network.hostname': {
    role: 'root', read: true, schema: v.obj({}),
    async handler(_, { store }) {
      const name = os.hostname();
      const a = await run('dig', ['+short', '+time=2', '+tries=1', name, 'A']);
      return { hostname: name, resolvesTo: a.stdout.trim().split('\n').filter((x) => net.isIPv4(x)), sharedIp: store.setting('shared_ip', require('./system').primaryIp()) };
    },
  },
  'network.setHostname': {
    role: 'root', schema: v.obj({ hostname: v.str({ re: v.RE.hostname, lower: true, max: 64 }) }), target: (a) => a.hostname,
    async handler({ hostname }, { store }) {
      const old = os.hostname();
      if (hostname === old) throw bad('That is already the hostname', 'hostname');
      if (hostname.split('.').length < 3) throw bad('Use a full name with at least three parts, such as server1.example.com', 'hostname');
      if (store.get('SELECT 1 FROM domains WHERE domain = ?', hostname)) throw bad('A hosting account uses that domain for its website', 'hostname');
      const log = [];
      await serialize(async () => {
        const hosts = fs.readFileSync('/etc/hosts', 'utf8');
        const mail = fs.existsSync('/usr/sbin/postfix');
        const oldMail = mail ? (await must('postconf', ['-h', 'myhostname'])).stdout.trim() : null;
        const apply = async (name, hostsText, myhostname) => {
          await setSystemHostname(name);
          writeFile('/etc/hosts', hostsText);
          if (mail) {
            writeFile('/etc/mailname', `${name}\n`);
            await must('postconf', ['-e', `myhostname=${myhostname}`]);
            await must('postfix', ['check']);
            await must('systemctl', ['restart', 'postfix'], { timeout: 60000 }); // myhostname is only read at start
          }
        };
        try { await apply(hostname, hostsWith(hosts, old, hostname), hostname); } catch (e) {
          await apply(old, hosts, oldMail).catch(() => {});
          throw bad(`The hostname was not changed: ${e.message}`);
        }
        log.push(`The hostname is now ${hostname}`, 'Updated /etc/hosts'); if (mail) log.push('The mail server introduces itself with the new name');
      });
      // Everything below can be repeated from its own tool, so a problem is reported but not fatal.
      try { log.push((await require('./dnsadmin').addHostnameRecord(store)).message); } catch (e) { log.push(`DNS was not updated: ${e.message}`); }
      if (store.setting('system_mail', null)) await require('./server_contacts').applySystemMail(store).catch((e) => log.push(`System mail: ${e.message}`));
      await notify(store, 'config_changed', { subject: `The hostname changed from ${old} to ${hostname}` });
      // Last, because the panel restarts itself with the new certificate.
      try { log.push(...(await require('./service_ssl').renameSelfSigned(store))); } catch (e) { log.push(`Certificates were not updated: ${e.message}`); }
      return { hostname, log };
    },
  },
  'network.resolvers': {
    role: 'root', read: true, schema: v.obj({}),
    async handler() { const c = current(); return { ...c, managedBy: usesResolved() ? 'systemd-resolved' : 'resolv.conf', status: await Promise.all(c.servers.map(probe)) }; },
  },
  'network.setResolvers': {
    role: 'root',
    schema: v.obj({ servers: v.arr(ipS, { min: 1, max: 3 }), search: v.optional(v.arr(v.str({ re: v.RE.domain, lower: true }), { max: 6 }), []) }),
    target: (a) => a.servers.join(' '),
    async handler({ servers, search }) {
      if (new Set(servers).size !== servers.length) throw bad('Each resolver can only be listed once', 'servers');
      const status = await Promise.all(servers.map(probe));
      const dead = status.filter((s) => !s.ok);
      if (dead.length) throw bad(`Nothing was changed. ${dead.map((s) => `${s.server}: ${s.why}`).join('; ')}`, 'servers');
      const verify = async () => {
        const r = await run('getent', ['ahosts', 'example.com'], { timeout: 20000 });
        if (!r.ok) throw new Error('names no longer resolve with these servers');
      };
      if (usesResolved()) {
        const text = `# Managed by the control panel.\n[Resolve]\nDNS=${servers.join(' ')}\nDomains=${[...search, '~.'].join(' ')}\n`;
        await applyFiles([{ file: DROPIN, content: text }], { activate: async () => { await must('systemctl', ['restart', 'systemd-resolved']); await waitActive('systemd-resolved', 300); }, verify });
      } else {
        const keep = fs.existsSync(RESOLV) ? fs.readFileSync(RESOLV, 'utf8').split('\n').filter((l) => /^\s*options\s/.test(l)) : [];
        const text = ['# Managed by the control panel.', ...servers.map((s) => `nameserver ${s}`), ...(search.length ? [`search ${search.join(' ')}`] : []), ...keep, ''].join('\n');
        await applyFiles([{ file: fs.existsSync(RESOLV) ? fs.realpathSync(RESOLV) : path.normalize(RESOLV), content: text }], { activate: async () => {}, verify });
      }
      return { status };
    },
  },
};

module.exports = { ops, hostsWith, parseResolv };
