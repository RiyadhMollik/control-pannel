'use strict';
// Starts a hosting account's Node.js application (as the account). The panel's systemd socket unit already
// owns the listening socket and passes it as file descriptor 3, so whatever port the application asks for,
// its first server listens there. No other account can take that address over.
const net = require('net');
const path = require('path');
const Module = require('module');

const listen = net.Server.prototype.listen;
let taken = false;
net.Server.prototype.listen = function patched(...args) {
  if (taken) return listen.apply(this, args);
  taken = true;
  const cb = args.reverse().find((a) => typeof a === 'function');
  return cb ? listen.call(this, { fd: 3 }, cb) : listen.call(this, { fd: 3 });
};
for (const k of ['LISTEN_FDS', 'LISTEN_PID', 'LISTEN_FDNAMES']) delete process.env[k];
process.argv.splice(1, 1);
process.argv[1] = path.resolve(process.argv[1]);
Module.runMain();
