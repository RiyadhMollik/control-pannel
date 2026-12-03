'use strict';
(() => {
  const { esc, bytes, date, api, $, $$, modal, toast, fail, busy } = CP;
  const join = (a, b) => (a ? `${a}/${b}` : b);
  const TEXT_EXT = /\.(txt|md|html?|css|s?js|mjs|cjs|ts|tsx|jsx|json|php|py|rb|go|rs|java|c|h|cpp|sh|bash|env|ini|conf|cfg|yml|yaml|toml|xml|svg|sql|log|htaccess|gitignore|lock|csv)$|^[^.]+$|^\./i;
  const ARCHIVE = /\.(zip|tar|tar\.gz|tgz|tar\.bz2|tar\.xz)$/i;

  CP.views.files = async (el, startPath) => {
    let cwd = startPath || '';
    let entries = [];

    el.innerHTML = `
      <div class="card">
        <div class="toolbar">
          <button class="btn" data-a="up" title="Up one level">↑ Up</button>
          <button class="btn" data-a="newfile">+ File</button>
          <button class="btn" data-a="newdir">+ Folder</button>
          <button class="btn blue" data-a="upload">⇪ Upload</button>
          <input type="file" id="f-upload" multiple class="hidden">
          <span class="spacer"></span>
          <button class="btn" data-a="zip" disabled>Compress</button>
          <button class="btn danger" data-a="delsel" disabled>Delete selected</button>
          <button class="btn" data-a="refresh">↻</button>
        </div>
        <div class="crumbs" id="f-crumbs"></div>
      </div>
      <div class="card"><div class="table-wrap"><table>
        <thead><tr><th><input type="checkbox" id="f-all"></th><th>Name</th><th class="num">Size</th><th>Modified</th><th>Perms</th><th></th></tr></thead>
        <tbody id="f-body"></tbody></table></div>
        <p class="muted" id="f-drop">Tip: drag and drop files onto this page to upload.</p>
      </div>`;

    const selected = () => $$('#f-body input[type=checkbox]:checked').map((c) => c.dataset.name);
    const syncSel = () => { const n = selected().length; $('[data-a=delsel]', el).disabled = !n; $('[data-a=zip]', el).disabled = !n; };

    async function load(p = cwd) {
      const r = await api(`/api/files/list?path=${encodeURIComponent(p)}`);
      cwd = r.path; entries = r.entries;
      history.replaceState(null, '', `#/files/${encodeURIComponent(cwd)}`);
      const parts = cwd ? cwd.split('/') : [];
      $('#f-crumbs').innerHTML = `<span class="muted mono">${esc(r.root)}</span> / <a data-p="">home</a>` + parts.map((s, i) => ` / <a data-p="${esc(parts.slice(0, i + 1).join('/'))}">${esc(s)}</a>`).join('');
      $('#f-body').innerHTML = entries.length ? entries.map((e) => `
        <tr>
          <td><input type="checkbox" data-name="${esc(e.name)}"></td>
          <td><span class="icon">${e.dir ? '📁' : '📄'}</span> <span class="file-name" data-open="${esc(e.name)}">${esc(e.name)}</span>${e.link ? ' <span class="badge">link</span>' : ''}</td>
          <td class="num">${e.dir ? '' : bytes(e.size)}</td>
          <td class="muted">${date(e.mtime)}</td>
          <td class="mono"><a href="#" data-chmod="${esc(e.name)}">${esc(e.mode)}</a></td>
          <td class="actions">
            ${!e.dir && TEXT_EXT.test(e.name) ? `<button class="btn sm" data-edit="${esc(e.name)}">Edit</button>` : ''}
            ${!e.dir && ARCHIVE.test(e.name) ? `<button class="btn sm" data-extract="${esc(e.name)}">Extract</button>` : ''}
            ${!e.dir ? `<button class="btn sm" data-dl="${esc(e.name)}">Download</button>` : ''}
            <button class="btn sm" data-ren="${esc(e.name)}">Rename</button>
            <button class="btn sm danger" data-del="${esc(e.name)}">Delete</button>
          </td>
        </tr>`).join('') : '<tr><td colspan="6" class="muted">This folder is empty.</td></tr>';
      $('#f-all').checked = false; syncSel();
    }

    async function edit(name) {
      const p = join(cwd, name);
      let f;
      try { f = await api(`/api/files/read?path=${encodeURIComponent(p)}`); } catch (e) { return fail(e); }
      const body = modal.open(`Edit: ${p}`, `<textarea class="code" id="f-text" spellcheck="false"></textarea>
        <div class="modal-foot"><span class="muted spacer">Ctrl+S to save</span><button class="btn" data-close>Close</button><button class="btn primary" id="f-save">Save</button></div>`, { wide: true });
      const ta = $('#f-text', body); ta.value = f.content;
      const save = () => busy($('#f-save', body), async () => { await api('/api/files/write', { path: p, content: ta.value }); toast('Saved'); load(); });
      $('#f-save', body).onclick = save;
      ta.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); save(); }
        if (e.key === 'Tab') { e.preventDefault(); const s = ta.selectionStart; ta.setRangeText('    ', s, ta.selectionEnd, 'end'); }
      });
    }

    async function upload(files) {
      for (const file of files) {
        toast(`Uploading ${file.name}…`);
        try {
          await api(`/api/files/upload?path=${encodeURIComponent(cwd)}&name=${encodeURIComponent(file.name)}`, file, { raw: true });
          toast(`Uploaded ${file.name}`);
        } catch (e) { fail(e); }
      }
      load();
    }

    el.addEventListener('change', (e) => {
      if (e.target.id === 'f-all') { $$('#f-body input[type=checkbox]').forEach((c) => { c.checked = e.target.checked; }); syncSel(); }
      else if (e.target.id === 'f-upload') { upload([...e.target.files]); e.target.value = ''; }
      else syncSel();
    });

    el.addEventListener('click', async (e) => {
      const t = e.target.closest('[data-a],[data-p],[data-open],[data-edit],[data-dl],[data-ren],[data-del],[data-chmod],[data-extract]');
      if (!t) return;
      e.preventDefault();
      const d = t.dataset;
      try {
        if (d.p !== undefined) return load(d.p);
        if (d.open) { const en = entries.find((x) => x.name === d.open); return en && en.dir ? load(join(cwd, d.open)) : (TEXT_EXT.test(d.open) ? edit(d.open) : null); }
        if (d.edit) return edit(d.edit);
        if (d.dl) { location.href = `/api/files/download?path=${encodeURIComponent(join(cwd, d.dl))}`; return; }
        if (d.ren) { const n = await CP.prompt('Rename', 'New name', d.ren); if (n && n !== d.ren) { await api('/api/files/rename', { path: join(cwd, d.ren), name: n }); load(); } return; }
        if (d.del) { if (await CP.confirm('Delete', `Delete <b>${esc(d.del)}</b>? Folders are deleted with everything inside. This cannot be undone.`, { ok: 'Delete' })) { await api('/api/files/delete', { path: join(cwd, d.del) }); toast('Deleted'); load(); } return; }
        if (d.chmod) { const m = await CP.prompt(`Permissions: ${d.chmod}`, 'Octal mode (e.g. 644 for files, 755 for folders)', t.textContent); if (m) { await api('/api/files/chmod', { path: join(cwd, d.chmod), mode: m }); load(); } return; }
        if (d.extract) { await busy(t, () => api('/api/files/extract', { path: join(cwd, d.extract) })); toast('Extracted'); load(); return; }
        switch (d.a) {
          case 'up': if (cwd) load(cwd.split('/').slice(0, -1).join('/')); break;
          case 'refresh': load(); break;
          case 'upload': $('#f-upload').click(); break;
          case 'newfile': case 'newdir': {
            const n = await CP.prompt(d.a === 'newfile' ? 'New file' : 'New folder', 'Name');
            if (n) { await api('/api/files/create', { path: cwd, name: n, type: d.a === 'newfile' ? 'file' : 'dir' }); load(); }
            break;
          }
          case 'delsel': {
            const s = selected();
            if (await CP.confirm('Delete selected', `Delete ${s.length} item(s)? This cannot be undone.`, { ok: 'Delete' })) { await api('/api/files/delete', { paths: s.map((n) => join(cwd, n)) }); toast('Deleted'); load(); }
            break;
          }
          case 'zip': {
            const n = await CP.prompt('Compress', 'Archive name', 'archive.zip');
            if (n) { await busy(t, () => api('/api/files/compress', { path: cwd, names: selected(), archive: n.endsWith('.zip') ? n : `${n}.zip` })); toast('Archive created'); load(); }
            break;
          }
          default:
        }
      } catch (err) { fail(err); }
    });

    el.addEventListener('dragover', (e) => { e.preventDefault(); });
    el.addEventListener('drop', (e) => { e.preventDefault(); if (e.dataTransfer.files.length) upload([...e.dataTransfer.files]); });

    await load(cwd).catch(() => load(''));
  };
})();
