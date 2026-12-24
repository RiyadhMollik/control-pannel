'use strict';
// Hosting panel: File and Directory Restoration, Dynamic DNS.
(function () {
  const { $, esc, html, rpc } = CP;

  CP.views.file_restoration = async (root) => {
    const dates = await rpc('frestore.dates');
    if (!dates.length) { root.append(html('<div class="alert info"><div>There is no server backup of your account yet. Your hosting provider sets the backup schedule.</div></div>')); return; }
    const box = html(`<div class="panel"><div class="ph">Backup</div><div class="pb"><label class="f"><span>Backup date</span><select>${dates.map((d) => `<option value="${esc(d.date)}">${esc(CP.date(d.time))} (${esc(CP.bytes(d.size))})</option>`).join('')}</select></label></div></div>`);
    const files = html('<div class="panel"><div class="ph">Files and Folders</div><div class="pb"></div></div>'); root.append(box, files);
    const show = async () => {
      const date = $('select', box).value; const b = $('.pb', files); b.innerHTML = '<div class="loading"><span class="spinner"></span></div>';
      try { const first = await rpc('frestore.list', { date }); b.innerHTML = ''; b.append(CP.backupBrowser({ first, list: (path) => rpc('frestore.list', { date, path }), restore: (paths) => rpc('frestore.restore', { date, paths }) })); } catch (e) { b.innerHTML = `<div class="alert err">${esc(e.message)}</div>`; }
    };
    $('select', box).onchange = show; await show();
  };

  CP.views.dynamic_dns = async (root) => {
    const d = await rpc('ddns.list');
    root.append(html('<p class="lead">Give a computer with a changing IP address a fixed name. The computer opens a secret link now and then, and the name follows its address.</p>'));
    if (!d.zones.length) { root.append(html('<div class="alert info"><div>None of your domains has its DNS on this server, so dynamic names cannot be created.</div></div>')); return; }
    const showLink = (r) => {
      const url = `${location.origin}${r.path}`;
      return CP.modal({ title: `Update link for ${r.host}`, wide: true, body: html(`<div><div class="alert warn"><div>Copy this link now. It is shown only once. Anyone who has it can change the address of ${esc(r.host)}.</div></div><input type="text" readonly class="mono" value="${esc(url)}" aria-label="Update link">
        <p>Opening the link sets the name to the address of the computer that opens it. To set a certain address, add <code>?ip=192.0.2.10</code>. A cron job on the computer could run every 10 minutes:</p><pre class="log">curl -fsS '${esc(url)}'</pre></div>`), buttons: [{ label: 'Done', cls: 'primary', value: true }] });
    };
    const f = html(`<form class="panel"><div class="ph">Create a Dynamic Name</div><div class="pb"><div class="f"><span class="f-label">Name</span><div class="input-group"><input type="text" name="host" placeholder="home" aria-label="Name" spellcheck="false" autocapitalize="none"><span class="addon">.</span><select aria-label="Domain">${d.zones.map((z) => `<option>${esc(z)}</option>`).join('')}</select></div></div>
      <label class="f"><span>Description</span><input type="text" name="description" maxlength="100"></label><div class="btn-row"><button class="btn primary" type="submit">Create</button></div></div></form>`);
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault(); CP.clearErrors(f); const v = CP.formData(f);
      try { const r = await CP.busy($('button', f), () => rpc('ddns.create', { host: `${v.host.trim()}.${$('select', f).value}`, description: v.description })); await showLink(r); CP.route(); } catch (e) { CP.showError(f, e); }
    });
    const act = (title, text, label, danger, fn) => async () => { if (!(await CP.confirm(title, text, { label, danger }))) return; try { await fn(); CP.route(); } catch (e) { CP.fail(e); } };
    const box = html('<div class="panel"><div class="ph">Your Dynamic Names</div><div class="pb flush"></div></div>');
    $('.pb', box).append(CP.table({ rows: d.hosts, empty: 'No dynamic names yet.', columns: [{ key: 'host', label: 'Name', render: (h) => `<b>${esc(h.host)}</b>${h.description ? `<br><span class="small muted">${esc(h.description)}</span>` : ''}` }, { key: 'records', label: 'Address', sort: false, render: (h) => esc(h.records.map((r) => r.value).join(', ') || 'not set yet') },
      { key: 'last_time', label: 'Last Update', render: (h) => esc(h.last_time ? CP.date(h.last_time) : 'never') }, { key: 'updates', label: 'Changes' },
      { key: 'x', label: '', sort: false, cls: 'actions', render: (h) => CP.actions([{ label: 'New Link', onClick: act('Create a new link', `The current update link of <b>${esc(h.host)}</b> stops working. Continue?`, 'Create New Link', false, async () => showLink(await rpc('ddns.renew', { id: h.id }))) },
        { label: 'Delete', cls: 'danger', onClick: act('Delete dynamic name', `Delete <b>${esc(h.host)}</b> and its DNS records?`, 'Delete', true, () => rpc('ddns.delete', { id: h.id })) }]) }] }));
    root.append(f, box);
  };
}());
