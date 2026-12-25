'use strict';
// What changed in the panel, newest first (Panel Changelog). Taken from the project's own history; add an entry
// with every release.
module.exports = [
  { version: '1.0.0', date: '2026-12-25', title: 'The remaining tools', changes: [
    'Log in with Google, Microsoft or another provider, and security questions for new addresses',
    'DNS Cluster and Configuration Cluster for several servers',
    'Databases on another MySQL server, and the upgrade to MySQL 8.4',
    'BoxTrapper, email filtering by country, and mailbox conversion',
    'Plugins, themes, more ModSecurity rule sets, Perl modules and PEAR packages',
    'Server monitoring charts, IP migration, moving accounts to another disk, and forced reboot',
  ] },
  { version: '1.0.0', date: '2026-12-24', title: 'Closer to complete', changes: [
    'Backups can also go to S3, SFTP or FTP servers, encrypted if you want',
    'Jailed shell for accounts with SSH access',
    'Wildcard subdomains, and mail programs that set themselves up',
    'Upgrade to Latest Version, which puts the old version back if the new one does not work',
    'Web Disk, calendars and contacts, and DNSSEC',
    'IPv6 for websites, addresses for resellers, and Reset Resellers',
    'The panel in Bangla and Spanish, and translations of your own',
  ] },
  { version: '1.0.0', date: '2026-12-24', title: 'New name', changes: ['The panels are now called DPanel Admin and DPanel Hosting'] },
  { version: '1.0.0', date: '2026-12-24', title: 'More server administration tools', changes: [
    'Server settings, time, hostname, resolvers, scheduled panel jobs and system updates',
    'Service monitoring with automatic restarts, and settings for Apache, FTP and the mail server',
    'Notifications by email and webhook, and hook scripts',
    'IP addresses, database administration, DNS maintenance and certificate storage',
  ] },
  { version: '1.0.0', date: '2026-12-22', title: 'Tests', changes: ['Unit tests for two-factor codes'] },
  { version: '1.0.0', date: '2026-12-21', title: 'Open source release', changes: ['MIT license, contribution and security guides'] },
  { version: '1.0.0', date: '2026-12-03', title: 'Email', changes: ['Mail server, webmail, spam filter, DKIM signing and mail filters'] },
  { version: '1.0.0', date: '2026-12-03', title: 'Domains and certificates', changes: ['Domains, DNS zones, SSL certificates with automatic renewal, and .htaccess tools'] },
  { version: '1.0.0', date: '2026-12-03', title: 'First version', changes: ['The server admin panel and the hosting panel'] },
];
