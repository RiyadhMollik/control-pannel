'use strict';
// Catalog of every hosting panel tool and admin panel function. Drives the hosting panel home tiles, the admin panel menu tree,
// search, and the Feature Manager. `phase` = the build phase that implements it (UI marks later ones
// as "coming soon"). Loaded by Node (agent, web) and by the browser (as window.CP_FEATURES).
(function (root) {
  const CPANEL_GROUPS = [
    ['files', 'Files'], ['databases', 'Databases'], ['domains', 'Domains'], ['email', 'Email'],
    ['metrics', 'Metrics'], ['security', 'Security'], ['software', 'Software'], ['advanced', 'Advanced'], ['preferences', 'Preferences'],
  ];
  // [id, title, group, icon, phase, keywords]
  const CPANEL = [
    ['file_manager', 'File Manager', 'files', 'folder', 2, 'files upload edit explorer'],
    ['images', 'Images', 'files', 'image', 2, 'resize convert thumbnail'],
    ['directory_privacy', 'Directory Privacy', 'files', 'folder-lock', 2, 'password protect htpasswd'],
    ['disk_usage', 'Disk Usage', 'files', 'pie', 2, 'space quota'],
    ['ftp_accounts', 'FTP Accounts', 'files', 'ftp', 2, 'ftp sftp upload'],
    ['ftp_connections', 'FTP Connections', 'files', 'plug', 2, 'ftp sessions'],
    ['backup', 'Backup', 'files', 'archive', 2, 'download restore'],
    ['backup_wizard', 'Backup Wizard', 'files', 'wand', 2, 'backup restore'],
    ['git', 'Git™ Version Control', 'files', 'git', 2, 'repository clone deploy'],

    ['phpmyadmin', 'phpMyAdmin', 'databases', 'db-admin', 2, 'sql tables'],
    ['mysql_databases', 'MySQL® Databases', 'databases', 'database', 2, 'users privileges'],
    ['mysql_wizard', 'MySQL® Database Wizard', 'databases', 'db-wizard', 2, 'create database user'],
    ['remote_mysql', 'Remote MySQL®', 'databases', 'db-remote', 2, 'access host'],

    ['site_publisher', 'Site Publisher', 'domains', 'publish', 3, 'template website'],
    ['domains', 'Domains', 'domains', 'globe', 3, 'addon subdomain alias parked'],
    ['subdomains', 'Subdomains', 'domains', 'subdomain', 3, 'sub domain'],
    ['aliases', 'Aliases', 'domains', 'alias', 3, 'parked domain'],
    ['redirects', 'Redirects', 'domains', 'redirect', 3, '301 302 forward'],
    ['zone_editor', 'Zone Editor', 'domains', 'dns', 3, 'dns records mx cname txt a'],

    ['email_accounts', 'Email Accounts', 'email', 'mail', 4, 'mailbox create'],
    ['forwarders', 'Forwarders', 'email', 'mail-forward', 4, 'forward alias'],
    ['email_routing', 'Email Routing', 'email', 'route', 4, 'mx local remote'],
    ['autoresponders', 'Autoresponders', 'email', 'mail-auto', 4, 'vacation reply'],
    ['default_address', 'Default Address', 'email', 'mail-default', 4, 'catch all'],
    ['track_delivery', 'Track Delivery', 'email', 'track', 4, 'delivery report log'],
    ['global_filters', 'Global Email Filters', 'email', 'filter', 4, 'rules sieve'],
    ['email_filters', 'Email Filters', 'email', 'filter-user', 4, 'rules sieve'],
    ['email_deliverability', 'Email Deliverability', 'email', 'shield-mail', 4, 'spf dkim dmarc'],
    ['address_importer', 'Address Importer', 'email', 'import', 4, 'csv bulk'],
    ['spam_filters', 'Spam Filters', 'email', 'spam', 4, 'spamassassin'],
    ['email_disk_usage', 'Email Disk Usage', 'email', 'mail-disk', 4, 'mailbox size'],
    ['webmail', 'Webmail', 'email', 'webmail', 4, 'roundcube read'],

    ['visitors', 'Visitors', 'metrics', 'users', 5, 'access log hits'],
    ['errors', 'Errors', 'metrics', 'error', 5, 'error log'],
    ['bandwidth', 'Bandwidth', 'metrics', 'bandwidth', 5, 'traffic transfer'],
    ['raw_access', 'Raw Access', 'metrics', 'raw', 5, 'download logs'],
    ['visitor_stats', 'Visitor Statistics', 'metrics', 'chart', 5, 'awstats goaccess analytics'],
    ['resource_usage', 'Resource Usage', 'metrics', 'gauge', 5, 'cpu memory limits'],

    ['ssh_access', 'SSH Access', 'security', 'terminal-key', 5, 'keys putty'],
    ['ip_blocker', 'IP Blocker', 'security', 'block', 5, 'deny ban'],
    ['ssl_tls', 'SSL/TLS', 'security', 'lock', 3, 'certificate csr key'],
    ['ssl_status', 'SSL/TLS Status', 'security', 'lock-check', 3, 'autossl https'],
    ['hotlink', 'Hotlink Protection', 'security', 'link-off', 3, 'images bandwidth'],
    ['leech', 'Leech Protection', 'security', 'leech', 5, 'password sharing'],
    ['modsecurity', 'ModSecurity®', 'security', 'firewall', 5, 'waf owasp'],
    ['two_factor', 'Two-Factor Authentication', 'security', 'key-2fa', 5, '2fa totp authenticator'],
    ['api_tokens', 'Manage API Tokens', 'security', 'token', 5, 'api'],

    ['multiphp_manager', 'MultiPHP Manager', 'software', 'php', 6, 'php version'],
    ['multiphp_ini', 'MultiPHP INI Editor', 'software', 'php-ini', 6, 'php.ini memory_limit upload'],
    ['site_software', 'Site Software', 'software', 'apps', 6, 'wordpress install'],
    ['nodejs_app', 'Setup Node.js App', 'software', 'nodejs', 6, 'node express'],
    ['python_app', 'Setup Python App', 'software', 'python', 6, 'django flask'],
    ['optimize', 'Optimize Website', 'software', 'speed', 6, 'gzip compress'],

    ['terminal', 'Terminal', 'advanced', 'terminal', 6, 'shell ssh console'],
    ['cron_jobs', 'Cron Jobs', 'advanced', 'clock', 6, 'schedule tasks'],
    ['track_dns', 'Track DNS', 'advanced', 'dns-track', 6, 'dig traceroute lookup'],
    ['indexes', 'Indexes', 'advanced', 'list', 3, 'directory listing'],
    ['error_pages', 'Error Pages', 'advanced', 'error-page', 3, '404 500'],
    ['mime_types', 'MIME Types', 'advanced', 'mime', 3, 'content type'],
    ['virus_scanner', 'Virus Scanner', 'advanced', 'virus', 5, 'clamav malware'],

    ['password_security', 'Password & Security', 'preferences', 'password', 1, 'change password'],
    ['contact_info', 'Contact Information', 'preferences', 'contact', 1, 'email notifications'],
    ['change_style', 'Change Style', 'preferences', 'style', 1, 'theme dark light'],
    ['user_manager', 'User Manager', 'preferences', 'users', 6, 'sub accounts'],
  ];

  // Admin panel menu: [category, [ [id, title, phase, keywords, rootOnly] ... ]]
  const WHM = [
    ['Server Configuration', [
      ['basic_setup', 'Basic Setup', 1, 'hostname nameservers contact ip', true],
      ['tweak_settings', 'Tweak Settings', 6, 'options', true],
      ['terminal', 'Terminal', 6, 'root shell', true],
      ['branding', 'Branding', 1, 'logo name colors', true],
      ['server_time', 'Server Time', 6, 'timezone ntp', true],
    ]],
    ['Server Status', [
      ['server_status', 'Service Status', 0, 'services health', false],
      ['server_info', 'Server Information', 0, 'cpu memory disk', false],
      ['process_manager', 'Process Manager', 1, 'kill ps', true],
    ]],
    ['Account Information', [
      ['list_accounts', 'List Accounts', 1, 'accounts sites', false],
      ['list_suspended', 'List Suspended Accounts', 1, 'suspended', false],
      ['bandwidth_usage', 'View Bandwidth Usage', 5, 'traffic', false],
      ['quota_usage', 'Show Disk Usage', 1, 'quota space', false],
    ]],
    ['Account Functions', [
      ['create_account', 'Create a New Account', 1, 'new add site', false],
      ['modify_account', 'Modify an Account', 1, 'edit change', false],
      ['change_package', 'Upgrade/Downgrade an Account', 1, 'package plan', false],
      ['password_modification', 'Password Modification', 1, 'reset password', false],
      ['quota_modification', 'Quota Modification', 1, 'disk limit', false],
      ['suspend_account', 'Manage Account Suspension', 1, 'suspend unsuspend', false],
      ['terminate_account', 'Terminate an Account', 1, 'delete remove', false],
    ]],
    ['Packages', [
      ['add_package', 'Add a Package', 1, 'plan hosting', false],
      ['edit_package', 'Edit a Package', 1, 'plan', false],
      ['delete_package', 'Delete a Package', 1, 'plan', false],
      ['feature_manager', 'Feature Manager', 1, 'features disable', true],
    ]],
    ['Resellers', [
      ['reseller_center', 'Reseller Center', 1, 'reseller', true],
      ['add_reseller', 'Add Reseller', 1, 'reseller create', true],
    ]],
    ['DNS Functions', [
      ['dns_zone_manager', 'DNS Zone Manager', 3, 'zone records', false],
      ['add_dns_zone', 'Add a DNS Zone', 3, 'zone', false],
      ['delete_dns_zone', 'Delete a DNS Zone', 3, 'zone', false],
      ['dns_templates', 'Edit Zone Templates', 3, 'template', true],
      ['nameserver_setup', 'Nameserver Selection', 3, 'bind named', true],
    ]],
    ['SQL Services', [
      ['mysql_overview', 'MySQL® Overview', 2, 'databases', true],
      ['phpmyadmin_root', 'phpMyAdmin', 2, 'sql', true],
      ['mysql_processes', 'Show MySQL® Processes', 2, 'queries', true],
    ]],
    ['Email', [
      ['mail_queue', 'Mail Queue Manager', 4, 'postfix queue', true],
      ['mail_delivery', 'Mail Delivery Reports', 4, 'logs', true],
      ['mail_config', 'Mail Configuration', 4, 'smtp limits', true],
    ]],
    ['SSL/TLS', [
      ['autossl', 'Manage AutoSSL', 3, 'letsencrypt certificate', true],
      ['ssl_hosts', 'Manage SSL Hosts', 3, 'certificates', true],
    ]],
    ['Software', [
      ['multiphp_manager', 'MultiPHP Manager', 6, 'php version', true],
      ['multiphp_ini', 'MultiPHP INI Editor', 6, 'php.ini', true],
    ]],
    ['Security Center', [
      ['bruteforce', 'Brute Force Protection', 1, 'login block cphulk', true],
      ['host_access', 'Host Access Control', 5, 'firewall nftables', true],
      ['password_strength', 'Password Strength Configuration', 1, 'password rules', true],
      ['modsecurity_whm', 'ModSecurity® Configuration', 5, 'waf', true],
      ['clamav', 'ClamAV Scanner', 5, 'virus', true],
      ['two_factor_whm', 'Two-Factor Authentication', 5, '2fa', false],
      ['audit_log', 'Audit Log', 0, 'history who', true],
    ]],
    ['Backup', [
      ['backup_config', 'Backup Configuration', 2, 'schedule retention', true],
      ['backup_restore', 'Backup Restoration', 2, 'restore', true],
    ]],
    ['Server Contacts', [
      ['contact_manager', 'Contact Manager', 6, 'notifications alerts', true],
    ]],
    ['Restart Services', [
      ['restart_services', 'Restart Services', 0, 'restart reload', true],
    ]],
    ['Development', [
      ['api_tokens_whm', 'Manage API Tokens', 5, 'api', true],
    ]],
  ];

  const api = {
    CPANEL_GROUPS,
    CPANEL: CPANEL.map(([id, title, group, icon, phase, keywords]) => ({ id, title, group, icon, phase, keywords })),
    WHM: WHM.map(([category, items]) => ({ category, items: items.map(([id, title, phase, keywords, rootOnly]) => ({ id, title, phase, keywords, rootOnly })) })),
  };
  api.CPANEL_IDS = api.CPANEL.map((f) => f.id);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.CP_FEATURES = api;
}(typeof window !== 'undefined' ? window : globalThis));
