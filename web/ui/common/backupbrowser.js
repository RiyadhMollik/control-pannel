'use strict';
// A folder browser over one backup, used by both panels to restore single files and folders.
// CP.backupBrowser({ first, list(path), restore(paths) }) returns an element. `first` and list()
// give { path, items: [{ name, type, size, mtime }], truncated }.
(function () {
  const { $, esc, html } = CP;
  CP.backupBrowser = ({ first, list, restore }) => {
    const el = html('<div><div class="row f"><span class="crumbs"></span></div><div class="tbl"></div><div class="btn-row"><button type="button" class="btn primary go">Restore Selected</button><span class="small muted n" role="status"></span></div></div>');
    const picked = new Set(); // full paths; kept while moving between folders
    const count = () => { $('.n', el).textContent = picked.size ? `${picked.size} selected` : ''; $('.go', el).disabled = !picked.size; };
    const open = async (path) => { try { draw(await list(path)); } catch (e) { CP.fail(e); } };
    function draw(d) {
      const parts = d.path.split('/').filter(Boolean); const crumbs = $('.crumbs', el); crumbs.innerHTML = '';
      ['Home', ...parts].forEach((name, i) => {
        if (i) crumbs.append(' / ');
        if (i === parts.length) { crumbs.append(html(`<b>${esc(name)}</b>`)); return; }
        const b = html(`<button type="button" class="btn link">${esc(name)}</button>`); b.onclick = () => open(`/${parts.slice(0, i).join('/')}`); crumbs.append(b);
      });
      const full = (r) => `${d.path === '/' ? '' : d.path}/${r.name}`;
      const t = CP.table({ rows: d.items, search: d.items.length > 15, empty: 'This folder is empty in the backup.', columns: [
        { key: '_p', label: '', sort: false, render: (r) => { const c = html(`<input type="checkbox" aria-label="Select ${esc(r.name)}">`); c.checked = picked.has(full(r)); c.onchange = () => { if (c.checked) picked.add(full(r)); else picked.delete(full(r)); count(); }; return c; } },
        { key: 'name', label: 'Name', render: (r) => { if (r.type !== 'dir') return `${CP.icon('file')} ${esc(r.name)}`; const b = html(`<button type="button" class="btn link">${CP.icon('folder')} ${esc(r.name)}</button>`); b.onclick = () => open(full(r)); return b; } },
        { key: 'size', label: 'Size', render: (r) => (r.type === 'dir' ? '' : CP.bytes(r.size)) }, { key: 'mtime', label: 'Changed', render: (r) => esc(r.mtime ? CP.date(r.mtime) : '') }] });
      $('.tbl', el).innerHTML = ''; $('.tbl', el).append(t);
      if (d.truncated) $('.tbl', el).append(html('<p class="small muted">Only the first 5,000 entries are shown.</p>'));
      count();
    }
    $('.go', el).onclick = async (e) => {
      const btn = e.currentTarget; const paths = [...picked];
      if (!(await CP.confirm('Restore files', `Put ${paths.length === 1 ? `<b>${esc(paths[0])}</b>` : `<b>${paths.length}</b> items`} back as they were in this backup? Current files with the same names are replaced; other files stay.`, { label: 'Restore', danger: true }))) return;
      try { const r = await CP.busy(btn, () => restore(paths)); picked.clear(); CP.$$('.tbl input[type=checkbox]', el).forEach((c) => { c.checked = false; }); CP.toast(`${r.files} file(s) restored${r.skipped ? `, ${r.skipped} left out` : ''}${r.htaccess && r.htaccess.length ? '. FollowSymLinks was changed to SymLinksIfOwnerMatch in .htaccess, because this server does not allow it' : ''}`); } catch (x) { CP.fail(x); }
      count();
    };
    draw(first); return el;
  };
}());
