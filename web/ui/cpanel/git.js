'use strict';
// Hosting panel Git™ Version Control: create or clone repositories, pull, and deploy with .cpanel.yml.
(function () {
  const { $, esc, html, rpc, icon } = CP;

  CP.views.git = async (root, params) => {
    if (params.create !== undefined) return create(root);
    if (params.manage) return manage(root, params.manage);
    const repos = await rpc('git.list');
    root.append(html(`<div class="row"><p class="lead grow">Host Git repositories in your account. Clone one from another server, or create a new one, then pull and deploy updates.</p>
      <a class="btn primary" href="#/git?create=">${icon('plus')} Create</a></div>`));
    root.append(CP.table({
      search: true,
      columns: [
        { key: 'name', label: 'Repository' },
        { key: 'path', label: 'Repository Path', render: (r) => `<span class="mono">~${esc(r.path)}</span>` },
        { key: 'branch', label: 'Checked-Out Branch', render: (r) => (r.error ? `<span class="badge err" title="${esc(r.error)}">missing</span>` : esc(r.branch || '')) },
        { key: 'cloneUrl', label: 'Clone URL', render: (r) => `<span class="mono small">${esc(r.cloneUrl || '')}</span>` },
        { key: 'a', label: 'Actions', sort: false, render: (r) => CP.actions([
          { label: 'Manage', icon: 'settings', onClick: () => CP.go('git', { manage: r.path }) },
          { label: 'Open Folder', icon: 'folder', onClick: () => CP.go('file_manager', { dir: r.path }) },
          { label: 'Remove', icon: 'trash', cls: 'danger', onClick: async () => {
            const body = html(`<div><p>Stop managing <b>${esc(r.name)}</b> here?</p><label class="check"><input type="checkbox" name="files"> Also delete the folder ~${esc(r.path)} and everything in it</label></div>`);
            const ok = await CP.modal({ title: 'Remove Repository', body, buttons: [{ label: 'Cancel', value: false }, { label: 'Remove', cls: 'danger', action: (b) => rpc('git.remove', { path: r.path, deleteFiles: CP.formData(b).files }) }] });
            if (ok) CP.route();
          } },
        ]) },
      ],
      rows: repos, empty: 'No repositories yet.',
    }));
    return undefined;
  };

  function create(root) {
    const f = html(`<form class="panel"><div class="ph">Create Repository</div><div class="pb">
      <label class="check f"><input type="checkbox" name="clone" checked> Clone a Repository</label>
      <label class="f cl"><span>Clone URL</span><input type="text" name="cloneUrl" class="mono" placeholder="https://github.com/user/project.git" spellcheck="false">
        <span class="f-help">https://, ssh:// or git@host:path. For private repositories over SSH, add this account's public key to the other server.</span></label>
      <label class="f"><span>Repository Path</span><div class="input-group"><span class="addon mono">~</span><input type="text" name="path" class="mono" spellcheck="false"></div>
        <span class="f-help">The folder must not exist yet, or be empty.</span></label>
      <label class="f"><span>Repository Name</span><input type="text" name="name"></label>
      <div class="btn-row"><button class="btn primary">Create</button> <a class="btn" href="#/git">Return to Repositories</a></div></div></form>`);
    const url = $('[name=cloneUrl]', f); const pathI = $('[name=path]', f); const nameI = $('[name=name]', f);
    $('[name=clone]', f).onchange = (e) => $('.cl', f).classList.toggle('hidden', !e.target.checked);
    url.oninput = () => {
      const n = (url.value.split(/[/:]/).pop() || '').replace(/\.git$/, '');
      if (n) { if (!nameI.dataset.touched) nameI.value = n; if (!pathI.dataset.touched) pathI.value = `/repositories/${n}`; }
    };
    nameI.oninput = () => { nameI.dataset.touched = 1; };
    pathI.oninput = () => { pathI.dataset.touched = 1; };
    f.onsubmit = async (e) => {
      e.preventDefault();
      const d = CP.formData(f);
      try {
        await CP.busy($('.btn.primary', f), () => rpc('git.create', { path: `/${d.path.replace(/^\/+/, '')}`, name: d.name || d.path.split('/').pop(), cloneUrl: d.clone && d.cloneUrl.trim() ? d.cloneUrl.trim() : undefined }));
        CP.toast('Repository created'); CP.go('git');
      } catch (er) { CP.showError(f, er); }
    };
    root.append(f);
  }

  async function manage(root, p) {
    const r = (await rpc('git.list')).find((x) => x.path === p);
    if (!r) { root.append(html('<div class="alert err">No such repository.</div>')); return; }
    const info = html(`<div class="panel"><div class="ph">Basic Information</div><div class="pb"><dl class="kv">
      <dt>Repository Name</dt><dd>${esc(r.name)}</dd><dt>Repository Path</dt><dd class="mono">~${esc(r.path)}</dd>
      <dt>Checked-Out Branch</dt><dd>${esc(r.branch || '—')}</dd><dt>Remote URL</dt><dd class="mono">${esc(r.remote || '—')}</dd>
      <dt>HEAD Commit</dt><dd>${r.head ? `<span class="mono">${esc(r.head.sha.slice(0, 10))}</span> ${esc(r.head.subject)}<br><span class="small muted">${esc(r.head.author)} · ${esc(new Date(r.head.time).toLocaleString())}</span>` : '—'}</dd>
      <dt>Working tree</dt><dd>${r.dirty ? '<span class="badge warn">Uncommitted changes</span>' : 'Clean'}</dd></dl></div></div>`);
    const dep = html(`<div class="panel"><div class="ph">Pull or Deploy</div><div class="pb">
      <div class="btn-row"><button class="btn" data-a="pull" ${r.remote ? '' : 'disabled'}>${icon('download')} Update from Remote</button>
      <button class="btn primary" data-a="deploy" ${r.deployable ? '' : 'disabled'}>${icon('publish')} Deploy HEAD Commit</button></div>
      <p class="small muted">${r.deployable ? 'Deploy runs the tasks in the repository\'s .cpanel.yml file, in one shell, stopping at the first failure.' : 'Add a .cpanel.yml file with deployment tasks to the repository to deploy it.'}</p>
      <pre class="log hidden"></pre></div></div>`);
    const log = $('.log', dep);
    for (const b of dep.querySelectorAll('button[data-a]')) {
      b.onclick = async () => {
        try {
          const res = await CP.busy(b, () => rpc(`git.${b.dataset.a}`, { path: p }));
          log.classList.remove('hidden'); log.textContent = res.output || res.log || 'Done.';
          if (res.ok === false) CP.toast('Deployment failed: see the log', 'err'); else CP.toast(b.dataset.a === 'pull' ? 'Updated' : 'Deployed');
        } catch (er) { CP.fail(er); }
      };
    }
    root.append(html('<p><a href="#/git">← Return to Repositories</a></p>'), info, dep);
  }
}());
