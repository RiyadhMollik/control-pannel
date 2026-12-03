'use strict';
(() => {
  const { esc, bytes, duration, api, $, toast, fail } = CP;

  CP.views.processes = async (el) => {
    let data = { processes: [] };
    let sort = { key: 'cpu', dir: -1 };
    let filter = '';
    let mineOnly = false;

    el.innerHTML = `
      <div class="card">
        <div class="toolbar">
          <input id="p-search" placeholder="Search command, user or PID…" class="grow">
          <label class="row"><input type="checkbox" id="p-mine"> Only my processes</label>
          <span class="spacer"></span>
          <label class="row"><input type="checkbox" id="p-auto" checked> Auto refresh</label>
          <button class="btn" id="p-refresh">↻ Refresh</button>
        </div>
        <div class="table-wrap"><table>
          <thead><tr>
            <th class="sortable" data-k="pid">PID</th><th class="sortable" data-k="user">User</th>
            <th class="sortable num" data-k="cpu">CPU %</th><th class="sortable num" data-k="mem">Mem %</th>
            <th class="sortable num" data-k="rss">RSS</th><th class="sortable num" data-k="elapsed">Running</th>
            <th>Command</th><th></th></tr></thead>
          <tbody id="p-body"></tbody>
        </table></div>
        <p class="muted" id="p-count"></p>
      </div>`;

    function render() {
      const q = filter.toLowerCase();
      const rows = data.processes
        .filter((p) => (!mineOnly || p.mine) && (!q || p.cmd.toLowerCase().includes(q) || p.user.toLowerCase().includes(q) || String(p.pid) === q))
        .sort((a, b) => (a[sort.key] > b[sort.key] ? 1 : a[sort.key] < b[sort.key] ? -1 : 0) * sort.dir);
      const shown = rows.slice(0, 300);
      $('#p-body').innerHTML = shown.map((p) => `<tr>
        <td class="mono">${p.pid}</td><td>${esc(p.user)}</td><td class="num">${p.cpu.toFixed(1)}</td><td class="num">${p.mem.toFixed(1)}</td>
        <td class="num">${bytes(p.rss)}</td><td class="num">${duration(p.elapsed)}</td>
        <td class="mono cmd" title="${esc(p.cmd)}">${esc(p.cmd)}</td>
        <td class="actions">${p.mine && p.pid !== data.panelPid ? `<button class="btn sm" data-kill="${p.pid}">Stop</button> <button class="btn sm danger" data-kill9="${p.pid}">Kill</button>` : (p.pid === data.panelPid ? '<span class="badge blue">this panel</span>' : '')}</td></tr>`).join('');
      $('#p-count').textContent = `${rows.length} processes${rows.length > shown.length ? ` (showing first ${shown.length})` : ''}. Stop sends SIGTERM, Kill sends SIGKILL. You can only signal your own processes.`;
    }
    async function load() { data = await api('/api/processes/list'); if ($('#p-body')) render(); }

    $('#p-search').addEventListener('input', (e) => { filter = e.target.value; render(); });
    $('#p-mine').addEventListener('change', (e) => { mineOnly = e.target.checked; render(); });
    $('#p-refresh').addEventListener('click', () => load().catch(fail));
    el.querySelector('thead').addEventListener('click', (e) => {
      const k = e.target.dataset.k; if (!k) return;
      sort = { key: k, dir: sort.key === k ? -sort.dir : (k === 'user' || k === 'pid' ? 1 : -1) }; render();
    });
    el.addEventListener('click', async (e) => {
      const t = e.target.closest('[data-kill],[data-kill9]'); if (!t) return;
      const pid = Number(t.dataset.kill || t.dataset.kill9); const hard = !!t.dataset.kill9;
      const p = data.processes.find((x) => x.pid === pid);
      if (!(await CP.confirm(hard ? 'Kill process' : 'Stop process', `${hard ? 'Force-kill' : 'Stop'} PID <b>${pid}</b>?<br><code>${esc(p ? p.cmd : '')}</code>`, { ok: hard ? 'Kill' : 'Stop' }))) return;
      try { await api('/api/processes/kill', { pid, signal: hard ? 'SIGKILL' : 'SIGTERM' }); toast(`Signal sent to ${pid}`); setTimeout(load, 500); } catch (err) { fail(err); }
    });
    CP.every(5000, () => { if ($('#p-auto') && $('#p-auto').checked && document.visibilityState === 'visible') load().catch(() => {}); });
    await load();
  };
})();
