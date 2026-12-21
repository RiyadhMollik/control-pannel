# Control Panel

A self-hosted, cPanel-style control panel for a Linux server. It needs no dependencies: Node.js built-ins plus a vanilla JS frontend.

| Section | What it does |
|---|---|
| **Dashboard** | CPU, RAM, swap, disk, uptime, network, a live usage chart, and installed software |
| **File Manager** | Browse, create, edit, upload (also by drag and drop), download, rename, delete, chmod, zip and unzip, all inside `~/sites` |
| **MySQL Databases** | Create and delete databases and users, grant or revoke access, change passwords |
| **Applications** | Deploy **Node.js, Python, Django, PHP, WordPress** or static sites |
| **Domains & SSL** | Generates an nginx vhost for each domain and applies it safely (tests config, rolls back on failure). One-click **Let's Encrypt HTTPS** with auto-renewal |
| **Backups** | Back up all sites, one folder, or one database (tar.gz / mysqldump), then download or restore. Scheduled daily, weekly or monthly with retention |
| **Cron Jobs** | Add, edit and delete crontab entries, with presets |
| **Processes** | Search and sort processes, stop or kill your own |
| **Logs** | Live viewer for the journal, app services, nginx site logs, readable `/var/log` files, backups and the audit log. Has filter and follow |
| **Terminal** | A real shell in the browser (vim, top, nano and htop work). Admin-only |
| **Users & Audit** | Multiple panel logins: admins, or users limited to chosen sections. Every change is recorded in an audit log |

## Run it

```bash
cd ~/control-pannel
node server.js          # or: npm start
```

Open **http://127.0.0.1:2083**. On first visit you create the admin account (username plus password).

- Change the port or address with `CP_PORT=8080 CP_HOST=0.0.0.0 node server.js`. Only bind to a public address behind HTTPS (for example an nginx reverse proxy with certbot) or over a VPN or SSH tunnel: `ssh -L 2083:127.0.0.1:2083 you@server`.
- **Locked out?** Set `"users": []` in `data/config.json` and restart; the next visit creates a new admin.

### Run it permanently (systemd user service)

```bash
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/control-panel.service <<EOF
[Unit]
Description=Control Panel
[Service]
WorkingDirectory=$HOME/control-pannel
ExecStart=$(which node) server.js
Restart=on-failure
[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload && systemctl --user enable --now control-panel
```

## MySQL

The panel connects as an admin account that you enter on the Databases page. The account details are stored in `data/my.cnf`, mode 0600. If no MySQL server is running yet:

```bash
sudo apt install mysql-server
sudo mysql -e "CREATE USER 'cpanel'@'localhost' IDENTIFIED BY 'choose-a-strong-password';
               GRANT ALL ON *.* TO 'cpanel'@'localhost' WITH GRANT OPTION;"
```

## Websites: PHP, WordPress and domains (one-time setup)

Node, Python and Django apps work without any setup. Each runs as a systemd **user** service (`cp-app-<id>`) on a local port, restarts on crash and starts at boot.

To serve PHP, WordPress and static sites, or to put any app on a domain, run this once:

```bash
sudo scripts/setup.sh
```

It is safe to re-run, so run it again after updating the panel. It installs nginx, PHP-FPM and its extensions, and certbot, and then:
- creates a PHP-FPM pool that runs as **your** user, so WordPress can write its own files;
- adds ACLs so nginx can read `~/sites`;
- installs two root helpers, `/usr/local/bin/cp-nginx-apply` and `/usr/local/bin/cp-certbot`, and a sudo rule that allows **only those two commands**.

After that, the **Apply to nginx** and **Enable HTTPS** buttons on the Domains page work.

### HTTPS

Click **Enable HTTPS** next to a domain. The domain's DNS must already point at this server, and port 80 must be open. The panel gets a certificate with certbot (webroot challenge served from `/var/www/cp-acme`), then switches the vhost to HTTPS, with HTTP redirecting to HTTPS. The `certbot.timer` systemd unit renews certificates and reloads nginx automatically.

### How each app type runs

| Type | How it runs |
|---|---|
| Node.js | `npm install`, then `npm start`, or `node server.js`. It must listen on `process.env.PORT`. |
| Python | A venv, `pip install -r requirements.txt`, then `gunicorn app:application` (set the entry to `app:app` for Flask) |
| Django | A venv. An empty folder gets `django-admin startproject`, then `migrate`, `collectstatic` and `gunicorn <project>.wsgi` |
| PHP | nginx and PHP-FPM serve the folder directly |
| WordPress | Downloads the latest release, creates the DB and user, writes `wp-config.php` with fresh salts, then you open `/wp-admin/install.php` |
| Static | nginx serves the folder |

An empty folder gets a "hello world" starter app, so you can test right away.

## Backups

Backups go to `~/backups`. You get one file per item:
- `files-<folder>-<date>.tar.gz`
- `db-<name>-<date>.sql.gz`

`node_modules`, `venv` and `__pycache__` are skipped. Use **Rebuild** on the Applications page to recreate them after a restore.

Automatic backups add a single marked line to your crontab. That line runs `scripts/backup.js`, so backups work even while the panel is stopped. Each run backs up all sites plus every non-system database, then keeps only the newest *N* copies of each. To run one by hand: `node scripts/backup.js`.

Restoring files overwrites files with the same names and keeps everything else. Restoring a database replaces its tables.

## Users and permissions

- **Admin** can open everything, including the Terminal and Users pages.
- **User** can open the Dashboard plus the sections you tick.

The server enforces these rules on every API call; hiding menu items is only cosmetic. Changing a user's password or access signs them out everywhere.

All panel users act as the **same Linux user**. Permissions limit what someone can do *through the panel*; they are not a security boundary. For example, anyone who can edit an app's files can, in principle, run code. Give accounts only to people you trust.

The **audit log** (`data/audit.log`, shown on the Users page and in Logs) records every login and every change, with passwords and file contents left out.

## Security notes

- The password is hashed with scrypt. Sessions use an HttpOnly, SameSite=Strict cookie, and every write needs a CSRF token. After 5 failed logins, the login is locked out with growing delays.
- The file manager cannot leave its root folder, even through `../` or symlinks. Archives with unsafe paths are refused.
- Commands always run through `execFile` with argument arrays, never through a shell string. The only exception is an app's "custom start command", which you type yourself.
- **The panel is as powerful as your Linux user.** Cron jobs and custom start commands run arbitrary commands. Protect the login like an SSH key.
- The nginx helper refuses vhosts containing `load_module`, `include` (except the PHP snippet), or log paths outside `/var/log/nginx/cp-*`. The certbot helper accepts only a validated email address and up to two validated domain names.
- The **terminal** is admin-only: a full shell with your user's rights. Sessions live on the server, survive page reloads, and are killed after 30 minutes unwatched or when the panel stops.
- The log viewer opens only whitelisted sources. Files must resolve (after following symlinks) to somewhere under `/var/log`. Add your user to the `adm` group to read protected system logs.

## Layout

```
server.js            HTTP server, auth gate, router, static files
lib/                 auth + users, config, safe paths, exec, background tasks, backup engine
modules/             one file per feature (system, files, databases, cron, processes, apps, web+ssl,
                     backups, logs, terminal, users)
public/              single-page frontend: app.js core, vt.js terminal emulator, views/*.js
scripts/setup.sh     sudo setup for nginx, PHP, certbot and the two root helpers (re-runnable)
scripts/backup.js    scheduled-backup CLI (called from cron)
data/                config + users, app registry, my.cnf, vhosts, audit and backup logs (git-ignored)
```

## Not included

Email, DNS and FTP servers. Commercial hosting panels bundle these, but each is a large system of its own.
