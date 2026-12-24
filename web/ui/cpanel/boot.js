'use strict';
// Hosting panel entry point: session check, then login screen or the shell.
(async function () {
  const s = await CP.request('/api/session');
  CP.applyBranding(s.branding);
  if (!s.actor) {
    CP.loginScreen({ branding: s.branding, panelLabel: 'Hosting', onLogin: () => location.reload() });
    return;
  }
  CP.csrf = s.csrf;
  await CP.cpanelShell(s);
}());
