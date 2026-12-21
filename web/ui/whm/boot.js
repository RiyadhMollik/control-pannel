'use strict';
// Admin panel entry point: session check, then login screen or the shell.
(async function () {
  const s = await CP.request('/api/session');
  CP.applyBranding(s.branding);
  if (!s.actor) {
    CP.loginScreen({ branding: s.branding, panelLabel: 'Admin', onLogin: () => location.reload() });
    return;
  }
  CP.csrf = s.csrf;
  CP.cpanelPort = s.ports.cpanel;
  CP.whmShell(s);
}());
