#!/usr/bin/env bash
# Removes the control panel's services and code. Hosting accounts, their sites, databases and the
# web server configs keep working; the panel database in /var/lib/cp is kept unless --purge is given.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
if [ "${1:-}" = "--purge" ] && [ -f /var/lib/cp/mysql-remote.cnf ]; then
  echo "The databases are on another server (Manage Database Profiles). Move them back first, or uninstall without --purge." >&2; exit 1
fi
systemctl disable --now cp-web cpd 2>/dev/null || true
rm -f /etc/systemd/system/cp-web.service /etc/systemd/system/cpd.service /usr/local/sbin/cpd
systemctl daemon-reload
rm -rf /usr/local/cp
if [ "${1:-}" = "--purge" ]; then
  echo "Purging panel data (/var/lib/cp, /etc/cp/ssl/panel.*). Accounts' Linux users and sites are NOT removed."
  rm -rf /var/lib/cp /etc/cp/ssl/panel.key /etc/cp/ssl/panel.crt
  userdel cp-panel 2>/dev/null || true
fi
echo "Control panel removed."
