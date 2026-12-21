'use strict';
// Admin panel layout: dark header, searchable function tree on the left, page area on the right.
(function () {
  const { $, $$, esc, html, icon } = CP;
  const WHM = window.CP_FEATURES.WHM;

  function items(actor) {
    return WHM.map((c) => ({ ...c, items: c.items.filter((i) => actor.role === 'root' || !i.rootOnly) })).filter((c) => c.items.length);
  }
  function find(id) {
    for (const c of WHM) for (const i of c.items) if (i.id === id) return { cat: c.category, item: i };
    return null;
  }

  CP.whmShell = (session) => {
    const { branding, actor } = session;
    document.body.innerHTML = '';
    document.body.append(html(`<div>
      <header class="whm-top">
        <a class="brand" href="#/home"><span class="logo sm">${esc(branding.short || 'CP')}</span><span>${esc(branding.name)} <b>Admin</b></span></a>
        <span class="tag">${esc(actor.role === 'root' ? 'ROOT' : 'RESELLER')}</span>
        <div class="top-right">
          <span class="top-btn">${icon('user')} ${esc(actor.name)}</span>
          <button class="top-btn" id="logout">${icon('logout')} Log out</button>
        </div>
      </header>
      <div class="whm-body">
        <aside class="whm-side">
          <div class="search"><input type="search" id="tree-search" placeholder="Search Tools and Accounts"></div>
          <nav class="tree"></nav>
        </aside>
        <main class="whm-main" id="main"></main>
      </div></div>`));
    $('#logout').onclick = CP.logout;
    const tree = $('.tree');
    const cats = items(actor);
    tree.append(html(`<a class="home" href="#/home">${icon('home')} Home</a>`));
    for (const c of cats) {
      const el = html(`<div class="cat"><a>${icon(CP.WHM_CAT_ICON[c.category] || 'apps')} ${esc(c.category)}${icon('chev', 'chev')}</a><ul></ul></div>`);
      el.firstElementChild.onclick = () => el.classList.toggle('open');
      for (const i of c.items) {
        $('ul', el).append(html(`<li data-k="${esc(`${i.title} ${i.keywords} ${c.category}`.toLowerCase())}"><a href="#/${i.id}" data-id="${i.id}" class="${CP.views[i.id] ? '' : 'soon'}">${esc(i.title)}</a></li>`));
      }
      tree.append(el);
    }
    $('#tree-search').addEventListener('input', (e) => {
      const q = e.target.value.trim().toLowerCase();
      for (const cat of $$('.cat', tree)) {
        let any = false;
        for (const li of $$('li', cat)) { const hit = !q || li.dataset.k.includes(q); li.classList.toggle('hidden', !hit); any = any || hit; }
        cat.classList.toggle('hidden', !any);
        cat.classList.toggle('open', !!q && any);
      }
    });

    const route = async () => {
      CP.clearTimers();
      const { id, params } = CP.parseHash();
      const main = $('#main').cloneNode(false);
      $('#main').replaceWith(main);
      $$('.tree a').forEach((a) => a.classList.toggle('on', a.dataset.id === id || (id === 'home' && a.classList.contains('home'))));
      const f = find(id);
      if (f) { const cat = $$('.cat', tree).find((c) => c.textContent.includes(f.cat)); if (cat) cat.classList.add('open'); }
      const title = id === 'home' ? 'Home' : f ? f.item.title : 'Not found';
      main.append(html(`<div class="crumbs"><a href="#/home">Home</a>${f ? ` » ${esc(f.cat)} » ${esc(f.item.title)}` : ''}</div>`));
      main.append(html(`<div class="page-title"><span class="ico c-whm">${icon(f ? CP.WHM_CAT_ICON[f.cat] : 'home')}</span><h1>${esc(title)}</h1></div>`));
      const body = html('<div></div>'); main.append(body);
      const view = CP.views[id === 'home' ? 'whm_home' : id];
      if (!view) { body.append(f ? CP.coming(f.item.title, f.item.phase) : html('<p>No such page.</p>')); return; }
      try { await view(body, params, session); } catch (e) { body.append(html(`<div class="alert err">${esc(e.message)}</div>`)); }
    };
    CP.route = route;
    window.addEventListener('hashchange', route);
    route();
  };

  // Home: server snapshot + every category as a tile.
  CP.views.whm_home = async (root, _p, session) => {
    const cards = html('<div class="stat-cards"></div>'); root.append(cards);
    const grid = html('<div class="whm-home-grid"></div>'); root.append(grid);
    for (const c of items(session.actor)) {
      const first = c.items[0];
      grid.append(html(`<a class="whm-tile" href="#/${first.id}"><span class="ico c-whm">${icon(CP.WHM_CAT_ICON[c.category] || 'apps')}</span>
        <span><b>${esc(c.category)}</b><small>${esc(c.items.slice(0, 3).map((i) => i.title).join(' · '))}</small></span></a>`));
    }
    try {
      const o = await CP.rpc('system.overview');
      const disk = o.disks.find((d) => d.mount === '/') || o.disks[0] || { used: 0, size: 0 };
      const card = (l, v, used, limit) => { const el = html(`<div class="stat-card"><div class="l">${esc(l)}</div><div class="v">${esc(v)}</div></div>`); if (limit) el.append(CP.meter(used, limit)); return el; };
      cards.append(card('Accounts', `${o.counts.accounts} (${o.counts.suspended} suspended)`),
        card('CPU', `${o.cpuPercent}%`, o.cpuPercent, 100),
        card('Memory', `${CP.bytes(o.memory.used)} / ${CP.bytes(o.memory.total)}`, o.memory.used, o.memory.total),
        card('Disk /', `${CP.bytes(disk.used)} / ${CP.bytes(disk.size)}`, disk.used, disk.size),
        card('Load', o.loadavg.map((x) => x.toFixed(2)).join(' ')),
        card('Server', `${o.hostname} · ${o.ip}`));
    } catch (e) { cards.append(html(`<div class="alert err">${esc(e.message)}</div>`)); }
  };
}());
