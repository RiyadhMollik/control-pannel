#!/usr/bin/env bash
# Installs the control panel (admin panel + hosting panel) on a fresh Ubuntu 24.04 server. Run as root.
# Safe to run again: it updates the code and config, and keeps accounts and data.
#
#   sudo ./install.sh
#
# Options (environment):
#   CP_ROOT_PASSWORD   set the admin root password without prompting (automation/tests)
#   CP_NODE            path to a node binary (v22.13+) to use instead of downloading one
#   CP_SKIP_APT=1      skip package installation (already installed)
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
PREFIX=/usr/local/cp
NODE_VERSION=v24.15.0

say() { printf '\n\033[1;34m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "run as root (sudo ./install.sh)"
. /etc/os-release
[ "${ID:-}" = ubuntu ] || die "this installer supports Ubuntu (found ${ID:-unknown})"
[ "${VERSION_ID%%.*}" -ge 22 ] || die "Ubuntu 22.04 or newer is required"

# ---------------------------------------------------------------- packages
if [ "${CP_SKIP_APT:-}" != 1 ]; then
  say "Installing packages (nginx, Apache, PHP-FPM, MySQL, tools)"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q
  apt-get install -y -q --no-install-recommends \
    nginx apache2 libapache2-mod-fcgid \
    php-fpm php-cli php-mysql php-curl php-gd php-mbstring php-xml php-zip php-intl php-bcmath php-imagick \
    mysql-server \
    openssl ca-certificates curl xz-utils acl quota zip unzip tar gzip bzip2 rsync cron procps psmisc util-linux \
    pure-ftpd imagemagick git apache2-utils bind9 bind9-utils certbot \
    logrotate rclone bubblewrap openssh-server sudo nftables gnupg whois traceroute python3 python3-venv python3-pip \
    libapache2-mod-security2 modsecurity-crs clamav clamav-freshclam geoip-bin geoip-database cpanminus make gcc libc6-dev
  # Email: Postfix, Dovecot, OpenDKIM, SpamAssassin, Roundcube.
  echo "postfix postfix/main_mailer_type select Internet Site" | debconf-set-selections
  echo "postfix postfix/mailname string $(hostname -f 2>/dev/null || hostname)" | debconf-set-selections
  echo 'roundcube-core roundcube/dbconfig-install boolean false' | debconf-set-selections
  apt-get install -y -q --no-install-recommends postfix dovecot-imapd dovecot-pop3d dovecot-lmtpd dovecot-sieve dovecot-managesieved \
    opendkim opendkim-tools spamassassin spamd spamc spamass-milter roundcube-core roundcube-sqlite3 roundcube-plugins python3-radicale php-sqlite3 dnsutils
  # phpMyAdmin without its own web-server or database setup: the panel serves it and signs users in.
  echo 'phpmyadmin phpmyadmin/dbconfig-install boolean false' | debconf-set-selections
  echo 'phpmyadmin phpmyadmin/reconfigure-webserver multiselect' | debconf-set-selections
  apt-get install -y -q --no-install-recommends phpmyadmin
fi

# ---------------------------------------------------------------- node
node_ok() { "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' 2>/dev/null; }
NODE=""
if [ -n "${CP_NODE:-}" ] && node_ok "$CP_NODE"; then NODE="$CP_NODE"
elif [ -x "$PREFIX/node/bin/node" ] && node_ok "$PREFIX/node/bin/node"; then NODE="$PREFIX/node/bin/node"
fi
if [ -z "$NODE" ]; then
  say "Downloading Node.js $NODE_VERSION from nodejs.org (checksum verified)"
  case "$(uname -m)" in x86_64) ARCH=x64 ;; aarch64) ARCH=arm64 ;; *) die "unsupported CPU $(uname -m)" ;; esac
  TMP=$(mktemp -d)
  FILE="node-$NODE_VERSION-linux-$ARCH.tar.xz"
  curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/$FILE" -o "$TMP/$FILE"
  curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt" -o "$TMP/SHASUMS256.txt"
  (cd "$TMP" && grep " $FILE\$" SHASUMS256.txt | sha256sum -c -) || die "Node.js checksum mismatch"
  rm -rf "$PREFIX/node.new" && mkdir -p "$PREFIX/node.new"
  tar -xJf "$TMP/$FILE" -C "$PREFIX/node.new" --strip-components=1
  rm -rf "$PREFIX/node" && mv "$PREFIX/node.new" "$PREFIX/node"
  rm -rf "$TMP"
  NODE="$PREFIX/node/bin/node"
elif [ "$NODE" != "$PREFIX/node/bin/node" ]; then
  mkdir -p "$PREFIX/node/bin" && install -m 0755 "$NODE" "$PREFIX/node/bin/node"
  # npm, for "Run npm install" in Setup Node.js App
  NPM="$(dirname "$(readlink -f "$NODE")")/../lib/node_modules/npm"
  if [ -d "$NPM" ]; then
    mkdir -p "$PREFIX/node/lib/node_modules" && rm -rf "$PREFIX/node/lib/node_modules/npm"
    cp -r "$NPM" "$PREFIX/node/lib/node_modules/npm"
  fi
  NODE="$PREFIX/node/bin/node"
fi
echo "Node: $($NODE --version)"

# ---------------------------------------------------------------- code
say "Installing panel code to $PREFIX"
mkdir -p "$PREFIX/app"
for d in agent web shared templates; do
  rm -rf "$PREFIX/app/$d.new"
  cp -a "$SRC/$d" "$PREFIX/app/$d.new"
  rm -rf "$PREFIX/app/$d" && mv "$PREFIX/app/$d.new" "$PREFIX/app/$d"
done
# For the upgrade tool: this installer, and the version it installed (unknown when it did not come from Git).
[ "$SRC/install.sh" -ef "$PREFIX/app/install.sh" ] || install -m 0755 "$SRC/install.sh" "$PREFIX/app/install.sh"
COMMIT="${CP_COMMIT:-$(git -c safe.directory="$SRC" -C "$SRC" rev-parse HEAD 2>/dev/null || true)}"
case "$COMMIT" in *[!0-9a-f]*) COMMIT="" ;; esac
printf '%s\n' "$COMMIT" > "$PREFIX/app/COMMIT"
chown -R root:root "$PREFIX" && chmod -R go-w "$PREFIX"

# ---------------------------------------------------------------- users and directories
id cp-panel >/dev/null 2>&1 || useradd --system --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin cp-panel
# Jailed shell: bwrap builds the jail and is setuid root for that, so only accounts with a jailed shell may run it.
getent group cp-jail >/dev/null || groupadd --system cp-jail
if [ -x /usr/bin/bwrap ]; then
  dpkg-statoverride --list /usr/bin/bwrap >/dev/null || dpkg-statoverride --update --add root cp-jail 4750 /usr/bin/bwrap
  install -m 0755 -o root -g root "$SRC/agent/helper/jailshell.sh" /usr/local/bin/cp-jailshell
fi
install -d -m 0700 -o root -g root /var/lib/cp
install -d -m 0755 /etc/cp /etc/cp/nginx /etc/cp/nginx/redirect-https /etc/cp/ssl/domains
install -d -m 0750 -o root -g cp-panel /etc/cp/ssl
install -d -m 0755 /etc/cp/apache /etc/cp/apache/modsec-off
install -d -m 0700 /etc/cp/hooks
install -d -m 0755 /var/log/cp
install -d -m 0750 -o root -g adm /var/log/cp/domlogs
install -d -m 0755 /usr/share/cp /usr/share/cp/default /var/www/cp-acme
install -m 0644 "$SRC/templates/suspended.html" /usr/share/cp/suspended.html
install -m 0644 "$SRC/templates/default-index.html" /usr/share/cp/default/index.html
# nginx writes domain logs; Apache (www-data) writes its error logs there too
chown www-data:adm /var/log/cp/domlogs

# ---------------------------------------------------------------- panel TLS certificate
if [ ! -s /etc/cp/ssl/panel.crt ]; then
  say "Creating a self-signed certificate for the panel"
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=$(hostname -f 2>/dev/null || hostname)" \
    -addext "subjectAltName=DNS:$(hostname -f 2>/dev/null || hostname),DNS:localhost,IP:127.0.0.1" \
    -keyout /etc/cp/ssl/panel.key -out /etc/cp/ssl/panel.crt 2>/dev/null
fi
chown root:cp-panel /etc/cp/ssl/panel.key /etc/cp/ssl/panel.crt
chmod 0640 /etc/cp/ssl/panel.key && chmod 0644 /etc/cp/ssl/panel.crt

# ---------------------------------------------------------------- nginx (front end)
say "Configuring nginx (front end on :80/:443)"
install -m 0644 "$SRC/templates/nginx-http.conf" /etc/nginx/conf.d/cp-http.conf
install -m 0644 "$SRC/templates/nginx-proxy.conf" /etc/cp/nginx/proxy.conf
install -m 0644 "$SRC/templates/nginx-automail.conf" /etc/cp/nginx/automail.conf
rm -f /etc/nginx/sites-enabled/default
cat > /etc/nginx/sites-enabled/000-cp-default.conf <<'EOF'
# Managed by the control panel: requests for unknown hosts.
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name _;
    root /usr/share/cp/default;
    location ^~ /.well-known/acme-challenge/ { root /var/www/cp-acme; default_type text/plain; }
    location / { try_files /index.html =404; }
}
EOF

# ---------------------------------------------------------------- Apache (PHP back end, .htaccess)
say "Configuring Apache (back end on 127.0.0.1:8080)"
install -m 0644 "$SRC/templates/apache-ports.conf" /etc/apache2/ports.conf
install -m 0644 "$SRC/templates/apache-cp.conf" /etc/apache2/conf-available/cp.conf
a2dismod -q -f mpm_prefork >/dev/null 2>&1 || true
for m in php8.3 php8.1; do a2dismod -q "$m" >/dev/null 2>&1 || true; done
a2enmod -q mpm_event proxy proxy_fcgi remoteip rewrite headers setenvif alias expires deflate auth_basic authn_file authz_user >/dev/null
a2dissite -q 000-default >/dev/null 2>&1 || true
a2disconf -q 'php*-fpm' >/dev/null 2>&1 || true
a2enconf -q cp >/dev/null
rm -f /etc/apache2/sites-enabled/000-default.conf

# ---------------------------------------------------------------- PHP-FPM
for ini in /etc/php/*/fpm/php.ini; do
  [ -f "$ini" ] || continue
  sed -i -e 's/^;\?expose_php = .*/expose_php = Off/' -e 's/^upload_max_filesize = .*/upload_max_filesize = 128M/' -e 's/^post_max_size = .*/post_max_size = 128M/' "$ini"
done

# ---------------------------------------------------------------- BIND9 (authoritative DNS)
# Zones are generated by the panel into /etc/bind/cp; this server answers only for them (no recursion).
if [ -d /etc/bind ]; then
  install -d -o root -g bind -m 0750 /etc/bind/cp /etc/bind/cp/zones
  [ -f /etc/bind/cp/cluster-options.conf ] || install -o root -g bind -m 0640 /dev/null /etc/bind/cp/cluster-options.conf
  [ -f /etc/bind/cp/zones.conf ] || install -o root -g bind -m 0644 /dev/null /etc/bind/cp/zones.conf
  grep -q '/etc/bind/cp/zones.conf' /etc/bind/named.conf.local 2>/dev/null || echo 'include "/etc/bind/cp/zones.conf";' >> /etc/bind/named.conf.local
  cat > /etc/bind/named.conf.options <<'BIND'
// Managed by the control panel installer.
options {
    directory "/var/cache/bind";
    recursion no;
    allow-transfer { none; };
    allow-query { any; };
    dnssec-validation auto;
    listen-on { any; };
    listen-on-v6 { any; };
    version "not disclosed";
    include "/etc/bind/cp/cluster-options.conf";
};
BIND
  named-checkconf
fi
install -d -m 0755 /var/www/cp-acme /var/www/cp-acme/.well-known /var/www/cp-acme/.well-known/acme-challenge
install -d -m 0755 /etc/cp/nginx/redirect-https

# ---------------------------------------------------------------- Pure-FTPd
# Virtual FTP users (PureDB, generated by the panel) plus each account's own login (system auth).
if [ -d /etc/pure-ftpd/conf ]; then
  C=/etc/pure-ftpd/conf
  if [ ! -f $C/PureDB ]; then # first install only: later the admin panel manages these
  echo yes > $C/ChrootEveryone;   echo yes > $C/NoAnonymous;    echo 1000 > $C/MinUID
  echo yes > $C/DontResolve;      echo yes > $C/DisplayDotFiles; echo no > $C/PAMAuthentication
  echo yes > $C/UnixAuthentication; echo /etc/pure-ftpd/pureftpd.pdb > $C/PureDB
  echo '30000 30100' > $C/PassivePortRange; echo 1 > $C/TLS; echo 10 > $C/MaxClientsPerIP
  fi
  ln -sf ../conf/PureDB /etc/pure-ftpd/auth/40puredb
  ln -sf ../conf/UnixAuthentication /etc/pure-ftpd/auth/65unix
  rm -f /etc/pure-ftpd/auth/70pam
  install -d -m 0700 /etc/ssl/private
  [ -s /etc/ssl/private/pure-ftpd.pem ] || (umask 077; cat /etc/cp/ssl/panel.key /etc/cp/ssl/panel.crt > /etc/ssl/private/pure-ftpd.pem)
  [ -f /etc/pure-ftpd/pureftpd.passwd ] || install -m 0600 /dev/null /etc/pure-ftpd/pureftpd.passwd
  pure-pw mkdb /etc/pure-ftpd/pureftpd.pdb -f /etc/pure-ftpd/pureftpd.passwd
fi

# ---------------------------------------------------------------- phpMyAdmin (internal, 127.0.0.1:2090)
# Reached only through the panel (/3rdparty/phpMyAdmin/), which passes short-lived MySQL credentials.
if [ -d /usr/share/phpmyadmin ]; then
  id cp-pma >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin cp-pma
  install -d -o root -g root -m 0755 /var/lib/cp-pma
  install -d -o cp-pma -g cp-pma -m 0700 /var/lib/cp-pma/tmp
  install -d -m 0755 /usr/share/cp/pma-root/3rdparty
  ln -sfn /usr/share/phpmyadmin /usr/share/cp/pma-root/3rdparty/phpMyAdmin
  install -d -m 0755 /etc/phpmyadmin/conf.d
  cp "$SRC/templates/phpmyadmin-cp.php" /etc/phpmyadmin/conf.d/cp.php
  chgrp cp-pma /etc/phpmyadmin/conf.d/cp.php; chmod 0640 /etc/phpmyadmin/conf.d/cp.php
  [ -f /var/lib/phpmyadmin/blowfish_secret.inc.php ] && chgrp cp-pma /var/lib/phpmyadmin/blowfish_secret.inc.php && chmod 0640 /var/lib/phpmyadmin/blowfish_secret.inc.php
  PV=$(ls /etc/php | sort -V | tail -1)
  sed "s/@PHPV@/$PV/g" "$SRC/templates/phpmyadmin-fpm.conf" > "/etc/php/$PV/fpm/pool.d/cp-pma.conf"
  sed "s/@PHPV@/$PV/g" "$SRC/templates/phpmyadmin-nginx.conf" > /etc/nginx/conf.d/cp-pma.conf
fi

# ---------------------------------------------------------------- Email
# Mailboxes are Dovecot virtual users stored in each account's home. The panel writes the maps in
# /etc/postfix/cp, /etc/dovecot/cp and /etc/opendkim/cp; this section only sets up the services.
if [ -x /usr/sbin/postfix ] && [ -x /usr/sbin/dovecot ]; then
  say "Configuring email (Postfix, Dovecot, OpenDKIM, SpamAssassin, Roundcube)"
  # Mail services use the panel's certificate until AutoSSL gives the server a trusted one.
  if [ ! -s /etc/cp/ssl/mail.crt ]; then
    install -m 0644 /etc/cp/ssl/panel.crt /etc/cp/ssl/mail.crt
    install -m 0600 /etc/cp/ssl/panel.key /etc/cp/ssl/mail.key
  fi
  install -d -m 0755 /etc/postfix/cp
  for m in vdomains vmailbox valiases recipient_access sender_login; do [ -f "/etc/postfix/cp/$m" ] || : > "/etc/postfix/cp/$m"; postmap "hash:/etc/postfix/cp/$m"; done
  grep -q '^cp-blackhole:' /etc/aliases || echo 'cp-blackhole: /dev/null' >> /etc/aliases
  newaliases
  FQDN=$(hostname -f 2>/dev/null || hostname)
  # First install only: limits, filters and the mail host name are changed later in the admin panel.
  if ! postconf -h virtual_mailbox_domains | grep -q /etc/postfix/cp/vdomains; then
  postconf -e "myhostname=$FQDN" 'mydestination=localhost' 'inet_interfaces=all' 'inet_protocols=all' \
    'virtual_mailbox_domains=hash:/etc/postfix/cp/vdomains' 'virtual_mailbox_maps=hash:/etc/postfix/cp/vmailbox' \
    'virtual_alias_maps=hash:/etc/postfix/cp/valiases' 'virtual_transport=lmtp:unix:private/dovecot-lmtp' \
    'smtpd_sasl_type=dovecot' 'smtpd_sasl_path=private/auth' 'smtpd_sasl_auth_enable=no' \
    'smtpd_sender_login_maps=hash:/etc/postfix/cp/sender_login' \
    'smtpd_relay_restrictions=permit_mynetworks,permit_sasl_authenticated,defer_unauth_destination' \
    'smtpd_recipient_restrictions=check_recipient_access hash:/etc/postfix/cp/recipient_access,permit_mynetworks,permit_sasl_authenticated,reject_unauth_destination' \
    'smtpd_end_of_data_restrictions=check_policy_service inet:127.0.0.1:10031' \
    'smtpd_milters=inet:127.0.0.1:8891,unix:/spamass/spamass.sock' 'non_smtpd_milters=inet:127.0.0.1:8891' 'milter_default_action=accept' \
    'smtpd_tls_cert_file=/etc/cp/ssl/mail.crt' 'smtpd_tls_key_file=/etc/cp/ssl/mail.key' 'smtpd_tls_security_level=may' \
    'smtp_tls_security_level=may' 'smtpd_tls_auth_only=yes' 'maillog_file=/var/log/cp-mail.log' \
    'message_size_limit=52428800' 'mailbox_size_limit=0' 'recipient_delimiter=+' 'disable_vrfy_command=yes' 'smtpd_helo_required=yes'
  fi
  for svc in submission submissions; do
    postconf -M "$svc/inet=$svc inet n - y - - smtpd"
    postconf -P "$svc/inet/syslog_name=postfix/$svc" "$svc/inet/smtpd_sasl_auth_enable=yes" \
      "$svc/inet/smtpd_client_restrictions=permit_sasl_authenticated,reject" \
      "$svc/inet/smtpd_sender_restrictions=reject_authenticated_sender_login_mismatch" \
      "$svc/inet/smtpd_recipient_restrictions=permit_sasl_authenticated,reject"
  done
  postconf -P 'submission/inet/smtpd_tls_security_level=encrypt' 'submissions/inet/smtpd_tls_wrappermode=yes'
  touch /var/log/cp-mail.log && chmod 0640 /var/log/cp-mail.log

  install -d -o root -g dovecot -m 0750 /etc/dovecot/cp
  for f in passwd sso; do [ -f "/etc/dovecot/cp/$f" ] || install -o root -g dovecot -m 0640 /dev/null "/etc/dovecot/cp/$f"; done
  sed -i 's/^!include auth-system.conf.ext/#!include auth-system.conf.ext/' /etc/dovecot/conf.d/10-auth.conf
  cp "$SRC/templates/dovecot-cp.conf" /etc/dovecot/conf.d/99-cp.conf
  doveconf -n >/dev/null

  install -d -o root -g opendkim -m 0750 /etc/opendkim/cp /etc/opendkim/cp/keys
  cp "$SRC/templates/opendkim.conf" /etc/opendkim.conf
  [ -f /etc/default/opendkim ] && sed -i 's|^SOCKET=.*|SOCKET=inet:8891@127.0.0.1|' /etc/default/opendkim
  [ -x /lib/opendkim/opendkim.service.generate ] && /lib/opendkim/opendkim.service.generate >/dev/null 2>&1 || true
  for f in KeyTable SigningTable; do [ -f "/etc/opendkim/cp/$f" ] || install -o root -g opendkim -m 0640 /dev/null "/etc/opendkim/cp/$f"; done
  printf '127.0.0.1\n::1\nlocalhost\n' > /etc/opendkim/cp/TrustedHosts

  [ -f /etc/default/spamass-milter ] && sed -i 's|^#\?OPTIONS=.*|OPTIONS="-u spamass-milter -i 127.0.0.1 -m"|' /etc/default/spamass-milter
  id spamass-milter >/dev/null 2>&1 && adduser postfix spamass-milter >/dev/null 2>&1 || true

  if [ -d /var/lib/roundcube/public_html ]; then
    id cp-roundcube >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin cp-roundcube
    install -d -o cp-roundcube -g cp-roundcube -m 0700 /var/lib/cp-roundcube /var/lib/cp-roundcube/temp /var/lib/cp-roundcube/logs
    [ -s /var/lib/cp-roundcube/des_key ] || { head -c 18 /dev/urandom | base64 | tr -d '\n=' > /var/lib/cp-roundcube/des_key; }
    chown cp-roundcube:cp-roundcube /var/lib/cp-roundcube/des_key; chmod 0600 /var/lib/cp-roundcube/des_key
    install -o root -g cp-roundcube -m 0640 "$SRC/templates/roundcube-config.php" /etc/roundcube/config.inc.php
    install -d -m 0755 /usr/share/cp/roundcube-plugins
    rm -rf /usr/share/cp/roundcube-plugins/cp_autologin
    cp -r "$SRC/templates/roundcube/cp_autologin" /usr/share/cp/roundcube-plugins/cp_autologin
    ln -sfn /usr/share/cp/roundcube-plugins/cp_autologin /var/lib/roundcube/plugins/cp_autologin
    install -d -m 0755 /usr/share/cp/rc-root/3rdparty
    ln -sfn /var/lib/roundcube/public_html /usr/share/cp/rc-root/3rdparty/roundcube
    if [ ! -s /var/lib/cp-roundcube/roundcube.db ]; then
      runuser -u cp-roundcube -- php -r '$d = new PDO("sqlite:/var/lib/cp-roundcube/roundcube.db"); $d->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION); $d->exec(file_get_contents("/usr/share/roundcube/SQL/sqlite.initial.sql"));'
      chmod 0600 /var/lib/cp-roundcube/roundcube.db
    fi
    PV=$(ls /etc/php | sort -V | tail -1)
    cp "$SRC/templates/roundcube-fpm.conf" "/etc/php/$PV/fpm/pool.d/cp-roundcube.conf"
    cp "$SRC/templates/roundcube-nginx.conf" /etc/nginx/conf.d/cp-roundcube.conf
  fi
fi

# ---------------------------------------------------------------- systemd units
say "Installing services"
cat > /etc/systemd/system/cpd.service <<EOF
[Unit]
StartLimitIntervalSec=0
Description=Control panel agent (privileged)
After=network.target mysql.service
Wants=mysql.service

[Service]
Type=simple
ExecStart=$NODE $PREFIX/app/agent/cpd.js serve
Environment=NODE_ENV=production
RuntimeDirectory=cp
RuntimeDirectoryMode=0755
Restart=on-failure
RestartSec=2
UMask=0022

[Install]
WantedBy=multi-user.target
EOF
# Calendars and contacts: Radicale as a user of its own, reachable only through cp-web.
if [ -d /usr/lib/python3/dist-packages/radicale ]; then
  id cp-calendar >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin cp-calendar
  install -d -o cp-calendar -g cp-calendar -m 0700 /var/lib/cp-calendar /var/lib/cp-calendar/data
  [ -s /var/lib/cp-calendar/secret ] || (umask 077; head -c 32 /dev/urandom | base64 | tr -d '\n=+/' > /var/lib/cp-calendar/secret)
  chown root:cp-calendar /var/lib/cp-calendar/secret; chmod 0640 /var/lib/cp-calendar/secret
  install -d -m 0755 "$PREFIX/calendar"
  install -m 0644 "$SRC/templates/calendar/config" "$SRC/templates/calendar/cp_calendar_auth.py" "$PREFIX/calendar/"
  install -m 0644 "$SRC/templates/calendar/cp-calendar.service" /etc/systemd/system/cp-calendar.service
  systemctl daemon-reload; systemctl enable cp-calendar >/dev/null 2>&1; systemctl restart cp-calendar || true
fi
cat > /etc/systemd/system/cp-web.service <<EOF
[Unit]
StartLimitIntervalSec=0
Description=Control panel web interface (admin :2087, hosting :2083)
After=network.target cpd.service
Wants=cpd.service

[Service]
Type=simple
User=cp-panel
Group=cp-panel
ExecStart=$NODE $PREFIX/app/web/server.js
Environment=NODE_ENV=production
Restart=on-failure
RestartSec=2
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
ReadOnlyPaths=/
ReadWritePaths=/run/cp

[Install]
WantedBy=multi-user.target
EOF
install -m 0755 /dev/stdin /usr/local/sbin/cpd <<EOF
#!/bin/sh
exec $NODE $PREFIX/app/agent/cpd.js "\$@"
EOF

systemctl daemon-reload
systemd-tmpfiles --create >/dev/null 2>&1 || true
install -d -m 0755 /run/php
"$NODE" "$PREFIX/app/agent/cpd.js" secure-pools # private sockets for the panel's own PHP pools
systemctl enable -q nginx apache2 cron
REMOTE_SQL=/var/lib/cp/mysql-remote.cnf # a database profile is in use: the local server stays off
[ -f "$REMOTE_SQL" ] || systemctl enable -q mysql
systemctl enable -q --now logrotate.timer 2>/dev/null || true
for u in $(systemctl list-unit-files --no-legend 'php*-fpm.service' | awk '{print $1}'); do systemctl enable -q "$u"; systemctl restart "$u"; done
if [ -f "$REMOTE_SQL" ]; then systemctl disable -q --now mysql; systemctl enable -q cp-mysql-tunnel; systemctl restart cp-mysql-tunnel; else systemctl restart mysql; fi
systemctl list-unit-files pure-ftpd.service >/dev/null 2>&1 && { systemctl enable -q pure-ftpd; systemctl restart pure-ftpd; }
systemctl list-unit-files named.service >/dev/null 2>&1 && { systemctl enable -q named; systemctl restart named; }
for svc in opendkim spamd spamass-milter dovecot postfix; do
  systemctl list-unit-files "$svc.service" >/dev/null 2>&1 && { systemctl enable -q "$svc" 2>/dev/null; systemctl restart "$svc"; }
done
systemctl list-unit-files spamassassin-maintenance.timer >/dev/null 2>&1 && systemctl enable -q --now spamassassin-maintenance.timer
nginx -t -q && systemctl restart nginx
apache2ctl configtest 2>/dev/null && systemctl restart apache2
systemctl enable -q cpd cp-web
systemctl restart cpd
sleep 1
systemctl restart cp-web

# ---------------------------------------------------------------- admin root password
if ! "$NODE" "$PREFIX/app/agent/cpd.js" has-root; then
  say "Set the admin root password"
  if [ -n "${CP_ROOT_PASSWORD:-}" ]; then PW="$CP_ROOT_PASSWORD"
  else
    while :; do
      read -rsp "Admin root password: " PW; echo
      read -rsp "Again: " PW2; echo
      [ "$PW" = "$PW2" ] && [ ${#PW} -ge 8 ] && break
      echo "Passwords must match and be at least 8 characters."
    done
  fi
  printf '%s' "$PW" | "$NODE" "$PREFIX/app/agent/cpd.js" set-root-password
  unset PW PW2
fi

# ---------------------------------------------------------------- firewall
if command -v ufw >/dev/null && ufw status | grep -q 'Status: active'; then
  for p in 21 25 80 110 143 443 465 587 993 995 2078 2080 2083 2087 2096; do ufw allow "$p/tcp" >/dev/null; done
  ufw allow 53 >/dev/null
  ufw allow 30000:30100/tcp >/dev/null
fi

IP=$(hostname -I 2>/dev/null | awk '{print $1}')
say "Done."
echo "  Admin panel:   https://${IP:-SERVER-IP}:2087   (user: root)"
echo "  Hosting panel: https://${IP:-SERVER-IP}:2083"
echo "  The certificate is self-signed until you set a hostname with a real certificate."
