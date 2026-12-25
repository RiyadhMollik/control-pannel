'use strict';
// Admin panel layout: tool tree on the left, server strip and search across the top, page area below, and the home page.
(function () {
  const { $, $$, esc, html, icon, duo } = CP;
  const F = window.CP_FEATURES;
  const FAVORITES = ['list_accounts', 'create_account', 'server_status', 'restart_services', 'dns_zone_manager', 'edit_package', 'autossl', 'mail_queue'];

  const items = (actor) => F.WHM.map((c) => ({ ...c, items: c.items.filter((i) => actor.role === 'root' || !i.rootOnly) })).filter((c) => c.items.length);
  const isDown = (s) => s.installed && (s.active === 'failed' || (s.enabled === 'enabled' && s.active === 'inactive'));
  const rootDisk = (o) => o.disks.find((d) => d.mount === '/') || o.disks[0] || { used: 0, size: 0 };
  const catHref = (name) => `#/category?${new URLSearchParams({ name })}`;

  CP.whmShell = async (session) => {
    const { branding, actor } = session;
    const cats = items(actor);
    const [extra] = await Promise.all([CP.pluginTools(), CP.rpc('themes.list').then((d) => CP.applyTheme(d.current)).catch(() => {})]);
    if (extra.length) cats.push({ category: 'Plugins', items: extra });
    const tools = cats.flatMap((c) => c.items.map((i) => ({ ...i, cat: c.category, sub: c.category, icon: CP.whmIcon(i.id, c.category) })));
    const byId = Object.fromEntries(tools.map((t) => [t.id, t]));
    CP.whmTools = tools;

    // ---------- sidebar ----------
    const side = html(`<div class="side-body">
      <div class="side-btns"><button type="button" class="ex">Expand</button><button type="button" class="co">Collapse</button></div>
      <div class="side-find"><input type="search" id="tree-search" placeholder="Search Tools (Ctrl /)" aria-label="Filter the tool menu"></div>
      <nav class="tree" aria-label="Tools"></nav></div>`);
    const tree = $('.tree', side);
    const open = new Set(CP.pref('cp_tree', []));
    const setOpen = (el, on, keep = true) => {
      el.classList.toggle('open', on); $('.cat-b', el).setAttribute('aria-expanded', on);
      if (keep) { if (on) open.add(el.dataset.cat); else open.delete(el.dataset.cat); CP.setPref('cp_tree', [...open]); }
    };
    for (const c of cats) {
      const el = html(`<div class="cat" data-cat="${esc(c.category)}"><button type="button" class="cat-b" aria-expanded="false">${icon(CP.WHM_CAT_ICON[c.category] || 'apps')}<span>${esc(c.category)}</span>${icon('chev', 'chev')}</button><ul>${
        c.items.map((i) => `<li data-k="${esc(`${i.title} ${i.keywords} ${c.category}`.toLowerCase())}"><a href="#/${i.id}" data-id="${i.id}" class="${CP.views[i.id] ? '' : 'soon'}">${esc(i.title)}</a></li>`).join('')}</ul></div>`);
      $('.cat-b', el).onclick = () => setOpen(el, !el.classList.contains('open'));
      setOpen(el, open.has(c.category), false);
      tree.append(el);
    }
    const none = html('<div class="tree-none" hidden>No tools match.</div>'); tree.append(none);
    const treeFind = $('#tree-search', side);
    const filterTree = () => {
      const q = treeFind.value.trim().toLowerCase(); let total = 0;
      for (const cat of $$('.cat', tree)) {
        let n = 0;
        for (const li of $$('li', cat)) { const hit = !q || li.dataset.k.includes(q); li.hidden = !hit; if (hit) n++; }
        cat.hidden = !n; total += n;
        setOpen(cat, q ? n > 0 : open.has(cat.dataset.cat), false);
      }
      none.hidden = total > 0;
    };
    treeFind.addEventListener('input', filterTree);
    treeFind.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { treeFind.value = ''; filterTree(); }
      if (e.key === 'Enter' && treeFind.value.trim()) { const a = $$('.cat:not([hidden]) li:not([hidden]) a', tree)[0]; if (a) a.click(); }
    });
    $('.ex', side).onclick = () => $$('.cat', tree).forEach((c) => setOpen(c, true));
    $('.co', side).onclick = () => $$('.cat', tree).forEach((c) => setOpen(c, false));

    // ---------- server strip ----------
    const strip = html(`<div class="strip" aria-label="Server summary">
      <div><span>Username</span><b>${esc(actor.name)}</b></div><div><span>Hostname</span><b class="h">…</b></div>
      <div class="opt"><span>OS</span><b class="os">…</b></div><div class="opt"><span>Panel Version</span><b>${esc(F.VERSION || '')}</b></div>
      <div class="push load"><span>Load Averages</span><b class="la">…</b></div>
      <a class="pill" href="#/server_status">Checking services</a></div>`);
    const load = (l) => { $('.la', strip).textContent = l.map((x) => x.toFixed(2)).join('  '); };
    CP.rpc('system.overview').then((o) => { $('.h', strip).textContent = o.hostname; $('.os', strip).textContent = o.distro; load(o.loadavg); }).catch(() => {});
    CP.everyWhileActive(15000, () => CP.rpc('system.stats').then((s) => load(s.loadavg)).catch(() => {}));

    // The bell and the service pill share one look at the services.
    const notices = async () => {
      const [services, o] = await Promise.all([CP.rpc('system.services').catch(() => null), CP.rpc('system.overview').catch(() => null)]);
      const out = []; const pill = $('.pill', strip);
      if (services) {
        const down = services.filter(isDown);
        pill.className = `pill ${down.length ? 'err' : 'ok'}`;
        pill.textContent = down.length ? `${down.length} service${down.length > 1 ? 's' : ''} down` : 'All services running';
        for (const s of down) out.push({ kind: 'err', title: `${s.label} is not running`, text: 'Open Restart Services to start it.', href: byId.restart_services ? '#/restart_services' : '#/server_status' });
      } else { pill.className = 'pill'; pill.textContent = 'Service status unavailable'; }
      for (const d of o ? o.disks : []) if (d.used / d.size >= 0.85) out.push({ kind: d.used / d.size >= 0.95 ? 'err' : 'warn', title: `Disk ${d.mount} is ${Math.round(d.used / d.size * 100)}% full`, text: `${CP.bytes(d.avail)} left.`, href: '#/server_info' });
      return out;
    };

    const find = async (q) => {
      const hits = CP.matchTools(tools, q).slice(0, 8).map((t) => ({ group: 'Tools', title: t.title, sub: t.cat, icon: t.icon, href: `#/${t.id}` }));
      const accts = await CP.rpc('accounts.list', { search: q.slice(0, 100) }).catch(() => []);
      return [...hits, ...accts.slice(0, 8).map((a) => ({ group: 'Accounts', title: a.domain, sub: `${a.username}${a.suspended ? ', suspended' : ''}`, icon: 'user', href: `#/modify_account?user=${encodeURIComponent(a.username)}` }))];
    };
    CP.noticeArgs = [session];
    const frame = CP.frame({
      cls: 'whm', branding, label: 'Admin', side, strip, notices, userName: actor.name, tag: actor.role === 'root' ? 'Root' : 'Reseller',
      search: { placeholder: 'Search Tools and Accounts (/)', find },
      menu: [
        byId.root_password && CP.views.root_password && { label: 'Change Password', icon: 'password', href: '#/root_password' },
        byId.two_factor_whm && CP.views.two_factor_whm && { label: 'Two-Factor Authentication', icon: 'key-2fa', href: '#/two_factor_whm' },
        byId.audit_log && { label: 'Audit Log', icon: 'history', href: '#/audit_log' },
        { label: 'Change Language', icon: 'globe', onClick: CP.lang.choose },
        { label: 'Log Out', icon: 'logout', onClick: CP.logout },
      ].filter(Boolean),
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== '/' || !e.ctrlKey || $('.modal-back')) return;
      e.preventDefault(); if ($('.menu-btn').offsetParent) frame.drawer(true);
      treeFind.focus(); treeFind.select();
    });

    // ---------- pages ----------
    const crumbs = (list) => html(`<nav class="crumbs" aria-label="Breadcrumb"><ol>${list.map(([label, href]) => `<li>${href ? `<a href="${esc(href)}">${esc(label)}</a>` : `<span aria-current="page">${esc(label)}</span>`}</li>`).join('')}</ol></nav>`);
    const route = async () => {
      CP.clearTimers(); frame.drawer(false);
      const { id, params } = CP.parseHash();
      const t = byId[id]; const cat = id === 'category' && cats.find((c) => c.category === params.name);
      for (const a of $$('.tree li a')) { const on = a.dataset.id === id; a.classList.toggle('on', on); if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); }
      if (t) {
        const el = $$('.cat', tree).find((c) => c.dataset.cat === t.cat);
        if (!el.classList.contains('open')) setOpen(el, true);
        const a = $('a.on', el); const r = a.getBoundingClientRect(); const box = tree.getBoundingClientRect();
        if (r.top < box.top || r.bottom > box.bottom) tree.scrollTop += r.top - box.top - box.height / 3;
      }
      const title = id === 'home' ? 'Home' : t ? t.title : cat ? cat.category : 'Page not found';
      const main = CP.newPage(id === 'home' ? '' : title, `${branding.name} Admin`);
      main.append(html(`<div class="page-title">${duo(id === 'home' ? 'home' : t ? t.icon : cat ? CP.WHM_CAT_ICON[cat.category] : 'error')}<h1>${esc(title)}</h1></div>`));
      main.append(crumbs(id === 'home' ? [['Home']] : t ? [['Home', '#/home'], [t.cat, catHref(t.cat)], [t.title]] : [['Home', '#/home'], [title]]));
      const body = html('<div></div>'); main.append(body);
      if (cat) { body.append(toolCards(tools.filter((x) => x.cat === cat.category))); return; }
      const view = CP.views[id === 'home' ? 'whm_home' : id];
      if (id !== 'home' && !t) { body.append(html(`<p>${F.WHM.some((c) => c.items.some((i) => i.id === id)) ? 'Only the root user can open this tool.' : 'There is no page at this address.'} <a href="#/home">Go to the home page</a></p>`)); return; }
      if (!view) { body.append(CP.coming(t.title, t.phase)); return; }
      await CP.runView(view, body, t && CP.WHM_DESC[id], params, session);
    };
    CP.route = route;
    window.addEventListener('hashchange', route);
    route();
  };

  const toolCards = (list, cls = 'cards2') => html(`<div class="${cls}">${list.map((t) => `<a class="card-link ${CP.views[t.id] ? '' : 'soon'}" href="#/${t.id}">${duo(t.icon)}<span><b>${esc(t.title)}</b><small>${esc(CP.WHM_DESC[t.id] || '')}</small></span></a>`).join('')}</div>`);

  // ---------- home ----------
  CP.views.whm_home = async (root, _p, session) => {
    const cats = items(session.actor); const byId = Object.fromEntries(CP.whmTools.map((t) => [t.id, t]));
    const grid = html('<div class="home-grid"><div class="main-col"></div><aside class="info-side"></aside></div>'); root.append(grid); CP.showNews(root);
    const col = $('.main-col', grid); const side = $('.info-side', grid);
    const steps = html('<section hidden></section>'); const favs = html('<section></section>');
    col.append(steps, favs);

    const drawFavs = () => {
      const list = CP.pref('cp_favorites', FAVORITES).map((id) => byId[id]).filter(Boolean);
      favs.innerHTML = '';
      favs.append(html(`<div class="home-h"><h2>Favorites</h2><button type="button" class="btn sm">${icon('edit')} Edit Favorites</button></div>`));
      favs.append(list.length ? toolCards(list) : html('<p class="muted">You have no favorites. Choose the tools you use most with Edit Favorites.</p>'));
      $('button', favs).onclick = editFavs;
    };
    async function editFavs() {
      const now = CP.pref('cp_favorites', FAVORITES);
      const body = html(`<div><input type="search" placeholder="Find a tool" aria-label="Find a tool"><div class="fav-pick">${cats.map((c) => `<section><h3>${esc(c.category)}</h3>${
        c.items.map((i) => `<label data-k="${esc(`${i.title} ${i.keywords}`.toLowerCase())}"><input type="checkbox" value="${i.id}" ${now.includes(i.id) ? 'checked' : ''}> ${esc(i.title)}</label>`).join('')}</section>`).join('')}</div></div>`);
      $('input[type=search]', body).addEventListener('input', (e) => {
        const q = e.target.value.trim().toLowerCase();
        for (const s of $$('section', body)) { for (const l of $$('label', s)) l.hidden = !l.dataset.k.includes(q); s.hidden = !$('label:not([hidden])', s); }
      });
      const r = await CP.modal({ title: 'Edit Favorites', body, buttons: [{ label: 'Use Defaults', value: 'reset' }, { label: 'Cancel', value: null }, { label: 'Save', cls: 'primary', value: 'save' }] });
      if (!r) return;
      const picked = $$('input:checked', body).map((x) => x.value);
      // Tools that were favorites already keep their order; new ones go last.
      CP.setPref('cp_favorites', r === 'reset' ? FAVORITES : [...now.filter((x) => picked.includes(x)), ...picked.filter((x) => !now.includes(x))]);
      drawFavs(); $('button', favs).focus();
    }
    drawFavs();

    col.append(html(`<section><div class="home-h"><h2>Tools</h2></div><div class="cards3">${cats.map((c) => `<a class="card-link" href="${esc(catHref(c.category))}">${duo(CP.WHM_CAT_ICON[c.category] || 'apps')}<span><b>${esc(c.category)}</b><small>${esc(c.items.slice(0, 3).map((i) => i.title).join(', '))}${c.items.length > 3 ? ` and ${c.items.length - 3} more` : ''}</small></span></a>`).join('')}</div></section>`));

    const drawSteps = async () => {
      const [basic, pkgs, accts] = await Promise.all([CP.rpc('settings.basic'), CP.rpc('packages.list'), CP.rpc('accounts.list')]);
      const off = new Set(CP.pref('cp_steps_off', []));
      const todo = [
        !basic.contactEmail && ['contact', 'basic_setup', 'contacts', 'Add your contact information', 'The server sends its alerts to this address.'],
        (!basic.nameservers.length || basic.nameservers.some((n) => /\.example\.(com|net|org)$/.test(n))) && ['ns', 'basic_setup', 'dns', 'Set your nameservers', 'New domains use these names in their DNS records.'],
        !pkgs.some((p) => p.name !== 'default') && ['package', 'add_package', 'package-plus', 'Create your first package', 'A package holds the limits that new accounts start with.'],
        !accts.length && ['account', 'create_account', 'user-plus', 'Create your first account', 'Each account hosts a domain with its own files, mail and databases.'],
      ].filter((s) => s && !off.has(s[0]) && byId[s[1]]);
      steps.hidden = !todo.length; steps.innerHTML = '';
      if (!todo.length) return;
      steps.append(html('<div class="home-h"><h2>Important next steps</h2></div>'));
      const cards = html('<div class="cards2"></div>'); steps.append(cards);
      for (const [key, id, ic, title, text] of todo) {
        const c = html(`<div class="card-link step">${duo(ic)}<span><b><a href="#/${id}">${esc(title)}</a></b><small>${esc(text)}</small></span><button type="button" class="x" aria-label="Dismiss: ${esc(title)}">${icon('x', 'sm')}</button></div>`);
        $('.x', c).onclick = () => { CP.setPref('cp_steps_off', [...off, key]); off.add(key); c.remove(); if (!cards.children.length) steps.hidden = true; };
        cards.append(c);
      }
    };
    const drawStats = async () => {
      const o = await CP.rpc('system.overview'); const d = rootDisk(o);
      const reseller = session.actor.role !== 'root'; // the overview counts the whole server; a reseller sees their own accounts
      if (reseller) { const mine = await CP.rpc('accounts.list'); o.counts.accounts = mine.length; o.counts.suspended = mine.filter((a) => a.suspended).length; }
      const p = html(`<div class="panel"><div class="ph">Statistics</div><div class="pb"><dl>
        <dt>Primary IP Address</dt><dd>${esc(o.ip)}</dd>
        <dt>Accounts</dt><dd>${o.counts.accounts}${o.counts.suspended ? ` (${o.counts.suspended} suspended)` : ''}</dd>
        ${reseller ? '' : `<dt>Domains</dt><dd>${o.counts.domains}</dd><dt>Packages</dt><dd>${o.counts.packages}</dd>`}
        <dt>Uptime</dt><dd>${esc(CP.duration(o.uptime))}</dd></dl></div></div>`);
      for (const [label, text, used, limit] of [['CPU', `${o.cpuPercent}%`, o.cpuPercent, 100], ['Memory', `${CP.bytes(o.memory.used)} / ${CP.bytes(o.memory.total)}`, o.memory.used, o.memory.total], ['Disk', `${CP.bytes(d.used)} / ${CP.bytes(d.size)}`, d.used, d.size]]) {
        const u = html(`<div class="usage"><div class="top"><span>${label}</span><span>${esc(text)}</span></div></div>`); u.append(CP.meter(used, limit)); $('.pb', p).append(u);
      }
      side.innerHTML = ''; side.append(p, html('<p class="small"><a href="#/server_info">Server Information</a></p>'));
    };
    CP.every(15000, () => { if (!document.hidden) drawStats().catch(() => {}); });
    await Promise.all([drawSteps().catch(CP.fail), drawStats().catch((e) => side.append(html(`<div class="alert err">${esc(e.message)}</div>`)))]);
  };
}());
