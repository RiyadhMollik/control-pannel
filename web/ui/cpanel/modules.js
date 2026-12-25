'use strict';
// Hosting panel: Perl Modules and PHP PEAR Packages.
(function () {
  const { $, esc, html, rpc } = CP;
  const view = (kind, label, example) => async (root) => {
    const d = await rpc('usermodules.list', { kind });
    const use = kind === 'perl' ? `use lib '${d.path}';` : `set_include_path('${d.path}' . PATH_SEPARATOR . get_include_path());`;
    const f = html(`<form class="panel"><div class="ph">Install</div><div class="pb"><label class="f"><span>${label}</span><input type="text" name="name" maxlength="100" placeholder="${example}" spellcheck="false" autocapitalize="none" required></label><div class="btn-row"><button class="btn primary" type="submit">Install</button></div><p class="small muted">Put this at the top of your program: <code>${esc(use)}</code></p></div></form>`);
    CP.submit(f, async (x) => { const { task } = await rpc('usermodules.install', { kind, name: x.name.trim() }); await CP.watchJob(`Install ${x.name}`, () => rpc('software.task', { task })); CP.route(); });
    const p = html('<div class="panel"><div class="ph">Installed</div></div>');
    p.append(CP.table({ rows: d.rows, search: true, empty: 'Nothing is installed yet.', columns: [{ key: 'name', label: 'Name', cls: 'mono' }, { key: 'version', label: 'Version' }, { key: 'x', label: '', sort: false, cls: 'actions', render: (r) => CP.actions([{ label: 'Remove', cls: 'danger', onClick: (e) => CP.act(e.currentTarget, () => rpc('usermodules.remove', { kind, name: r.name }), 'Removed') }]) }] })); root.append(f, p);
  };
  CP.views.perl_modules = view('perl', 'Module name', 'Text::CSV'); CP.views.pear_packages = view('pear', 'Package name', 'Mail_Mime');
}());
