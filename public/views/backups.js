'use strict';
(() => {
  const { esc, bytes, api, $, toast, fail, busy, modal } = CP;
  const pretty = (s) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(9, 11)}:${s.slice(11, 13)}`;

  CP.views.backups = async (el) => {
    const [b, files, dbs] = await Promise.all([
      api('/api/backups/list'),
      CP.can('files') ? api('/api/files/list?path=').catch(() => ({ entries: [] })) : Promise.resolve({ entries: [] }),
      CP.can('databases') ? api('/api/db/overview').catch(() => null) : Promise.resolve(null),
    ]);
    const folders = files.entries.filter((e) => e.dir).map((e) => e.name);
    const databases = dbs ? dbs.databases.filter((d) => !d.system).map((d) => d.name) : [];
    const total = b.backups.reduce((n, x) => n + x.size, 0);

    el.innerHTML = `
      <div class="grid">
        <div class="card"><h2>Create a backup</h2>
          <form class="form" id="bk-form">
            <label>What to back up
              <select name="what" id="bk-what">
                <option value="all">Everything: all sites + all databases</option>
                <option value="files">Files: all sites</option>
                ${folders.map((f) => `<option value="folder:${esc(f)}">Files: ${esc(f)}/</option>`).join('')}
                ${databases.map((d) => `<option value="db:${esc(d)}">Database: ${esc(d)}</option>`).join('')}
              </select>
            </label>
            <p class="muted small">node_modules, venv and __pycache__ are skipped (they are rebuilt with “Rebuild”).</p>
            <div><button class="btn primary">Back up now</button></div>
          </form>
        </div>
        <div class="card"><h2>Automatic backups</h2>
          <form class="form" id="bk-sched">
            <div class="cols">
              <label>Schedule <select name="schedule">
                ${['off', 'daily', 'weekly', 'monthly'].map((s) => `<option ${b.schedule === s ? 'selected' : ''} value="${s}">${s === 'off' ? 'Off' : `${s[0].toUpperCase()}${s.slice(1)} at 03:00`}</option>`).join('')}
              </select></label>
              <label>Keep the newest <input name="keep" type="number" min="1" max="365" value="${b.keep}"></label>
            </div>
            <p class="muted small">Backs up everything, then deletes older copies beyond the number to keep. Runs from your crontab, so it works while the panel is stopped.</p>
            <div><button class="btn primary">Save schedule</button></div>
          </form>
        </div>
      </div>
      <div class="card"><h2>Backups <span class="badge">${b.backups.length}</span> <span class="muted small">${bytes(total)} in <code>${esc(b.dir)}</code></span></h2>
        <div class="table-wrap"><table>
          <thead><tr><th>Created</th><th>Type</th><th>Of</th><th class="num">Size</th><th></th></tr></thead>
          <tbody>${b.backups.length ? b.backups.map((x) => `<tr>
            <td>${esc(pretty(x.stamp))}</td>
            <td>${x.kind === 'db' ? '<span class="badge blue">database</span>' : '<span class="badge green">files</span>'}</td>
            <td class="mono">${esc(x.label === 'sites' ? 'all sites' : x.label)}</td>
            <td class="num">${bytes(x.size)}</td>
            <td class="actions">
              <a class="btn sm" href="/api/backups/download?name=${encodeURIComponent(x.name)}">Download</a>
              <button class="btn sm" data-restore="${esc(x.name)}">Restore</button>
              <button class="btn sm danger" data-del="${esc(x.name)}">Delete</button>
            </td></tr>`).join('') : '<tr><td colspan="5" class="muted">No backups yet.</td></tr>'}</tbody>
        </table></div>
      </div>`;

    $('#bk-form').onsubmit = (e) => {
      e.preventDefault();
      const v = e.target.what.value;
      const body = v === 'all' ? { what: 'all' } : v === 'files' ? { what: 'files' }
        : v.startsWith('folder:') ? { what: 'files', folder: v.slice(7) } : { what: 'db', db: v.slice(3) };
      busy(e.submitter, async () => { const r = await api('/api/backups/create', body); CP.watchTask(r.task, 'Backup'); modal.onclose = () => CP.route(); });
    };
    $('#bk-sched').onsubmit = (e) => {
      e.preventDefault(); const f = e.target;
      busy(e.submitter, async () => { await api('/api/backups/schedule', { schedule: f.schedule.value, keep: Number(f.keep.value) }); toast('Schedule saved'); });
    };
    el.addEventListener('click', async (e) => {
      const t = e.target.closest('[data-restore],[data-del]'); if (!t) return;
      try {
        if (t.dataset.del && await CP.confirm('Delete backup', `Delete <code>${esc(t.dataset.del)}</code>? This cannot be undone.`, { ok: 'Delete' })) {
          await api('/api/backups/delete', { name: t.dataset.del }); toast('Deleted'); CP.route();
        }
        if (t.dataset.restore) {
          const isDb = t.dataset.restore.startsWith('db-');
          const msg = isDb ? 'This replaces the tables in the database with the contents of the backup.' : 'Files in the backup overwrite the current files with the same names. Files that are not in the backup are kept.';
          if (await CP.confirm('Restore backup', `Restore <code>${esc(t.dataset.restore)}</code>?<br><br>${msg}`, { ok: 'Restore' })) {
            const r = await api('/api/backups/restore', { name: t.dataset.restore });
            CP.watchTask(r.task, 'Restore');
          }
        }
      } catch (err) { fail(err); }
    });
  };
})();
