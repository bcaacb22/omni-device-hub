#!/usr/bin/env bash
# Start under host default deny; stop the workload on any failed prerequisite.
set -euo pipefail
NAME=${1:?phone required}; SERIAL=${2:?serial required}
export PROXY_IP=${3:?proxy required} PROXY_PORT=${4:?port required}
export PROXY_USER=${5:-} PROXY_PASS=${6:-} PROXY_TYPE=${7:-socks5}
HERE=$(cd "$(dirname "$0")" && pwd)
[[ "$NAME" =~ ^omni-phone-[a-z0-9_-]{1,48}$ ]] || exit 1
[[ "$SERIAL" =~ ^[A-Za-z0-9]{6,32}$ ]] || exit 1
export SERIAL
cleanup() {
  rc=$?
  if [[ "$rc" != 0 ]]; then
    docker stop -t 2 "$NAME" >/dev/null 2>&1 || :
    docker stop -t 2 "omni-enf-${NAME#omni-phone-}" >/dev/null 2>&1 || :
    echo OMNI_READY=0
  fi
}
trap cleanup EXIT
# Quiesce an existing phone before changing its upstream allowance.
if docker inspect "$NAME" >/dev/null 2>&1; then
  docker update --restart=no "$NAME" >/dev/null
  docker stop -t 2 "$NAME" >/dev/null
fi
python3 "$HERE/omni-host-guard.py" prepare "$NAME" "$PROXY_IP" "$PROXY_PORT"
bash "$HERE/launch-identity-device.sh" "$NAME" "$SERIAL"
bash "$HERE/launch-egress-enforcer.sh" "$NAME" "$PROXY_IP" "$PROXY_PORT" "$PROXY_USER" "$PROXY_PASS" "$PROXY_TYPE"
bash "$HERE/omni-ready.sh" "$NAME"
echo OMNI_PHONE_UP=ok
