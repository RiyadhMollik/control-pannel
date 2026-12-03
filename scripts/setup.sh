#!/usr/bin/env bash
# One-time setup for Phase 2 (websites). Run with: sudo scripts/setup.sh
# Installs nginx + PHP-FPM, a PHP pool running as your user, file ACLs so nginx
# can read your sites, and a narrow sudo rule that lets the panel apply vhosts.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then echo "Run with sudo: sudo $0" >&2; exit 1; fi
PANEL_USER="${SUDO_USER:-}"
if [ -z "$PANEL_USER" ] || [ "$PANEL_USER" = root ]; then echo "Run via sudo from the user that runs the panel." >&2; exit 1; fi
PANEL_HOME="$(getent passwd "$PANEL_USER" | cut -d: -f6)"
PANEL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
VHOST_SRC="$PANEL_DIR/data/nginx"
SITES_ROOT="$(node -e 'try{console.log(require(process.argv[1]).fileRoot)}catch{}' "$PANEL_DIR/data/config.json" 2>/dev/null || true)"
SITES_ROOT="${SITES_ROOT:-$PANEL_HOME/sites}"

echo "==> Installing nginx, PHP-FPM and extensions"
apt-get update -y
DEBIAN_FRONTEND=noninteractive apt-get install -y nginx php-fpm php-mysql php-curl php-gd php-mbstring \
  php-xml php-zip php-intl acl zip unzip certbot

PHP_VER="$(ls /etc/php | sort -V | tail -1)"
echo "==> PHP $PHP_VER: creating pool that runs as $PANEL_USER"
cat > "/etc/php/$PHP_VER/fpm/pool.d/cp-$PANEL_USER.conf" <<POOL
[cp-$PANEL_USER]
user = $PANEL_USER
group = $PANEL_USER
listen = /run/php/cp-$PANEL_USER.sock
listen.owner = www-data
listen.group = www-data
listen.mode = 0660
pm = ondemand
pm.max_children = 10
pm.process_idle_timeout = 30s
php_admin_value[upload_max_filesize] = 64M
php_admin_value[post_max_size] = 64M
POOL
systemctl restart "php$PHP_VER-fpm"

echo "==> Letting nginx (www-data) read $SITES_ROOT"
mkdir -p "$SITES_ROOT"; chown "$PANEL_USER:" "$SITES_ROOT"
setfacl -m u:www-data:x "$PANEL_HOME"
setfacl -R -m u:www-data:rX "$SITES_ROOT"
setfacl -R -d -m u:www-data:rX "$SITES_ROOT"

echo "==> Installing vhost apply helper"
mkdir -p "$VHOST_SRC"; chown "$PANEL_USER:" "$VHOST_SRC"
cat > /usr/local/bin/cp-nginx-apply <<HELPER
#!/usr/bin/env bash
# Copies control-panel vhosts into nginx, tests, reloads; rolls back on failure.
set -euo pipefail
SRC="$VHOST_SRC"
DST=/etc/nginx/sites-enabled
BK="\$(mktemp -d)"
trap 'rm -rf "\$BK"' EXIT
for f in "\$SRC"/cp-*.conf; do
  [ -e "\$f" ] || continue
  n="\$(basename "\$f")"
  [[ "\$n" =~ ^cp-[a-z0-9-]+\.conf\$ ]] || { echo "skip \$n"; continue; }
  [ -L "\$f" ] && { echo "skip symlink \$n"; continue; }
  if grep -Pq '^\s*(load_module|perl|lua_|js_|user\s|pid\s)|^\s*include\s+(?!snippets/fastcgi-php\.conf;)|^\s*(access_log|error_log)\s+(?!/var/log/nginx/cp-)' "\$f"; then
    echo "Refusing \$n: contains a disallowed directive" >&2; exit 1
  fi
done
cp -a "\$DST"/cp-*.conf "\$BK"/ 2>/dev/null || true
rm -f "\$DST"/cp-*.conf
for f in "\$SRC"/cp-*.conf; do
  [ -e "\$f" ] && [ ! -L "\$f" ] || continue
  n="\$(basename "\$f")"; [[ "\$n" =~ ^cp-[a-z0-9-]+\.conf\$ ]] || continue
  install -m 644 -o root -g root "\$f" "\$DST/\$n"
done
if nginx -t 2>&1; then systemctl reload nginx; echo "nginx reloaded"
else rm -f "\$DST"/cp-*.conf; cp -a "\$BK"/. "\$DST"/ 2>/dev/null || true; echo "nginx -t failed: rolled back" >&2; exit 1; fi
HELPER
chown root:root /usr/local/bin/cp-nginx-apply; chmod 755 /usr/local/bin/cp-nginx-apply

echo "==> Installing SSL helper (Let's Encrypt via certbot webroot)"
mkdir -p /var/www/cp-acme/.well-known/acme-challenge
cat > /usr/local/bin/cp-certbot <<'CERT'
#!/usr/bin/env bash
# Narrow wrapper around certbot for the control panel: list certificates, or issue one via webroot.
set -euo pipefail
DOMAIN_RE='^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$'
EMAIL_RE='^[^@[:space:]"$;|&<>`]+@[^@[:space:]"$;|&<>`]+\.[a-zA-Z]{2,}$'
case "${1:-}" in
  list) exec certbot certificates ;;
  issue)
    email="${2:-}"; shift 2 || true
    [[ "$email" =~ $EMAIL_RE ]] || { echo "invalid email" >&2; exit 2; }
    [ $# -ge 1 ] && [ $# -le 2 ] || { echo "give 1 or 2 domains" >&2; exit 2; }
    args=()
    for d in "$@"; do [[ "$d" =~ $DOMAIN_RE ]] || { echo "invalid domain: $d" >&2; exit 2; }; args+=(-d "$d"); done
    exec certbot certonly --webroot -w /var/www/cp-acme --non-interactive --agree-tos -m "$email" \
      --cert-name "$1" --keep-until-expiring --deploy-hook "systemctl reload nginx" "${args[@]}" ;;
  *) echo "usage: cp-certbot list | issue EMAIL DOMAIN [www.DOMAIN]" >&2; exit 2 ;;
esac
CERT
chown root:root /usr/local/bin/cp-certbot; chmod 755 /usr/local/bin/cp-certbot

echo "==> sudo rule for $PANEL_USER"
echo "$PANEL_USER ALL=(root) NOPASSWD: /usr/local/bin/cp-nginx-apply, /usr/local/bin/cp-certbot" > /etc/sudoers.d/cp-panel
chmod 440 /etc/sudoers.d/cp-panel
visudo -cf /etc/sudoers.d/cp-panel

echo "==> Keeping user services running after logout"
loginctl enable-linger "$PANEL_USER"

systemctl enable --now nginx
echo "Done. Open the panel's Domains page and click 'Apply to nginx'. Safe to re-run."
