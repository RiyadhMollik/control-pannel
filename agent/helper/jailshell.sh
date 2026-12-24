#!/bin/bash -p
# Login shell of accounts with a jailed shell (installed as /usr/local/bin/cp-jailshell). Everything runs in
# its own view of the system: the account's home, read-only programs, its own processes and nothing else.
# This script runs as the account, so every path it mounts must be one the account cannot replace.
set -u
PATH=/usr/sbin:/usr/bin:/sbin:/bin; export PATH
uid=$(id -u); gid=$(id -g)
IFS=: read -r user _ _ _ _ home _ < <(getent passwd "$uid")
case "$home" in /home/*/*|/home/*..*) exit 1 ;; "/home/$user") ;; *) echo "This account cannot use the jailed shell." >&2; exit 1 ;; esac
[ "$uid" -ge 1000 ] || exit 1

a=(--unshare-pid --unshare-ipc --unshare-uts --unshare-cgroup-try --die-with-parent --ro-bind /usr /usr)
for d in bin sbin lib lib32 lib64; do [ -L "/$d" ] && a+=(--symlink "$(readlink "/$d")" "/$d"); done
a+=(--proc /proc --dev /dev --dir /etc --dir /var --dir /run --symlink /run /var/run --symlink "$home/tmp" /tmp --symlink "$home/tmp" /var/tmp)
# Only what programs need. Site, mail and panel settings (which name other customers) stay out.
for f in alternatives bash.bashrc bash_completion.d ca-certificates debian_version environment gitconfig host.conf hosts hostname \
  ImageMagick-6 inputrc ld.so.cache ld.so.conf ld.so.conf.d localtime locale.alias lsb-release magic magic.mime mime.types mysql nanorc \
  nsswitch.conf os-release perl profile profile.d protocols python3 python3.12 python3.14 rpc services shells ssh/ssh_config ssl/certs ssl/openssl.cnf terminfo timezone vim wgetrc; do
  a+=(--ro-bind-try "/etc/$f" "/etc/$f")
done
a+=(--ro-bind-try "$(readlink -f /etc/resolv.conf)" /etc/resolv.conf)
for d in /etc/php/*/; do a+=(--ro-bind-try "${d}cli" "${d}cli" --ro-bind-try "${d}mods-available" "${d}mods-available"); done
[ -d /run/mysqld ] && a+=(--ro-bind-try /run/mysqld /run/mysqld)
[ -d /usr/local/cp/app ] && a+=(--tmpfs /usr/local/cp/app)
exec 8< <(getent passwd | awk -F: -v OFS=: -v u="$uid" '$3 == u { $7 = "/bin/bash"; print; next } $3 < 1000 || $3 == 65534')
exec 9< <(getent group | awk -F: -v OFS=: -v g="$gid" '$3 < 1000 || $3 == 65534 || $3 == g { print $1, "x", $3, "" }')
a+=(--ro-bind-data 8 /etc/passwd --ro-bind-data 9 /etc/group --bind "$home" "$home" --chdir "$home" --setenv SHELL /bin/bash --setenv HOME "$home" --setenv PATH /usr/local/bin:/usr/bin:/bin --unsetenv XDG_RUNTIME_DIR)
if [ $# -eq 0 ]; then set -- -l; fi
exec /usr/bin/bwrap "${a[@]}" -- /bin/bash "$@"
