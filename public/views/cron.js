'use strict';
(() => {
  const { esc, api, $, modal, toast, fail, busy } = CP;
  const PRESETS = [
    ['*/5 * * * *', 'Every 5 minutes'], ['*/15 * * * *', 'Every 15 minutes'], ['0 * * * *', 'Every hour'],
    ['0 0 * * *', 'Every day at midnight'], ['0 3 * * *', 'Every day at 03:00'], ['0 0 * * 0', 'Every Sunday'],
    ['0 0 1 * *', 'First day of each month'], ['@reboot', 'At startup'],
  ];
  const describe = (s) => (PRESETS.find((p) => p[0] === s) || [])[1] || '';

  function form(job = {}) {
    const [mi, h, d, mo, w] = job.schedule && !job.schedule.startsWith('@') ? job.schedule.split(' ') : ['*', '*', '*', '*', '*'];
    return `<form class="form" id="cron-form">
      <label>Common settings <select id="cron-preset"><option value="">— choose a preset —</option>${PRESETS.map(([v, l]) => `<option value="${esc(v)}" ${job.schedule === v ? 'selected' : ''}>${esc(l)} (${esc(v)})</option>`).join('')}</select></label>
      <div class="cols">
        <label>Minute <input name="mi" value="${esc(mi)}"></label><label>Hour <input name="h" value="${esc(h)}"></label>
        <label>Day <input name="d" value="${esc(d)}"></label><label>Month <input name="mo" value="${esc(mo)}"></label><label>Weekday <input name="w" value="${esc(w)}"></label>
      </div>
      <input type="hidden" name="special" value="${job.schedule && job.schedule.startsWith('@') ? esc(job.schedule) : ''}">
      <label>Command <input name="command" class="mono" required value="${esc(job.command || '')}" placeholder="/usr/bin/php ~/sites/app/cron.php >/dev/null 2>&1"></label>
      <label>Note <small>optional</small><input name="comment" value="${esc(job.comment || '')}"></label>
      <div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">${job.command ? 'Save' : 'Add cron job'}</button></div>
    </form>`;
  }
  function bind(body, onSubmit) {
    const f = $('#cron-form', body);
    $('#cron-preset', body).onchange = (e) => {
      const v = e.target.value; if (!v) return;
      if (v.startsWith('@')) { f.special.value = v; ['mi', 'h', 'd', 'mo', 'w'].forEach((k) => { f[k].value = '*'; }); }
      else { f.special.value = ''; const p = v.split(' '); ['mi', 'h', 'd', 'mo', 'w'].forEach((k, i) => { f[k].value = p[i]; }); }
    };
    ['mi', 'h', 'd', 'mo', 'w'].forEach((k) => f[k].addEventListener('input', () => { f.special.value = ''; }));
    f.onsubmit = (e) => {
      e.preventDefault();
      const schedule = f.special.value || ['mi', 'h', 'd', 'mo', 'w'].map((k) => f[k].value.trim() || '*').join(' ');
      busy(e.submitter, () => onSubmit({ schedule, command: f.command.value, comment: f.comment.value }));
    };
  }

  CP.views.cron = async (el) => {
    const { jobs } = await api('/api/cron/list');
    el.innerHTML = `
      <div class="notice info">Cron jobs run as your Linux user. Times use the server's clock and time zone. Format: <code>minute hour day month weekday command</code>.</div>
      <div class="card"><h2>Current cron jobs <span class="badge">${jobs.length}</span><span class="spacer"></span><button class="btn primary" id="cron-add">+ Add cron job</button></h2>
        <div class="table-wrap"><table><thead><tr><th>Schedule</th><th>Command</th><th>Note</th><th></th></tr></thead>
        <tbody>${jobs.length ? jobs.map((j, i) => `<tr><td class="mono">${esc(j.schedule)}<br><small class="muted">${esc(describe(j.schedule))}</small></td>
          <td class="mono cmd" title="${esc(j.command)}">${esc(j.command)}</td><td>${esc(j.comment)}</td>
          <td class="actions"><button class="btn sm" data-edit="${i}">Edit</button> <button class="btn sm danger" data-del="${i}">Delete</button></td></tr>`).join('')
        : '<tr><td colspan="4" class="muted">No cron jobs yet.</td></tr>'}</tbody></table></div></div>`;

    $('#cron-add').onclick = () => {
      const body = modal.open('Add cron job', form());
      bind(body, async (v) => { await api('/api/cron/add', v); modal.close(); toast('Cron job added'); CP.route(); });
    };
    el.addEventListener('click', async (e) => {
      const t = e.target.closest('[data-edit],[data-del]'); if (!t) return;
      const j = jobs[t.dataset.edit ?? t.dataset.del];
      const ref = { line: j.line, origSchedule: j.schedule, origCommand: j.command };
      if (t.dataset.edit !== undefined) {
        const body = modal.open('Edit cron job', form(j));
        bind(body, async (v) => { await api('/api/cron/update', { ...ref, ...v }); modal.close(); toast('Cron job saved'); CP.route(); });
      } else if (await CP.confirm('Delete cron job', `<code>${esc(j.schedule)} ${esc(j.command)}</code>`, { ok: 'Delete' })) {
        try { await api('/api/cron/delete', ref); toast('Deleted'); CP.route(); } catch (err) { fail(err); }
      }
    });
  };
})();
