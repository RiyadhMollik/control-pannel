'use strict';
(() => {
  const { esc, date, api, $, $$, modal, toast, fail, busy } = CP;
  const TYPES = {
    node: { icon: '⬢', label: 'Node.js', hint: 'Runs server.js or "npm start". Your app must listen on process.env.PORT.' },
    python: { icon: '🐍', label: 'Python', hint: 'Served by gunicorn. Entry is module:callable (WSGI), e.g. app:application or app:app for Flask.' },
    django: { icon: '🎸', label: 'Django', hint: 'Creates a venv. An empty folder gets a new Django project, then migrate, collectstatic and gunicorn.' },
    php: { icon: '🐘', label: 'PHP', hint: 'Served by nginx and PHP-FPM. Needs the one-time setup script.' },
    wordpress: { icon: 'Ⓦ', label: 'WordPress', hint: 'Downloads WordPress, creates a MySQL database and user, and writes wp-config.php.' },
    static: { icon: '▣', label: 'Static site', hint: 'Plain HTML, CSS and JS served by nginx.' },
  };
  const stateBadge = (s) => (s === 'active' ? '<span class="badge green">running</span>' : s === 'n/a' ? '<span class="badge">served by nginx</span>'
    : s === 'failed' ? '<span class="badge red">failed</span>' : s === 'activating' ? '<span class="badge amber">starting</span>' : `<span class="badge">${esc(s)}</span>`);

  function createForm() {
    return `<form class="form" id="app-form">
      <div class="type-pick">${Object.entries(TYPES).map(([k, t]) => `<button type="button" data-type="${k}"><b>${t.icon}</b>${esc(t.label)}</button>`).join('')}</div>
      <p class="muted" id="app-hint">Choose an application type.</p>
      <input type="hidden" name="type">
      <div class="cols">
        <label>App ID <small>lowercase, e.g. blog</small><input name="id" required pattern="[a-z0-9][a-z0-9-]{0,40}"></label>
        <label>Domain <small>optional, e.g. blog.example.com</small><input name="domain" placeholder="example.com"></label>
      </div>
      <label>Folder <small>inside your sites root; defaults to the App ID. An empty folder gets a starter app.</small><input name="dir"></label>
      <div class="cols svc-only">
        <label>Port <small>blank = auto</small><input name="port" type="number" min="1024" max="65535"></label>
        <label>Entry point <small id="entry-hint">optional</small><input name="entry" class="mono"></label>
      </div>
      <label class="django-only hidden">Django project name <input name="djangoProject" value="mysite" pattern="[A-Za-z_][A-Za-z0-9_]*"></label>
      <label class="svc-only">Custom start command <small>optional, overrides the default (runs through /bin/sh)</small><input name="startCmd" class="mono"></label>
      <div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary" disabled id="app-create">Create application</button></div>
    </form>`;
  }

  function bindCreate(body) {
    const f = $('#app-form', body);
    $$('.type-pick button', body).forEach((b) => b.addEventListener('click', () => {
      $$('.type-pick button', body).forEach((x) => x.classList.toggle('on', x === b));
      const t = b.dataset.type; f.type.value = t;
      $('#app-hint', body).textContent = TYPES[t].hint;
      const svc = ['node', 'python', 'django'].includes(t);
      $$('.svc-only', body).forEach((x) => x.classList.toggle('hidden', !svc));
      $('.django-only', body).classList.toggle('hidden', t !== 'django');
      f.entry.placeholder = t === 'node' ? 'server.js' : t === 'python' ? 'app:application' : t === 'django' ? 'mysite.wsgi:application' : '';
      $('#app-create', body).disabled = false;
    }));
    f.onsubmit = (e) => {
      e.preventDefault();
      const v = Object.fromEntries(new FormData(f));
      if (!v.port) delete v.port;
      busy(e.submitter, async () => {
        const r = await api('/api/apps/create', v);
        if (r.task) { CP.watchTask(r.task, `Setting up ${r.app.id}`); modal.onclose = () => CP.route(); } else { modal.close(); toast(`Created ${r.app.id}`); CP.route(); }
      });
    };
  }

  function manage(a) {
    const svc = ['node', 'python', 'django'].includes(a.type);
    const envText = Object.entries(a.env || {}).map(([k, v]) => `${k}=${v}`).join('\n');
    const body = modal.open(`${TYPES[a.type].label}: ${a.id}`, `
      <dl class="kv"><dt>Type</dt><dd>${esc(TYPES[a.type].label)}</dd><dt>Folder</dt><dd class="mono">${esc(a.dir)}</dd>
      ${svc ? `<dt>Port</dt><dd class="mono">127.0.0.1:${a.port}</dd><dt>Service</dt><dd class="mono">cp-app-${esc(a.id)}.service (systemd --user)</dd>` : ''}
      ${a.wpDb ? `<dt>Database</dt><dd class="mono">${esc(a.wpDb)} (user ${esc(a.wpUser)})</dd>` : ''}
      <dt>Created</dt><dd>${date(a.created)}</dd></dl>
      <form class="form" id="app-edit">
        <label>Domain <input name="domain" value="${esc(a.domain)}"></label>
        ${svc ? `<label>Entry point <input name="entry" class="mono" value="${esc(a.entry)}"></label>
        <label>Custom start command <input name="startCmd" class="mono" value="${esc(a.startCmd)}"></label>
        <label>Environment variables <small>KEY=value, one per line. PORT is set for you.</small><textarea name="env" class="mono" rows="5">${esc(envText)}</textarea></label>` : ''}
        <div class="row"><button class="btn primary">Save${svc ? ' & restart' : ''}</button></div>
      </form>
      ${svc ? '<h3>Logs</h3><pre class="log" id="app-logs">Loading…</pre>' : ''}
      <div class="modal-foot">
        <button type="button" class="btn danger" id="app-del">Delete app…</button><span class="spacer"></span>
        <a class="btn" href="#/files/${encodeURIComponent(a.dir)}" data-close>Open folder</a><button class="btn" data-close>Close</button>
      </div>`, { wide: true });

    if (svc) api(`/api/apps/logs?id=${a.id}`).then((r) => { const p = $('#app-logs', body); if (p) { p.textContent = r.logs || '(no logs yet)'; p.scrollTop = p.scrollHeight; } }).catch(fail);
    $('#app-edit', body).onsubmit = (e) => {
      e.preventDefault(); const f = e.target;
      const patch = { id: a.id, domain: f.domain.value };
      if (svc) {
        patch.entry = f.entry.value; patch.startCmd = f.startCmd.value; patch.env = {};
        for (const line of f.env.value.split('\n')) {
          const t = line.trim(); if (!t || t.startsWith('#')) continue;
          const i = t.indexOf('='); if (i < 1) return fail(new Error(`Invalid env line: ${t}`));
          patch.env[t.slice(0, i).trim()] = t.slice(i + 1);
        }
      }
      busy(e.submitter, async () => { await api('/api/apps/settings', patch); toast('Saved'); modal.close(); CP.route(); });
    };
    $('#app-del', body).onclick = () => {
      const b2 = modal.open(`Delete ${a.id}`, `<form class="form" id="app-delf">
        <p>This stops the app and removes its service and nginx vhost.</p>
        <label class="row"><input type="checkbox" name="files" class="auto"> Also delete the folder <code>${esc(a.dir)}</code> and all files in it</label>
        ${a.wpDb ? `<label class="row"><input type="checkbox" name="db"> Also delete database <code>${esc(a.wpDb)}</code></label>` : ''}
        <div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn danger">Delete app</button></div></form>`);
      $('#app-delf', b2).onsubmit = (e) => {
        e.preventDefault(); const f = e.target;
        busy(e.submitter, async () => { await api('/api/apps/delete', { id: a.id, deleteFiles: f.files.checked, deleteDb: !!(f.db && f.db.checked) }); modal.close(); toast('App deleted'); CP.route(); });
      };
    };
  }

  CP.views.apps = async (el) => {
    const { apps, tasks } = await api('/api/apps/list');
    el.innerHTML = `
      ${tasks.length ? `<div class="notice">Running: ${tasks.map((t) => `<a href="#" data-task="${esc(t.id)}">${esc(t.label)}</a>`).join(', ')}</div>` : ''}
      <div class="grid">${Object.entries(TYPES).map(([k, t]) => `<div class="card stat"><div class="label">${t.icon} ${esc(t.label)}</div><div class="value">${apps.filter((a) => a.type === k).length}</div></div>`).join('')}</div>
      <div class="card"><h2>Applications <span class="spacer"></span><button class="btn primary" id="app-new">+ Create application</button></h2>
      <div class="table-wrap"><table><thead><tr><th>App</th><th>Type</th><th>Domain</th><th>Folder</th><th>Port</th><th>Status</th><th></th></tr></thead>
      <tbody>${apps.length ? apps.map((a) => {
        const svc = ['node', 'python', 'django'].includes(a.type);
        return `<tr><td><b>${esc(a.id)}</b></td><td>${TYPES[a.type].icon} ${esc(TYPES[a.type].label)}</td>
          <td>${a.domain ? `<a href="http://${esc(a.domain)}" target="_blank" rel="noopener">${esc(a.domain)}</a>` : '<span class="muted">—</span>'}</td>
          <td class="mono">${esc(a.dir)}</td><td class="mono">${a.port || ''}</td><td>${stateBadge(a.state)}</td>
          <td class="actions">${svc ? (a.state === 'active'
            ? `<button class="btn sm" data-act="restart" data-id="${esc(a.id)}">Restart</button> <button class="btn sm" data-act="stop" data-id="${esc(a.id)}">Stop</button>`
            : `<button class="btn sm" data-act="start" data-id="${esc(a.id)}">Start</button>`) + ` <button class="btn sm" data-act="rebuild" data-id="${esc(a.id)}" title="Reinstall dependencies">Rebuild</button>` : ''}
            <button class="btn sm blue" data-manage="${esc(a.id)}">Manage</button></td></tr>`;
      }).join('') : '<tr><td colspan="7" class="muted">No applications yet. Create a Node.js, Python, Django, PHP, WordPress or static site.</td></tr>'}</tbody></table></div></div>
      <div class="notice info">Node, Python and Django apps run as <b>systemd user services</b>, so they restart on crash and start at boot. PHP, WordPress and static sites are served by nginx and PHP-FPM. For those, and for any domain, run <code>sudo scripts/setup.sh</code> once and then click “Apply to nginx” on the Domains page.</div>`;

    $('#app-new').onclick = () => { bindCreate(modal.open('Create application', createForm())); };
    el.addEventListener('click', async (e) => {
      const t = e.target.closest('[data-act],[data-manage],[data-task]'); if (!t) return;
      e.preventDefault();
      if (t.dataset.task) { CP.watchTask(t.dataset.task, 'Task'); modal.onclose = () => CP.route(); return; }
      if (t.dataset.manage) return manage(apps.find((a) => a.id === t.dataset.manage));
      const r = await busy(t, () => api('/api/apps/action', { id: t.dataset.id, action: t.dataset.act }));
      if (!r) return;
      if (r.task) { CP.watchTask(r.task, `Rebuild ${t.dataset.id}`); modal.onclose = () => CP.route(); } else { toast(`${t.dataset.act}: ${r.state}`); CP.route(); }
    });
    if (apps.some((a) => a.state === 'activating')) CP.every(3000, () => CP.current === 'apps' && CP.route());
  };
})();
