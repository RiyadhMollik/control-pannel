# control-pannel

A self-hosted web hosting control panel for Ubuntu servers, written in plain Node.js with **no npm dependencies**.

It has two parts:

- **DPanel Admin** (port **2087**, the server admin panel, WHM-style): root and resellers create hosting accounts and packages and manage the server.
- **DPanel Hosting** (port **2083**, the hosting panel, cPanel-style): each hosting account manages its own files, databases, domains, SSL and email.

DPanel is the default product name. Server owners can change the name and colours in the admin panel under Branding.

Every hosting account is a real Linux user with its own home folder, PHP-FPM pool and MySQL user. A small root agent (`cpd`) does the privileged work through a fixed, schema-checked list of operations, and the web service never runs as root.

> Screenshots: _coming soon_ (see [good first issues](docs/good-first-issues.md)).

## Features

| Area | What works today |
|---|---|
| Accounts | Packages, Feature Manager, create / modify / suspend / terminate accounts, resellers, quotas, log in as account |
| Files | File Manager (editor, upload/download, archives, permissions, trash), Images, Directory Privacy, Disk Usage |
| FTP and Web Disk | Pure-FTPd virtual users and WebDAV logins (port 2078), each locked into its folder |
| Databases | MySQL databases and users, Database Wizard, Remote MySQL, phpMyAdmin single sign-on |
| Backups | Account backup and restore, Backup Wizard, server backups, copies to S3, SFTP or FTP servers with optional encryption |
| Git | Clone and deploy with `.cpanel.yml` |
| Domains & DNS | Addon / sub / alias / wildcard domains, redirects, DNSSEC, IPv6, BIND zone editor, zone templates, nameservers |
| SSL | Keys, CSRs, certificates, install, AutoSSL with certbot |
| Email | Postfix, Dovecot, DKIM, SpamAssassin, Sieve filters, autoresponders, BoxTrapper, country filter, Roundcube webmail, automatic mail program setup, calendars and contacts (port 2080) |
| Metrics | Visitors, errors, raw logs, visitor statistics, bandwidth accounting and limits, resource usage |
| Security | Two-factor login, external logins (OpenID Connect), security questions, API tokens, SSH keys, IP blocker, leech protection, ModSecurity, ClamAV, firewall, Security Advisor |
| Software | PHP version and settings per domain, WordPress installer, Node.js and Python apps, cron, browser terminal |
| Server | Tweak Settings, hostname, services, IP addresses, SQL administration, notifications, hooks, package and system updates |
| Transfers | Restore from this panel's and cPanel archives, pull accounts over SSH, turn an addon domain into an account |
| Several servers | DNS Cluster, Configuration Cluster, databases on another MySQL server |
| Extensions | [Plugins and themes](docs/plugins.md), more ModSecurity rule sets, Perl modules, PEAR packages |

The panel is in English. Menus, titles and buttons are also available in Bangla and Spanish, and you can add other languages.

Not available: cPanel's paid add-ons (Sitejet, Social Media, Site Quality Monitoring), its license, store and support pages, and visitor countries. See the status table in [docs/architecture.md](docs/architecture.md#status).

## Architecture

```
 browser ── https :2087 (admin) / :2083 (hosting)
               │
          cp-web   (Node, user cp-panel, never root: sessions, CSRF, static UI)
               │   JSON over /run/cp/agent.sock
          cpd      (Node, root: fixed list of operations, schema-checked, audited)
               │
  useradd · nginx → Apache (.htaccess) → PHP-FPM per account · MySQL · BIND · Postfix/Dovecot · …
```

| Folder | Contents |
|---|---|
| `agent/` | `cpd`, the root agent: operations (`ops/`), system libraries (`lib/`), the per-user file helper |
| `web/` | `cp-web`: HTTP server, agent client, and the two browser UIs (`ui/whm`, `ui/cpanel`) |
| `shared/` | Code used by both: SQLite store, input validation, feature catalog, TOTP, exec helper |
| `templates/` | nginx, Apache, PHP-FPM, Dovecot, OpenDKIM, phpMyAdmin and Roundcube config templates |
| `install.sh`, `uninstall.sh` | Installer and uninstaller for a fresh Ubuntu 24.04 server |
| `scripts/` | Development test server (Docker) and helper scripts |
| `server.js`, `lib/`, `modules/`, `public/` | The earlier single-user panel, documented in [docs/legacy-panel.md](docs/legacy-panel.md) |

More detail, including how each phase keeps accounts isolated, is in [docs/architecture.md](docs/architecture.md).

## Requirements

- Ubuntu 24.04 (22.04 or newer is accepted by the installer)
- Root access
- Node.js 22.13 or newer (the installer downloads Node.js 24 if needed)

## Install on a server

> Use a fresh, disposable server. The installer installs and configures nginx, Apache, PHP-FPM, MySQL, BIND, Postfix, Dovecot and more, and it changes system configuration.

```bash
git clone https://github.com/RiyadhMollik/control-pannel.git
cd control-pannel
sudo ./install.sh
```

Then open DPanel Admin at `https://SERVER-IP:2087` and log in as `root` with the password you chose during install. Running `install.sh` again updates the panel and keeps your data. `sudo ./uninstall.sh [--purge]` removes it.

## Develop locally

You don't need a spare server. The development server is an Ubuntu 24.04 container that runs systemd, and its ports are only reachable from your machine.

```bash
CP_ROOT_PASSWORD='pick-a-dev-password' scripts/dev-vm.sh up   # build, start and install
scripts/dev-vm.sh install    # copy your current code in and re-run install.sh
scripts/dev-vm.sh shell      # root shell inside the container
scripts/dev-vm.sh destroy    # delete the container
```

- Admin panel: https://127.0.0.1:12087
- Hosting panel: https://127.0.0.1:12083
- Sites over HTTP: http://127.0.0.1:18080 (send a `Host:` header for the site)

Set `CP_DEV_HTTP=1` before `up` or `install` to serve the panels over plain HTTP on those ports, which avoids certificate warnings in development.

Quick checks before you open a pull request:

```bash
for f in $(git ls-files '*.js'); do node --check "$f" || exit 1; done
bash -n install.sh uninstall.sh scripts/*.sh
```

## Configuration

The panel is configured with environment variables, set in the systemd units that `install.sh` writes. Every variable has a sensible default. [.env.example](.env.example) lists them all with their defaults.

## Contributing

Contributions are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md) and the list of [good first issues](docs/good-first-issues.md). Please follow the [Code of Conduct](CODE_OF_CONDUCT.md).

Found a security problem? Please don't open a public issue. See [SECURITY.md](SECURITY.md).

## License

control-pannel is released under the [MIT License](LICENSE).

cPanel and WHM are trademarks of cPanel, L.L.C. This project is not affiliated with or endorsed by cPanel, L.L.C.
