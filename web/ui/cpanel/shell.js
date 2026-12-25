'use strict';
// Hosting panel layout: short menu on the left, tool search on top, and a home page of tool groups beside an
// information and statistics column. Tools switched off for the account's package are not shown.
(function () {
  const { $, $$, esc, html, icon, duo } = CP;
  const F = window.CP_FEATURES;
  const GROUPS = ['email', 'files', 'databases', 'domains', 'metrics', 'security', 'software', 'advanced', 'preferences'];
  const MENU = ['file_manager', 'domains', 'email_accounts', 'mysql_databases', 'ssl_status', 'site_software', 'backup', 'visitor_stats', 'password_security'];

  const usageRows = (u) => [
    ['Disk Usage', u.disk, true], ['Bandwidth', u.bandwidth, true], ['Email Accounts', u.email_accounts], ['Forwarders', u.forwarders],
    ['Autoresponders', u.autoresponders], ['Addon Domains', u.addon_domains], ['Subdomains', u.sub_domains], ['Aliases', u.alias_domains],
    ['MySQL® Databases', u.databases], ['FTP Accounts', u.ftp_accounts],
  ];

  CP.cpanelShell = async (session) => {
    const { branding } = session;
    let acct = await CP.rpc('account.summary');
    const looks = await CP.rpc('themes.list'); CP.applyTheme(looks.current);
    const off = new Set(acct.disabledFeatures);
    const groupName = Object.fromEntries(F.CPANEL_GROUPS);
    const tools = F.CPANEL.filter((t) => !off.has(t.id)).map((t) => ({ ...t, icon: CP.toolIcon(t), sub: groupName[t.group] }));
    for (const p of await CP.pluginTools()) tools.push({ ...p, group: 'advanced', sub: groupName.advanced });
    const byId = Object.fromEntries(tools.map((t) => [t.id, t]));
    const ssl = async () => (byId.ssl_status ? (await CP.rpc('ssl.status')).names : []);

    const side = html(`<nav class="side-nav" aria-label="Main tools"><a href="#/home" data-id="home">${icon('apps')}Tools</a>${
      MENU.filter((id) => byId[id] && CP.views[id]).map((id) => `<a href="#/${id}" data-id="${id}">${icon(byId[id].icon)}${esc(byId[id].title)}</a>`).join('')}</nav>`);

    const notices = async () => {
      const out = [];
      acct = await CP.rpc('account.summary').catch(() => acct);
      for (const [label, s, isBytes] of usageRows(acct.usage)) {
        // A full count of mailboxes or databases is normal; disk and traffic running out breaks the site.
        if (isBytes && s.limit && s.used / s.limit >= 0.8) out.push({ kind: s.used >= s.limit ? 'err' : 'warn', title: `${label} at ${Math.round(s.used / s.limit * 100)}%`, text: `${CP.bytes(s.used)} of ${CP.bytes(s.limit)} used.`, href: label === 'Bandwidth' ? '#/bandwidth' : '#/disk_usage' });
      }
      const bad = (await ssl().catch(() => [])).filter((n) => n.status === 'expired' || n.status === 'expiring');
      if (bad.length) out.push({ kind: bad.some((n) => n.status === 'expired') ? 'err' : 'warn', title: 'Certificates need attention', text: bad.map((n) => `${n.name} (${n.status})`).slice(0, 3).join(', '), href: '#/ssl_status' });
      if (!acct.email && byId.contact_info) out.push({ kind: 'info', title: 'Add a contact address', text: 'You then receive notices about your account.', href: '#/contact_info' });
      return out;
    };
    CP.noticeArgs = [session, acct];
    const frame = CP.frame({
      cls: 'cpanel', branding, label: 'Hosting', side, notices, userName: acct.username, tag: session.actor.via ? `via ${session.actor.via}` : '',
      search: { placeholder: 'Search Tools (/)', find: async (q) => CP.matchTools(tools, q).slice(0, 10).map((t) => ({ group: 'Tools', title: t.title, sub: t.sub, icon: t.icon, href: `#/${t.id}` })) },
      menu: [
        ...['password_security', 'contact_info', 'change_style'].filter((id) => byId[id]).map((id) => ({ label: byId[id].title, icon: byId[id].icon, href: `#/${id}` })),
        { label: 'Change Language', icon: 'globe', onClick: CP.lang.choose },
        { label: 'Log Out', icon: 'logout', onClick: CP.logout },
      ],
    });

    const collapsed = new Set(CP.pref('cp_collapsed', []));
    function home(main) {
      main.append(html('<div class="page-title"><h1>Tools</h1></div>'));
      const wrap = html('<div class="home-grid"><div class="groups"></div><aside class="info-side"></aside></div>');
      for (const gid of GROUPS) {
        const list = tools.filter((t) => t.group === gid);
        if (!list.length) continue;
        const shut = collapsed.has(gid);
        const g = html(`<section class="tool-group ${shut ? 'collapsed' : ''}"><h2><button type="button" class="gh" aria-expanded="${!shut}">${esc(groupName[gid])}${icon('chev-down', 'chev')}</button></h2><div class="tiles">${
          list.map((t) => `<a class="tile ${CP.views[t.id] ? '' : 'soon'}" href="#/${t.id}">${duo(t.icon)}<span>${esc(t.title)}</span></a>`).join('')}</div></section>`);
        $('.gh', g).onclick = (e) => {
          const now = g.classList.toggle('collapsed'); e.currentTarget.setAttribute('aria-expanded', !now);
          if (now) collapsed.add(gid); else collapsed.delete(gid);
          CP.setPref('cp_collapsed', [...collapsed]);
        };
        $('.groups', wrap).append(g);
      }
      const aside = $('.info-side', wrap);
      aside.append(html(`<div class="panel"><div class="ph">General Information</div><div class="pb"><dl>
        <dt>Current User</dt><dd>${esc(acct.username)}</dd>
        <dt>Primary Domain</dt><dd><a href="http://${esc(acct.domain)}" target="_blank" rel="noopener">${esc(acct.domain)}</a></dd>
        ${byId.ssl_status ? '<dt>SSL Certificate</dt><dd class="ssl">Checking…</dd>' : ''}
        <dt>Shared IP Address</dt><dd>${esc(acct.ip || '—')}</dd>
        <dt>Home Directory</dt><dd>${esc(acct.home)}</dd>
        <dt>Last Login IP Address</dt><dd>${esc(acct.lastIp || '—')}</dd>
        <dt>Package</dt><dd>${esc(acct.package)}</dd>
        <dt>Theme</dt><dd>${esc({ light: 'Light', dark: 'Dark' }[acct.theme] || (looks.themes.find((t) => t.id === acct.theme) || { name: 'Light' }).name)}${byId.change_style ? ' (<a href="#/change_style">change</a>)' : ''}</dd>
      </dl><p><a href="#/server_information">Server Information</a></p></div></div>`));
      if (byId.ssl_status) {
        ssl().then((names) => {
          const n = names.find((x) => x.name === acct.domain) || names[0] || { status: 'none' };
          const [cls, text] = { valid: ['ok', 'Valid'], expiring: ['warn', 'Expires soon'], expired: ['err', 'Expired'], 'self-signed': ['warn', 'Self-signed'], none: ['err', 'Not installed'] }[n.status] || ['', n.status];
          $('.ssl', aside).innerHTML = `<span class="badge ${cls}">${esc(text)}</span> <a href="#/ssl_status">SSL/TLS Status</a>`;
        }).catch(() => { $('.ssl', aside).innerHTML = '<a href="#/ssl_status">SSL/TLS Status</a>'; });
      }
      const stats = html('<div class="panel"><div class="ph">Statistics</div><div class="pb"></div></div>');
      for (const [label, s, isBytes] of usageRows(acct.usage)) {
        const el = html(`<div class="usage"><div class="top"><span>${esc(label)}</span><span>${esc(isBytes ? CP.bytes(s.used) : s.used)} / ${esc(s.limit === null ? '∞' : isBytes ? CP.bytes(s.limit) : s.limit)}</span></div></div>`);
        el.append(CP.meter(s.used, s.limit || 0));
        $('.pb', stats).append(el);
      }
      aside.append(stats);
      const news = html('<div></div>'); main.append(news, wrap); CP.showNews(news);
    }

    // What the account's owner may know about the server; there is no tool of this name in the catalog.
    async function serverInformation(body) {
      const s = await CP.rpc('system.stats');
      const rows = [['Panel', `${branding.name} ${F.VERSION || ''}`], ['Shared IP Address', acct.ip || '—'], ['Uptime', CP.duration(s.uptime)], ['Load Average', s.loadavg.map((x) => x.toFixed(2)).join(', ')],
        ['CPU in Use', `${s.cpuPercent}%`], ['Memory', `${CP.bytes(s.memory.used)} of ${CP.bytes(s.memory.total)}`]];
      body.append(html(`<div class="panel"><div class="pb"><dl class="kv">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl></div></div>`));
    }

    const route = async () => {
      CP.clearTimers(); frame.drawer(false);
      const { id, params } = CP.parseHash(); const t = byId[id];
      for (const a of $$('.side-nav a')) { const on = a.dataset.id === id; a.classList.toggle('on', on); if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); }
      const info = id === 'server_information';
      const title = id === 'home' ? '' : t ? t.title : info ? 'Server Information' : 'Page not found';
      if (id === 'home') acct = await CP.rpc('account.summary').catch(() => acct);
      if (CP.parseHash().id !== id) return; // the user has moved on meanwhile
      const main = CP.newPage(title, `${branding.name} Hosting`);
      if (acct.demo) main.append(html('<div class="alert warn">Demo mode: you can look at everything, but changes are not saved.</div>'));
      if (id === 'home') { home(main); return; }
      main.append(html(`<div class="page-title">${duo(t ? t.icon : info ? 'server' : 'error')}<h1>${esc(title)}</h1></div>`));
      const body = html('<div></div>'); main.append(body);
      if (info) { await CP.runView(serverInformation, body, 'Details of the server that hosts your account.'); return; }
      if (!t) { body.append(html(`<div class="alert err">${F.CPANEL.some((x) => x.id === id) ? 'This feature is not enabled for your account.' : 'There is no page at this address.'}</div>`)); return; }
      const view = CP.views[id];
      if (!view) { body.append(CP.coming(t.title, t.phase)); return; }
      await CP.runView(view, body, CP.TOOL_DESC[id], params, session, acct);
    };
    CP.route = route;
    window.addEventListener('hashchange', route);
    route();
  };
}());
