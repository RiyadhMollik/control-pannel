#!/bin/bash -p
# Installs another version of the panel. Started by agent/ops/panel_update.js in a unit of its own, because the
# installer restarts the panel. When the new version does not work, the old one is installed again.
#   panel-update.sh <commit>
set -uo pipefail
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; export PATH
umask 022
DIR=/var/lib/cp/update; APP=/usr/local/cp/app; NODE=/usr/local/cp/node/bin/node; DB=/var/lib/cp/cp.db; commit="$1"
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || exit 2
exec 9>"$DIR/lock"; flock -n 9 || exit 3
exec >>"$DIR/log" 2>&1 </dev/null
say() { echo "$(date +%H:%M:%S) $*"; }
status() { printf '{"state":"%s","commit":"%s","time":%s000}\n' "$1" "$commit" "$(date +%s)" > "$DIR/status.new" && mv "$DIR/status.new" "$DIR/status.json"; }
stop() { say "Not updated: $*"; status refused; exit 1; }
works() { # cp-web answers and reaches the agent behind it
  local i; for i in $(seq 30); do
    curl -sk -m 5 "https://127.0.0.1:2087/api/session" | grep -q '"branding"' && systemctl -q is-active cpd cp-web nginx && "$NODE" --no-warnings "$APP/agent/cpd.js" has-root && return 0; sleep 1
  done; return 1
}
schema() { python3 -I -c 'import sqlite3,sys; print(sqlite3.connect("file:%s?mode=ro" % sys.argv[1], uri=True).execute("SELECT v FROM schema_version").fetchone()[0])' "$1"; }

status running
say "Preparing ${commit:0:10}"
rm -rf "$DIR/src" "$DIR/old"; mkdir -m 700 "$DIR/src" "$DIR/old" || stop "no space"
git --git-dir="$DIR/repo.git" archive "$commit" | tar -xf - -C "$DIR/src" || stop "the new version could not be unpacked"
for f in agent/cpd.js web/server.js shared/store.js install.sh agent/ops/panel_update.js; do [ -f "$DIR/src/$f" ] || stop "$f is missing in the new version"; done
bash -n "$DIR/src/install.sh" || stop "its installer has an error"
while IFS= read -r -d '' f; do "$NODE" --check "$f" || stop "it has an error in ${f#"$DIR/src/"}"; done < <(find "$DIR/src/agent" "$DIR/src/web" "$DIR/src/shared" -name '*.js' -print0)

say "Saving the installed version"
cp -a "$APP/." "$DIR/old/" && [ -f "$DIR/old/install.sh" ] || stop "the installed version could not be saved"
rm -f "$DIR/old.db"; python3 -I -c 'import sqlite3,sys; a=sqlite3.connect(sys.argv[1]); b=sqlite3.connect(sys.argv[2]); a.backup(b); b.close()' "$DB" "$DIR/old.db" && chmod 600 "$DIR/old.db" || stop "the database could not be saved"

say "Installing"
if CP_COMMIT="$commit" bash "$DIR/src/install.sh" && works; then
  say "Done: the panel runs ${commit:0:10}"; status done; rm -rf "$DIR/src"; exit 0
fi
say "The new version does not work. Putting the old one back."
if [ "$(schema "$DB")" != "$(schema "$DIR/old.db")" ]; then
  systemctl stop cp-web cpd; rm -f "$DB-wal" "$DB-shm"; install -m 600 "$DIR/old.db" "$DB"; say "The database was put back as well"
fi
if CP_COMMIT="$(cat "$DIR/old/COMMIT" 2>/dev/null)" CP_SKIP_APT=1 bash "$DIR/old/install.sh" && works; then say "The old version is running again"; status rolled_back; exit 1; fi
say "The old version could not be started either. Log in over SSH and run: CP_SKIP_APT=1 bash $DIR/old/install.sh"; status failed; exit 1
