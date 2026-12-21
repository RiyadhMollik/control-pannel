'use strict';
// Hosting panel Preferences: Password & Security, Contact Information, Change Style.
(function () {
  const { $, esc, html, rpc } = CP;

  CP.views.password_security = async (root) => {
    const f = html(`<form class="panel"><div class="ph">Change Password</div><div class="pb">
      <p class="small muted">This changes your account password, and also the password for FTP, SSH and your main MySQL user.</p>
      <label class="f"><span>Old Password</span><input type="password" name="current" autocomplete="current-password"></label>
      <div class="pw"></div>
      <div class="btn-row"><button class="btn primary" type="submit">Change your password now!</button></div></div></form>`);
    $('.pw', f).append(CP.passwordField('password', 'New Password'));
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault(); CP.clearErrors(f);
      const d = CP.formData(f);
      try {
        CP.checkConfirm(f);
        await CP.busy($('button[type=submit]', f), () => rpc('auth.changePassword', { current: d.current, password: d.password }));
        CP.toast('Your password was changed'); f.reset();
      } catch (e) { CP.showError(f, e); }
    });
    root.append(f);
  };

  CP.views.contact_info = async (root, _p, _s, acct) => {
    const f = html(`<form class="panel"><div class="ph">Contact Information</div><div class="pb">
      <p class="small muted">The address that receives notices about your account, such as disk quota warnings.</p>
      <label class="f"><span>Contact Email Address</span><input type="email" name="email" value="${esc(acct.email || '')}"></label>
      <div class="btn-row"><button class="btn primary" type="submit">Save</button></div></div></form>`);
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault(); CP.clearErrors(f);
      try { await CP.busy($('button', f), () => rpc('account.setContact', CP.formData(f))); CP.toast('Contact information saved'); } catch (e) { CP.showError(f, e); }
    });
    root.append(f);
  };

  CP.views.change_style = async (root, _p, _s, acct) => {
    const f = html(`<div class="panel"><div class="ph">Choose a style</div><div class="pb">
      <label class="check f"><input type="radio" name="theme" value="light" ${acct.theme !== 'dark' ? 'checked' : ''}> Light</label>
      <label class="check f"><input type="radio" name="theme" value="dark" ${acct.theme === 'dark' ? 'checked' : ''}> Dark</label>
      <div class="btn-row"><button class="btn primary">Apply</button></div></div></div>`);
    $('button', f).onclick = async () => {
      const theme = CP.formData(f).theme;
      try { await rpc('account.setTheme', { theme }); acct.theme = theme; document.documentElement.dataset.theme = theme; CP.toast('Style applied'); } catch (e) { CP.fail(e); }
    };
    root.append(f);
  };
}());
