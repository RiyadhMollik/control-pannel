'use strict';
// Admin panel: Basic Setup, Branding, Brute Force Protection, Password Strength.
(function () {
  const { $, esc, html, rpc } = CP;

  CP.views.basic_setup = async (root, _p, s) => {
    const b = await rpc('settings.basic');
    const ro = s.actor.role !== 'root';
    const f = html(`<form>
      <div class="panel"><div class="ph">Basic Config</div><div class="pb">
        <label class="f"><span>Server Hostname</span><input type="text" value="${esc(b.hostname)}" readonly><span class="f-help">Set with <code>hostnamectl</code> on the server.</span></label>
        <label class="f"><span>Server Contact Email</span><input type="email" name="contactEmail" value="${esc(b.contactEmail)}"><span class="f-help">Receives server alerts.</span></label>
        <label class="f"><span>Shared IPv4 Address</span><input type="text" name="sharedIp" value="${esc(b.sharedIp)}"><span class="f-help">The address new accounts are created on.</span></label>
      </div></div>
      <div class="panel"><div class="ph">Nameservers</div><div class="pb"><div class="grid2">
        ${[0, 1, 2, 3].map((i) => `<label class="f"><span>Nameserver ${i + 1}${i > 1 ? ' (optional)' : ''}</span><input type="text" name="ns${i}" value="${esc(b.nameservers[i] || '')}"></label>`).join('')}
      </div></div></div>
      ${ro ? '' : '<div class="btn-row"><button class="btn primary" type="submit">Save Changes</button></div>'}</form>`);
    if (ro) f.querySelectorAll('input').forEach((i) => { i.readOnly = true; });
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault(); CP.clearErrors(f);
      const d = CP.formData(f);
      try {
        await CP.busy($('button', f), () => rpc('settings.setBasic', { contactEmail: d.contactEmail, sharedIp: d.sharedIp, nameservers: [d.ns0, d.ns1, d.ns2, d.ns3].filter(Boolean) }));
        CP.toast('Settings saved');
      } catch (e) { CP.showError(f, e); }
    });
    root.append(f);
  };

  CP.views.branding = async (root) => {
    const b = await rpc('settings.branding');
    const f = html(`<form class="panel"><div class="ph">Product name and colours</div><div class="pb">
      <div class="grid2">
        <label class="f"><span>Product Name</span><input type="text" name="name" maxlength="40" value="${esc(b.name)}"><span class="f-help">Shown on login pages, headers and browser tabs of the admin and hosting panels.</span></label>
        <label class="f"><span>Logo Letters</span><input type="text" name="short" maxlength="4" value="${esc(b.short)}"></label>
        <label class="f"><span>Accent Colour</span><input type="text" name="accent" value="${esc(b.accent)}" placeholder="#ff6c2c"></label>
        <label class="f"><span>Header Colour</span><input type="text" name="header" value="${esc(b.header)}" placeholder="#1b2a3a"></label>
      </div>
      <div class="btn-row"><button class="btn primary" type="submit">Save</button></div></div></form>`);
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault(); CP.clearErrors(f);
      try { const saved = await CP.busy($('button', f), () => rpc('settings.setBranding', CP.formData(f))); CP.applyBranding(saved); CP.toast('Branding saved. Reload to see it everywhere.'); } catch (e) { CP.showError(f, e); }
    });
    root.append(f);
  };

  CP.views.bruteforce = async (root) => {
    const [sec, fails] = await Promise.all([rpc('settings.security'), rpc('auth.failures')]);
    const f = html(`<form class="panel"><div class="ph">Configuration</div><div class="pb">
      <p class="small muted">After this many failed logins within 15 minutes, an IP address is blocked from logging in to the admin and hosting panels. The block doubles in length with each further failure, up to 24 hours.</p>
      <label class="f"><span>Maximum Failures per IP</span><input type="number" min="3" max="100" name="maxFailures" value="${sec.maxFailures}"></label>
      <div class="btn-row"><button class="btn primary" type="submit">Save</button></div></div></form>`);
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try { await rpc('settings.setSecurity', { maxFailures: Number(CP.formData(f).maxFailures), passwordStrength: sec.passwordStrength }); CP.toast('Saved'); } catch (e) { CP.showError(f, e); }
    });
    const list = html('<div class="panel"><div class="ph">Recent login failures</div><div class="pb flush"></div></div>');
    list.querySelector('.pb').append(CP.table({
      empty: 'No failed logins.',
      columns: [
        { key: 'ip', label: 'IP Address' }, { key: 'count', label: 'Failures' },
        { key: 'first', label: 'First failure', render: (r) => esc(CP.date(r.first)) },
        { key: 'blocked_until', label: 'Status', render: (r) => (r.blocked_until > Date.now() ? `<span class="badge err">blocked until ${esc(CP.date(r.blocked_until))}</span>` : '<span class="badge">watching</span>') },
        { key: 'x', label: '', sort: false, cls: 'actions', render: (r) => CP.actions([{ label: 'Unblock', onClick: async () => {
          try { await rpc('auth.unblock', { ip: r.ip }); CP.toast(`${r.ip} unblocked`); window.dispatchEvent(new HashChangeEvent('hashchange')); } catch (e) { CP.fail(e); }
        } }]) },
      ],
      rows: fails.failures,
    }));
    root.append(f, list);
  };

  CP.views.password_strength = async (root) => {
    const sec = await rpc('settings.security');
    const f = html(`<form class="panel"><div class="ph">Password Strength Configuration</div><div class="pb">
      <p class="small muted">The minimum strength (0–100) for every new password set in the admin or hosting panel. Strength grows with length and with the mix of lower case, upper case, digits and symbols. 50 is a reasonable minimum; 70+ requires long, mixed passwords.</p>
      <label class="f"><span>Minimum Strength</span><input type="number" min="0" max="100" name="passwordStrength" value="${sec.passwordStrength}"></label>
      <div class="btn-row"><button class="btn primary" type="submit">Save</button></div></div></form>`);
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try { await rpc('settings.setSecurity', { maxFailures: sec.maxFailures, passwordStrength: Number(CP.formData(f).passwordStrength) }); CP.toast('Saved'); } catch (e) { CP.showError(f, e); }
    });
    root.append(f);
  };
}());
