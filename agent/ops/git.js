'use strict';
// Git™ Version Control: create (init or clone) repositories in the account's home, pull, and deploy
// with .cpanel.yml tasks. Everything runs as the account.
const v = require('../../shared/validate');
const { runAs } = require('../lib/runas');

const repoPath = v.str({ min: 2, max: 1024, re: /^\/[^\0\n]+$/ });
// Remote URLs: https, http, ssh or scp-style; never local paths or helper transports.
const cloneUrl = v.str({ max: 2048, re: /^(https?:\/\/[^\s]+|ssh:\/\/[^\s]+|git:\/\/[^\s]+|[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s]+)$/ });

function norm(p) { return (`/${p}`).replace(/\/+/g, '/').replace(/\/$/, ''); }
function mine(ctx, p) {
  const r = ctx.store.get('SELECT * FROM git_repos WHERE account = ? AND path = ?', ctx.actor.name, norm(p));
  if (!r) throw ctx.httpError(404, 'No such repository');
  return r;
}

const ops = {
  'git.list': {
    role: 'account', feature: 'git', read: true,
    schema: v.obj({}),
    async handler(_, ctx) {
      const repos = ctx.store.all('SELECT * FROM git_repos WHERE account = ? ORDER BY name', ctx.actor.name);
      const out = [];
      for (const r of repos) {
        let info = null; let error = null;
        try { info = await runAs(ctx.actor.name, 'gitInfo', { path: r.path }); } catch (e) { error = e.message; }
        out.push({ path: r.path, name: r.name, cloneUrl: r.clone_url, created: r.created, ...info, error });
      }
      return out;
    },
  },
  'git.create': {
    role: 'account', feature: 'git',
    schema: v.obj({ path: repoPath, name: v.str({ min: 1, max: 100 }), cloneUrl: v.optional(cloneUrl) }),
    target: (a) => a.path,
    async handler({ path: p, name, cloneUrl: url }, ctx) {
      require('./files').assertQuota(ctx);
      const pth = norm(p);
      if (ctx.store.get('SELECT 1 FROM git_repos WHERE account = ? AND path = ?', ctx.actor.name, pth)) throw ctx.httpError(409, 'A repository already exists at that path');
      const info = await runAs(ctx.actor.name, 'gitCreate', { path: pth, cloneUrl: url || null });
      ctx.store.run('INSERT INTO git_repos (account, path, name, clone_url, created) VALUES (?,?,?,?,?)', ctx.actor.name, pth, name, url || null, Date.now());
      return { path: pth, ...info };
    },
  },
  'git.pull': {
    role: 'account', feature: 'git',
    schema: v.obj({ path: repoPath }),
    target: (a) => a.path,
    async handler({ path: p }, ctx) { const r = mine(ctx, p); return runAs(ctx.actor.name, 'gitPull', { path: r.path }); },
  },
  'git.deploy': {
    role: 'account', feature: 'git',
    schema: v.obj({ path: repoPath }),
    target: (a) => a.path,
    async handler({ path: p }, ctx) { const r = mine(ctx, p); return runAs(ctx.actor.name, 'gitDeploy', { path: r.path }); },
  },
  'git.remove': {
    role: 'account', feature: 'git',
    schema: v.obj({ path: repoPath, deleteFiles: v.optional(v.bool(), false) }),
    target: (a) => a.path,
    async handler({ path: p, deleteFiles }, ctx) {
      const r = mine(ctx, p);
      if (deleteFiles) await runAs(ctx.actor.name, 'trash', { paths: [r.path], permanent: true });
      ctx.store.run('DELETE FROM git_repos WHERE account = ? AND path = ?', ctx.actor.name, r.path);
    },
  },
};

module.exports = { ops };
