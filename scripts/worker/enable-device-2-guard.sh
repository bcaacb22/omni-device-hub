#!/usr/bin/env bash
# Enables the independent Super Proxy guard after device 2's assigned proxy has
# been configured and its Android egress has been verified.

set -euo pipefail

SOURCE_DIR=$(cd "$(dirname "$0")" && pwd)
CONTAINER=${OMNI_CONTAINER:-omni-device-2}
EXPECTED_EXIT_IP=${OMNI_EXPECTED_EXIT_IP:-}
UNIT=omni-device-2-vpn-guard.service
ENV_DIR=/etc/realomni
ENV_FILE=$ENV_DIR/omni-device-2.env

fail() { echo "FAILED=$1"; exit 1; }

[ -n "$EXPECTED_EXIT_IP" ] || fail "expected_exit_ip_required"
[ -f "$SOURCE_DIR/$UNIT" ] || fail "guard_unit_missing"
docker inspect "$CONTAINER" >/dev/null 2>&1 || fail "container_missing"

probe=$(OMNI_CONTAINER="$CONTAINER" OMNI_EXPECTED_EXIT_IP="$EXPECTED_EXIT_IP" \
  /usr/local/bin/omni-pilot-vpn-start.sh 2>&1) || {
  printf '%s\n' "$probe"
  fail "pre_enable_vpn_verification_failed"
}
printf '%s\n' "$probe"

sudo install -d -o root -g root -m 0750 "$ENV_DIR"
env_tmp=$(mktemp)
printf 'OMNI_CONTAINER=%s\nOMNI_EXPECTED_EXIT_IP=%s\n' "$CONTAINER" "$EXPECTED_EXIT_IP" > "$env_tmp"
sudo install -o root -g root -m 0640 "$env_tmp" "$ENV_FILE"
rm -f "$env_tmp"
sudo install -o root -g root -m 0644 "$SOURCE_DIR/$UNIT" "/etc/systemd/system/$UNIT"
sudo systemctl daemon-reload
sudo systemctl enable --now "$UNIT" >/dev/null 2>&1 || fail "guard_enable_failed"

waited=0
while [ "$waited" -lt 60 ]; do
  docker exec "$CONTAINER" dumpsys connectivity 2>/dev/null | grep -q 'VPN CONNECTED' && break
  sleep 3
  waited=$((waited + 3))
done
docker exec "$CONTAINER" dumpsys connectivity 2>/dev/null | grep -q 'VPN CONNECTED' \
  || fail "vpn_not_active_after_guard_enable"

echo "GUARD_UNIT_ENABLED=$(systemctl is-enabled "$UNIT")"
echo "GUARD_UNIT_ACTIVE=$(systemctl is-active "$UNIT")"
echo "GUARD_VPN_WAIT_SECONDS=$waited"
echo "ENV_FILE_MODE=$(sudo stat -c '%a' "$ENV_FILE")"
echo "LOCKDOWN=$(docker exec "$CONTAINER" settings get secure always_on_vpn_lockdown | tr -d '\r\n')"
echo "VPN_TRANSPORT=$(docker exec "$CONTAINER" dumpsys connectivity | grep -q 'VPN CONNECTED' && echo active || echo down)"
echo "GUARD_ENABLE_RESULT=ok"
