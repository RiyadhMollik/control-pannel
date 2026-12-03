#!/usr/bin/env bash
# One-time MySQL setup for the control panel. Run with: sudo scripts/mysql-setup.sh
# - installs (if needed), enables and starts MySQL
# - creates/updates the admin account 'cpanel'@'localhost' with a random password
# - saves the credentials into the panel's data/config.json and data/my.cnf (mode 0600)
# The password is never printed. Safe to re-run (it rotates the password).
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then echo "Run with sudo: sudo $0" >&2; exit 1; fi
PANEL_USER="${SUDO_USER:-}"
if [ -z "$PANEL_USER" ] || [ "$PANEL_USER" = root ]; then echo "Run via sudo from the user that runs the panel." >&2; exit 1; fi
PANEL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DATA="$PANEL_DIR/data"
SOCK=/var/run/mysqld/mysqld.sock

if ! dpkg -s mysql-server >/dev/null 2>&1; then
  echo "==> Installing mysql-server"
  apt-get update -y
  DEBIAN_FRONTEND=noninteractive apt-get install -y mysql-server
fi

echo "==> Enabling and starting MySQL"
systemctl enable --now mysql
for i in $(seq 1 30); do [ -S "$SOCK" ] && break; sleep 1; done
[ -S "$SOCK" ] || { echo "MySQL did not start; see: journalctl -u mysql" >&2; exit 1; }

echo "==> Creating admin account 'cpanel'@'localhost' (random password)"
PW="$(head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 28)"
# Root on Ubuntu authenticates over the socket (auth_socket), so no root password is needed.
mysql --protocol=socket -uroot <<SQL
CREATE USER IF NOT EXISTS 'cpanel'@'localhost' IDENTIFIED BY '$PW';
ALTER USER 'cpanel'@'localhost' IDENTIFIED BY '$PW';
GRANT ALL PRIVILEGES ON *.* TO 'cpanel'@'localhost' WITH GRANT OPTION;
FLUSH PRIVILEGES;
SQL

echo "==> Saving credentials into the panel config"
install -d -m 700 -o "$PANEL_USER" -g "$PANEL_USER" "$DATA"
CP_PW="$PW" CP_SOCK="$SOCK" CP_DATA="$DATA" python3 - <<'PY'
import json, os
data = os.environ["CP_DATA"]; pw = os.environ["CP_PW"]; sock = os.environ["CP_SOCK"]
cfg_path = os.path.join(data, "config.json")
try:
    cfg = json.load(open(cfg_path))
except FileNotFoundError:
    cfg = {}
cfg["mysql"] = {"host": "localhost", "port": 3306, "user": "cpanel", "password": pw, "socket": sock}
old = os.umask(0o077)
json.dump(cfg, open(cfg_path, "w"), indent=2)
esc = lambda v: '"' + str(v).replace("\\", "\\\\").replace('"', '\\"') + '"'
open(os.path.join(data, "my.cnf"), "w").write(
    "[client]\nhost=" + esc("localhost") + "\nport=3306\nuser=" + esc("cpanel") +
    "\npassword=" + esc(pw) + "\nsocket=" + esc(sock) + "\n")
os.umask(old)
PY
chown "$PANEL_USER:" "$DATA/config.json" "$DATA/my.cnf"
chmod 600 "$DATA/config.json" "$DATA/my.cnf"

echo "==> Testing the connection as $PANEL_USER"
sudo -u "$PANEL_USER" mysql --defaults-extra-file="$DATA/my.cnf" -e "SELECT CONCAT('Connected to MySQL ', VERSION(), ' as ', CURRENT_USER()) AS ok" --batch --skip-column-names
echo "Done. Restart the panel so it picks up the new settings."
