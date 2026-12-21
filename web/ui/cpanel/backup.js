'use strict';
// Hosting panel Backup and Backup Wizard.
(function () {
  const { $, esc, html, rpc, icon } = CP;

  // Shared pieces, used by both pages.
  function fullPanel(sum) {
    const p = html(`<div class="panel"><div class="ph">Full Backup</div><div class="pb">
      <p>A full backup holds your home directory, databases and account settings. It cannot be restored here: ask your hosting provider, who can restore it in the admin panel.</p>
      <div class="btn-row"><button class="btn primary">Generate a Full Backup</button></div>
      <p class="small muted">The backup is saved in your home directory, where it counts towards your disk quota.</p>
      <div class="list"></div></div></div>`);
    const list = $('.list', p);
    const draw = (items) => {
      list.innerHTML = '';
      if (!items.length) { list.append(html('<p class="muted">No full backups yet.</p>')); return; }
      list.append(html('<h4>Backups available for download</h4>'));
      for (const f of items) {
        const row = html(`<p><a href="#">${icon('download')} ${esc(f.name)}</a> <span class="muted small">(${CP.bytes(f.size)}, ${esc(new Date(f.mtime).toLocaleString())})</span></p>`);
        $('a', row).onclick = (e) => { e.preventDefault(); CP.download('files.download', { path: `/${f.name}` }); };
        list.append(row);
      }
    };
    draw(sum.full);
    $('button', p).onclick = async (e) => {
      try {
        await CP.busy(e.currentTarget, () => rpc('backup.generateFull'));
        CP.toast('Your full backup is ready');
        draw((await rpc('backup.summary')).full);
      } catch (er) { CP.fail(er); }
    };
    return p;
  }
  function homeDownload() {
    const p = html(`<div class="panel"><div class="ph">Download a Home Directory Backup</div><div class="pb">
      <p>All the files in your home directory, as a .tar.gz archive.</p><div class="btn-row"><button class="btn">${icon('download')} Home Directory</button></div></div></div>`);
    $('button', p).onclick = () => CP.download('files.homeArchive', {});
    return p;
  }
  function dbDownload(sum) {
    const p = html('<div class="panel"><div class="ph">Download a MySQL Database Backup</div><div class="pb"></div></div>');
    $('.pb', p).append(CP.table({
      columns: [{ key: 'name', label: 'Databases', render: (r) => {
        const a = html(`<a href="#">${icon('download')} ${esc(r.name)}</a>`);
        a.onclick = (e) => { e.preventDefault(); CP.download('backup.dbDownload', { db: r.name }); };
        return a;
      } }, { key: 'size', label: 'Size', render: (r) => CP.bytes(r.size) }],
      rows: sum.databases, empty: 'You have no databases.',
    }));
    return p;
  }
  function uploader(title, text, accept, op, argsOf, extra) {
    const p = html(`<form class="panel"><div class="ph">${esc(title)}</div><div class="pb"><p>${text}</p><div class="extra"></div>
      <input type="file" accept="${accept}"><div class="progress hidden"><i></i></div>
      <div class="btn-row"><button class="btn primary">${icon('upload')} Upload</button></div></div></form>`);
    if (extra) $('.extra', p).append(extra);
    p.onsubmit = async (e) => {
      e.preventDefault();
      const file = $('input[type=file]', p).files[0];
      if (!file) { CP.toast('Choose a file first', 'err'); return; }
      const bar = $('.progress', p); bar.classList.remove('hidden');
      try {
        await CP.busy($('button', p), () => CP.upload(op, argsOf(file, p), file, (x) => CP.setWidth($('i', bar), x * 100)));
        CP.toast(`Restored from ${file.name}`); p.reset();
      } catch (er) { CP.fail(er); } finally { bar.classList.add('hidden'); CP.setWidth($('i', bar), 0); }
    };
    return p;
  }
  const homeRestore = () => uploader('Restore a Home Directory Backup', 'Upload a .tar.gz of your home directory. Files in the archive replace the files with the same names.',
    '.gz,.tgz,application/gzip', 'files.homeRestore', () => ({}));
  function dbRestore(sum, prefix) {
    const extra = html(`<label class="f"><span>Database</span><input type="text" name="db" list="cp-dbs" class="mono" placeholder="${esc(prefix)}name">
      <datalist id="cp-dbs">${sum.databases.map((d) => `<option value="${esc(d.name)}">`).join('')}</datalist>
      <span class="f-help">Filled in from the file name. A database that does not exist yet is created.</span></label>`);
    const p = uploader('Restore a MySQL Database Backup', 'Upload a .sql or .sql.gz file. Its statements run against the database below only.',
      '.sql,.gz', 'backup.dbRestore', (_f, form) => ({ db: $('[name=db]', form).value.trim() }), extra);
    $('input[type=file]', p).addEventListener('change', (e) => {
      const f = e.target.files[0]; const dbI = $('[name=db]', p);
      if (f && !dbI.value) dbI.value = f.name.replace(/\.gz$/, '').replace(/\.sql$/, '');
    });
    return p;
  }

  // ---------------------------------------------------------------- Backup
  CP.views.backup = async (root, _p, _s, acct) => {
    const sum = await rpc('backup.summary');
    root.append(html('<p class="lead">Download a copy of your files and databases, or restore them from a copy.</p>'), fullPanel(sum),
      html('<h3 class="section-title">Account Backups</h3>'), homeDownload(), dbDownload(sum),
      html('<h3 class="section-title">Restore</h3>'), homeRestore(), dbRestore(sum, `${acct.username}_`));
  };

  // ---------------------------------------------------------------- Backup Wizard
  CP.views.backup_wizard = async (root, _p, _s, acct) => {
    const sum = await rpc('backup.summary');
    const st = { step: 1, mode: null };
    const steps = html('<div class="wizard-steps"><div>1. Back Up or Restore</div><div>2. Full or Partial Backup</div><div>3. Download or Restore</div></div>');
    const body = html('<div></div>');
    root.append(steps, body);
    const draw = () => {
      [...steps.children].forEach((s, i) => { s.classList.toggle('on', i + 1 === st.step); s.classList.toggle('done', i + 1 < st.step); });
      body.innerHTML = '';
      const back = html('<p><a href="#">← Go Back</a></p>');
      $('a', back).onclick = (e) => { e.preventDefault(); st.step -= 1; draw(); };
      if (st.step === 1) {
        const c = html(`<div class="choice"><button data-m="backup"><b>Back Up</b>Download a copy of your files or databases.</button>
          <button data-m="restore"><b>Restore</b>Put back files or a database from a copy on your computer.</button></div>`);
        for (const b of c.querySelectorAll('button')) b.onclick = () => { st.mode = b.dataset.m; st.step = 2; draw(); };
        body.append(c);
      } else if (st.step === 2) {
        const c = st.mode === 'backup'
          ? html(`<div class="choice"><button data-k="full"><b>Full Backup</b>Everything: files, databases and settings.</button>
              <button data-k="home"><b>Home Directory</b>Your files only.</button><button data-k="db"><b>MySQL Databases</b>One database at a time.</button></div>`)
          : html(`<div class="choice"><button data-k="home"><b>Home Directory</b>Restore files from a .tar.gz.</button><button data-k="db"><b>MySQL Databases</b>Restore one database from a .sql or .sql.gz.</button></div>`);
        for (const b of c.querySelectorAll('button')) b.onclick = () => { st.kind = b.dataset.k; st.step = 3; draw(); };
        body.append(back, c);
      } else {
        body.append(back);
        if (st.mode === 'backup') body.append(st.kind === 'full' ? fullPanel(sum) : st.kind === 'home' ? homeDownload() : dbDownload(sum));
        else body.append(st.kind === 'home' ? homeRestore() : dbRestore(sum, `${acct.username}_`));
      }
    };
    draw();
  };
}());
