'use strict';
// Module installers of the hosting panel: Perl modules (CPAN) into ~/perl5 and PEAR packages into ~/pear. Building one
// runs its author's code, so it always runs as the account, confined like the npm and pip installs.
const fs = require('fs');
const v = require('../../shared/validate');
const bgtask = require('../lib/bgtask');
const linux = require('../lib/linux');
const { logConfined, runConfined } = require('../lib/confined');

const CPANM = '/usr/bin/cpanm'; const PEAR = '/usr/bin/pear';
const NAME = { perl: /^[A-Za-z_]\w*(::\w+)*$/, pear: /^[A-Za-z][A-Za-z0-9_]{0,60}(-\d+(\.\d+){0,3}[a-z0-9]*)?$/ }; const kindS = v.oneOf(['perl', 'pear']);
const FEATURE = { perl: 'perl_modules', pear: 'pear_packages' };
function need(ctx, kind, name) {
  const { disabledFeatures } = require('./packages'); const a = ctx.store.get('SELECT package FROM accounts WHERE username = ?', ctx.actor.name);
  if (!a || disabledFeatures(ctx.store, a.package, ctx.actor.name).has(FEATURE[kind])) throw ctx.httpError(403, 'This feature is not enabled for your account');
  if (!fs.existsSync(kind === 'perl' ? CPANM : PEAR)) throw ctx.httpError(503, `${kind === 'perl' ? 'cpanminus' : 'PEAR'} is not installed on this server`);
  if (name !== undefined && !NAME[kind].test(name)) throw Object.assign(ctx.httpError(400, kind === 'perl' ? 'Enter a module name such as Text::CSV' : 'Enter a package name such as Mail_Mime'), { field: 'name' });
}
const env = (home) => ({ PERL5LIB: `${home}/perl5/lib/perl5`, PERL_CPANM_HOME: `${home}/.cpanm`, PERL_MM_USE_DEFAULT: '1', NONINTERACTIVE_TESTING: '1' });
// The account's own PEAR settings: every folder is inside its home.
function pearSetup(home) { return `set -e; mkdir -p "$HOME/pear"; [ -s "$HOME/.pearrc" ] || ${PEAR} config-create "$HOME" "$HOME/.pearrc" >/dev/null; `.replace(/\$HOME/g, home); }
const LIST = 'use ExtUtils::Installed; my $i = ExtUtils::Installed->new(inc_override => ["$ENV{HOME}/perl5/lib/perl5"]); for my $m (sort $i->modules) { next if $m eq "Perl"; print "$m\t", ($i->version($m) || ""), "\n" }';

const ops = {
  'usermodules.list': {
    role: 'account', read: true, schema: v.obj({ kind: kindS }),
    async handler({ kind }, ctx) {
      need(ctx, kind); const user = ctx.actor.name; const home = linux.homeOf(user);
      const r = kind === 'perl' ? await runConfined(user, 'modules', ['/usr/bin/perl', '-e', LIST], { env: env(home) }) : await runConfined(user, 'modules', ['/bin/sh', '-c', `[ -s "$HOME/.pearrc" ] && exec ${PEAR} -c "$HOME/.pearrc" list || true`]);
      const rows = r.stdout.split('\n').slice(0, 2000).map((l) => (kind === 'perl' ? l.split('\t') : (l.match(/^(\w+)\s+(\d[\w.]*)\s+\w+\s*$/) || []).slice(1))).filter((x) => x[0]).map(([name, version]) => ({ name, version: version || '' }));
      return { rows, path: kind === 'perl' ? `${home}/perl5/lib/perl5` : `${home}/pear/php` };
    },
  },
  'usermodules.install': {
    role: 'account', target: (a) => `${a.kind} ${a.name}`, schema: v.obj({ kind: kindS, name: v.str({ min: 1, max: 100 }) }),
    handler({ kind, name }, ctx) {
      need(ctx, kind, name); require('./files').assertQuota(ctx); const user = ctx.actor.name; const home = linux.homeOf(user);
      const argv = kind === 'perl' ? [CPANM, '--notest', '--no-man-pages', '--no-interactive', '-L', `${home}/perl5`, '--from', 'https://www.cpan.org', name] : ['/bin/sh', '-c', `${pearSetup(home)}for i in 1 2 3 4 5; do ${PEAR} -c "$HOME/.pearrc" install --onlyreqdeps "$1" && exit 0; echo "Trying again..."; ${PEAR} -c "$HOME/.pearrc" clear-cache >/dev/null; sleep 2; done; exit 1` /* its service often sends unusable answers */, 'pear', name];
      return bgtask.start(`account:${user}`, `Install ${name}`, async (log) => { const ok = await logConfined(user, 'install', argv, { env: env(home), memoryMb: 1024 }, log); log(ok ? 'Finished.' : 'Failed.'); return ok; });
    },
  },
  'usermodules.remove': {
    role: 'account', target: (a) => `${a.kind} ${a.name}`, schema: v.obj({ kind: kindS, name: v.str({ min: 1, max: 100 }) }),
    async handler({ kind, name }, ctx) {
      need(ctx, kind, name); const user = ctx.actor.name; const home = linux.homeOf(user);
      const r = await runConfined(user, 'modules', kind === 'perl' ? [CPANM, '--uninstall', '--force', '-L', `${home}/perl5`, name] : [PEAR, '-c', `${home}/.pearrc`, 'uninstall', name], { env: env(home) });
      if (!r.ok) throw ctx.httpError(400, (r.stderr || r.stdout).trim().split('\n').filter(Boolean).pop() || 'It could not be removed');
    },
  },
};
module.exports = { ops };
