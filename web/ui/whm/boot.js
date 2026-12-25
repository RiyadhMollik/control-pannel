'use strict';
// Admin panel entry point: session check, then login screen or the shell.
(async function () {
  const s = await CP.request('/api/session');
  CP.applyBranding(s.branding);
  await CP.lang.init(s);
  if (!s.actor) {
    CP.loginScreen({ branding: s.branding, logins: s.logins, panelLabel: 'Admin', onLogin: () => location.reload() }); document.body.append(CP.lang.loginSelect());
    return;
  }
  CP.csrf = s.csrf;
  CP.cpanelPort = s.ports.cpanel;
  await CP.whmShell(s);
}());
