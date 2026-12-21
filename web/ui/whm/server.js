'use strict';
// Admin panel: Service Status, Server Information, Restart Services, Process Manager, Audit Log.
(function () {
  const { esc, html, rpc, icon } = CP;
  const stateBadge = (s) => (!s.installed ? '<span class="badge">not installed</span>'
    : s.active === 'active' ? '<span class="badge ok">up</span>'
      : s.active === 'activating' || s.active === 'reloading' ? `<span class="badge warn">${esc(s.active)}</span>`
        : `<span class="badge err">${esc(s.active || 'down')}</span>`);

  CP.views.server_status = async (root) => {
    root.append(html('<p class="lead">The status of every service the panel manages.</p>'));
    const panel = html('<div class="panel"><div class="ph">Services</div><div class="pb flush"><div class="loading"><span class="spinner"></span></div></div></div>');
    root.append(panel);
    const draw = async () => {
      const list = await rpc('system.services');
      const t = CP.table({
        columns: [
          { key: 'label', label: 'Service' },
          { key: 'unit', label: 'Unit', render: (r) => `<code>${esc(r.unit)}</code>` },
          { key: 'active', label: 'Status', render: stateBadge },
          { key: 'enabled', label: 'Start at boot', render: (r) => (r.installed ? esc(r.enabled) : '') },
          { key: 'since', label: 'Since', render: (r) => (r.active === 'active' ? esc(r.since) : '') },
        ],
        rows: list,
      });
      const pb = panel.querySelector('.pb'); pb.innerHTML = ''; pb.append(t);
    };
    await draw();
    CP.every(10000, () => draw().catch(() => {}));
  };

  CP.views.server_info = async (root) => {
    const o = await rpc('system.overview');
    const kv = (pairs) => `<dl class="kv">${pairs.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`;
    root.append(html(`<div class="grid2">
      <div class="panel"><div class="ph">${icon('server')} System</div><div class="pb">${kv([
      ['Hostname', o.hostname], ['Operating system', o.distro], ['Kernel', o.kernel], ['Architecture', o.arch],
      ['Uptime', CP.duration(o.uptime)], ['Shared IP', o.ip]])}</div></div>
      <div class="panel"><div class="ph">${icon('pulse')} Processor and memory</div><div class="pb">${kv([
      ['Processor', o.cpuModel || ''], ['Cores', o.cpus], ['CPU use', `${o.cpuPercent}%`], ['Load average', o.loadavg.map((x) => x.toFixed(2)).join(', ')],
      ['Memory', `${CP.bytes(o.memory.used)} of ${CP.bytes(o.memory.total)}`], ['Swap', `${CP.bytes(o.memory.swapUsed)} of ${CP.bytes(o.memory.swapTotal)}`]])}</div></div></div>`));
    const disks = html('<div class="panel"><div class="ph">Disks</div><div class="pb flush"></div></div>');
    disks.querySelector('.pb').append(CP.table({
      columns: [
        { key: 'mount', label: 'Mount' }, { key: 'fs', label: 'Device' },
        { key: 'size', label: 'Size', render: (r) => CP.bytes(r.size) }, { key: 'used', label: 'Used', render: (r) => CP.bytes(r.used) },
        { key: 'avail', label: 'Free', render: (r) => CP.bytes(r.avail) },
        { key: 'pct', label: 'Usage', sort: false, render: (r) => { const d = html('<div></div>'); d.append(CP.meter(r.used, r.size)); return d; } },
      ],
      rows: o.disks,
    }));
    root.append(disks);
  };

  CP.views.restart_services = async (root) => {
    root.append(html('<p class="lead">Restart a service after changing its configuration, or if it stops responding.</p>'));
    const list = (await rpc('system.services')).filter((s) => s.installed);
    const panel = html('<div class="panel"><div class="pb flush"></div></div>'); root.append(panel);
    const t = CP.table({
      columns: [
        { key: 'label', label: 'Service' },
        { key: 'active', label: 'Status', render: stateBadge },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (s) => CP.actions([
          { label: 'Restart', icon: 'restart', onClick: async (ev) => {
            if (s.unit === 'cp-web' && !await CP.confirm('Restart the panel?', 'Your browser will lose its connection for a few seconds.')) return;
            try { await CP.busy(ev.currentTarget, () => rpc('system.service', { unit: s.unit, action: 'restart' })); CP.toast(`${s.label} restarted`); } catch (e) { CP.fail(e); }
          } },
          s.active !== 'active' ? { label: 'Start', onClick: async (ev) => {
            try { await CP.busy(ev.currentTarget, () => rpc('system.service', { unit: s.unit, action: 'start' })); CP.toast(`${s.label} started`); CP.route && CP.route(); } catch (e) { CP.fail(e); }
          } } : null,
        ]) },
      ],
      rows: list,
    });
    panel.querySelector('.pb').append(t);
  };

  CP.views.process_manager = async (root) => {
    const panel = html('<div class="panel"><div class="pb flush"></div></div>'); root.append(panel);
    const rows = await rpc('system.processes');
    const t = CP.table({
      search: true, searchKeys: ['user', 'cmd', 'pid'],
      columns: [
        { key: 'pid', label: 'PID' }, { key: 'user', label: 'Owner' },
        { key: 'cpu', label: 'CPU %' }, { key: 'mem', label: 'Mem %' },
        { key: 'elapsed', label: 'Running', render: (r) => CP.duration(r.elapsed) },
        { key: 'cmd', label: 'Command', render: (r) => `<code>${esc(r.cmd.length > 120 ? `${r.cmd.slice(0, 120)}…` : r.cmd)}</code>` },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (r) => CP.actions([{ label: 'Kill', cls: 'link danger-text', onClick: async () => {
          if (!await CP.confirm('Kill process', `Send SIGTERM to process ${r.pid} (${esc(r.cmd.slice(0, 80))})?`, { label: 'Kill', danger: true })) return;
          try { await rpc('system.kill', { pid: r.pid }); CP.toast(`Process ${r.pid} stopped`); t.update((await rpc('system.processes'))); } catch (e) { CP.fail(e); }
        } }]) },
      ],
      rows,
    });
    panel.querySelector('.pb').append(t);
  };

  CP.views.audit_log = async (root) => {
    root.append(html('<p class="lead">Every login and every change made through the admin or hosting panel, newest first.</p>'));
    const panel = html('<div class="panel"><div class="pb flush"></div></div>'); root.append(panel);
    const rows = await rpc('audit.list', { limit: 1000 });
    panel.querySelector('.pb').append(CP.table({
      search: true, searchKeys: ['actor', 'op', 'target', 'ip', 'detail'],
      columns: [
        { key: 'time', label: 'Time', render: (r) => `<span class="nowrap">${esc(CP.date(r.time))}</span>` },
        { key: 'actor', label: 'Who' }, { key: 'panel', label: 'Panel' }, { key: 'ip', label: 'IP' },
        { key: 'op', label: 'Action', render: (r) => `<code>${esc(r.op)}</code>` }, { key: 'target', label: 'Target' },
        { key: 'ok', label: 'Result', render: (r) => (r.ok ? '<span class="badge ok">ok</span>' : '<span class="badge err">failed</span>') },
        { key: 'detail', label: 'Details', render: (r) => `<span class="small muted">${esc(r.detail || '')}</span>` },
      ],
      rows,
    }));
  };
}());
