'use strict';
// Hosting panel: Visitors, Errors, Bandwidth, Raw Access, Visitor Statistics, Resource Usage, Metrics Editor.
(function () {
  const { $, esc, html, rpc } = CP;
  const num = (n) => Number(n).toLocaleString();
  const panel = (title, flush = false) => { const p = html(`<div class="panel">${title ? `<div class="ph">${esc(title)}</div>` : ''}<div class="pb ${flush ? 'flush' : ''}"></div></div>`); return { el: p, body: $('.pb', p) }; };
  const loading = '<div class="loading"><span class="spinner"></span></div>';
  const cut = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
  const code = (s, n = 90) => `<code title="${esc(cut(s, 1000))}">${esc(cut(s, n))}</code>`;
  const statusBadge = (s) => `<span class="badge ${s >= 500 ? 'err' : s >= 400 ? 'warn' : s >= 200 && s < 300 ? 'ok' : ''}">${s}</span>`;
  const statusName = { 200: 'OK', 204: 'No Content', 206: 'Partial Content', 301: 'Moved Permanently', 302: 'Found', 304: 'Not Modified', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed', 408: 'Request Timeout', 429: 'Too Many Requests', 499: 'Closed by Visitor', 500: 'Internal Server Error', 502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout', 509: 'Bandwidth Limit Exceeded' };

  // List of domains to pick from; `open(domain)` shows the tool for one of them.
  function chooser(root, tool, domains, pref) {
    const p = panel('Select a Domain', true); root.append(p.el);
    p.body.append(CP.table({
      search: domains.length > 10, rows: domains, empty: 'There are no domains on this account.',
      columns: [
        { key: 'domain', label: 'Domain' },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (d) => (d[pref] ? CP.actions([{ label: 'View', icon: 'chart', onClick: () => CP.go(tool, { domain: d.domain }) }])
          : '<span class="muted">Switched off in the <a href="#/metrics_editor">Metrics Editor</a></span>') },
      ],
    }));
  }
  const back = (tool) => html(`<p><a href="#/${tool}">← All domains</a></p>`);

  CP.views.visitors = async (root, params) => {
    root.append(html('<p class="lead">The latest requests to your websites, newest first.</p>'));
    if (!params.domain) { chooser(root, 'visitors', await rpc('metrics.domains'), 'visitors'); return; }
    root.append(back('visitors'));
    const p = panel(params.domain, true); root.append(p.el);
    const st = { page: 1, search: '', status: '' };
    const bar = html(`<div class="table-tools btn-row"><input type="search" placeholder="Search address, page, browser" aria-label="Search requests">
      <select aria-label="Status"><option value="">All statuses</option><option value="2">2xx Success</option><option value="3">3xx Redirect</option><option value="4">4xx Not found or refused</option><option value="5">5xx Server error</option></select>
      <button class="btn">Refresh</button><span class="muted small count"></span></div>`);
    const list = html('<div></div>'); const pager = html('<div class="table-tools"><button class="btn sm prev">Previous</button><span class="small at"></span><button class="btn sm next">Next</button></div>');
    p.body.append(bar, list, pager);
    let run = 0;
    const draw = async () => {
      const mine = ++run;
      const r = await rpc('metrics.visitors', { domain: params.domain, search: st.search, status: st.status || undefined, page: st.page, per: 50 });
      if (mine !== run) return; // a newer search is on its way
      const pages = Math.max(1, Math.ceil(r.total / r.per));
      $('.count', bar).textContent = `${num(r.total)} request${r.total === 1 ? '' : 's'}${r.truncated ? ' in the most recent part of the log' : ''}`;
      $('.at', pager).textContent = `Page ${r.page} of ${pages}`; $('.prev', pager).disabled = r.page <= 1; $('.next', pager).disabled = r.page >= pages;
      list.innerHTML = '';
      list.append(CP.table({
        rows: r.rows, empty: st.search || st.status ? 'No matching requests.' : 'No requests have been logged yet.',
        columns: [
          { key: 'time', label: 'Time', render: (x) => `<span class="nowrap">${esc(CP.date(x.time))}</span>` }, { key: 'ip', label: 'IP Address' },
          { key: 'url', label: 'Request', render: (x) => `${x.ssl ? '<span class="badge">SSL</span> ' : ''}${esc(x.method)} ${code(x.url)}` },
          { key: 'status', label: 'Status', render: (x) => statusBadge(x.status) }, { key: 'bytes', label: 'Size', render: (x) => `<span class="nowrap">${CP.bytes(x.bytes)}</span>` },
          { key: 'referrer', label: 'Referring URL', render: (x) => (x.referrer ? code(x.referrer, 50) : '') },
          { key: 'agent', label: 'Browser', render: (x) => `<span class="small muted" title="${esc(x.agent)}">${esc(cut(x.agent, 60))}</span>` },
        ],
      }));
    };
    const go = () => draw().catch(CP.fail);
    let timer; $('input', bar).oninput = (e) => { clearTimeout(timer); timer = setTimeout(() => { st.search = e.target.value; st.page = 1; go(); }, 300); };
    $('select', bar).onchange = (e) => { st.status = e.target.value; st.page = 1; go(); };
    $('button', bar).onclick = go;
    $('.prev', pager).onclick = () => { st.page--; go(); }; $('.next', pager).onclick = () => { st.page++; go(); };
    await draw();
  };

  CP.views.errors = async (root) => {
    const domains = await rpc('metrics.domains');
    root.append(html('<p class="lead">The latest errors of your websites: missing files, web server errors and PHP errors, newest first.</p>'));
    const p = panel('Error Log', true); root.append(p.el);
    const bar = html(`<div class="table-tools btn-row"><select aria-label="Domain"><option value="">All domains and PHP</option>${domains.map((d) => `<option>${esc(d.domain)}</option>`).join('')}</select><button class="btn">Refresh</button></div>`);
    const list = html('<div></div>'); p.body.append(bar, list);
    const draw = async () => {
      const rows = await rpc('metrics.errors', { domain: $('select', bar).value || undefined });
      list.innerHTML = '';
      list.append(CP.table({
        search: true, searchKeys: ['message', 'domain', 'source'], rows, empty: 'No errors have been logged.',
        columns: [
          { key: 'time', label: 'Time', render: (r) => `<span class="nowrap">${esc(CP.date(r.time))}</span>` }, { key: 'domain', label: 'Domain' }, { key: 'source', label: 'Source' },
          { key: 'level', label: 'Level', render: (r) => `<span class="badge ${/fatal|parse|error|crit|alert|emerg/i.test(r.level) ? 'err' : 'warn'}">${esc(r.level)}</span>` },
          { key: 'message', label: 'Message', render: (r) => `<span class="mono wrap small">${esc(r.message)}</span>` },
        ],
      }));
    };
    $('select', bar).onchange = () => draw().catch(CP.fail); $('button', bar).onclick = () => draw().catch(CP.fail);
    await draw();
  };

  const daysIn = (m) => new Date(Number(m.slice(0, 4)), Number(m.slice(5)), 0).getDate();
  const monthName = (m) => new Date(Number(m.slice(0, 4)), Number(m.slice(5)) - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  CP.views.bandwidth = async (root, params) => {
    const r = await rpc('metrics.bandwidth', { month: params.month || undefined });
    root.append(html('<p class="lead">The web traffic sent to visitors of your sites (HTTP and HTTPS). Totals are updated every minute.</p>'));
    const total = r.days.reduce((n, d) => n + d.bytes, 0); const hits = r.days.reduce((n, d) => n + d.hits, 0);
    if (r.blocked) root.append(html('<div class="alert err">Your account is over its monthly bandwidth limit, so your sites show a "Bandwidth Limit Exceeded" page. Ask your host for more bandwidth.</div>'));
    const cards = html(`<div class="stat-cards"><div class="stat-card used"><div class="l">Used in ${esc(monthName(r.month))}</div><div class="v">${CP.bytes(total)}</div></div>
      <div class="stat-card"><div class="l">Monthly limit</div><div class="v">${r.limit === null ? 'Unlimited' : CP.bytes(r.limit)}</div></div>
      <div class="stat-card"><div class="l">Requests</div><div class="v">${num(hits)}</div></div></div>`);
    if (r.limit !== null) $('.used', cards).append(CP.meter(total, r.limit));
    root.append(cards);
    const months = [...new Set([r.current, r.month, ...r.months.map((m) => m.month)])].sort().reverse();
    const daily = panel('Daily Traffic'); root.append(daily.el);
    const pick = html(`<label class="f"><span>Month</span><select>${months.map((m) => `<option value="${m}" ${m === r.month ? 'selected' : ''}>${esc(monthName(m))}</option>`).join('')}</select></label>`);
    $('select', pick).onchange = (e) => CP.go('bandwidth', { month: e.target.value });
    const chart = html('<div></div>'); daily.body.append(pick, chart);
    const by = new Map(); for (const d of r.days) { const e = by.get(d.domain) || { domain: d.domain, bytes: 0, hits: 0, days: new Map() }; e.bytes += d.bytes; e.hits += d.hits; e.days.set(Number(d.day.slice(8)), d.bytes); by.set(d.domain, e); }
    const list = [...by.values()].sort((a, b) => b.bytes - a.bytes);
    const all = Array.from({ length: daysIn(r.month) }, (_, i) => i + 1);
    CP.chart(chart, { type: 'bar', title: 'Traffic per day', xLabel: 'Day of the month', yFormat: CP.bytes, series: [{ label: 'Traffic', points: all.map((d) => [d, list.reduce((n, x) => n + (x.days.get(d) || 0), 0)]) }] });
    const dom = panel('Traffic by Domain', true); root.append(dom.el);
    dom.body.append(CP.table({ rows: list, empty: 'No traffic in this month.', columns: [{ key: 'domain', label: 'Domain' }, { key: 'bytes', label: 'Traffic', render: (x) => CP.bytes(x.bytes) }, { key: 'hits', label: 'Requests', render: (x) => num(x.hits) }] }));
    if (r.months.length) {
      const m = panel('Monthly Traffic'); root.append(m.el);
      const c = html('<div></div>'); m.body.append(c);
      CP.chart(c, { type: 'bar', title: 'Traffic per month', yFormat: CP.bytes, series: [{ label: 'Traffic', points: [...r.months].reverse().map((x) => [x.month, x.bytes]) }] });
    }
  };

  const KIND = { access: 'Access log (HTTP)', ssl: 'Access log (HTTPS)', error: 'Error log (nginx)', apache: 'Error log (Apache)' };
  CP.views.raw_access = async (root) => {
    root.append(html('<p class="lead">Download the logs of your websites: the current files, and archived files that are kept until the server removes them.</p>'));
    const rows = (await rpc('metrics.rawList')).flatMap((d) => d.files.map((f) => ({ ...f, domain: d.domain, type: KIND[f.kind] })));
    const table = (list, empty) => CP.table({
      search: list.length > 10, searchKeys: ['domain', 'name'], rows: list, empty,
      columns: [
        { key: 'domain', label: 'Domain' }, { key: 'type', label: 'Log' }, { key: 'name', label: 'File', render: (r) => `<code>${esc(r.name)}</code>` },
        { key: 'mtime', label: 'Last Update', render: (r) => esc(CP.date(r.mtime)) }, { key: 'size', label: 'Size', render: (r) => CP.bytes(r.size) },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (r) => CP.actions([{ label: 'Download', icon: 'download', onClick: () => CP.download('metrics.rawDownload', { domain: r.domain, file: r.name }) }]) },
      ],
    });
    const cur = panel('Current Raw Logs', true); cur.body.append(table(rows.filter((r) => r.n === 0), 'No logs yet. They appear after the first visit.'));
    const old = panel('Archived Raw Logs', true); old.body.append(table(rows.filter((r) => r.n > 0), 'There are no archived logs yet.'));
    root.append(cur.el, old.el);
  };

  // Ranked list with bars: rows are { key, hits, bytes }.
  function ranking(title, rows, { name = (k) => k, empty = 'Nothing to show.' } = {}) {
    const p = panel(title); const box = html('<div class="bars"></div>');
    const max = Math.max(1, ...rows.map((r) => r.hits));
    for (const r of rows) {
      const row = html(`<div class="bar-row"><span class="wrap" title="${esc(cut(r.key, 500))}">${esc(cut(name(r.key), 70))}</span><span class="right nowrap">${num(r.hits)}</span></div>`);
      const m = html('<div class="meter"><i></i></div>'); CP.setWidth(m.firstElementChild, r.hits / max * 100); row.insertBefore(m, row.lastElementChild); box.append(row);
    }
    p.body.append(rows.length ? box : html(`<p class="muted">${esc(empty)}</p>`));
    return p.el;
  }
  CP.views.visitor_stats = async (root, params) => {
    root.append(html('<p class="lead">Who visits your websites and what they look at, worked out from the access logs that are still on the server.</p>'));
    if (!params.domain) { chooser(root, 'visitor_stats', await rpc('metrics.domains'), 'stats'); return; }
    root.append(back('visitor_stats'));
    const days = Number(params.days) || 30;
    const bar = html(`<div class="btn-row wrap"><b>${esc(params.domain)}</b><select aria-label="Period">${[1, 7, 30, 90].map((d) => `<option value="${d}" ${d === days ? 'selected' : ''}>${d === 1 ? 'Today' : `Last ${d} days`}</option>`).join('')}</select></div>`);
    $('select', bar).onchange = (e) => CP.go('visitor_stats', { domain: params.domain, days: e.target.value });
    const out = html(`<div>${loading}</div>`); root.append(bar, out);
    let r; try { r = await rpc('metrics.stats', { domain: params.domain, days }); } finally { out.innerHTML = ''; }
    if (r.truncated) out.append(html('<div class="alert info">The logs of this period are very large. The report covers the most recent part.</div>'));
    if (!r.total.hits) { out.append(html('<div class="alert info">No visits were logged in this period.</div>')); return; }
    out.append(html(`<div class="stat-cards">${[['Unique visitors', num(r.total.visitors)], ['Page views', num(r.total.pages)], ['Requests', num(r.total.hits)], ['Traffic', CP.bytes(r.total.bytes)]]
      .map(([l, x]) => `<div class="stat-card"><div class="l">${l}</div><div class="v">${x}</div></div>`).join('')}</div>`));
    const day = panel('Visitors and Page Views per Day'); const hour = panel('Requests by Hour of the Day (server time)'); out.append(day.el, hour.el);
    const c1 = html('<div></div>'); const c2 = html('<div></div>'); day.body.append(c1); hour.body.append(c2);
    const short = (d) => new Date(`${d}T00:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    CP.chart(c1, { type: 'bar', series: [{ label: 'Visitors', points: r.days.map((d) => [short(d.day), d.visitors]) }, { label: 'Page views', points: r.days.map((d) => [short(d.day), d.pages]) }] });
    CP.chart(c2, { type: 'bar', height: 180, series: [{ label: 'Requests', points: r.hours.map((n, h) => [`${String(h).padStart(2, '0')}h`, n]) }] });
    const grid = html('<div class="grid2"></div>');
    grid.append(ranking('Top Pages', r.pages), ranking('Referring Sites', r.referrers, { empty: 'No visits came from other sites.' }), ranking('Browsers', r.browsers), ranking('Operating Systems', r.systems),
      ranking('Status Codes', r.statuses, { name: (k) => `${k} ${statusName[k] || ''}` }), ranking('Pages Not Found', r.notFound, { empty: 'No missing pages.' }), ranking('Images and Other Files', r.files), ranking('Most Active Visitors', r.visitors));
    out.append(grid);
  };

  CP.views.resource_usage = async (root, params) => {
    const hours = [1, 24, 168, 720].includes(Number(params.hours)) ? Number(params.hours) : 24;
    root.append(html('<p class="lead">The processor time, memory and processes your account uses. It is measured every 10 seconds.</p>'));
    const bar = html(`<div class="btn-row wrap"><select aria-label="Period">${[[1, 'Last hour'], [24, 'Last 24 hours'], [168, 'Last 7 days'], [720, 'Last 30 days']].map(([h, l]) => `<option value="${h}" ${h === hours ? 'selected' : ''}>${l}</option>`).join('')}</select></div>`);
    $('select', bar).onchange = (e) => CP.go('resource_usage', { hours: e.target.value });
    root.append(bar);
    const boxes = [['CPU Usage (% of one core)', 'cpu', (n) => `${+Number(n).toFixed(2)}%`], ['Memory (highest)', 'mem', CP.bytes], ['Processes (highest)', 'procs', undefined]].map(([title, key, fmt]) => {
      const p = panel(title); const c = html('<div></div>'); p.body.append(c); root.append(p.el);
      return { key, title, chart: null, c, fmt };
    });
    const procs = panel('Current Processes', true); root.append(procs.el);
    const draw = async () => {
      const r = await rpc('metrics.resources', { hours });
      for (const b of boxes) {
        const o = { type: 'line', height: 180, title: b.title, yFormat: b.fmt, series: [{ label: b.title, points: r.points.map((p) => [p.t, p[b.key]]) }] };
        if (b.chart) b.chart.update(o); else b.chart = CP.chart(b.c, o);
      }
      procs.body.innerHTML = '';
      procs.body.append(CP.table({ rows: r.processes, empty: 'Your account has no running processes right now.', columns: [
        { key: 'pid', label: 'PID' }, { key: 'command', label: 'Command', render: (p) => code(p.command) }, { key: 'cpuTime', label: 'CPU Time', render: (p) => `${p.cpuTime} s` },
        { key: 'mem', label: 'Memory', render: (p) => CP.bytes(p.mem) }, { key: 'age', label: 'Running', render: (p) => CP.duration(p.age) }] }));
    };
    await draw();
    CP.every(60000, () => draw().catch(() => {}));
  };

  CP.views.metrics_editor = async (root) => {
    const domains = await rpc('metrics.domains');
    root.append(html('<p class="lead">Choose which statistics are available for each domain. Bandwidth is always counted, because it is part of your hosting package.</p>'));
    const p = panel('Statistics per Domain', true); root.append(p.el);
    const t = html(`<table class="t"><thead><tr><th>Domain</th><th>Visitors</th><th>Visitor Statistics</th></tr></thead><tbody>${domains.map((d, i) => `<tr data-i="${i}"><td>${esc(d.domain)}</td>
      ${['visitors', 'stats'].map((k) => `<td><input type="checkbox" data-k="${k}" aria-label="${k === 'stats' ? 'Visitor Statistics' : 'Visitors'} for ${esc(d.domain)}" ${d[k] ? 'checked' : ''}></td>`).join('')}</tr>`).join('')}</tbody></table>`);
    p.body.append(t);
    const save = html('<button class="btn primary">Save</button>'); root.append(save);
    save.onclick = () => CP.busy(save, async () => {
      const prefs = CP.$$('tbody tr', t).map((tr) => ({ domain: domains[tr.dataset.i].domain, visitors: $('[data-k=visitors]', tr).checked, stats: $('[data-k=stats]', tr).checked }));
      await rpc('metrics.setPrefs', { prefs }); CP.toast('Saved');
    }).catch(CP.fail);
  };
}());
