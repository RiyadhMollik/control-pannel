'use strict';
(() => {
  const { esc, api, $, toast, busy, modal, fail } = CP;

  function sslDialog(a, email) {
    const body = modal.open(`HTTPS for ${a.domain}`, `<form class="form" id="ssl-form">
      <p>Gets a free certificate from <b>Let's Encrypt</b> and switches the site to HTTPS (HTTP redirects to HTTPS). Certificates renew automatically.</p>
      <div class="notice info small">Before you start: the domain's DNS must point at this server's public IP, and port 80 must be reachable from the internet. This does not work for <code>.test</code>/<code>.local</code> domains.</div>
      <label>Email for expiry notices <input name="email" type="email" required value="${esc(email)}"></label>
      <label class="row"><input type="checkbox" name="www" ${a.domain.startsWith('www.') ? 'disabled' : ''}> Also cover <code>www.${esc(a.domain)}</code> (only if it has DNS too)</label>
      <label class="row"><input type="checkbox" name="agree" required> I agree to the <a href="https://letsencrypt.org/repository/" target="_blank" rel="noopener">Let's Encrypt Subscriber Agreement</a></label>
      <div class="modal-foot"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Get certificate</button></div>
    </form>`);
    $('#ssl-form', body).onsubmit = (e) => {
      e.preventDefault(); const f = e.target;
      busy(e.submitter, async () => {
        const r = await api('/api/ssl/issue', { id: a.id, email: f.email.value, www: f.www.checked, agree: f.agree.checked });
        CP.watchTask(r.task, `Certificate for ${a.domain}`); modal.onclose = () => CP.route();
      });
    };
  }

  CP.views.websites = async (el) => {
    const [st, { apps }, ssl] = await Promise.all([api('/api/web/status'), api('/api/apps/list'), api('/api/ssl/status')]);
    const withDomain = apps.filter((a) => a.domain);
    const ready = st.nginx && st.helper && st.sudo;
    const sslReady = ssl.helper && ssl.sudo;
    const check = (ok, label) => `<li>${ok ? '<span class="badge green">✓</span>' : '<span class="badge red">✗</span>'} ${label}</li>`;
    const certFor = (d) => ssl.certificates.find((c) => c.domains.includes(d));

    el.innerHTML = `
      ${ready && sslReady ? '' : `<div class="notice"><b>Web server setup needed.</b> Run this once in a terminal, from the panel folder (it is safe to re-run):<br><code>sudo scripts/setup.sh</code><br>
        It installs nginx, PHP-FPM and certbot, creates a PHP pool that runs as your user, lets nginx read your sites folder, and allows the panel to run exactly two root helpers: <code>cp-nginx-apply</code> and <code>cp-certbot</code>.</div>`}
      <div class="grid">
        <div class="card"><h2>Status</h2><ul class="plain">
          ${check(st.nginx, 'nginx installed')}${check(st.phpFpm, 'PHP-FPM installed')}${check(st.helper && st.sudo, 'Panel can apply vhosts')}${check(sslReady, 'Panel can request SSL certificates')}
        </ul><p class="muted small">PHP-FPM socket: <code>${esc(st.phpFpmSocket)}</code></p></div>
        <div class="card"><h2>Apply configuration</h2>
          <p class="muted">Writes every domain's vhost into <code>/etc/nginx/sites-enabled/cp-*.conf</code>, runs <code>nginx -t</code>, and reloads. If the test fails, the old config is restored.</p>
          <button class="btn primary" id="w-apply" ${ready ? '' : 'disabled'}>Apply to nginx</button>
        </div>
      </div>
      <div class="card"><h2>Domains <span class="badge">${withDomain.length}</span><span class="spacer"></span>${CP.can('apps') ? '<a class="btn" href="#/apps">Manage applications</a>' : ''}</h2>
        <div class="table-wrap"><table><thead><tr><th>Domain</th><th>App</th><th>Backend</th><th>HTTPS</th><th></th></tr></thead><tbody>
        ${withDomain.length ? withDomain.map((a) => {
          const c = certFor(a.domain);
          const httpsCell = a.ssl ? `<span class="badge green">on</span>${c ? ` <span class="muted small">expires ${esc(c.expiry.split(' ')[0])}</span>` : ''}` : '<span class="badge">off</span>';
          return `<tr><td><a href="${a.ssl ? 'https' : 'http'}://${esc(a.domain)}" target="_blank" rel="noopener">${esc(a.domain)}</a></td><td>${esc(a.id)} <span class="muted small">${esc(a.type)}</span></td>
          <td class="mono small">${a.port ? `proxy → 127.0.0.1:${a.port}` : `root ${esc(a.dir)}`}</td>
          <td>${httpsCell}</td>
          <td class="actions">
            ${a.ssl ? `<button class="btn sm" data-nossl="${esc(a.id)}">Turn off HTTPS</button>` : `<button class="btn sm blue" data-ssl="${esc(a.id)}" ${sslReady && ready ? '' : 'disabled title="Run sudo scripts/setup.sh first"'}>Enable HTTPS</button>`}
            <button class="btn sm" data-view="cp-${esc(a.id)}.conf">View config</button></td></tr>`;
        }).join('') : '<tr><td colspan="5" class="muted">No domains yet. Give an application a domain on the Applications page.</td></tr>'}
        </tbody></table></div>
        <p class="muted small">Point each domain's DNS A record at this server's public IP. For local testing, add <code>127.0.0.1 example.test</code> to <code>/etc/hosts</code>.</p>
      </div>
      ${ssl.certificates.length ? `<div class="card"><h2>Certificates on this server</h2><div class="table-wrap"><table><thead><tr><th>Name</th><th>Domains</th><th>Expires</th><th>Status</th></tr></thead><tbody>
        ${ssl.certificates.map((c) => `<tr><td class="mono">${esc(c.name)}</td><td>${c.domains.map(esc).join(', ')}</td><td>${esc(c.expiry)}</td><td>${c.valid ? '<span class="badge green">valid</span>' : '<span class="badge red">expired</span>'}</td></tr>`).join('')}
      </tbody></table></div></div>` : ''}`;

    const applyBtn = $('#w-apply');
    if (applyBtn) applyBtn.onclick = () => busy(applyBtn, async () => { const r = await api('/api/web/apply', {}); toast('nginx updated'); modal.open('nginx output', `<pre class="log">${esc(r.output)}</pre>`, { wide: true }); });
    el.addEventListener('click', async (e) => {
      const t = e.target.closest('[data-view],[data-ssl],[data-nossl]'); if (!t) return;
      if (t.dataset.ssl) return sslDialog(apps.find((a) => a.id === t.dataset.ssl), ssl.email);
      if (t.dataset.nossl) {
        if (!(await CP.confirm('Turn off HTTPS', 'Serve this site over plain HTTP again? The certificate is kept, so you can turn HTTPS back on later.', { ok: 'Turn off' }))) return;
        try { await api('/api/ssl/disable', { id: t.dataset.nossl }); toast('HTTPS turned off'); CP.route(); } catch (err) { fail(err); }
        return;
      }
      const v = st.vhosts.find((x) => x.file === t.dataset.view);
      modal.open(t.dataset.view, `<pre class="log">${esc(v ? v.content : 'Not generated yet. Save the app or click Apply.')}</pre>`, { wide: true });
    });
  };
})();
