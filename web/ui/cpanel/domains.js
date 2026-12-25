'use strict';
// Hosting panel Domains group (Domains, Subdomains, Aliases, Redirects, Zone Editor, Site Publisher) and the
// .htaccess tools (Hotlink Protection, Indexes, Error Pages, MIME Types).
(function () {
  const { $, esc, html, rpc, icon } = CP;
  const TYPE = { main: 'Main domain', addon: 'Addon domain', sub: 'Subdomain', alias: 'Alias' };
  const used = (u, label) => `<p class="small muted">${u[1] === null ? `${u[0]} ${label}, no limit.` : `${u[0]} of ${u[1]} ${label} used.`}</p>`;
  const docrootLink = (r) => (r.docroot ? `<a class="mono" href="#/file_manager?path=${encodeURIComponent(r.docroot)}">~${esc(r.docroot)}</a>` : '<span class="muted">Same as the main domain</span>');
  const sslBadge = (r) => (r.ssl ? `<span class="badge ok" title="${esc(r.cert ? `${r.cert.issuer}, expires ${CP.date(r.cert.not_after)}` : '')}">${icon('lock')} ${r.cert && r.cert.source === 'self-signed' ? 'Self-signed' : 'Secure'}</span>` : '<span class="badge">Not secure</span>');
  async function notes(r) { for (const n of r.notes || []) CP.toast(n, 'err'); }

  // Shared "create" form: Domains (any type), Subdomains, Aliases.
  function createForm(d, type, { title, button }) {
    const parents = d.domains.filter((x) => x.type === 'main' || x.type === 'addon').map((x) => x.domain);
    const f = html(`<form class="panel"><div class="ph">${esc(title)}</div><div class="pb">
      ${type === 'any' ? `<div class="choice">${['addon', 'sub', 'alias'].map((t, i) => `<label><input type="radio" name="type" value="${t}" ${i ? '' : 'checked'}> ${{ addon: 'A separate website (addon domain)', sub: 'A subdomain of one of my domains', alias: 'The same website as my main domain (alias)' }[t]}</label>`).join('')}</div>` : `<input type="hidden" name="type" value="${type}">`}
      <label class="f t-dom"><span>Domain</span><input type="text" name="domain" placeholder="example.com" autocomplete="off" spellcheck="false"></label>
      <label class="f t-sub"><span>Subdomain</span><div class="input-group"><input type="text" name="sub" placeholder="blog" autocomplete="off" spellcheck="false"><span class="addon">.</span>
        <select name="parent">${parents.map((p) => `<option>${esc(p)}</option>`).join('')}</select></div></label>
      <label class="f t-root"><span>Document Root</span><div class="input-group"><span class="addon mono">~</span><input type="text" name="docroot" class="mono"></div>
        <span class="f-help">The folder that holds the website's files. It must be inside public_html.</span></label>
      <p class="small muted t-alias">An alias shows the same website as ${esc(d.main)}. Point the domain's nameservers at this server first.</p>
      <div class="btn-row"><button class="btn primary">${esc(button)}</button></div>
      <div class="usage"></div></div></form>`);
    const dr = $('[name=docroot]', f); let touched = false;
    dr.oninput = () => { touched = true; };
    const show = () => {
      const t = CP.formData(f).type;
      $('.t-dom', f).hidden = t === 'sub'; $('.t-sub', f).hidden = t !== 'sub'; $('.t-root', f).hidden = t === 'alias'; $('.t-alias', f).hidden = t !== 'alias';
      $('.usage', f).innerHTML = used(d.usage[t], { addon: 'addon domains', sub: 'subdomains', alias: 'aliases' }[t]);
      const fd = CP.formData(f);
      if (!touched) dr.value = `/public_html/${t === 'sub' ? (fd.sub ? `${fd.sub}.${fd.parent}` : '') : fd.domain}`;
    };
    f.oninput = show; f.onchange = show; show();
    f.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(f);
      const v = CP.formData(f);
      const args = { type: v.type, docroot: v.type === 'alias' ? undefined : v.docroot };
      if (v.type === 'sub') Object.assign(args, { sub: v.sub, parent: v.parent }); else args.domain = v.domain;
      try {
        const r = await CP.busy($('.btn.primary', f), () => rpc('domains.create', args));
        CP.toast(`Created ${r.domain}`); notes(r); CP.route();
      } catch (er) { CP.showError(f, er); }
    };
    return f;
  }
  function domainActions(r, { manage = true } = {}) {
    const items = [];
    if (manage && ['main', 'addon'].includes(r.type)) items.push({ label: 'Wildcard', onClick: () => wildcard(r) });
    if (manage && r.type !== 'alias') items.push({ label: 'Manage', icon: 'edit', onClick: () => manageDomain(r) });
    if (r.type !== 'main') items.push({ label: 'Remove', icon: 'trash', cls: 'danger', onClick: () => removeDomain(r) });
    return CP.actions(items);
  }
  async function removeDomain(r) {
    const ok = await CP.confirm(`Remove ${r.domain}`, `<p>Remove <b>${esc(r.domain)}</b> from your account? Its DNS ${r.type === 'sub' ? 'record' : 'zone'}, redirects and SSL certificate are removed too.</p>
      ${r.docroot ? `<p class="small muted">The files in ~${esc(r.docroot)} are kept.</p>` : ''}`, { label: 'Remove', danger: true });
    if (!ok) return;
    try { await rpc('domains.delete', { domain: r.domain }); CP.toast(`Removed ${r.domain}`); CP.route(); } catch (e) { CP.fail(e); }
  }
  function wildcard(r) {
    const body = html(`<form><p>Show one website for every subdomain of ${esc(r.domain)} that does not have its own, such as anything.${esc(r.domain)}.</p>
      <label class="check f"><input type="checkbox" name="enabled" ${r.wildcard ? 'checked' : ''}> Use *.${esc(r.domain)}</label>
      <label class="f"><span>Document Root</span><div class="input-group"><span class="addon mono">~</span><input type="text" name="docroot" class="mono" value="${esc(r.wildcard ? r.wildcard.docroot : `/public_html/_wildcard.${r.domain}`)}"></div></label>
      <p class="small muted">${r.wildcard && r.wildcard.https ? 'HTTPS works for these names.' : `HTTPS needs a wildcard certificate: install one that covers ${esc(r.domain)} and *.${esc(r.domain)} in SSL/TLS. AutoSSL cannot issue these.`}</p></form>`);
    CP.modal({ title: `Wildcard Subdomains of ${r.domain}`, body, buttons: [{ label: 'Cancel', value: false }, { label: 'Save', cls: 'primary', action: async (b) => {
      const v = CP.formData(b); const res = await rpc('domains.wildcard', { domain: r.domain, enabled: !!v.enabled, ...(v.enabled ? { docroot: v.docroot } : {}) }); CP.toast('Saved'); notes(res); CP.route();
    } }] });
  }
  function manageDomain(r) {
    const body = html(`<form>
      ${r.type === 'main' ? `<p class="small muted">The main domain's document root is ~/public_html.</p>` : `<label class="f"><span>Document Root</span><div class="input-group"><span class="addon mono">~</span><input type="text" name="docroot" class="mono" value="${esc(r.docroot)}"></div></label>`}
      <label class="check f"><input type="checkbox" name="forceHttps" ${r.forceHttps ? 'checked' : ''} ${r.ssl ? '' : 'disabled'}> Force HTTPS Redirect</label>
      <p class="small muted">${r.ssl ? 'Visitors who use http:// are sent to https:// automatically.' : 'Available once the domain has an SSL certificate (see SSL/TLS Status).'}</p></form>`);
    CP.modal({ title: `Manage ${r.domain}`, body, buttons: [{ label: 'Cancel', value: false }, { label: 'Save', cls: 'primary', action: async (b) => {
      const v = CP.formData(b); const args = { domain: r.domain, forceHttps: !!v.forceHttps };
      if (r.type !== 'main' && v.docroot !== r.docroot) args.docroot = v.docroot;
      await rpc('domains.update', args); CP.toast('Saved'); CP.route();
    } }] });
  }

  CP.views.domains = async (root) => {
    const d = await rpc('domains.list');
    root.append(html('<p class="lead">All the domains on your account in one place. Add a website on a new domain, a subdomain, or an alias of your main domain.</p>'));
    root.append(createForm(d, 'any', { title: 'Create a New Domain', button: 'Submit' }));
    const list = html('<div class="panel"><div class="ph">Domains</div><div class="pb"></div></div>');
    $('.pb', list).append(CP.table({
      search: true,
      columns: [
        { key: 'domain', label: 'Domain', render: (r) => `<a href="http://${esc(r.domain)}/" target="_blank" rel="noopener">${esc(r.domain)}</a> ${r.type === 'main' ? '<span class="badge">Main domain</span>' : ''}${r.wildcard ? ' <span class="badge">*. wildcard</span>' : ''}` },
        { key: 'type', label: 'Type', render: (r) => TYPE[r.type] },
        { key: 'docroot', label: 'Document Root', render: docrootLink },
        { key: 'ssl', label: 'HTTPS', render: (r) => `${sslBadge(r)}${r.forceHttps ? ' <span class="badge">Forced</span>' : ''}` },
        { key: 'a', label: 'Actions', sort: false, render: (r) => domainActions(r) },
      ],
      rows: d.domains,
    }));
    root.append(list);
  };

  CP.views.subdomains = async (root) => {
    const d = await rpc('domains.list');
    root.append(html('<p class="lead">A subdomain is a part of your domain with its own website, such as blog.example.com.</p>'));
    root.append(createForm(d, 'sub', { title: 'Create a Subdomain', button: 'Create' }));
    const list = html('<div class="panel"><div class="ph">Subdomains</div><div class="pb"></div></div>');
    $('.pb', list).append(CP.table({
      search: true, empty: 'You have no subdomains.',
      columns: [
        { key: 'domain', label: 'Subdomain', render: (r) => `<a href="http://${esc(r.domain)}/" target="_blank" rel="noopener">${esc(r.domain)}</a>` },
        { key: 'docroot', label: 'Document Root', render: docrootLink },
        { key: 'ssl', label: 'HTTPS', render: sslBadge },
        { key: 'a', label: 'Actions', sort: false, render: (r) => domainActions(r) },
      ],
      rows: d.domains.filter((x) => x.type === 'sub'),
    }));
    root.append(list);
  };

  CP.views.aliases = async (root) => {
    const d = await rpc('domains.list');
    root.append(html(`<p class="lead">Aliases show the same website as your main domain, ${esc(d.main)}. The domain must use this server's nameservers.</p>`));
    root.append(createForm(d, 'alias', { title: 'Create a New Alias', button: 'Add Domain' }));
    const list = html('<div class="panel"><div class="ph">Aliases</div><div class="pb"></div></div>');
    $('.pb', list).append(CP.table({
      empty: 'You have no aliases.',
      columns: [
        { key: 'domain', label: 'Domain', render: (r) => `<a href="http://${esc(r.domain)}/" target="_blank" rel="noopener">${esc(r.domain)}</a>` },
        { key: 'x', label: 'Shows', sort: false, render: () => esc(d.main) },
        { key: 'a', label: 'Actions', sort: false, render: (r) => domainActions(r, { manage: false }) },
      ],
      rows: d.domains.filter((x) => x.type === 'alias'),
    }));
    root.append(list);
  };

  // ---------------------------------------------------------------- Redirects
  CP.views.redirects = async (root) => {
    const [d, list] = await Promise.all([rpc('domains.list'), rpc('redirects.list')]);
    const f = html(`<form class="panel"><div class="ph">Add Redirect</div><div class="pb">
      <label class="f"><span>Type</span><select name="code"><option value="301">Permanent (301)</option><option value="302">Temporary (302)</option></select></label>
      <label class="f"><span>Domain</span><div class="input-group"><select name="domain"><option value="*">** All Public Domains **</option>
        ${d.domains.map((x) => `<option>${esc(x.domain)}</option>`).join('')}</select><span class="addon mono">/</span><input type="text" name="path" class="mono" placeholder="old-page"></div></label>
      <label class="f"><span>Redirects to</span><input type="url" name="target" class="mono" placeholder="https://example.com/new-page"></label>
      <div class="f"><span>www. redirection</span><div class="choice">
        <label><input type="radio" name="www" value="only"> Only redirect with www.</label>
        <label><input type="radio" name="www" value="both" checked> Redirect with or without www.</label>
        <label><input type="radio" name="www" value="no"> Do Not Redirect www.</label></div></div>
      <label class="check f"><input type="checkbox" name="wildcard"> Wild Card Redirect <span class="small muted">(keep the rest of the address: /old/page → target/page)</span></label>
      <div class="btn-row"><button class="btn primary">Add</button></div></div></form>`);
    f.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(f);
      const v = CP.formData(f);
      try {
        await CP.busy($('.btn.primary', f), () => rpc('redirects.add', { domain: v.domain, path: `/${v.path.replace(/^\/+/, '')}`, code: Number(v.code), target: v.target, www: v.www, wildcard: !!v.wildcard }));
        CP.toast('Redirect added'); CP.route();
      } catch (er) { CP.showError(f, er); }
    };
    root.append(html('<p class="lead">Send visitors from one address to another. Redirects are written to the .htaccess file of the website.</p>'), f);
    const p = html('<div class="panel"><div class="ph">Current Redirects</div><div class="pb"></div></div>');
    $('.pb', p).append(CP.table({
      search: true, empty: 'There are no redirects.',
      columns: [
        { key: 'domain', label: 'Domain', render: (r) => (r.domain === '*' ? 'All domains' : esc(r.domain)) },
        { key: 'path', label: 'Directory', render: (r) => `<span class="mono">${esc(r.path)}</span>` },
        { key: 'www', label: 'www.', render: (r) => ({ only: 'only', both: 'with or without', no: 'not www.' }[r.www]) },
        { key: 'wildcard', label: 'Wildcard', render: (r) => (r.wildcard ? 'Yes' : 'No') },
        { key: 'code', label: 'Type', render: (r) => (r.code === 301 ? 'Permanent' : 'Temporary') },
        { key: 'target', label: 'Redirect URL', render: (r) => `<span class="mono small">${esc(r.target)}</span>` },
        { key: 'a', label: 'Actions', sort: false, render: (r) => CP.actions([{ label: 'Delete', icon: 'trash', cls: 'danger', onClick: async () => {
          try { await rpc('redirects.delete', { id: r.id }); CP.toast('Redirect removed'); CP.route(); } catch (e) { CP.fail(e); }
        } }]) },
      ],
      rows: list,
    }));
    root.append(p);
  };

  // ---------------------------------------------------------------- Zone Editor
  CP.views.zone_editor = async (root) => {
    const d = await rpc('dns.myZones');
    if (!d.available) { root.append(html('<div class="alert warn">The DNS server is not running on this server. Ask your hosting provider.</div>')); return; }
    const types = d.types.filter((x) => x !== 'NS');
    await CP.zoneEditor(root, { zones: d.zones.map((z) => ({ zone: z })), ops: { records: 'dns.records', add: 'dns.add', edit: 'dns.edit', delete: 'dns.delete', sec: 'dns.dnssec' }, types, admin: false });
  };

  // ---------------------------------------------------------------- Site Publisher
  CP.views.site_publisher = async (root) => {
    const d = await rpc('domains.list');
    const tpl = { 'coming-soon': ['Coming Soon', 'A simple page that says your website is on its way.'], personal: ['Personal', 'Your name, a short introduction and how to reach you.'], business: ['Business', 'Your business name, what you do and your contact details.'] };
    const f = html(`<form class="panel"><div class="ph">Create a Website in Three Steps</div><div class="pb">
      <h4>1. Select a Domain</h4>
      <label class="f"><select name="domain">${d.domains.filter((x) => x.type !== 'alias').map((x) => `<option>${esc(x.domain)}</option>`).join('')}</select></label>
      <h4>2. Select a Template</h4>
      <div class="choice cards">${Object.entries(tpl).map(([k, [t, s]], i) => `<label class="card-choice"><input type="radio" name="template" value="${k}" ${i ? '' : 'checked'}><b>${t}</b><span class="small muted">${s}</span></label>`).join('')}</div>
      <h4>3. Customize and Publish</h4>
      <label class="f"><span>Title</span><input type="text" name="title" maxlength="120" required></label>
      <label class="f"><span>Tagline</span><input type="text" name="tagline" maxlength="200"></label>
      <label class="f"><span>About</span><textarea name="about" rows="5" maxlength="4000"></textarea></label>
      <label class="f"><span>Email</span><input type="email" name="email"></label>
      <label class="f"><span>Phone</span><input type="text" name="phone"></label>
      <label class="check f"><input type="checkbox" name="overwrite"> Replace an existing index.html</label>
      <div class="btn-row"><button class="btn primary">Publish</button></div></div></form>`);
    f.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(f);
      const v = CP.formData(f);
      try {
        const r = await CP.busy($('.btn.primary', f), () => rpc('publisher.publish', { ...v, overwrite: !!v.overwrite }));
        CP.toast('Published'); window.open(r.url, '_blank', 'noopener');
      } catch (er) { CP.showError(f, er); }
    };
    root.append(html('<p class="lead">Put a simple website online in a minute, with no coding. The page is written to index.html in the domain\'s document root.</p>'), f);
  };

  // ---------------------------------------------------------------- Hotlink Protection
  CP.views.hotlink = async (root) => {
    const h = await rpc('hotlink.get');
    const f = html(`<form class="panel"><div class="ph">Configure Hotlink Protection</div><div class="pb">
      <p>Hotlink protection is <b>${h.enabled ? 'enabled' : 'disabled'}</b>. It stops other websites from showing your images and files on their pages, which uses your bandwidth.</p>
      <label class="f"><span>URLs to allow access</span><textarea name="urls" rows="6" class="mono">${esc(h.urls.join('\n'))}</textarea><span class="f-help">One site per line. Your own domains should be listed.</span></label>
      <label class="f"><span>Block direct access for these extensions (comma-separated)</span><input type="text" name="exts" class="mono" value="${esc(h.exts.join(','))}"></label>
      <label class="check f"><input type="checkbox" name="allowDirect" ${h.allowDirect ? 'checked' : ''}> Allow direct requests (for example, when someone types the address of an image in the browser)</label>
      <label class="f"><span>Redirect the request to the following URL</span><input type="url" name="redirect" class="mono" value="${esc(h.redirect || '')}" placeholder="optional"></label>
      <div class="btn-row"><button class="btn primary" name="on">${h.enabled ? 'Update' : 'Enable'}</button>${h.enabled ? '<button type="button" class="btn danger off">Disable</button>' : ''}</div></div></form>`);
    const send = async (enabled) => {
      CP.clearErrors(f); const v = CP.formData(f);
      try {
        await rpc('hotlink.set', { enabled, urls: v.urls.split(/\s+/).filter(Boolean), exts: v.exts.split(/[\s,]+/).filter(Boolean), allowDirect: !!v.allowDirect, redirect: v.redirect });
        CP.toast(enabled ? 'Hotlink protection is on' : 'Hotlink protection is off'); CP.route();
      } catch (er) { CP.showError(f, er); }
    };
    f.onsubmit = (e) => { e.preventDefault(); send(true); };
    const off = $('.off', f); if (off) off.onclick = () => send(false);
    root.append(f);
  };

  // ---------------------------------------------------------------- Indexes (with folder browser)
  async function folderBrowser(root, title, onPick) {
    const dir = CP.parseHash().params.dir || '/public_html';
    const d = await rpc('files.list', { path: dir });
    const crumbs = dir.split('/').filter(Boolean);
    const p = html(`<div class="panel"><div class="ph">${esc(title)}</div><div class="pb">
      <p class="mono crumbs"><a href="#/${CP.parseHash().id}?dir=/">~</a>${crumbs.map((c, i) => ` / <a href="#/${CP.parseHash().id}?dir=${encodeURIComponent(`/${crumbs.slice(0, i + 1).join('/')}`)}">${esc(c)}</a>`).join('')}</p>
      <div class="list"></div></div></div>`);
    const folders = d.items.filter((i) => i.type === 'dir');
    $('.list', p).append(CP.table({
      empty: 'No folders here.',
      columns: [
        { key: 'name', label: 'Folder', render: (r) => `<a href="#/${CP.parseHash().id}?dir=${encodeURIComponent(`${dir.replace(/\/$/, '')}/${r.name}`)}">${icon('folder')} ${esc(r.name)}</a>` },
        { key: 'a', label: '', sort: false, render: (r) => CP.actions([{ label: 'Edit', icon: 'edit', onClick: () => onPick(`${dir.replace(/\/$/, '')}/${r.name}`) }]) },
      ],
      rows: folders,
    }));
    const here = html(`<div class="btn-row"><button class="btn">Edit this folder (${esc(dir)})</button></div>`);
    $('button', here).onclick = () => onPick(dir);
    $('.pb', p).append(here);
    root.append(p);
  }
  CP.views.indexes = async (root) => {
    root.append(html('<p class="lead">Choose what visitors see when they open a folder that has no index page.</p>'));
    await folderBrowser(root, 'Folders', async (dir) => {
      let cur;
      try { cur = await rpc('indexes.get', { dir }); } catch (e) { CP.fail(e); return; }
      const opts = { default: ['Default System Setting', 'Use the server\'s default.'], none: ['No Indexing', 'Visitors see an error instead of a file list.'], standard: ['Show Filename Only', 'A plain list of the files.'], fancy: ['Show Filename and Description', 'A list with icons, sizes and dates.'] };
      const body = html(`<form><p>Folder <b class="mono">~${esc(dir)}</b>. The setting also applies to the folders inside it.</p><div class="choice">${Object.entries(opts).map(([k, [t, s]]) => `<label><input type="radio" name="mode" value="${k}" ${cur.mode === k ? 'checked' : ''}> <b>${t}</b> <span class="small muted">${s}</span></label>`).join('')}</div></form>`);
      const ok = await CP.modal({ title: 'Set Indexing', body, buttons: [{ label: 'Cancel', value: false }, { label: 'Save', cls: 'primary', action: (b) => rpc('indexes.set', { dir, mode: CP.formData(b).mode }) }] });
      if (ok) CP.toast('Indexing saved');
    });
  };

  // ---------------------------------------------------------------- Error Pages
  CP.views.error_pages = async (root) => {
    const d = await rpc('domains.list');
    const doms = d.domains.filter((x) => x.type !== 'alias');
    const domain = CP.parseHash().params.domain || d.main;
    const sel = html(`<label class="f"><span>Managing</span><select>${doms.map((x) => `<option ${x.domain === domain ? 'selected' : ''}>${esc(x.domain)}</option>`).join('')}</select></label>`);
    $('select', sel).onchange = (e) => CP.go('error_pages', { domain: e.target.value });
    root.append(html('<p class="lead">Show your own page when a visitor hits an error, such as a missing page (404).</p>'), sel);
    const e = await rpc('errorpages.get', { domain });
    root.append(CP.table({
      columns: [
        { key: 'code', label: 'Code', render: (r) => `<b>${r.code}</b>` }, { key: 'name', label: 'Error' },
        { key: 'exists', label: 'Custom Page', render: (r) => (r.exists ? `<span class="badge ok">${r.code}.shtml</span>` : '<span class="muted">Default</span>') },
        { key: 'a', label: '', sort: false, render: (r) => CP.actions([{ label: 'Edit', icon: 'edit', onClick: () => edit(r) }]) },
      ],
      rows: e.codes,
    }));
    async function edit(r) {
      const cur = await rpc('errorpages.read', { domain, code: r.code });
      const tags = [['Referring URL', '<!--#echo var="HTTP_REFERER" -->'], ['Visitor\'s IP Address', '<!--#echo var="REMOTE_ADDR" -->'], ['Requested URL', '<!--#echo var="REQUEST_URI" -->'], ['Server Name', '<!--#echo var="HTTP_HOST" -->'], ['Visitor\'s Browser', '<!--#echo var="HTTP_USER_AGENT" -->']];
      const body = html(`<form><div class="btn-row wrap">${tags.map(([l, t]) => `<button type="button" class="btn small" data-t="${esc(t)}">${esc(l)}</button>`).join('')}</div>
        <textarea name="content" rows="14" class="mono" spellcheck="false">${esc(cur.content || `<!DOCTYPE html>\n<html><head><title>${r.code} ${r.name}</title></head>\n<body>\n<h1>${r.name}</h1>\n<p>The page <!--#echo var="REQUEST_URI" --> could not be shown.</p>\n</body></html>\n`)}</textarea>
        <p class="small muted">Saved as ${r.code}.shtml in the document root. Save an empty page to go back to the default.</p></form>`);
      const ta = $('textarea', body);
      CP.$$('[data-t]', body).forEach((b) => { b.onclick = () => { ta.setRangeText(b.dataset.t, ta.selectionStart, ta.selectionEnd, 'end'); ta.focus(); }; });
      const ok = await CP.modal({ title: `Edit ${r.code} (${r.name}) for ${domain}`, wide: true, body, buttons: [{ label: 'Cancel', value: false }, { label: 'Save', cls: 'primary', action: (b) => rpc('errorpages.save', { domain, code: r.code, content: CP.formData(b).content }) }] });
      if (ok) { CP.toast('Saved'); CP.route(); }
    }
  };

  // ---------------------------------------------------------------- MIME Types
  CP.views.mime_types = async (root) => {
    const list = await rpc('mime.list');
    const f = html(`<form class="panel"><div class="ph">Create a MIME Type</div><div class="pb">
      <label class="f"><span>MIME Type</span><input type="text" name="type" class="mono" placeholder="application/x-example"></label>
      <label class="f"><span>Extensions</span><input type="text" name="exts" class="mono" placeholder=".ex1 .ex2"><span class="f-help">Separate extensions with spaces.</span></label>
      <div class="btn-row"><button class="btn primary">Add</button></div></div></form>`);
    f.onsubmit = async (e) => {
      e.preventDefault(); CP.clearErrors(f);
      try { await CP.busy($('.btn.primary', f), () => rpc('mime.add', CP.formData(f))); CP.toast('MIME type added'); CP.route(); } catch (er) { CP.showError(f, er); }
    };
    root.append(html('<p class="lead">MIME types tell browsers how to handle a file type. The web server already knows the common ones; add types it does not know.</p>'), f);
    const p = html('<div class="panel"><div class="ph">User Defined MIME Types</div><div class="pb"></div></div>');
    $('.pb', p).append(CP.table({
      empty: 'You have not added any MIME types.',
      columns: [
        { key: 'type', label: 'MIME Type', render: (r) => `<span class="mono">${esc(r.type)}</span>` },
        { key: 'exts', label: 'Extensions', render: (r) => `<span class="mono">${r.exts.map((x) => `.${esc(x)}`).join(' ')}</span>` },
        { key: 'a', label: '', sort: false, render: (r) => CP.actions([{ label: 'Delete', icon: 'trash', cls: 'danger', onClick: async () => {
          try { await rpc('mime.delete', { type: r.type }); CP.route(); } catch (e) { CP.fail(e); }
        } }]) },
      ],
      rows: list,
    }));
    root.append(p);
  };
}());
