'use strict';
(() => {
  const { esc, api, $, fail } = CP;

  CP.views.logs = async (el, start) => {
    const { sources } = await api('/api/logs/sources');
    const groups = [...new Set(sources.map((s) => s.group))];
    const initial = sources.find((s) => s.id === start) ? start : (sources[0] || {}).id;

    el.innerHTML = `
      <div class="card">
        <div class="toolbar">
          <select id="lg-src" class="grow">${groups.map((g) => `<optgroup label="${esc(g)}">${sources.filter((s) => s.group === g).map((s) => `<option value="${esc(s.id)}" ${s.id === initial ? 'selected' : ''}>${esc(s.label)}</option>`).join('')}</optgroup>`).join('')}</select>
          <input id="lg-filter" placeholder="Filter (text match)" class="auto">
          <select id="lg-lines" class="auto">${[100, 300, 1000, 5000].map((n) => `<option ${n === 300 ? 'selected' : ''}>${n}</option>`).join('')}</select>
          <label class="row"><input type="checkbox" id="lg-follow"> Follow</label>
          <button class="btn" id="lg-reload">↻ Reload</button>
        </div>
        <pre class="log tall" id="lg-out">Loading…</pre>
        <p class="muted small" id="lg-info"></p>
      </div>`;

    const out = $('#lg-out');
    async function load() {
      const src = $('#lg-src').value; if (!src) { out.textContent = 'No log sources available.'; return; }
      history.replaceState(null, '', `#/logs/${encodeURIComponent(src)}`);
      try {
        const r = await api(`/api/logs/read?source=${encodeURIComponent(src)}&lines=${$('#lg-lines').value}&filter=${encodeURIComponent($('#lg-filter').value)}`);
        const atBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 40;
        out.textContent = r.lines.length ? r.lines.join('\n') : '(empty)';
        if (atBottom || !out.dataset.loaded) out.scrollTop = out.scrollHeight;
        out.dataset.loaded = '1';
        $('#lg-info').textContent = `${r.lines.length} lines · updated ${new Date().toLocaleTimeString()}`;
      } catch (e) { out.textContent = e.message; }
    }
    $('#lg-src').onchange = () => { delete out.dataset.loaded; load(); };
    $('#lg-lines').onchange = load;
    $('#lg-reload').onclick = load;
    let t; $('#lg-filter').oninput = () => { clearTimeout(t); t = setTimeout(load, 300); };
    CP.every(3000, () => { const f = $('#lg-follow'); if (f && f.checked && document.visibilityState === 'visible') load().catch(fail); });
    await load();
  };
})();
