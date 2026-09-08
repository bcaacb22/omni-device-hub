#!/usr/bin/env bash
# Supervise the ARM Android 12 TikTok vessel behind the existing fail-closed guard.
set -euo pipefail

NAME=${1:?phone required}
CONFIG=${OMNI_PHONE_ENV:-/etc/realomni/phones.d/$NAME.env}
IMAGE=${OMNI_A12_IMAGE:-redroid/redroid@sha256:a6c464bbedcf1dcb67dbf91f329fbb19bee5b50631f0ca6bda6ed7c41b0e64e2}
DATA_ROOT=${OMNI_REDROID_DATA_ROOT:-/srv/redroid}
HERE=$(cd "$(dirname "$0")" && pwd)

[[ "$NAME" =~ ^omni-phone-[a-z0-9_-]{1,48}$ ]] || exit 1
[[ -r "$CONFIG" ]] || exit 1
set -a; . "$CONFIG"; set +a
[[ "${NAME:?}" == "$(basename "$CONFIG" .env)" ]] || exit 1

cleanup() {
  trap - EXIT TERM INT
  docker stop -t 2 "$NAME" >/dev/null 2>&1 || :
  docker stop -t 2 "omni-enf-${NAME#omni-phone-}" >/dev/null 2>&1 || :
  echo OMNI_READY=0
}
trap cleanup EXIT
trap 'exit 1' TERM INT

python3 "$HERE/omni-host-guard.py" prepare "$NAME" "$PROXY_IP" "$PROXY_PORT"
docker rm -f "$NAME" >/dev/null 2>&1 || :
install -d -m 0755 "$DATA_ROOT/$NAME"
docker run -d --privileged --name "$NAME" --restart no --network "$NAME" \
  -v "$DATA_ROOT/$NAME:/data" "$IMAGE" \
  androidboot.redroid_width=720 androidboot.redroid_height=1280 \
  androidboot.redroid_dpi=320 androidboot.redroid_fps=30 \
  androidboot.use_memfd=1 "ro.serialno=$SERIAL" >/dev/null

for _ in $(seq 1 60); do
  [[ "$(docker exec "$NAME" getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == 1 ]] && break
  sleep 3
done
[[ "$(docker exec "$NAME" getprop sys.boot_completed | tr -d '\r')" == 1 ]]
bash "$HERE/launch-egress-enforcer.sh" "$NAME" "$PROXY_IP" "$PROXY_PORT" \
  "${PROXY_USER:-}" "${PROXY_PASS:-}" "${PROXY_TYPE:-socks5}"

check() {
  docker inspect -f '{{.State.Running}}' "$NAME" | grep -qx true
  docker exec "omni-enf-${NAME#omni-phone-}" python3 /usr/local/bin/policy.py check >/dev/null
  python3 "$HERE/omni-host-guard.py" check "$NAME" "$PROXY_IP" "$PROXY_PORT" >/dev/null
  test "$(docker exec "$NAME" sh -c "(printf 'GET / HTTP/1.0\r\nHost: api.ipify.org\r\nConnection: close\r\n\r\n'; sleep 1) | toybox nc -4 -w 8 api.ipify.org 80" | tail -1)" = "$PROXY_IP"
  docker exec "$NAME" pm path com.zhiliaoapp.musically >/dev/null
}

check
docker exec "$NAME" am start -n com.zhiliaoapp.musically/com.ss.android.ugc.aweme.splash.SplashActivity >/dev/null
sleep 20
docker exec "$NAME" pidof com.zhiliaoapp.musically >/dev/null
echo OMNI_READY=1

while sleep 30; do
  check
  docker exec "$NAME" pidof com.zhiliaoapp.musically >/dev/null
done
