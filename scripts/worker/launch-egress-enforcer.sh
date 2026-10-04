#!/usr/bin/env bash
# Attach the egress enforcer to an already-booted phone and PROVE its egress.
#
# Host default deny must already exist. Any failure stops the phone first.
#
# Usage: launch-egress-enforcer.sh <phone-container> <proxy-ip> <proxy-port> [type]
# Credentials arrive via environment (OMNI_PROXY_USER / OMNI_PROXY_PASS), never
# argv: argv is world-readable in ps and echoed by any bash -x trace. Legacy
# positional user/pass are still accepted but deprecated.
set -euo pipefail

PHONE=${1:?usage: launch-egress-enforcer.sh <phone> <proxy-ip> <proxy-port> [type]}
PROXY_IP=${2:?proxy ip required}
PROXY_PORT=${3:?proxy port required}
if [[ "${4:-}" == http || "${4:-}" == socks5 ]]; then
  # new signature: 4th arg is the protocol; creds came through the environment
  PROXY_TYPE=${4}
  PROXY_USER=${OMNI_PROXY_USER:-}
  PROXY_PASS=${OMNI_PROXY_PASS:-}
else
  # legacy signature: <user> <pass> [type] — deprecated, argv-visible
  PROXY_USER=${4:-${OMNI_PROXY_USER:-}}
  PROXY_PASS=${5:-${OMNI_PROXY_PASS:-}}
  PROXY_TYPE=${6:-socks5}
fi
IMAGE=${OMNI_ENFORCER_IMAGE:-omni-egress-enforcer:2}
NAME="omni-enf-${PHONE#omni-phone-}"
HERE=$(cd "$(dirname "$0")" && pwd)
[[ "$PHONE" =~ ^omni-phone-[a-z0-9_-]{1,48}$ ]] || exit 1
cleanup() {
  rc=$?
  if [[ "$rc" != 0 ]]; then
    docker stop -t 2 "$PHONE" >/dev/null 2>&1 || :
    docker stop -t 2 "$NAME" >/dev/null 2>&1 || :
  fi
}
trap cleanup EXIT

fail() { echo "FAILED=$1" >&2; exit 1; }
python3 "$HERE/omni-host-guard.py" check "$PHONE" "$PROXY_IP" "$PROXY_PORT" || fail "host_guard_not_ready"
docker image inspect "$IMAGE" >/dev/null 2>&1 || fail "enforcer_image_missing:$IMAGE"
[[ "$(docker inspect -f '{{.State.Status}}' "$PHONE" 2>/dev/null)" == running ]] || fail "phone_not_running:$PHONE"
[[ "$(docker exec "$PHONE" getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == 1 ]] || fail "phone_not_booted:$PHONE"

# xt_REDIRECT is not loaded by default on the GCP kernel; without it the nat rule
# silently fails and the phone would run wide open.
lsmod | grep -q '^xt_REDIRECT' || sudo modprobe xt_REDIRECT || fail "xt_redirect_unavailable"

docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" \
  --network "container:$PHONE" \
  --restart no \
  --cap-add NET_ADMIN --cap-add NET_RAW \
  -e PROXY_IP="$PROXY_IP" -e PROXY_PORT="$PROXY_PORT" -e PROXY_TYPE="$PROXY_TYPE" \
  -e PROXY_USER="$PROXY_USER" -e PROXY_PASS="$PROXY_PASS" \
  "$IMAGE" >/dev/null || fail "enforcer_run"

for _ in $(seq 1 75); do
  docker exec "$NAME" python3 /usr/local/bin/policy.py check >/dev/null 2>&1 && break
  sleep 2
done
docker exec "$NAME" python3 /usr/local/bin/policy.py check >/dev/null || fail "rules_not_applied"

# Observed egress must equal the assigned proxy. Probed from inside Android.
probe() {
  timeout 40 docker exec "$PHONE" sh -c \
    "(printf 'GET / HTTP/1.0\r\nHost: api.ipify.org\r\nConnection: close\r\n\r\n'; sleep 2) | toybox nc -4 -w 12 -W 12 api.ipify.org 80" \
    2>/dev/null | tail -1 | tr -d '\r'
}
# Retry: straight after a host reboot Android's network and resolver are not ready
# for several seconds, and a single probe reports "none" and trips the fail-closed
# teardown even though the tunnel is fine (caught by a reboot test 2026-09-06).
egress=""
for attempt in $(seq 1 8); do
  egress=$(probe || true)
  [[ -n "$egress" ]] && break
  sleep 5
done
echo "PHONE=$PHONE ENFORCER=$NAME ASSIGNED=$PROXY_IP OBSERVED=${egress:-none} ATTEMPTS=$attempt"
if [[ "$egress" != "$PROXY_IP" ]]; then
  fail "egress_mismatch:${egress:-none}"
fi
echo "LAUNCH_EGRESS_ENFORCER=ok"
