'use strict';
const path = require('path');
const fs = require('fs');

// Resolve a user-supplied relative path inside root. Throws if it escapes,
// including through symlinks that point outside the root.
function safePath(root, rel = '') {
  const realRoot = fs.realpathSync(root);
  const target = path.resolve(realRoot, '.' + path.sep + String(rel).replace(/\0/g, ''));
  if (target !== realRoot && !target.startsWith(realRoot + path.sep)) throw httpError(403, 'Path outside root');
  // Check the deepest existing ancestor through realpath (symlink escape).
  let probe = target;
  while (!fs.existsSync(probe)) probe = path.dirname(probe);
  const realProbe = fs.realpathSync(probe);
  if (realProbe !== realRoot && !realProbe.startsWith(realRoot + path.sep)) throw httpError(403, 'Path outside root');
  return target;
}

function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

module.exports = { safePath, httpError };
