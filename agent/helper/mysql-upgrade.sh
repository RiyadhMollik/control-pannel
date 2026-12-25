#!/bin/bash -p
# MySQL 8.0 (Ubuntu) -> 8.4 LTS (MySQL's own repository). Started by agent/ops/sqlupgrade.js in a unit of its own.
# The databases are copied first. If 8.4 does not start or anything is missing, 8.0 and the copy are put back.
set -uo pipefail
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; export PATH DEBIAN_FRONTEND=noninteractive LC_ALL=C
umask 077
DIR=/var/lib/cp/mysql-upgrade; DATA=/var/lib/mysql; LIST=/etc/apt/sources.list.d/cp-mysql.list; KEY=/etc/apt/keyrings/cp-mysql.gpg
FPR=BCA43417C3B485DD128EC6D4B7B3B788A8D3785C; REPO=https://repo.mysql.com; CNF=/etc/mysql/conf.d/zz-cp-84.cnf # the new package reads conf.d from its first start on
cd "$DIR" || exit 2
exec 9>"$DIR/lock"; flock -n 9 || exit 3
exec >>"$DIR/log" 2>&1 </dev/null
say() { echo "$(date +%H:%M:%S) $*"; }
status() { printf '{"state":"%s","time":%s000}\n' "$1" "$(date +%s)" > status.new && mv status.new status.json; }
unrepo() { rm -f "$LIST" "$KEY"; }
stop() { say "Nothing was changed: $*"; unrepo; apt-get update -qq || true; systemctl start mysql; status refused; exit 1; }
apt() { apt-get -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold -o DPkg::Lock::Timeout=300 "$@"; }
login() { for u in root cp_agent; do mysql --no-defaults --protocol=socket -u$u -N -e 'SELECT 1' >/dev/null 2>&1 && { echo $u; return 0; }; done; return 1; }
wait_up() { local i; for i in $(seq 90); do login >/dev/null && return 0; sleep 1; done; return 1; }
q() { mysql --no-defaults --protocol=socket -u"$(login)" -N -e "$1"; }
# What must be the same afterwards: every table, view, routine and trigger, and every login.
inventory() { q "SELECT 't', table_schema, table_name, table_type FROM information_schema.tables WHERE table_schema NOT IN ('mysql','sys','information_schema','performance_schema') UNION ALL SELECT 'r', routine_schema, routine_name, routine_type FROM information_schema.routines WHERE routine_schema NOT IN ('mysql','sys') UNION ALL SELECT 'g', trigger_schema, trigger_name, '' FROM information_schema.triggers WHERE trigger_schema <> 'sys' UNION ALL SELECT 'u', user, host, plugin FROM mysql.user" | sort; }

status running
[ "$(. /etc/os-release; echo "$VERSION_CODENAME")" = noble ] || stop "this needs Ubuntu 24.04"
wait_up || stop "MySQL does not answer"
q 'SELECT VERSION()' | grep -q '^8\.0\.' || stop "MySQL 8.0 is not running"
say "Checking the databases"
mysqlcheck --no-defaults --protocol=socket -u"$(login)" --all-databases --check-upgrade --silent > check 2>&1; if grep -qiE '^error|corrupt' check; then cat check; stop "some tables have problems. Repair them first."; fi
inventory > before && [ -s before ] || stop "the list of databases could not be read"
addr=$(q 'SELECT @@bind_address'); [ -n "$addr" ] || stop "the listening address could not be read"
native=$(q "SELECT COUNT(*) FROM mysql.user WHERE plugin = 'mysql_native_password'")
need=$(( $(du -sk "$DATA" | cut -f1) + 1500000 )); [ "$(df --output=avail -k "$DIR" | tail -1)" -gt "$need" ] || stop "not enough free disk space (about $((need / 1024)) MB are needed)"

say "Adding MySQL's repository"
rm -rf key; mkdir key; curl -fsS --proto =https -m 60 "$REPO/RPM-GPG-KEY-mysql-2025" -o key/asc || stop "MySQL's repository cannot be reached"
gpg --batch --quiet --homedir "$DIR/key" --import key/asc 2>/dev/null; gpg --batch --homedir "$DIR/key" --with-colons --fingerprint 2>/dev/null | grep -q "^fpr:*$FPR:" || stop "the signing key is not the one MySQL publishes"
install -d -m 755 /etc/apt/keyrings; gpg --batch --homedir "$DIR/key" --export "$FPR" > "$KEY"; chmod 644 "$KEY"; gpgconf --homedir "$DIR/key" --kill all; rm -rf key
echo "deb [signed-by=$KEY arch=$(dpkg --print-architecture)] $REPO/apt/ubuntu noble mysql-8.4-lts" > "$LIST"; chmod 644 "$LIST"
apt-get update -o Dir::Etc::sourcelist="$LIST" -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=0 || stop "MySQL's repository was refused"

say "Testing the configuration with the new version"
rm -rf new; mkdir new; chmod 755 "$DIR" new; ( cd new && apt-get download mysql-community-server-core ) || stop "the download failed"
dpkg-deb -x new/*.deb new/root || stop "the package cannot be opened"
# The new package replaces Ubuntu's mysqld.cnf, and with it the address MySQL listens on. Its settings are kept in a file of ours.
{ echo '# Settings of MySQL 8.0, kept by the upgrade.'; cat /etc/mysql/mysql.conf.d/mysqld.cnf 2>/dev/null; printf '\n[mysqld]\nbind-address = %s\nmysqlx-bind-address = %s\n' "$(q 'SELECT @@bind_address')" "$(q 'SELECT @@mysqlx_bind_address' 2>/dev/null || echo 127.0.0.1)"; } > "$CNF"; chmod 644 "$CNF"
if [ "$native" -gt 0 ]; then echo 'mysql_native_password = ON' >> "$CNF"; say "$native login(s) use the old password method; it stays available"; fi
if ! new/root/usr/sbin/mysqld --defaults-file=/etc/mysql/my.cnf --validate-config --user=mysql --lc-messages-dir="$DIR/new/root/usr/share/mysql" > valid 2>&1; then
  if grep -q 'unknown variable' valid; then grep ERROR valid; rm -f "$CNF"; rm -rf new; chmod 700 "$DIR"; stop "the settings above do not exist in MySQL 8.4. Remove them first."; fi
  cat valid
fi
rm -rf new; chmod 700 "$DIR"
apt --download-only install mysql-community-server mysql-community-client || { rm -f "$CNF"; stop "the download failed"; }

say "Copying the databases (websites cannot use them from now on)"
systemctl stop mysql || { rm -f "$CNF"; stop "MySQL could not be stopped"; }
rm -rf data etc; cp -a --reflink=auto "$DATA" data && cp -a /etc/mysql etc || { rm -rf data etc; rm -f "$CNF"; stop "the copy failed"; }
rm -f etc/conf.d/zz-cp-84.cnf

back() {
  say "Going back to MySQL 8.0: $*"; systemctl stop mysql; unrepo
  dpkg-query -W -f='${Package} ${db:Status-Abbrev}\n' 'mysql-community-*' mysql-client mysql-common 2>/dev/null | awk '$2 != "un" && $1 ~ /community/ {print $1}' | xargs -r apt-get -y remove
  apt-get update -qq; rm -rf "$DATA"; cp -a --reflink=auto data "$DATA"
  apt --allow-downgrades install $(cat packages)
  dpkg-query -W -f='${Package} ${db:Status-Abbrev}\n' 'mysql-community-*' 2>/dev/null | awk '$2 == "ii" {print $1}' | xargs -r apt-get -y remove
  systemctl stop mysql; rm -rf "$DATA" /etc/mysql; cp -a --reflink=auto data "$DATA"; cp -a etc /etc/mysql
  systemctl unmask mysql 2>/dev/null; systemctl enable mysql 2>/dev/null; systemctl reset-failed mysql; systemctl start mysql
  if wait_up && inventory | cmp -s - before; then say "MySQL 8.0 is running again with all databases"; rm -rf data etc; status rolled_back; else say "MySQL 8.0 could not be started. The databases are safe in $DIR/data"; status failed; fi
  exit 1
}
dpkg-query -W -f='${Package}=${Version} ${db:Status-Abbrev}\n' 'mysql-server*' 'mysql-client*' mysql-common 2>/dev/null | awk '$2 == "ii" {print $1}' > packages

say "Installing MySQL 8.4"
apt install mysql-community-server mysql-community-client || back "the installation failed"
# The package switches to a main file that leaves mysql.conf.d out, where the panel keeps its settings.
update-alternatives --install /etc/mysql/my.cnf my.cnf /etc/mysql/mysql.cnf 300 && systemctl restart mysql
if [ -f "$DIR/test-fail" ]; then back "test"; fi
systemctl is-active -q mysql || systemctl start mysql
wait_up || back "MySQL 8.4 does not start"
q 'SELECT VERSION()' | grep -q '^8\.4\.' || back "the new version is not running"
inventory > after; cmp -s before after || { diff before after | head -20; back "something is missing after the upgrade"; }
[ "$(q 'SELECT @@bind_address')" = "$addr" ] || back "MySQL would be reachable from the internet"
systemctl enable mysql 2>/dev/null
say "Done: $(q 'SELECT VERSION()')"; rm -rf data etc; status done
