'use strict';
// Rewrites the web config of several accounts as one batch (one test, one reload).
const webconf = require('./webconf');

async function syncAccounts(store, usernames, { nginxOnly = false } = {}) {
  const files = new Map(); const reload = new Set();
  for (const u of new Set(usernames)) {
    const a = store.get('SELECT username, suspended, php_version FROM accounts WHERE username = ?', u);
    if (!a) continue;
    const r = webconf.accountChanges({ username: a.username, suspended: !!a.suspended }, store.all('SELECT * FROM domains WHERE account = ? ORDER BY type, domain', u), a.php_version);
    for (const c of r.changes) if (!nginxOnly || c.file.startsWith('/etc/nginx/')) files.set(c.file, c);
    for (const x of r.reload) if (!nginxOnly || x === 'nginx') reload.add(x);
  }
  if (files.size) await webconf.apply([...files.values()], reload);
}
module.exports = { syncAccounts };
