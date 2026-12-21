'use strict';
// Hosting panel layout: header with tool search, narrow icon nav, home page of grouped tool tiles with an
// info/statistics column. Tools switched off for the account's package are not shown.
(function () {
  const { $, $$, esc, html, icon } = CP;
  const F = window.CP_FEATURES;

  CP.cpanelShell = async (session) => {
    const { branding } = session;
    let acct = await CP.rpc('account.summary');
    document.documentElement.dataset.theme = acct.theme === 'dark' ? 'dark' : 'light';
    const off = new Set(acct.disabledFeatures);
    const tools = F.CPANEL.filter((t) => !off.has(t.id));
    const byId = Object.fromEntries(tools.map((t) => [t.id, t]));

    document.body.innerHTML = '';
    document.body.append(html(`<div>
      <header class="pn-top">
        <a class="brand" href="#/home"><span class="logo sm">${esc(branding.short || 'CP')}</span></a>
        <span class="brand-name">${esc(branding.name)} <b>Panel</b></span>
        <div class="search-top">${icon('search')}<input type="search" id="tool-search" placeholder="Search Tools ( / )"></div>
        <div class="top-right">
          ${session.actor.via ? `<span class="badge warn">via admin (${esc(session.actor.via)})</span>` : ''}
          <a class="top-btn" href="#/password_security">${icon('user')} ${esc(acct.username)}</a>
          <button class="top-btn" id="logout">${icon('logout')} Log out</button>
        </div>
      </header>
      <div class="pn-body">
        <nav class="pn-nav">
          <a href="#/home" data-id="home">${icon('apps')}Tools</a>
          ${byId.file_manager ? `<a href="#/file_manager" data-id="file_manager">${icon('folder')}Files</a>` : ''}
          ${byId.domains ? `<a href="#/domains" data-id="domains">${icon('globe')}Domains</a>` : ''}
          ${byId.email_accounts ? `<a href="#/email_accounts" data-id="email_accounts">${icon('mail')}Email</a>` : ''}
          ${byId.mysql_databases ? `<a href="#/mysql_databases" data-id="mysql_databases">${icon('database')}Databases</a>` : ''}
          <a href="#/password_security" data-id="password_security">${icon('settings')}Settings</a>
        </nav>
        <main class="pn-main" id="main"></main>
      </div></div>`));
    $('#logout').onclick = CP.logout;
    const search = $('#tool-search');
    document.addEventListener('keydown', (e) => {
      if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) { e.preventDefault(); search.focus(); }
    });
    search.addEventListener('input', () => { if (CP.parseHash().id !== 'home') CP.go('home'); else filterTiles(search.value); });

    function filterTiles(q) {
      q = q.trim().toLowerCase();
      let total = 0;
      for (const g of $$('.tool-group')) {
        let n = 0;
        for (const t of $$('.tile', g)) { const hit = !q || t.dataset.k.includes(q); t.classList.toggle('hidden', !hit); if (hit) n++; }
        g.classList.toggle('hidden', !n); if (q && n) g.classList.remove('collapsed');
        total += n;
      }
      const nr = $('.no-results'); if (nr) nr.classList.toggle('hidden', total > 0);
    }

    const collapsed = new Set(JSON.parse(localStorage.getItem('cp_collapsed') || '[]'));
    function home(main) {
      const wrap = html('<div class="pn-home"><div class="groups"></div><aside class="info-side"></aside></div>');
      const groups = $('.groups', wrap);
      for (const [gid, gname] of F.CPANEL_GROUPS) {
        const list = tools.filter((t) => t.group === gid);
        if (!list.length) continue;
        const g = html(`<section class="tool-group ${collapsed.has(gid) ? 'collapsed' : ''}"><div class="gh"><span class="ico-mini"></span>${esc(gname)}${icon('chev-down', 'chev')}</div><div class="tiles"></div></section>`);
        $('.gh', g).onclick = () => {
          g.classList.toggle('collapsed');
          if (g.classList.contains('collapsed')) collapsed.add(gid); else collapsed.delete(gid);
          localStorage.setItem('cp_collapsed', JSON.stringify([...collapsed]));
        };
        for (const t of list) {
          $('.tiles', g).append(html(`<a class="tile ${CP.views[t.id] ? '' : 'soon'}" href="#/${t.id}" data-k="${esc(`${t.title} ${t.keywords}`.toLowerCase())}">
            <span class="ico c-${gid}">${icon(t.icon)}</span><span>${esc(t.title)}</span></a>`));
        }
        groups.append(g);
      }
      groups.append(html('<div class="no-results hidden">No tools match your search.</div>'));
      const side = $('.info-side', wrap);
      side.append(html(`<div class="panel"><div class="ph">General Information</div><div class="pb"><dl>
        <dt>Current User</dt><dd>${esc(acct.username)}</dd>
        <dt>Primary Domain</dt><dd><a href="http://${esc(acct.domain)}" target="_blank" rel="noopener">${esc(acct.domain)}</a></dd>
        <dt>Shared IP Address</dt><dd>${esc(acct.ip || '')}</dd>
        <dt>Home Directory</dt><dd>${esc(acct.home)}</dd>
        <dt>Last Login IP Address</dt><dd>${esc(acct.lastIp || '—')}</dd>
        <dt>Package</dt><dd>${esc(acct.package)}</dd>
        <dt>Theme</dt><dd>${acct.theme === 'dark' ? 'Dark' : 'Light'} · <a href="#/change_style">change</a></dd>
      </dl></div></div>`));
      const stats = html('<div class="panel"><div class="ph">Statistics</div><div class="pb"></div></div>');
      const u = acct.usage;
      const rows = [
        ['Disk Usage', u.disk, true], ['Bandwidth', u.bandwidth, true],
        ['Addon Domains', u.addon_domains], ['Subdomains', u.sub_domains], ['Aliases', u.alias_domains],
        ['Email Accounts', u.email_accounts], ['Forwarders', u.forwarders], ['Autoresponders', u.autoresponders],
        ['MySQL® Databases', u.databases], ['FTP Accounts', u.ftp_accounts],
      ];
      for (const [label, s, isBytes] of rows) {
        const lim = s.limit === null ? '∞' : isBytes ? CP.bytes(s.limit) : s.limit;
        const el = html(`<div class="usage"><div class="top"><span>${esc(label)}</span><span>${esc(isBytes ? CP.bytes(s.used) : s.used)} / ${esc(lim)}</span></div></div>`);
        el.append(CP.meter(s.used, s.limit || 0));
        $('.pb', stats).append(el);
      }
      side.append(stats);
      main.append(wrap);
      if (search.value) filterTiles(search.value);
    }

    const route = async () => {
      CP.clearTimers();
      const { id, params } = CP.parseHash();
      const main = $('#main').cloneNode(false);
      $('#main').replaceWith(main);
      $$('.pn-nav a').forEach((a) => a.classList.toggle('on', a.dataset.id === id));
      if (id === 'home') { acct = await CP.rpc('account.summary').catch(() => acct); home(main); return; }
      const t = byId[id];
      if (!t) { main.append(html(`<div class="alert err">${F.CPANEL.some((x) => x.id === id) ? 'This feature is not enabled for your account.' : 'No such page.'}</div>`)); return; }
      main.append(html(`<div class="page-title"><span class="ico c-${t.group}">${icon(t.icon)}</span><h1>${esc(t.title)}</h1></div>`));
      const body = html('<div></div>'); main.append(body);
      const view = CP.views[id];
      if (!view) { body.append(CP.coming(t.title, t.phase)); return; }
      try { await view(body, params, session, acct); } catch (e) { body.append(html(`<div class="alert err">${esc(e.message)}</div>`)); }
    };
    CP.route = route;
    window.addEventListener('hashchange', route);
    route();
  };
}());
