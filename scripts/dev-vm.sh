#!/usr/bin/env bash
# Test server for development: an Ubuntu 24.04 container with systemd (this machine has no KVM,
# so a container replaces the Multipass VM). Ports: admin 12087, hosting 12083, HTTP 18080.
#   scripts/dev-vm.sh up        build + start the container and run install.sh in it
#   scripts/dev-vm.sh install   copy the current code in and re-run install.sh
#   scripts/dev-vm.sh shell     root shell in the container
#   scripts/dev-vm.sh destroy   delete the container
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# A second server can run next to the first: CP_DEV_NAME=cp-test CP_DEV_PORTS=13 (ports 13087, 13083, 13096, 19080)
NAME="${CP_DEV_NAME:-cp-dev}"
P="${CP_DEV_PORTS:-12}"; HTTP_PORT=$((P + 6))080
IMAGE=cp-dev:24.04
NODE_BIN="$(command -v node)"
cmd="${1:-up}"

install_code() {
  docker exec "$NAME" rm -rf /src && docker exec "$NAME" mkdir -p /src
  tar -C "$ROOT" -cf - agent web shared templates install.sh | docker exec -i "$NAME" tar -C /src -xf -
  docker cp "$NODE_BIN" "$NAME":/usr/local/bin/node-dev
  local npm; npm="$(dirname "$(readlink -f "$NODE_BIN")")/../lib/node_modules/npm"
  if [ -d "$npm" ]; then docker exec "$NAME" sh -c 'rm -rf /usr/local/lib/node_modules/npm; mkdir -p /usr/local/lib/node_modules'; docker cp -q "$npm" "$NAME":/usr/local/lib/node_modules/npm; fi
  docker exec -e CP_NODE=/usr/local/bin/node-dev -e CP_SKIP_APT=1 -e CP_ROOT_PASSWORD="${CP_ROOT_PASSWORD:-}" "$NAME" /src/install.sh
  # Published ports differ from the container's; CP_DEV_HTTP=1 serves the panels over plain HTTP
  # (reachable from this machine only) so a browser can be pointed at them without a certificate warning.
  docker exec -i "$NAME" sh -c 'mkdir -p /etc/systemd/system/cp-web.service.d && cat > /etc/systemd/system/cp-web.service.d/dev.conf && systemctl daemon-reload && systemctl restart cp-web' <<CONF
[Service]
Environment=CP_WHM_PUBLIC_PORT=${P}087 CP_CPANEL_PUBLIC_PORT=${P}083 CP_DEV=${CP_DEV_HTTP:-0}
CONF
}

case "$cmd" in
  up)
    docker build -q -t "$IMAGE" 2>/dev/null "$ROOT/scripts/dev" >/dev/null
    if ! docker ps -a --format '{{.Names}}' | grep -qx "$NAME"; then
      # systemd as PID 1 needs a TTY and a writable cgroup tree; writable-cgroups keeps that inside
      # the container's own cgroup namespace (no --privileged).
      docker run -d -t --name "$NAME" --hostname server.cp.test \
        --cgroupns=private --security-opt writable-cgroups=true --tmpfs /run --tmpfs /run/lock \
        --cap-add SYS_ADMIN --cap-add DAC_READ_SEARCH --cap-add SYS_NICE --cap-add NET_ADMIN --cap-add SYS_PTRACE --security-opt apparmor=unconfined --security-opt seccomp=unconfined \
        -p 127.0.0.1:${P}087:2087 -p 127.0.0.1:${P}083:2083 -p 127.0.0.1:${P}096:2096 -p 127.0.0.1:${P}078:2078 -p 127.0.0.1:${P}080:2080 -p "127.0.0.1:$HTTP_PORT:80" "$IMAGE" >/dev/null
    else docker start "$NAME" >/dev/null; fi
    for _ in $(seq 30); do docker exec "$NAME" systemctl is-system-running 2>/dev/null | grep -qE 'running|degraded' && break; sleep 1; done
    install_code ;;
  install) install_code ;;
  shell) exec docker exec -it "$NAME" bash ;;
  destroy) docker rm -f "$NAME" ;;
  *) echo "usage: $0 up|install|shell|destroy"; exit 2 ;;
esac
