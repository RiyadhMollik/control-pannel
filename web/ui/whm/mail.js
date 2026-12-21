'use strict';
// Admin panel Email: Mail Queue Manager, Mail Delivery Reports, Mail Configuration.
(function () {
  const { $, esc, html, rpc, icon } = CP;
  const STATUS = { sent: 'ok', deferred: 'warn', bounced: 'err', rejected: 'err' };

  // ---------------------------------------------------------------- Mail Queue Manager
  CP.views.mail_queue = async (root) => {
    const selected = new Set();
    const bar = html(`<form class="btn-row"><input type="search" name="q" placeholder="Sender, recipient or reason" style="max-width:280px">
      <button class="btn primary">Search</button><span class="spacer"></span>
      <button type="button" class="btn" data-a="deliver">Deliver Selected</button><button type="button" class="btn" data-a="hold">Hold</button>
      <button type="button" class="btn" data-a="release">Release</button><button type="button" class="btn danger" data-a="delete">Delete Selected</button>
      <button type="button" class="btn" data-flush>${icon('refresh')} Deliver All Now</button></form>`);
    const t = CP.table({
      empty: 'The mail queue is empty.',
      columns: [
        { key: 'sel', label: '', sort: false, render: (m) => `<input type="checkbox" data-id="${esc(m.id)}" ${selected.has(m.id) ? 'checked' : ''} aria-label="Select ${esc(m.id)}">` },
        { key: 'id', label: 'Queue ID', render: (m) => `<a href="#" class="mono" data-view="${esc(m.id)}">${esc(m.id)}</a>` },
        { key: 'queue', label: 'Queue', render: (m) => `<span class="badge ${m.queue === 'hold' ? 'warn' : ''}">${esc(m.queue)}</span>` },
        { key: 'time', label: 'Arrived', render: (m) => CP.date(m.time) },
        { key: 'from', label: 'Sender', render: (m) => esc(m.from || '<>') },
        { key: 'to', label: 'Recipients', render: (m) => m.to.map(esc).join('<br>') },
        { key: 'size', label: 'Size', render: (m) => CP.bytes(m.size) },
        { key: 'reason', label: 'Reason', render: (m) => `<span class="small">${esc(m.reason)}</span>` },
      ],
      rows: [],
    });
    const load = async () => { selected.clear(); t.update(await rpc('mailq.list', { q: CP.formData(bar).q || '' })); };
    bar.onsubmit = (e) => { e.preventDefault(); load().catch(CP.fail); };
    bar.addEventListener('click', async (e) => {
      const a = e.target.closest('[data-a]'); const f = e.target.closest('[data-flush]');
      try {
        if (f) { await CP.busy(f, () => rpc('mailq.flush')); CP.toast('Delivery of all queued mail started'); setTimeout(() => load().catch(CP.fail), 1500); }
        if (a) {
          if (!selected.size) return CP.toast('Select messages first', 'err');
          if (a.dataset.a === 'delete' && !await CP.confirm('Delete Messages', `Delete ${selected.size} queued message(s)? They will not be delivered.`, { label: 'Delete', danger: true })) return undefined;
          await rpc('mailq.action', { ids: [...selected], action: a.dataset.a }); CP.toast('Done'); await load();
        }
      } catch (er) { CP.fail(er); }
      return undefined;
    });
    t.addEventListener('change', (e) => { const id = e.target.dataset.id; if (id) { if (e.target.checked) selected.add(id); else selected.delete(id); } });
    t.addEventListener('click', async (e) => {
      const v = e.target.closest('[data-view]'); if (!v) return;
      e.preventDefault();
      try { const r = await rpc('mailq.view', { id: v.dataset.view }); CP.modal({ title: `Message ${v.dataset.view}`, wide: true, body: html(`<pre class="log">${esc(r.text)}</pre>`), buttons: [{ label: 'Close', value: true }] }); } catch (er) { CP.fail(er); }
    });
    root.append(html('<p class="lead">Messages waiting to be delivered. Mail that cannot be delivered is retried until it expires.</p>'), bar, t);
    await load();
  };

  // ---------------------------------------------------------------- Mail Delivery Reports
  CP.views.mail_delivery = async (root) => {
    const bar = html(`<form class="btn-row"><input type="search" name="q" placeholder="Address, IP or text" style="max-width:260px">
      <select name="status"><option value="all">All results</option><option value="sent">Delivered</option><option value="deferred">Deferred</option><option value="bounced">Bounced</option><option value="rejected">Rejected</option></select>
      <button class="btn primary">Run Report</button></form>`);
    const t = CP.table({
      empty: 'No deliveries found.',
      columns: [
        { key: 'status', label: 'Result', render: (r) => `<span class="badge ${STATUS[r.status] || ''}">${esc(r.status)}</span>` },
        { key: 'time', label: 'Time', render: (r) => CP.date(r.time) },
        { key: 'from', label: 'Sender', render: (r) => `${esc(r.from || '<>')}${r.user ? `<br><span class="small muted">auth: ${esc(r.user)}</span>` : ''}` },
        { key: 'to', label: 'Recipient', render: (r) => `${esc(r.to)}${r.origTo && r.origTo !== r.to ? `<br><span class="small muted">for ${esc(r.origTo)}</span>` : ''}` },
        { key: 'client', label: 'Client', render: (r) => `<span class="mono small">${esc(r.client || '')}</span>` },
        { key: 'result', label: 'Details', render: (r) => `<span class="small">${esc(r.result)}</span>` },
      ],
      rows: [],
    });
    const load = async () => { try { t.update(await rpc('maillog.search', CP.formData(bar))); } catch (e) { CP.fail(e); } };
    bar.onsubmit = (e) => { e.preventDefault(); load(); };
    root.append(html('<p class="lead">Every delivery attempt and rejection recorded by the mail server.</p>'), bar, t);
    await load();
  };

  // ---------------------------------------------------------------- Mail Configuration
  CP.views.mail_config = async (root) => {
    const d = await rpc('mailconf.get');
    if (!d.installed) root.append(html('<div class="alert warn">The mail server is not installed. Run the installer again to set it up.</div>'));
    root.append(html(`<div class="panel"><div class="ph">Mail Services</div><div class="pb"><table class="t"><tbody>
      ${Object.entries(d.services).map(([k, s]) => `<tr><td><b>${esc(k)}</b></td><td>${s === 'active' ? '<span class="badge ok">up</span>' : `<span class="badge err">${esc(s || 'down')}</span>`}</td></tr>`).join('')}
      </tbody></table><p class="small muted">Restart services from Restart Services.</p></div></div>`));
    const f = html(`<form class="panel"><div class="ph">Limits</div><div class="pb">
      <label class="f"><span>Maximum message size (MB)</span><input type="number" name="messageSizeMb" min="1" max="500" value="${d.config.messageSizeMb}"></label>
      <label class="f"><span>Keep undeliverable mail in the queue for (days)</span><input type="number" name="queueLifetimeDays" min="1" max="30" value="${d.config.queueLifetimeDays}"></label>
      <p class="small muted">The hourly sending limit of each account is set in its package (Max Hourly Email).</p>
      <div class="btn-row"><button class="btn primary">Save</button></div></div></form>`);
    f.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(f); const v = CP.formData(f);
      try { await CP.busy($('.btn.primary', f), () => rpc('mailconf.set', { messageSizeMb: Number(v.messageSizeMb), queueLifetimeDays: Number(v.queueLifetimeDays) })); CP.toast('Saved'); } catch (er) { CP.showError(f, er); }
    };
    root.append(f);
  };
}());
