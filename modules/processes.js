'use strict';
const os = require('os');
const { run } = require('../lib/exec');
const { httpError } = require('../lib/safePath');

async function list() {
  const r = await run('ps', ['-eo', 'pid=,ppid=,user:32=,pcpu=,pmem=,rss=,etimes=,stat=,args=', '--sort=-pcpu']);
  if (!r.ok) throw httpError(500, r.stderr);
  const me = os.userInfo().username;
  const procs = r.stdout.split('\n').filter(Boolean).map((l) => {
    const m = l.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) return null;
    return { pid: +m[1], ppid: +m[2], user: m[3], cpu: +m[4], mem: +m[5], rss: +m[6] * 1024, elapsed: +m[7], stat: m[8], cmd: m[9], mine: m[3] === me };
  }).filter((p) => p && p.ppid !== process.pid); // hide the ps call itself
  return { user: me, panelPid: process.pid, processes: procs };
}

async function kill({ body }) {
  const pid = Number(body.pid);
  if (!Number.isInteger(pid) || pid <= 1) throw httpError(400, 'Invalid PID');
  if (pid === process.pid) throw httpError(400, 'That is the control panel itself');
  const signal = body.signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM';
  try { process.kill(pid, signal); } catch (e) {
    if (e.code === 'EPERM') throw httpError(403, 'Permission denied: that process belongs to another user');
    if (e.code === 'ESRCH') throw httpError(404, 'Process no longer exists');
    throw e;
  }
  return { ok: true };
}

module.exports = {
  routes: [
    ['GET', '/api/processes/list', list],
    ['POST', '/api/processes/kill', kill],
  ],
};
