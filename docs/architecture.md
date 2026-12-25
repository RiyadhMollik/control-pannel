# DPanel Admin and DPanel Hosting: architecture

A multi-account hosting control panel for Ubuntu 24.04 servers.

- **DPanel Admin** (the admin panel) runs on port **2087**. Root and resellers use it to create and manage hosting accounts, packages and the server.
- **DPanel Hosting** (the hosting panel) runs on port **2083**. Each hosting account logs in here to manage its own sites.

The layout and workflows follow the familiar hosting-panel design: a searchable tool tree in the admin panel; in the hosting panel, a home page of tool tiles with a General Information and Statistics column. The name, logo, icons and colours are our own, and the name and colours can be changed in the admin panel under Branding.

> The earlier single-user panel (`server.js`, `modules/`, `public/`) is still in this folder and still runs as your
> user service on 127.0.0.1:2083. The new panel lives in `agent/`, `web/`, `shared/`, `templates/`.

## Architecture

```
 browser ── https :2087 (admin panel) / :2083 (hosting panel)
               │
          cp-web   (Node, user cp-panel, never root; sessions, CSRF, static UI)
               │   JSON over /run/cp/agent.sock  (root:cp-panel 0660)
          cpd      (Node, root; fixed list of operations, schema-checked, audited)
               │
  useradd · nginx → Apache(.htaccess) → PHP-FPM pool per account · MySQL · quotas · …
```

- Every hosting account is a Linux user with its own home and pool:
  - `/home/<user>/{public_html,logs,tmp,etc,mail,ssl,.ssh}`
  - a PHP-FPM pool `cp-<user>` that runs as that user
  - a MySQL user `<user>` with rights on `<user>_*` databases
- Web traffic goes through nginx on :80/:443, which proxies to Apache on 127.0.0.1:8080. Apache handles `.htaccess` and passes PHP to the account's FPM socket. Logs are written to `/var/log/cp/domlogs/`.
- The panel database is SQLite (`/var/lib/cp/cp.db`, built-in `node:sqlite`). It holds accounts, packages, feature lists, resellers, settings, the audit log and login failures.
- The panel has no npm dependencies. It needs Node.js 22.13 or newer; the installer downloads Node.js 24, verified by checksum, if a suitable version isn't present.

## Install (fresh Ubuntu 24.04 server)

```bash
sudo ./install.sh
```

The installer:
- installs nginx, Apache, PHP-FPM and MySQL
- creates the `cp-panel` user and a self-signed panel certificate
- installs and starts the `cpd` and `cp-web` services
- asks for the admin root password

Running it again updates the panel and keeps all data. `sudo ./uninstall.sh [--purge]` removes the panel but leaves accounts and sites working.

Then open `https://SERVER-IP:2087` and log in as `root`.

## Development test server

This machine has no KVM, so instead of a VM the test server is a Docker container: Ubuntu 24.04 running systemd. It has its own network, so it never touches the desktop's ports.

```bash
CP_ROOT_PASSWORD='…' scripts/dev-vm.sh up   # build, start, install
scripts/dev-vm.sh install                    # copy current code in, re-run install.sh
scripts/dev-vm.sh shell                      # root shell
scripts/dev-vm.sh destroy
```

The ports are only reachable from this machine:
- Admin panel: https://127.0.0.1:12087
- Hosting panel: https://127.0.0.1:12083
- sites over HTTP: http://127.0.0.1:18080, sending a `Host:` header for the site you want

## Status

| Phase | Contents | State |
|---|---|---|
| 0 | Agent, store, web service, login, design system, admin and hosting panel shells, installer, test server | built |
| 1 | Packages, Feature Manager, accounts (create, modify, password, quota, suspend, terminate), resellers, log in to the hosting panel, Basic Setup, Branding, brute-force and password-strength settings, services, processes, audit log, hosting panel preferences | built |
| 2 | File Manager (editor, upload/download, archives, permissions, trash), Images, Directory Privacy, Disk Usage, FTP accounts and connections (Pure-FTPd), Backup and Backup Wizard, Admin panel Backup Configuration and Restoration, Git with .cpanel.yml deploys, MySQL Databases, Database Wizard, Remote MySQL, phpMyAdmin single sign-on, Admin panel MySQL Overview and Processes | built |
| 3 | Domains (addon, sub, alias), Redirects, Zone Editor, Site Publisher, Hotlink Protection, Indexes, Error Pages, MIME Types, SSL/TLS (keys, CSRs, certificates, install), SSL/TLS Status and AutoSSL (certbot), Admin panel DNS Zone Manager, Add/Delete Zone, Zone Templates, Nameserver Selection, Manage AutoSSL, Manage SSL Hosts | built |
| 4 | Email (Postfix, Dovecot, DKIM, spam filtering, Roundcube) | built |
| 5 | Metrics, bandwidth limits, Leech Protection, SSH keys, IP Blocker, two-factor, API tokens, ModSecurity, ClamAV, firewall, Security Advisor | built |
| 6 | MultiPHP, Site Software, Node.js and Python apps, Terminal, Cron, Track DNS, User Manager, Tweak Settings | built |
| 7 | Networking, service configuration, IP functions, SQL and DNS administration, resellers' privileges, transfers, mail administration, mailing lists, hooks, API documentation | built |

A tool without a page is shown in the menus as not yet available.

### How Phase 2 stays isolated
- File operations run in `agent/helper/userop.js`, spawned with the account's own uid/gid. Every path is resolved with realpath and must stay inside the home directory, so symlinks cannot escape it.
- Uploads and downloads stream over a separate agent connection (`/api/stream/<op>`). The agent checks the direction of each op.
- SQL restores run as a temporary MySQL user that can reach only the target database.
- phpMyAdmin runs on an internal nginx (127.0.0.1:2090) with its own PHP-FPM pool. The panel proxies `/3rdparty/phpMyAdmin/` and signs in with a two-hour `cpses_` MySQL user, limited to the account's databases (all databases for the admin root). These users are removed on expiry, suspend and terminate.
- FTP users are Pure-FTPd virtual users mapped to the account's uid and jailed in their folder. The user database is regenerated on every change and on suspend, so suspended accounts cannot log in.
- Git clones may use only https, http, ssh and git transports.

### How Phase 3 stays safe
- DNS zones are kept in the panel's database and written to `/etc/bind/cp/zones/` only after `named-checkzone` accepts them; a rejected change is rolled back. BIND answers only for its own zones (no recursion).
- Accounts can edit their own zones but not the apex NS records; resellers see only their accounts' zones.
- Document roots must be inside `public_html`. A new domain is refused if it, or a domain above it, belongs to another account.
- `.htaccess` tools write marked blocks as the account, generated only from validated values; a symlinked `.htaccess` is refused.
- Private keys of installed certificates are root-only (`/etc/cp/ssl/domains/<domain>/key.pem`, 0600). Keys are checked against the certificate before install.
- Force HTTPS keeps `/.well-known/acme-challenge/` on plain HTTP so renewals still work.

### How Phase 4 stays safe
- Mailboxes are virtual users (Dovecot passwd-file, SHA512-crypt hashes). Mail is stored in `~/mail/<domain>/<user>` and owned by the account, so accounts cannot read each other's mail.
- Postfix accepts mail only for local domains (no open relay). Sending requires authentication with TLS (587 STARTTLS, 465 implicit TLS), and the sender address must belong to the signed-in mailbox.
- A policy service in the agent enforces each package's hourly sending limit and per-mailbox send suspensions.
- Filters and autoresponders are compiled to Sieve with every value escaped, then checked with `sievec` as the account. Folder names are validated.
- Webmail single sign-on uses two-hour tokens accepted only from 127.0.0.1. The panel strips client `X-CP-*` headers before proxying, so the token header cannot be forged; port 2096 shows Roundcube's normal login.
- DKIM keys are per domain (2048-bit RSA) and are included in account backups, so DNS records hosted elsewhere stay valid after a restore.

### How sites are kept apart
- Each account's PHP-FPM socket is in `/var/lib/cp-fpm` under a secret path, so an `.htaccess` file cannot send requests to another account's PHP.
- `.htaccess` may not use `FollowSymLinks`, `ExecCGI` or `Includes` (the site answers 500). The web server can read every site, so a followed link could show another account's files. Use `SymLinksIfOwnerMatch`, which also works with rewrite rules.
- PHP can reach only the account's home. Its temporary files are in `~/tmp`, not in `/tmp`.
- Database imports run the MySQL client as the account, never as root, with a login limited to that one database (`cp_def_<account>_<hash>`). It stays, locked, when it owns triggers, views or routines.
- Known limit: Apache checks a link's owner before it opens the file, so a link swapped at that exact moment may still be followed. Closing this completely needs one web server process per account.
- When a site template changes, the agent writes every site's configuration again at its next start.
- Node.js and Python apps run in their own systemd units, as the account, with memory, CPU and process limits. Their sockets are in `/run/cp-apps`.
- The terminal needs a session, a matching Origin and a single-use token, and its whole unit is stopped when the connection ends.

### How the newer services stay safe
- **Web Disk** (port 2078): `web/webdisk.js` speaks WebDAV and `agent/ops/webdisk.js` checks the login on every request. File work runs as the account in `agent/helper/userop.js`, and every path must stay inside the login's folder after links are resolved. An upload only replaces a file once it has arrived completely.
- **Calendars and contacts** (port 2080): `web/calendar.js` checks the mailbox password with the agent, then passes the request to Radicale on 127.0.0.1:2095. Radicale only accepts a secret that local users cannot read. Data of a deleted mailbox is moved aside at once and removed after 14 days.
- Operations marked `internal` in the agent are for `cp-web` itself. They are refused as soon as a panel user or API token is attached to the call.
- **Jailed shell**: `/usr/local/bin/cp-jailshell` starts bubblewrap. Only the group `cp-jail` may run the setuid copy. Website PHP runs outside this jail, as the same account.
- **Off-server backups** use rclone. Its settings are passed in the environment and never written to a file that accounts can read.
- **DNSSEC**: BIND signs the zones in `/var/lib/bind/cp`. DNSSEC cannot be switched off while the registrar still has the DS record. The keys are part of the server's own backups.
- **IPv6**: when a zone is written, each A record with the account's IPv4 address gets a matching AAAA record, unless the name has its own.
- **Panel upgrade**: only a commit that builds on the installed one is accepted. It runs in its own unit, saves the program and the database first, and puts them back when the new version does not answer.

- **External logins**: the provider's signed proof, the browser and the address it came from are all checked. An account is only found by a link its owner made after entering the password. Two-factor codes, security questions, suspension and the brute force limit apply as with a password.
- **Plugins**: a plugin's page has an origin of its own (`sandbox` policy) and can only ask for the operations root approved. Archives are read in memory; nothing in them is run on the server.
- **ModSecurity vendors**: rule files may hold rules only, may read no files but their own lists, and are tested by Apache first.
- **Perl and PEAR modules**: built as the account, in a confined unit, inside its home.
- **DNS Cluster**: BIND catalog zones. Transfers need the TSIG key and a listed address.
- **Configuration Cluster**: the other server's certificate is pinned; the API token is sent only after it matched.
- **Database profiles**: an SSH tunnel replaces the local MySQL socket. The other server is refused if it lets anyone in without a password.
- **MySQL upgrade**: checks MySQL's signing key and tests the settings with the new version, then copies the data. MySQL 8.0 comes back if anything is missing or the listening address changes.

### Languages
Texts are written in English in the pages. `web/ui/common/lang.js` replaces texts that match an entry in `web/ui/common/locales/*.json` exactly, so a missing translation stays English.

### Files the panel keeps on the server

| Path | Contents |
|---|---|
| `/etc/cp/hooks` | Scripts that Manage Hooks may run, owned by root |
| `/etc/cp/apps` | Settings of Node.js and Python apps |
| `/var/lib/cp/update` | The saved previous version and the log of the last panel upgrade |
| `/var/lib/cp/mysql-upgrade` | Log of the MySQL upgrade, and the copy of the databases while it runs |
| `/var/lib/cp/mysql-profile` | Key and login for the other database server |
| `/etc/modsecurity/cp-vendors` | Added ModSecurity rule sets |
| `/var/lib/cp-calendar` | Calendars and contacts |
| `/var/lib/bind/cp` | Signed DNS zones and their keys |
| `/etc/cp/web-templates` | Default page, suspended page and new-account files |
| `/etc/cp/apache/modsec-off` | Domains with ModSecurity switched off |
| `/var/log/cp/removed` | Logs of removed domains, kept for 30 days |

When a database root password is set in the admin panel, the agent uses its own MySQL login, `cp_agent`, which works only over the local socket.

Running `install.sh` again keeps mail, FTP and certificate settings made in the admin panel.

## API tokens

Create a token under Manage API Tokens in either panel and choose the operations it may call. Then:

```bash
curl -X POST https://SERVER:2087/api/rpc/accounts.list \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{}'
```

Tokens cannot manage logins, tokens, root SSH keys, the firewall, hooks or terminals. When you add an operation that could give lasting root access, add it to `NEVER` in `agent/ops/security-auth.js`. API Documentation in the admin panel lists every operation.

## Agent CLI (root)

```bash
cpd ops                                   # list operations and who may call them
cpd call accounts.list '{}'               # call an operation as root
echo 'newpass' | cpd set-root-password    # reset the admin root password
```
