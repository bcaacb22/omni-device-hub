#!/usr/bin/env bash
# RealOmni pilot: install the worker-side recovery services for omni-device-1.
#
# Installs:
#   /usr/local/bin/omni-pilot-vpn-start.sh   deterministic saved-profile start
#   /usr/local/bin/omni-pilot-vpn-guard.sh   keeps the VPN up, re-asserts lockdown
#   /usr/local/bin/omni-adb-bridge.py        loopback ADB transport via docker exec
#   omni-pilot-vpn-guard.service             enabled at boot
#   omni-pilot-adb-bridge.service            enabled at boot
#
# Nothing here weakens always-on VPN lockdown, and no secret is read or printed.

set -u

SOURCE_DIR=$(cd "$(dirname "$0")" && pwd)
BRIDGE_PORT=5556
CONTAINER=omni-device-1

fail() { echo "FAILED=$1"; exit 1; }

python3_path=$(command -v python3 2>/dev/null)
[ -n "$python3_path" ] || fail "python3_missing"
echo "PYTHON3=$python3_path"
[ -x /usr/bin/python3 ] || fail "python3_not_at_usr_bin"

for name in omni-pilot-vpn-start.sh omni-pilot-vpn-guard.sh omni-adb-bridge.py \
            omni-pilot-vpn-guard.service omni-pilot-adb-bridge.service; do
  [ -f "$SOURCE_DIR/$name" ] || fail "missing_source_${name}"
  if grep -q "$(printf '\r')" "$SOURCE_DIR/$name"; then fail "crlf_in_${name}"; fi
done
echo "SOURCE_LINE_ENDINGS=lf"

for name in omni-pilot-vpn-start.sh omni-pilot-vpn-guard.sh; do
  sudo install -o root -g root -m 0755 "$SOURCE_DIR/$name" "/usr/local/bin/$name" || fail "install_${name}"
done
sudo install -o root -g root -m 0755 "$SOURCE_DIR/omni-adb-bridge.py" /usr/local/bin/omni-adb-bridge.py \
  || fail "install_bridge"
for name in omni-pilot-vpn-guard.service omni-pilot-adb-bridge.service; do
  sudo install -o root -g root -m 0644 "$SOURCE_DIR/$name" "/etc/systemd/system/$name" || fail "install_${name}"
done

echo "INSTALLED_VPN_START_SHA256=$(sha256sum /usr/local/bin/omni-pilot-vpn-start.sh | awk '{print $1}')"
echo "INSTALLED_VPN_GUARD_SHA256=$(sha256sum /usr/local/bin/omni-pilot-vpn-guard.sh | awk '{print $1}')"
echo "INSTALLED_ADB_BRIDGE_SHA256=$(sha256sum /usr/local/bin/omni-adb-bridge.py | awk '{print $1}')"

sudo systemctl daemon-reload || fail "daemon_reload"
sudo systemctl enable omni-pilot-adb-bridge.service >/dev/null 2>&1 || fail "enable_bridge"
sudo systemctl enable omni-pilot-vpn-guard.service >/dev/null 2>&1 || fail "enable_guard"
sudo systemctl restart omni-pilot-adb-bridge.service || fail "start_bridge"
sudo systemctl restart omni-pilot-vpn-guard.service || fail "start_guard"
sleep 5

echo "BRIDGE_UNIT_ENABLED=$(systemctl is-enabled omni-pilot-adb-bridge.service 2>/dev/null)"
echo "BRIDGE_UNIT_ACTIVE=$(systemctl is-active omni-pilot-adb-bridge.service 2>/dev/null)"
echo "GUARD_UNIT_ENABLED=$(systemctl is-enabled omni-pilot-vpn-guard.service 2>/dev/null)"
echo "GUARD_UNIT_ACTIVE=$(systemctl is-active omni-pilot-vpn-guard.service 2>/dev/null)"

listen_line=$(ss -ltn "sport = :$BRIDGE_PORT" 2>/dev/null | tail -n +2 | awk '{print $4}')
echo "BRIDGE_LISTENING_ON=${listen_line:-none}"
case "$listen_line" in
  127.0.0.1:*) echo "BRIDGE_LOOPBACK_ONLY=true" ;;
  "") fail "bridge_not_listening" ;;
  *) echo "BRIDGE_LOOPBACK_ONLY=false"; fail "bridge_not_loopback_only" ;;
esac

# Prove ADB works through the bridge while lockdown stays enabled.
echo "LOCKDOWN=$(docker exec "$CONTAINER" settings get secure always_on_vpn_lockdown 2>/dev/null | tr -d '\r\n')"
adb kill-server >/dev/null 2>&1
adb start-server >/dev/null 2>&1
adb disconnect "127.0.0.1:$BRIDGE_PORT" >/dev/null 2>&1
state=unreachable
waited=0
while [ "$waited" -lt 45 ]; do
  adb connect "127.0.0.1:$BRIDGE_PORT" >/dev/null 2>&1
  candidate=$(timeout 8 adb -s "127.0.0.1:$BRIDGE_PORT" get-state 2>/dev/null | tr -d '\r\n')
  if [ "$candidate" = device ]; then
    probe=$(timeout 8 adb -s "127.0.0.1:$BRIDGE_PORT" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r\n')
    if [ "$probe" = 1 ]; then
      state=device
      break
    fi
  fi
  sleep 3
  waited=$((waited + 3))
done
echo "ADB_THROUGH_BRIDGE=$state"
echo "ADB_BRIDGE_WAIT_SECONDS=$waited"
[ "$state" = device ] || fail "adb_bridge_unreachable"

echo "MODEL_THROUGH_BRIDGE=$(timeout 8 adb -s "127.0.0.1:$BRIDGE_PORT" shell getprop ro.product.model 2>/dev/null | tr -d '\r\n')"
echo "VPN_TRANSPORT=$(docker exec "$CONTAINER" dumpsys connectivity 2>/dev/null | grep -q 'VPN CONNECTED' && echo active || echo down)"
echo "LOCKDOWN_FINAL=$(docker exec "$CONTAINER" settings get secure always_on_vpn_lockdown 2>/dev/null | tr -d '\r\n')"
echo "INSTALL_RESULT=ok"
