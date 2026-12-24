'use strict';
// Hosting panel: Setup Node.js App and Setup Python App.
(function () {
  const { $, esc, html, rpc } = CP;
  const KIND = {
    node: { label: 'Node.js', startup: 'app.js', deps: 'Run npm install', hint: 'Your program should call listen() as usual: any port works, because the panel connects its address to your program.' },
    python: { label: 'Python', startup: 'passenger_wsgi.py', deps: 'Run pip install', hint: 'The startup file defines a WSGI callable, usually named application.' },
  };
  const badge = (a) => (!a.enabled ? '<span class="badge">Stopped</span>' : a.state === 'active' ? '<span class="badge ok">Running</span>' : `<span class="badge err">${esc(a.state === 'activating' ? 'Restarting' : 'Not running')}</span>`);
  const address = (a) => `${a.domain}${a.path === '/' ? '' : a.path}`;

  const view = (type) => async (root) => {
    const k = KIND[type];
    const d = await rpc('apps.list', { type });
    if (!d.versions.length) { root.append(html(`<div class="alert warn">${k.label} is not installed on this server. Ask your hosting provider.</div>`)); return; }
    const add = html(`<div class="btn-row wrap"><button class="btn primary">${CP.icon('plus')} Create Application</button></div>`);
    $('button', add).onclick = () => edit(null);
    const p = html(`<div class="panel"><div class="ph">Web Applications</div></div>`);
    p.append(CP.table({
      empty: 'No applications yet.',
      columns: [
        { key: 'domain', label: 'App URI', render: (a) => `<a href="http://${esc(address(a))}/" target="_blank" rel="noopener">${esc(address(a))}</a>` },
        { key: 'root', label: 'App Root', render: (a) => `<span class="mono">~${esc(a.root)}</span>` },
        { key: 'version', label: 'Version', render: (a) => `${k.label} ${esc(a.version)}` }, { key: 'mode', label: 'Mode', render: (a) => (a.mode === 'production' ? 'Production' : 'Development') },
        { key: 'state', label: 'Status', render: (a) => `${badge(a)}${a.memory ? ` <span class="small muted">${CP.bytes(a.memory)}</span>` : ''}` },
        { key: 'x', label: 'Actions', sort: false, render: (a) => CP.actions([
          a.enabled ? { label: 'Stop', onClick: (e) => act(e, a, 'stop') } : { label: 'Start', cls: 'primary', onClick: (e) => act(e, a, 'start') },
          a.enabled && { label: 'Restart', icon: 'restart', onClick: (e) => act(e, a, 'restart') },
          { label: k.deps, onClick: () => deps(a) }, { label: 'Log', onClick: () => logs(a) },
          { label: 'Edit', icon: 'edit', onClick: () => edit(a) }, { label: 'Delete', icon: 'trash', cls: 'danger', onClick: () => del(a) },
        ]) },
      ], rows: d.apps,
    }));
    root.append(add, p, html(`<p class="small muted">Each application may use ${d.limits.memory_mb} MB of memory, ${d.limits.cpu_percent}% of one processor core and ${d.limits.tasks} processes. Up to ${d.limits.max_apps} applications per account.</p>`));

    const told = (r, okText) => { if (r.started === false) CP.toast('The application did not start. Open its log to see why.', 'err'); else CP.toast(okText); };
    async function act(e, a, action) {
      try { const r = await CP.busy(e.currentTarget, () => rpc('apps.action', { id: a.id, action })); told(r, { start: 'Started', stop: 'Stopped', restart: 'Restarted' }[action]); CP.route(); } catch (er) { CP.fail(er); }
    }
    async function deps(a) {
      try {
        let file;
        if (type === 'python') {
          const f = html('<div><label class="f"><span>Requirements file</span><input type="text" name="file" class="mono" value="requirements.txt"><span class="f-help">In the application root.</span></label></div>');
          if (!await CP.modal({ title: 'Run pip install', body: f, buttons: [{ label: 'Cancel', value: false }, { label: 'Install', cls: 'primary', value: true }] })) return;
          file = CP.formData(f).file;
        }
        const { task } = await rpc('apps.install', { id: a.id, ...(file ? { file } : {}) });
        await CP.watchJob(`${k.deps}: ${address(a)}`, () => rpc('software.task', { task })); CP.route();
      } catch (er) { CP.fail(er); }
    }
    async function logs(a) {
      const pre = html('<pre class="log" tabindex="0">Loading…</pre>');
      const load = async () => { try { pre.textContent = (await rpc('apps.logs', { id: a.id })).log || 'The log is empty.'; pre.scrollTop = pre.scrollHeight; } catch (er) { pre.textContent = er.message; } };
      load();
      await CP.modal({ title: `Log: ${address(a)}`, body: pre, wide: true, buttons: [{ label: 'Refresh', action: async () => { await load(); return false; } }, { label: 'Close', cls: 'primary', value: true }] });
    }
    async function del(a) {
      if (!await CP.confirm('Delete Application', `Delete the application at <b>${esc(address(a))}</b>? It is stopped and its address goes back to your website. Its files in <b class="mono">~${esc(a.root)}</b> stay.`, { label: 'Delete', danger: true })) return;
      try { await rpc('apps.delete', { id: a.id }); CP.toast('Deleted'); CP.route(); } catch (er) { CP.fail(er); }
    }
    async function edit(a) {
      const sel = (list, val) => list.map(([id, label]) => `<option value="${esc(id)}" ${id === val ? 'selected' : ''}>${esc(label)}</option>`).join('');
      const body = html(`<form><div class="grid2">
        <label class="f"><span>${k.label} Version</span><select name="version">${sel(d.versions.map((x) => [x.id, x.full]), a ? a.version : d.versions[0].id)}</select></label>
        <label class="f"><span>Application Mode</span><select name="mode">${sel([['production', 'Production'], ['development', 'Development']], a ? a.mode : 'production')}</select></label></div>
        <label class="f"><span>Application Root</span><div class="input-group"><span class="addon mono">~/</span><input type="text" name="root" class="mono" spellcheck="false" placeholder="myapp" value="${esc(a ? a.root.slice(1) : '')}"></div><span class="f-help">The folder with your program, outside public_html.</span></label>
        <label class="f"><span>Application URL</span><div class="input-group"><select name="domain">${sel(d.domains.map((x) => [x, x]), a ? a.domain : d.domains[0])}</select><span class="addon">/</span><input type="text" name="path" class="mono" spellcheck="false" value="${esc(a ? a.path.slice(1) : '')}"></div></label>
        <label class="f"><span>Application Startup File</span><input type="text" name="startup" class="mono" spellcheck="false" value="${esc(a ? a.startup : k.startup)}"><span class="f-help">${esc(k.hint)}${a ? '' : ' An example is written if the file does not exist.'}</span></label>
        ${type === 'python' ? `<label class="f"><span>Application Entry Point</span><input type="text" name="entry" class="mono" spellcheck="false" value="${esc(a ? a.entry : 'application')}"></label>` : ''}
        <div class="f"><span class="f-label">Environment Variables</span><div class="vars"></div><button type="button" class="btn sm add">Add Variable</button></div>
        ${a && a.venv ? `<p class="small muted">Virtual environment: <span class="mono">${esc(a.venv)}</span></p>` : ''}</form>`);
      const row = (key = '', val = '') => {
        const r = html(`<div class="cards3"><input type="text" class="mono var-k" placeholder="NAME" aria-label="Variable name" value="${esc(key)}"><input type="text" class="mono var-v" placeholder="value" aria-label="Variable value" value="${esc(val)}"><button type="button" class="btn sm danger">Remove</button></div>`);
        $('button', r).onclick = () => r.remove(); $('.vars', body).append(r);
      };
      Object.entries(a ? a.env : {}).forEach(([x, y]) => row(x, y));
      $('.add', body).onclick = () => row();
      body.onsubmit = (e) => e.preventDefault();
      const ok = await CP.modal({ title: a ? 'Edit Application' : 'Create Application', body, wide: true, buttons: [{ label: 'Cancel', value: false }, { label: a ? 'Save' : 'Create', cls: 'primary', action: async () => {
        const f = CP.formData(body); const envData = {};
        CP.$$('.vars > div', body).forEach((r) => { const n = $('.var-k', r).value.trim(); if (n) envData[n] = $('.var-v', r).value; });
        const args = { root: f.root, domain: f.domain, path: f.path, version: f.version, mode: f.mode, startup: f.startup, envData, ...(type === 'python' ? { entry: f.entry } : {}) };
        const r = await rpc(a ? 'apps.update' : 'apps.create', a ? { id: a.id, ...args } : { type, ...args });
        told(r, a ? 'Saved' : 'Application created');
      } }] });
      if (ok) CP.route();
    }
  };
  CP.views.nodejs_app = view('node');
  CP.views.python_app = view('python');
}());
