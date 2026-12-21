'use strict';
// Hosting panel Files: File Manager (with editor and uploads), Images, Directory Privacy, Disk Usage.
(function () {
  const { $, $$, esc, html, rpc, icon } = CP;
  const join = (dir, name) => `${dir === '/' ? '' : dir}/${name}`;
  const parent = (p) => p.replace(/\/[^/]+\/?$/, '') || '/';
  const base = (p) => p.split('/').filter(Boolean).pop() || '/';
  const EDITABLE = /^(text\/|application\/(json|javascript|xml|x-php|x-sh|x-httpd-php|sql|x-yaml))/;
  const ARCHIVE = /\.(zip|tar|tgz|tar\.gz|gz|tar\.bz2|bz2)$/i;
  const modeStr = (m) => String(m).padStart(4, '0').slice(-4);

  // ---------------------------------------------------------------- File Manager
  CP.views.file_manager = async (root, params) => {
    if (params.edit) return editor(root, params.edit);
    const st = {
      dir: params.dir || '/public_html', items: [], sel: new Set(), last: null,
      hidden: localStorage.getItem('fm.hidden') !== '0', sort: 'name', asc: true, trash: false,
    };
    const fm = html(`<div class="fm">
      <div class="fm-bar"></div>
      <div class="fm-path">
        <button class="btn sm" data-a="home" title="Home">${icon('home')}</button>
        <button class="btn sm" data-a="up" title="Up one level">${icon('up')}</button>
        <input type="text" class="loc" spellcheck="false" aria-label="Path"><button class="btn sm" data-a="go">Go</button>
        <label class="check small"><input type="checkbox" class="hid"> Show hidden files</label>
      </div>
      <div class="fm-body"><div class="fm-tree"></div><div class="fm-list"></div></div>
      <div class="fm-status"><span class="cnt"></span><span class="selinfo"></span></div></div>`);
    root.append(fm);
    const bar = $('.fm-bar', fm); const list = $('.fm-list', fm); const loc = $('.loc', fm);
    $('.hid', fm).checked = st.hidden;

    const TOOLS = [
      ['newfile', 'file', '+ File'], ['newdir', 'folder', '+ Folder'], ['copy', 'copy', 'Copy'], ['move', 'move', 'Move'],
      ['upload', 'upload', 'Upload'], ['download', 'download', 'Download'], ['delete', 'trash', 'Delete'], ['restore', 'restart', 'Restore'],
      ['rename', 'edit', 'Rename'], ['edit', 'code', 'Edit'], ['perms', 'perms', 'Permissions'], ['view', 'eye', 'View'],
      ['extract', 'extract', 'Extract'], ['compress', 'archive', 'Compress'], ['reload', 'refresh', 'Reload'],
      ['all', 'check', 'Select All'], ['none', 'x', 'Unselect All'], ['viewtrash', 'trash', 'View Trash'], ['emptytrash', 'trash', 'Empty Trash'],
    ];
    for (const [a, ic, label] of TOOLS) bar.append(html(`<button type="button" data-a="${a}">${icon(ic)}<span>${esc(label)}</span></button>`));

    const selected = () => st.items.filter((i) => st.sel.has(i.name));
    const selPaths = () => selected().map((i) => join(st.dir, i.name));
    function updateBar() {
      const sel = selected(); const one = sel.length === 1 ? sel[0] : null;
      const en = {
        newfile: !st.trash, newdir: !st.trash, copy: sel.length && !st.trash, move: sel.length && !st.trash, upload: !st.trash,
        download: one && one.type === 'file', delete: sel.length, restore: st.trash && sel.length, rename: one && !st.trash,
        edit: one && one.type === 'file' && !st.trash, perms: sel.length && !st.trash, view: one && one.type === 'file',
        extract: one && ARCHIVE.test(one.name) && !st.trash, compress: sel.length && !st.trash, reload: true, all: true, none: sel.length,
        viewtrash: !st.trash, emptytrash: true,
      };
      for (const b of $$('button', bar)) b.disabled = !en[b.dataset.a];
      $('.selinfo', fm).textContent = sel.length ? `${sel.length} selected · ${CP.bytes(sel.reduce((s, i) => s + (i.type === 'file' ? i.size : 0), 0))}` : '';
    }

    function drawList() {
      const items = [...st.items].sort((a, b) => {
        if ((a.type === 'dir') !== (b.type === 'dir')) return a.type === 'dir' ? -1 : 1;
        const x = a[st.sort]; const y = b[st.sort];
        return (typeof x === 'string' ? x.localeCompare(y, undefined, { numeric: true }) : x - y) * (st.asc ? 1 : -1);
      });
      const cols = [['name', 'Name'], ['size', 'Size'], ['mtime', 'Last Modified'], ['mime', 'Type'], ['mode', 'Permissions']];
      const t = html(`<table><thead><tr>${cols.map(([k, l]) => `<th data-k="${k}">${l}${st.sort === k ? (st.asc ? ' ▲' : ' ▼') : ''}</th>`).join('')}</tr></thead><tbody></tbody></table>`);
      for (const th of $$('th', t)) th.onclick = () => { st.asc = st.sort === th.dataset.k ? !st.asc : true; st.sort = th.dataset.k; drawList(); };
      const tb = $('tbody', t);
      if (!items.length) tb.append(html(`<tr><td colspan="5" class="muted">${st.trash ? 'The trash is empty.' : 'This directory is empty.'}</td></tr>`));
      items.forEach((it, idx) => {
        const dir = it.type === 'dir';
        const tr = html(`<tr data-n="${esc(it.name)}" class="${st.sel.has(it.name) ? 'sel' : ''}">
          <td class="n">${icon(dir ? 'folder' : 'file', dir ? 'd' : 'fl')}<span>${esc(it.name)}</span>${it.link ? `<span class="lnk">→ ${esc(it.target || '')}</span>` : ''}</td>
          <td>${dir ? '4 KB' : CP.bytes(it.size)}</td><td>${esc(new Date(it.mtime).toLocaleString())}</td>
          <td>${dir ? 'httpd/unix-directory' : esc(it.mime)}</td><td class="mono">${esc(modeStr(it.mode))}</td></tr>`);
        tr.onclick = (e) => {
          if (e.shiftKey && st.last !== null) {
            const [a, b] = [Math.min(st.last, idx), Math.max(st.last, idx)];
            if (!e.ctrlKey && !e.metaKey) st.sel.clear();
            items.slice(a, b + 1).forEach((x) => st.sel.add(x.name));
          } else if (e.ctrlKey || e.metaKey) {
            if (st.sel.has(it.name)) st.sel.delete(it.name); else st.sel.add(it.name);
            st.last = idx;
          } else { st.sel.clear(); st.sel.add(it.name); st.last = idx; }
          for (const r of $$('tbody tr', t)) r.classList.toggle('sel', st.sel.has(r.dataset.n));
          updateBar();
        };
        tr.ondblclick = () => {
          if (st.trash) return;
          if (dir) open(join(st.dir, it.name));
          else if (EDITABLE.test(it.mime) || it.size === 0) CP.go('file_manager', { edit: join(st.dir, it.name) });
          else CP.download('files.download', { path: join(st.dir, it.name) });
        };
        tb.append(tr);
      });
      list.innerHTML = ''; list.append(t);
      $('.cnt', fm).textContent = `${items.length} item${items.length === 1 ? '' : 's'}`;
      updateBar();
    }

    async function open(dir, { keepSel = false } = {}) {
      try {
        const r = await rpc('files.list', { path: dir, hidden: st.hidden || dir.startsWith('/.trash') });
        st.dir = r.path; st.items = r.items; st.trash = st.dir === '/.trash';
        if (st.trash) st.items = st.items.filter((i) => i.name !== '.trash_restore');
        if (!keepSel) { st.sel.clear(); st.last = null; }
        loc.value = st.dir;
        history.replaceState(null, '', `#/file_manager?${new URLSearchParams({ dir: st.dir })}`);
        drawList(); markTree();
      } catch (e) { CP.fail(e); }
    }
    const reload = () => open(st.dir, { keepSel: true });

    // ---- folder tree (lazy)
    const tree = $('.fm-tree', fm);
    async function branch(ul, dir) {
      let names = [];
      try { names = await rpc('files.tree', { path: dir }); } catch { return; }
      if (!st.hidden) names = names.filter((n) => !n.startsWith('.'));
      ul.innerHTML = '';
      for (const n of names) {
        const p = join(dir, n);
        const li = html(`<li><a href="#" data-p="${esc(p)}"><span class="tw">▸</span>${icon('folder')}<span>${esc(n)}</span></a></li>`);
        const a = $('a', li); const tw = $('.tw', li);
        tw.onclick = async (e) => {
          e.preventDefault(); e.stopPropagation();
          const sub = $('ul', li);
          if (sub) { sub.remove(); tw.textContent = '▸'; return; }
          const u = document.createElement('ul'); li.append(u); tw.textContent = '▾'; await branch(u, p); markTree();
        };
        a.onclick = (e) => { e.preventDefault(); open(p); };
        ul.append(li);
      }
    }
    function markTree() { for (const a of $$('a', tree)) a.classList.toggle('on', a.dataset.p === st.dir); }
    const top = html(`<ul><li><a href="#" data-p="/"><span class="tw">▾</span>${icon('home')}<span>Home</span></a><ul></ul></li></ul>`);
    $('a', top).onclick = (e) => { e.preventDefault(); open('/'); };
    tree.append(top);
    await branch($('ul ul', top), '/');

    // ---- actions
    const ask = (title, label, value = '', help = '') => CP.modal({
      title, body: html(`<div><label class="f"><span>${esc(label)}</span><input type="text" name="v" value="${esc(value)}" spellcheck="false">${help ? `<span class="f-help">${esc(help)}</span>` : ''}</label></div>`),
      buttons: [{ label: 'Cancel', value: null }, { label: title, cls: 'primary', action: (b) => $('[name=v]', b).value.trim() || false }],
    });
    const A = {
      home: () => open('/'),
      up: () => open(parent(st.dir)),
      go: () => open(loc.value.trim() || '/'),
      reload,
      all: () => { st.items.forEach((i) => st.sel.add(i.name)); drawList(); },
      none: () => { st.sel.clear(); drawList(); },
      viewtrash: () => open('/.trash'),
      async newfile() {
        const n = await ask('Create New File', 'New File Name', '', `The file will be created in ${st.dir}`);
        if (n) { try { await rpc('files.touch', { dir: st.dir, name: n }); st.sel = new Set([n]); await reload(); } catch (e) { CP.fail(e); } }
      },
      async newdir() {
        const n = await ask('Create New Folder', 'New Folder Name', '', `The folder will be created in ${st.dir}`);
        if (n) { try { await rpc('files.mkdir', { dir: st.dir, name: n }); await reload(); } catch (e) { CP.fail(e); } }
      },
      async rename() {
        const it = selected()[0];
        const n = await ask('Rename', 'New name', it.name);
        if (n && n !== it.name) { try { await rpc('files.rename', { path: join(st.dir, it.name), name: n }); st.sel = new Set([n]); await reload(); } catch (e) { CP.fail(e); } }
      },
      async copy() { await copyMove('copy'); },
      async move() { await copyMove('move'); },
      async delete() {
        const paths = selPaths();
        const body = html(`<div><p>Delete ${paths.length === 1 ? `<b>${esc(paths[0])}</b>` : `${paths.length} items`}?</p>
          ${st.trash ? '<p class="small muted">Items in the trash are deleted permanently.</p>' : '<label class="check"><input type="checkbox" name="perm"> Skip the trash and permanently delete the files</label>'}</div>`);
        const ok = await CP.modal({ title: 'Trash', body, buttons: [{ label: 'Cancel', value: false }, { label: 'Confirm', cls: 'danger', action: (b) => ({ perm: st.trash || !!($('[name=perm]', b) || {}).checked }) }] });
        if (!ok) return;
        try { await rpc('files.trash', { paths, permanent: ok.perm }); CP.toast(ok.perm ? 'Deleted' : 'Moved to the trash'); await open(st.dir); } catch (e) { CP.fail(e); }
      },
      async restore() {
        try { await rpc('files.restore', { names: selected().map((i) => i.name) }); CP.toast('Restored to the original location'); await open(st.dir); } catch (e) { CP.fail(e); }
      },
      async emptytrash() {
        if (!await CP.confirm('Empty Trash', 'Permanently delete everything in the trash? This cannot be undone.', { label: 'Empty Trash', danger: true })) return;
        try { await rpc('files.emptyTrash'); CP.toast('The trash is empty'); if (st.trash) await open(st.dir); } catch (e) { CP.fail(e); }
      },
      download() { CP.download('files.download', { path: selPaths()[0] }); },
      edit() { CP.go('file_manager', { edit: selPaths()[0] }); },
      async view() {
        const p = selPaths()[0]; const it = selected()[0];
        if (/^image\//.test(it.mime)) { CP.download('files.download', { path: p }); return; }
        try {
          const r = await rpc('files.read', { path: p });
          const body = r.binary ? html('<p>This is a binary file and cannot be shown. Use Download instead.</p>') : html(`<pre class="log"></pre>`);
          if (!r.binary) body.textContent = r.content;
          await CP.modal({ title: p, body, wide: true, buttons: [{ label: 'Close', value: true }] });
        } catch (e) { CP.fail(e); }
      },
      async perms() {
        const sel = selected();
        const m = parseInt(modeStr(sel[0].mode), 8);
        const who = [['User', 6], ['Group', 3], ['World', 0]];
        const body = html(`<div><div class="perm-grid"><span></span><b>Read</b><b>Write</b><b>Execute</b>
          ${who.map(([w, sh]) => `<span>${w}</span>${[4, 2, 1].map((bit) => `<label><input type="checkbox" data-v="${bit << sh}" ${m & (bit << sh) ? 'checked' : ''}></label>`).join('')}`).join('')}
          </div><label class="f"><span>Mode</span><input type="text" name="mode" class="mono" maxlength="4"></label>
          <p class="small muted">${sel.length > 1 ? `Applies to ${sel.length} items.` : esc(sel[0].name)}</p></div>`);
        const mode = $('[name=mode]', body);
        const sync = () => { mode.value = $$('[data-v]', body).reduce((s, c) => s + (c.checked ? Number(c.dataset.v) : 0), 0).toString(8).padStart(4, '0'); };
        $$('[data-v]', body).forEach((c) => { c.onchange = sync; });
        mode.oninput = () => { const v = parseInt(mode.value, 8); if (!Number.isNaN(v)) $$('[data-v]', body).forEach((c) => { c.checked = !!(v & Number(c.dataset.v)); }); };
        sync();
        const ok = await CP.modal({ title: 'Change Permissions', body, buttons: [{ label: 'Cancel', value: false }, { label: 'Change Permissions', cls: 'primary', action: () => rpc('files.chmod', { paths: selPaths(), mode: mode.value }) }] });
        if (ok) await reload();
      },
      async extract() {
        const p = selPaths()[0];
        const dest = await ask('Extract', 'Extract the files to', st.dir, 'Existing files with the same names are replaced.');
        if (!dest) return;
        try { await CP.busy($('[data-a=extract]', bar), () => rpc('files.extract', { path: p, dest })); CP.toast('Extracted'); await reload(); } catch (e) { CP.fail(e); }
      },
      async compress() {
        const sel = selected();
        const body = html(`<div><p>Compression type:</p>
          ${[['zip', 'Zip Archive'], ['tgz', 'Gzipped Tar Archive'], ['bz2', 'Bzip2ed Tar Archive'], ['tar', 'Tar Archive']].map(([v, l], i) => `<label class="check f"><input type="radio" name="type" value="${v}" ${i ? '' : 'checked'}> ${l}</label>`).join('')}
          <label class="f"><span>Archive name</span><input type="text" name="name" value="${esc(sel.length === 1 ? sel[0].name : 'archive')}.zip"></label></div>`);
        const nameI = $('[name=name]', body);
        const ext = { zip: '.zip', tgz: '.tar.gz', bz2: '.tar.bz2', tar: '.tar' };
        $$('[name=type]', body).forEach((r) => { r.onchange = () => { nameI.value = nameI.value.replace(/(\.tar)?\.(zip|gz|bz2|tar)$/, '') + ext[r.value]; }; });
        const ok = await CP.modal({ title: 'Compress', body, buttons: [{ label: 'Cancel', value: false }, { label: 'Compress Files', cls: 'primary', action: (b) => rpc('files.compress', { dir: st.dir, paths: selPaths(), ...CP.formData(b) }) }] });
        if (ok) { CP.toast('Archive created'); await reload(); }
      },
      upload() { uploadDialog(st.dir, reload); },
    };
    async function copyMove(kind) {
      const paths = selPaths();
      const dest = await ask(kind === 'copy' ? 'Copy' : 'Move', `${kind === 'copy' ? 'Copy' : 'Move'} ${paths.length} item(s) to`, st.dir, 'A path inside your home directory, for example /public_html/new');
      if (!dest) return;
      try { await rpc(`files.${kind}`, { paths, dest }); CP.toast(kind === 'copy' ? 'Copied' : 'Moved'); await reload(); } catch (e) { CP.fail(e); }
    }
    for (const b of $$('button[data-a]', fm)) b.onclick = () => A[b.dataset.a]();
    loc.addEventListener('keydown', (e) => { if (e.key === 'Enter') A.go(); });
    $('.hid', fm).onchange = (e) => { st.hidden = e.target.checked; localStorage.setItem('fm.hidden', st.hidden ? '1' : '0'); reload(); branch($('ul ul', top), '/'); };
    // Keyboard: Delete, F2, Ctrl+A
    root.tabIndex = -1;
    root.addEventListener('keydown', (e) => {
      if (e.target.closest('input, textarea') || document.querySelector('.modal-back')) return;
      if (e.key === 'Delete' && st.sel.size) A.delete();
      else if (e.key === 'F2' && st.sel.size === 1 && !st.trash) A.rename();
      else if ((e.ctrlKey || e.metaKey) && e.key === 'a') { e.preventDefault(); A.all(); }
    });
    // Drag and drop upload
    list.addEventListener('dragover', (e) => { if (st.trash) return; e.preventDefault(); list.classList.add('fm-drop'); });
    list.addEventListener('dragleave', () => list.classList.remove('fm-drop'));
    list.addEventListener('drop', (e) => {
      e.preventDefault(); list.classList.remove('fm-drop');
      if (!st.trash && e.dataTransfer.files.length) uploadDialog(st.dir, reload, [...e.dataTransfer.files]);
    });
    await open(st.dir);
    return undefined;
  };

  // ---- uploads with progress
  function uploadDialog(dir, done, initial) {
    const body = html(`<div><p>Maximum file size: no limit other than your disk quota. Files go to <b class="mono">${esc(dir)}</b>.</p>
      <label class="check f"><input type="checkbox" name="ow"> Overwrite existing files</label>
      <input type="file" multiple><div class="upl"></div></div>`);
    const queue = $('.upl', body);
    const send = async (files) => {
      for (const f of files) {
        const row = html(`<div class="upl-item"><div><b>${esc(f.name)}</b> <span class="muted">${CP.bytes(f.size)}</span> <span class="s"></span></div><div class="progress"><i></i></div></div>`);
        queue.append(row);
        try {
          await CP.upload('files.upload', { dir, name: f.name, overwrite: $('[name=ow]', body).checked }, f, (p) => CP.setWidth($('.progress i', row), p * 100));
          CP.setWidth($('.progress i', row), 100); row.classList.add('ok'); $('.s', row).textContent = 'Complete';
        } catch (e) { row.classList.add('err'); $('.s', row).textContent = e.message; }
      }
      done();
    };
    $('input[type=file]', body).onchange = (e) => send([...e.target.files]);
    if (initial) setTimeout(() => send(initial), 0);
    CP.modal({ title: 'Upload Files', body, wide: true, buttons: [{ label: 'Close', value: true }] });
  }

  // ---- editor (full page, like cPanel's editor tab)
  async function editor(root, p) {
    const r = await rpc('files.read', { path: p });
    if (r.binary) { root.append(html('<div class="alert err">This file is binary and cannot be edited.</div>')); return; }
    let mtime = r.mtime; let saved = r.content;
    const el = html(`<div class="panel"><div class="pb">
      <div class="editor-bar"><span class="path"></span><span class="state small muted"></span>
        <button class="btn primary" data-a="save">Save Changes</button><button class="btn" data-a="close">Close</button></div>
      <textarea class="editor" spellcheck="false" wrap="off"></textarea></div></div>`);
    $('.path', el).textContent = p;
    const ta = $('textarea', el); ta.value = r.content;
    const state = $('.state', el);
    const dirty = () => { state.textContent = ta.value !== saved ? 'Unsaved changes' : ''; };
    ta.addEventListener('input', dirty);
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') { e.preventDefault(); const s = ta.selectionStart; ta.setRangeText('\t', s, ta.selectionEnd, 'end'); dirty(); }
      if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); save(); }
    });
    async function save(force = false) {
      try {
        const res = await CP.busy($('[data-a=save]', el), () => rpc('files.write', { path: p, content: ta.value, mtime: force ? undefined : Math.floor(mtime) }));
        mtime = res.mtime; saved = ta.value; dirty(); CP.toast('Saved');
      } catch (e) {
        if (e.status === 409 && await CP.confirm('File changed', 'This file was changed by something else since you opened it. Overwrite those changes?', { label: 'Overwrite', danger: true })) await save(true);
        else if (e.status !== 409) CP.fail(e);
      }
    }
    $('[data-a=save]', el).onclick = () => save();
    $('[data-a=close]', el).onclick = async () => {
      if (ta.value !== saved && !await CP.confirm('Unsaved changes', 'Close without saving your changes?', { label: 'Close', danger: true })) return;
      CP.go('file_manager', { dir: parent(p) });
    };
    root.append(el); ta.focus();
  }

  // ---------------------------------------------------------------- Images
  CP.views.images = async (root, params) => {
    const tools = html(`<div class="choice">
      <button data-t="thumb"><b>Thumbnailer</b>Make smaller copies of every image in a folder.</button>
      <button data-t="scale"><b>Scaler</b>Resize one image.</button>
      <button data-t="convert"><b>Converter</b>Change an image's file type (jpg, png, gif, webp…).</button></div>`);
    const area = html('<div class="panel hidden"><div class="ph"></div><div class="pb"></div></div>');
    root.append(html('<p class="lead">Manage the images in your account: build thumbnails, resize and convert.</p>'), tools, html('<br>'), area);
    const show = (t) => {
      area.classList.remove('hidden');
      const pb = $('.pb', area); pb.innerHTML = '';
      if (t === 'thumb') {
        $('.ph', area).textContent = 'Thumbnailer';
        const f = html(`<form><label class="f"><span>Folder</span><input type="text" name="path" value="/public_html" class="mono"></label>
          <label class="f"><span>Scale (percent of the original size)</span><input type="number" name="percent" min="1" max="100" value="25"></label>
          <p class="small muted">Thumbnails are saved in a "thumbnails" folder inside the folder you choose, named tn_&lt;image&gt;.</p>
          <div class="btn-row"><button class="btn primary">Thumbnail Images</button></div></form>`);
        f.onsubmit = async (e) => { e.preventDefault(); const d = CP.formData(f); try { const r = await CP.busy($('button', f), () => rpc('images.thumbnails', { path: d.path, percent: Number(d.percent) })); CP.toast(`${r.count} thumbnail(s) created in ${r.path}`); } catch (er) { CP.showError(f, er); } };
        pb.append(f);
      } else if (t === 'scale') {
        $('.ph', area).textContent = 'Scaler';
        const f = html(`<form><label class="f"><span>Image</span><div class="input-group"><input type="text" name="path" class="mono" placeholder="/public_html/photo.jpg"><button type="button" class="btn load">Load</button></div></label>
          <div class="dims hidden"><p class="small muted cur"></p>
          <div class="grid2"><label class="f"><span>Width (px)</span><input type="number" name="width" min="1"></label><label class="f"><span>Height (px)</span><input type="number" name="height" min="1"></label></div>
          <label class="check f"><input type="checkbox" name="lock" checked> Keep the aspect ratio</label>
          <label class="check f"><input type="checkbox" name="keepOld" checked> Keep a copy of the old image (as &lt;name&gt;.orig)</label>
          <div class="btn-row"><button class="btn primary">Scale Image</button></div></div></form>`);
        let ratio = 1;
        const w = $('[name=width]', f); const h = $('[name=height]', f); const lock = $('[name=lock]', f);
        w.oninput = () => { if (lock.checked) h.value = Math.max(1, Math.round(w.value / ratio)); };
        h.oninput = () => { if (lock.checked) w.value = Math.max(1, Math.round(h.value * ratio)); };
        $('.load', f).onclick = async () => {
          try { const r = await rpc('images.info', { path: $('[name=path]', f).value }); ratio = r.width / r.height; w.value = r.width; h.value = r.height; $('.cur', f).textContent = `Current size: ${r.width} × ${r.height} (${r.format})`; $('.dims', f).classList.remove('hidden'); } catch (er) { CP.showError(f, er); }
        };
        f.onsubmit = async (e) => { e.preventDefault(); const d = CP.formData(f); try { const r = await CP.busy($('.btn.primary', f), () => rpc('images.scale', { path: d.path, width: Number(d.width), height: Number(d.height), keepOld: d.keepOld })); CP.toast(`Scaled to ${r.width} × ${r.height}`); } catch (er) { CP.showError(f, er); } };
        pb.append(f);
        if (params.path) { $('[name=path]', f).value = params.path; $('.load', f).click(); }
      } else {
        $('.ph', area).textContent = 'Converter';
        const f = html(`<form><label class="f"><span>Image</span><input type="text" name="path" class="mono" placeholder="/public_html/photo.png"></label>
          <label class="f"><span>Convert to</span><select name="format">${['jpg', 'png', 'gif', 'webp', 'bmp', 'tiff'].map((x) => `<option>${x}</option>`).join('')}</select></label>
          <p class="small muted">The converted copy is saved next to the original.</p>
          <div class="btn-row"><button class="btn primary">Convert</button></div></form>`);
        f.onsubmit = async (e) => { e.preventDefault(); try { const r = await CP.busy($('button', f), () => rpc('images.convert', CP.formData(f))); CP.toast(`Saved ${r.path || 'the converted image'}`); } catch (er) { CP.showError(f, er); } };
        pb.append(f);
      }
    };
    for (const b of $$('button[data-t]', tools)) b.onclick = () => show(b.dataset.t);
    if (params.path) show('scale');
  };

  // ---------------------------------------------------------------- Directory Privacy
  CP.views.directory_privacy = async (root, params) => {
    if (params.path) return privacyEdit(root, params.path);
    const dir = params.dir || '/public_html';
    const [items, prot] = await Promise.all([rpc('files.list', { path: dir, hidden: false }), rpc('privacy.list')]);
    const protectedSet = new Set(prot.map((p) => p.path));
    root.append(html('<p class="lead">Password-protect folders of your site. Visitors must log in with a user name and password you create.</p>'));
    const up = dir === '/' ? '' : `<a href="#/directory_privacy?${new URLSearchParams({ dir: parent(dir) })}">${icon('up')} Up one level</a> · `;
    root.append(html(`<p class="small">${up}Folder: <span class="mono">${esc(dir)}</span></p>`));
    const rows = [{ name: '.', path: dir }, ...items.items.filter((i) => i.type === 'dir').map((i) => ({ name: i.name, path: join(dir, i.name) }))];
    root.append(CP.table({
      columns: [
        { key: 'name', label: 'Name', render: (r) => (r.name === '.' ? `<span class="muted">(this folder)</span>` : `<a href="#/directory_privacy?${new URLSearchParams({ dir: r.path })}">${icon('folder')} ${esc(r.name)}</a>`) },
        { key: 'p', label: 'Protected', sort: false, render: (r) => (protectedSet.has(r.path) ? '<span class="badge ok">Yes</span>' : '<span class="muted">No</span>') },
        { key: 'a', label: 'Actions', sort: false, render: (r) => CP.actions([{ label: 'Edit', icon: 'edit', onClick: () => CP.go('directory_privacy', { path: r.path }) }]) },
      ],
      rows,
    }));
    if (prot.length) {
      root.append(html('<h3 class="section-title">All protected folders</h3>'));
      root.append(CP.table({ columns: [{ key: 'path', label: 'Folder', render: (r) => `<a href="#/directory_privacy?${new URLSearchParams({ path: r.path })}" class="mono">${esc(r.path)}</a>` }, { key: 'name', label: 'Name' }, { key: 'users', label: 'Users', render: (r) => r.users.length }], rows: prot }));
    }
    return undefined;
  };
  async function privacyEdit(root, p) {
    const draw = async () => {
      const d = await rpc('privacy.get', { path: p });
      root.innerHTML = '';
      root.append(html(`<p class="small"><a href="#/directory_privacy?${new URLSearchParams({ dir: p })}">← Go Back</a> · Folder: <span class="mono">${esc(p)}</span></p>`));
      const sec = html(`<form class="panel"><div class="ph">Security Settings</div><div class="pb">
        <label class="check f"><input type="checkbox" name="enabled" ${d.enabled ? 'checked' : ''}> Password protect this directory</label>
        <label class="f"><span>Enter a name for the protected directory</span><input type="text" name="name" value="${esc(d.name || 'Protected')}"><span class="f-help">Shown in the browser's login prompt.</span></label>
        <div class="btn-row"><button class="btn primary">Save</button></div></div></form>`);
      sec.onsubmit = async (e) => { e.preventDefault(); const f = CP.formData(sec); try { await CP.busy($('button', sec), () => rpc('privacy.set', { path: p, enabled: f.enabled, name: f.name })); CP.toast(f.enabled ? 'The folder is now protected' : 'Protection removed'); draw(); } catch (er) { CP.showError(sec, er); } };
      const uf = html(`<form class="panel"><div class="ph">Create User</div><div class="pb">
        <label class="f"><span>Username</span><input type="text" name="user" autocomplete="off"></label><div class="pw"></div>
        <div class="btn-row"><button class="btn primary">Save</button></div></div></form>`);
      $('.pw', uf).append(CP.passwordField('password', 'New Password'));
      uf.onsubmit = async (e) => { e.preventDefault(); CP.clearErrors(uf); const f = CP.formData(uf); try { CP.checkConfirm(uf); await CP.busy($('.btn.primary', uf), () => rpc('privacy.addUser', { path: p, user: f.user, password: f.password })); CP.toast(`User ${f.user} saved`); draw(); } catch (er) { CP.showError(uf, er); } };
      const ul = html('<div class="panel"><div class="ph">Authorized Users</div><div class="pb"></div></div>');
      $('.pb', ul).append(CP.table({
        columns: [{ key: 'u', label: 'User' }, { key: 'a', label: '', sort: false, render: (r) => CP.actions([{ label: 'Delete', icon: 'trash', cls: 'danger', onClick: async () => { if (await CP.confirm('Delete User', `Remove ${esc(r.u)}?`, { label: 'Delete', danger: true })) { try { await rpc('privacy.removeUser', { path: p, user: r.u, remove: true }); draw(); } catch (er) { CP.fail(er); } } } }]) }],
        rows: d.users.map((u) => ({ u })), empty: 'No users yet.',
      }));
      root.append(sec, uf, ul);
    };
    await draw();
  }

  // ---------------------------------------------------------------- Disk Usage
  CP.views.disk_usage = async (root, params) => {
    const r = await rpc('disk.usage', { path: params.dir || '/' });
    const total = r.total + r.databases.reduce((s, d) => s + d.size, 0);
    root.append(html(`<div class="panel"><div class="pb"><dl class="kv">
      <dt>Disk space used</dt><dd>${CP.bytes(r.used)} of ${r.quota === null ? 'unlimited' : CP.bytes(r.quota)}</dd>
      <dt>Files in ${esc(r.path)}</dt><dd>${CP.bytes(r.total)}</dd>
      <dt>Databases</dt><dd>${CP.bytes(r.databases.reduce((s, d) => s + d.size, 0))}</dd></dl>
      <p class="small muted">Account usage is measured every 30 minutes, so it can lag behind recent changes.</p></div></div>`));
    if (r.quota) { const m = CP.meter(r.used, r.quota); root.lastChild.querySelector('.pb').prepend(m); }
    const p = html(`<div class="panel"><div class="ph">${r.path === '/' ? 'Home directory' : esc(r.path)}</div><div class="pb bars"></div></div>`);
    const bars = $('.bars', p);
    if (r.path !== '/') bars.append(html(`<p><a href="#/disk_usage?${new URLSearchParams({ dir: parent(r.path) })}">${icon('up')} Up one level</a></p>`));
    const max = Math.max(1, ...r.items.map((i) => i.size));
    for (const it of r.items) {
      const row = html(`<div class="bar-row"><span>${it.dir ? `<a href="#/disk_usage?${new URLSearchParams({ dir: join(r.path, it.name) })}">${icon('folder')} ${esc(it.name)}</a>` : `${icon('file')} ${esc(it.name)}`}</span><span></span><span class="right">${CP.bytes(it.size)}</span></div>`);
      const m = CP.meter(it.size, max); m.classList.remove('err', 'warn'); row.children[1].append(m);
      bars.append(row);
    }
    if (!r.items.length) bars.append(html('<p class="muted">This folder is empty.</p>'));
    root.append(p);
    if (r.path === '/' && r.databases.length) {
      const dp = html('<div class="panel"><div class="ph">Databases</div><div class="pb bars"></div></div>');
      for (const d of r.databases) { const row = html(`<div class="bar-row"><span>${icon('database')} ${esc(d.name)}</span><span></span><span class="right">${CP.bytes(d.size)}</span></div>`); const m = CP.meter(d.size, Math.max(1, total)); m.classList.remove('err', 'warn'); row.children[1].append(m); $('.bars', dp).append(row); }
      root.append(dp);
    }
  };
}());
