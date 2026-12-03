'use strict';
(() => {
  const { esc, bytes, duration, setBar, api, $ } = CP;

  function drawChart(canvas, history) {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    canvas.width = w * dpr; canvas.height = h * dpr;
    const ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);
    const pad = { l: 34, r: 8, t: 8, b: 18 };
    const cw = w - pad.l - pad.r, ch = h - pad.t - pad.b;
    ctx.font = '11px system-ui'; ctx.fillStyle = '#6b7489'; ctx.strokeStyle = '#e9edf4'; ctx.lineWidth = 1;
    [0, 25, 50, 75, 100].forEach((v) => {
      const y = pad.t + ch - (v / 100) * ch;
      ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
      ctx.fillText(`${v}%`, 2, y + 4);
    });
    ctx.fillText('last 5 min', w - pad.r - 52, h - 4);
    const max = 100; const n = history.length;
    const line = (key, color) => {
      if (n < 2) return;
      ctx.beginPath(); ctx.strokeStyle = color; ctx.lineWidth = 2;
      history.forEach((p, i) => {
        const x = pad.l + (i / (max - 1)) * cw + (max - n) / (max - 1) * cw;
        const y = pad.t + ch - (p[key] / 100) * ch;
        if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      });
      ctx.stroke();
    };
    line('mem', '#ff6c2c'); line('cpu', '#2d6cdf');
  }

  CP.views.dashboard = async (el) => {
    const o = await api('/api/system/overview');
    const memPct = o.memory.used / o.memory.total * 100;
    el.innerHTML = `
      <div class="grid">
        <div class="card stat"><div class="label">CPU usage</div><div class="value" id="d-cpu">${o.cpuPercent}%</div><div class="bar" id="d-cpu-bar"><span></span></div><div class="muted" id="d-load">Load: ${o.loadavg.map((x) => x.toFixed(2)).join(' / ')} · ${o.cpus} cores</div></div>
        <div class="card stat"><div class="label">Memory</div><div class="value" id="d-mem">${memPct.toFixed(0)}%</div><div class="bar" id="d-mem-bar"><span></span></div><div class="muted" id="d-mem-txt">${bytes(o.memory.used)} of ${bytes(o.memory.total)}</div></div>
        <div class="card stat"><div class="label">Swap</div><div class="value">${o.memory.swapTotal ? (o.memory.swapUsed / o.memory.swapTotal * 100).toFixed(0) + '%' : '–'}</div><div class="bar" id="d-swap-bar"><span></span></div><div class="muted">${bytes(o.memory.swapUsed)} of ${bytes(o.memory.swapTotal)}</div></div>
        <div class="card stat"><div class="label">Uptime</div><div class="value" id="d-up">${duration(o.uptime)}</div><div class="muted">${esc(o.hostname)}</div></div>
      </div>
      <div class="card">
        <h2>Live usage <span class="spacer"></span><span class="legend"><span><i class="dot cpu"></i>CPU</span><span><i class="dot mem"></i>Memory</span></span></h2>
        <canvas class="chart" id="d-chart"></canvas>
      </div>
      <div class="grid">
        <div class="card"><h2>Server information</h2><dl class="kv">
          <dt>Hostname</dt><dd>${esc(o.hostname)}</dd>
          <dt>OS</dt><dd>${esc(o.distro || o.platform)}</dd>
          <dt>Kernel</dt><dd>${esc(o.platform)} (${esc(o.arch)})</dd>
          <dt>CPU</dt><dd>${esc(o.cpuModel)} × ${o.cpus}</dd>
          ${o.network.map((n) => `<dt>${esc(n.name)}</dt><dd class="mono">${esc(n.address)}</dd>`).join('')}
        </dl></div>
        <div class="card"><h2>Installed software</h2><table id="d-soft"><tbody><tr><td class="muted">Checking…</td></tr></tbody></table></div>
      </div>
      <div class="card"><h2>Disk usage</h2><div class="table-wrap"><table>
        <thead><tr><th>Mount</th><th>Device</th><th class="num">Used</th><th class="num">Size</th><th>Usage</th></tr></thead>
        <tbody>${o.disks.map((d, i) => `<tr><td class="mono">${esc(d.mount)}</td><td class="mono muted">${esc(d.fs)}</td><td class="num">${bytes(d.used)}</td><td class="num">${bytes(d.size)}</td>
          <td><div class="row"><div class="bar disk-bar" data-i="${i}"><span></span></div><span>${(d.used / d.size * 100).toFixed(0)}%</span></div></td></tr>`).join('')}</tbody>
      </table></div></div>`;
    setBar($('#d-cpu-bar'), o.cpuPercent);
    setBar($('#d-mem-bar'), memPct);
    setBar($('#d-swap-bar'), o.memory.swapTotal ? o.memory.swapUsed / o.memory.swapTotal * 100 : 0);
    el.querySelectorAll('.disk-bar').forEach((b) => { const d = o.disks[b.dataset.i]; b.style.width = '140px'; setBar(b, d.used / d.size * 100); });

    const history = o.history.slice();
    const canvas = $('#d-chart');
    drawChart(canvas, history);

    api('/api/system/software').then((s) => {
      const t = $('#d-soft'); if (!t) return;
      t.innerHTML = `<tbody>${s.map((x) => `<tr><td>${esc(x.name)}</td><td>${x.installed ? `<span class="badge green">installed</span> <span class="muted mono">${esc(x.version)}</span>` : '<span class="badge">not installed</span>'}</td></tr>`).join('')}</tbody>`;
    }).catch(() => {});

    CP.every(3000, async () => {
      if (!canvas.isConnected) return;
      const s = await api('/api/system/stats').catch(() => null); if (!s) return;
      const mp = s.memory.used / s.memory.total * 100;
      $('#d-cpu').textContent = `${s.cpuPercent}%`; setBar($('#d-cpu-bar'), s.cpuPercent);
      $('#d-mem').textContent = `${mp.toFixed(0)}%`; setBar($('#d-mem-bar'), mp);
      $('#d-mem-txt').textContent = `${bytes(s.memory.used)} of ${bytes(s.memory.total)}`;
      $('#d-load').textContent = `Load: ${s.loadavg.map((x) => x.toFixed(2)).join(' / ')} · ${o.cpus} cores`;
      $('#d-up').textContent = duration(s.uptime);
      if (s.point && (!history.length || s.point.t !== history[history.length - 1].t)) { history.push(s.point); if (history.length > 100) history.shift(); }
      drawChart(canvas, history);
    });
  };
})();
