#!/usr/bin/env bash
# RealOmni pilot restart-recovery test, worker side only.
#
# Usage: omni-pilot-restart-test.sh app|container
#   app        force-stop Super Proxy and require the guard service to recover it
#   container  restart omni-device-1 and require unattended recovery after boot
#
# The GCP VM is never restarted here. Lockdown is never lowered. No secrets.

set -u

MODE=${1:-}
CONTAINER=${OMNI_CONTAINER:-omni-device-1}
PACKAGE=com.scheler.superproxy
BRIDGE_PORT=${OMNI_BRIDGE_PORT:-5556}
EXPECTED_EXIT_IP=${OMNI_EXPECTED_EXIT_IP:-168.235.150.25}
GUARD_UNIT=${OMNI_GUARD_UNIT:-omni-pilot-vpn-guard.service}
BRIDGE_UNIT=${OMNI_BRIDGE_UNIT:-omni-pilot-adb-bridge.service}
RECOVERY_TIMEOUT=${OMNI_RECOVERY_TIMEOUT:-300}
PROBE_CMD='(printf "GET / HTTP/1.0\r\nHost: api.ipify.org\r\nConnection: close\r\n\r\n"; sleep 2) | toybox nc -4 -w 10 -W 10 api.ipify.org 80'
TEMP_RULE=(DOCKER-USER -s 172.17.0.2 ! -d 172.17.0.0/16 -j DROP)

dx() { docker exec "$CONTAINER" "$@"; }
dxs() { docker exec "$CONTAINER" sh -c "$1"; }
trim() { tr -d '\r\n'; }
fail() { echo "FAILED=$1"; exit 1; }

container_running() { [ "$(docker inspect -f '{{.State.Status}}' "$CONTAINER" 2>/dev/null)" = running ]; }
boot_completed() { [ "$(dx getprop sys.boot_completed 2>/dev/null | trim)" = 1 ]; }
vpn_active() { dx dumpsys connectivity 2>/dev/null | grep -q 'VPN CONNECTED'; }
lockdown_value() { dx settings get secure always_on_vpn_lockdown 2>/dev/null | trim; }

case "$MODE" in
  app|container) ;;
  *) fail "usage_app_or_container" ;;
esac
echo "TEST_MODE=$MODE"

echo "GUARD_UNIT_ACTIVE=$(systemctl is-active "$GUARD_UNIT" 2>/dev/null)"
echo "BRIDGE_UNIT_ACTIVE=$(systemctl is-active "$BRIDGE_UNIT" 2>/dev/null)"
container_running || fail "container_not_running"
echo "LOCKDOWN_BEFORE=$(lockdown_value)"
echo "VPN_BEFORE=$(vpn_active && echo active || echo down)"
echo "CONTAINER_STARTED_AT_BEFORE=$(docker inspect -f '{{.State.StartedAt}}' "$CONTAINER")"
echo "ANDROID_INIT_BOOTTIME_BEFORE=$(dx getprop ro.boottime.init 2>/dev/null | trim)"

# ---------------------------------------------------------------- disruption

if [ "$MODE" = app ]; then
  dx am force-stop "$PACKAGE" >/dev/null 2>&1
  sleep 3
  echo "APP_STOPPED=$(dx pidof "$PACKAGE" >/dev/null 2>&1 && echo false || echo true)"
  echo "VPN_AFTER_DISRUPTION=$(vpn_active && echo active || echo down)"
  echo "LOCKDOWN_AFTER_DISRUPTION=$(lockdown_value)"
else
  docker restart --timeout 15 "$CONTAINER" >/dev/null 2>&1 || fail "container_restart_failed"
  echo "CONTAINER_RESTARTED=true"
  waited=0
  while [ "$waited" -lt 240 ]; do
    if container_running && boot_completed; then break; fi
    sleep 5
    waited=$((waited + 5))
  done
  container_running || fail "container_not_running_after_restart"
  boot_completed || fail "android_boot_not_completed_after_restart"
  echo "ANDROID_BOOT_WAIT_SECONDS=$waited"
  echo "CONTAINER_STARTED_AT_AFTER=$(docker inspect -f '{{.State.StartedAt}}' "$CONTAINER")"
  echo "ANDROID_INIT_BOOTTIME_AFTER=$(dx getprop ro.boottime.init 2>/dev/null | trim)"
  echo "DEV_TUN_TARGET=$(dx readlink /dev/tun 2>/dev/null | trim)"
  echo "RP_FILTER_ETH0=$(dx cat /proc/sys/net/ipv4/conf/eth0/rp_filter 2>/dev/null | trim)"
  echo "ALWAYS_ON_PACKAGE=$(dx settings get secure always_on_vpn_app 2>/dev/null | trim)"
  echo "LOCKDOWN_AFTER_BOOT=$(lockdown_value)"
fi

# ---------------------------------------------------------------- unattended recovery

waited=0
recovered=false
while [ "$waited" -lt "$RECOVERY_TIMEOUT" ]; do
  if container_running && boot_completed && vpn_active; then
    recovered=true
    break
  fi
  sleep 5
  waited=$((waited + 5))
done
echo "UNATTENDED_RECOVERY_SECONDS=$waited"
if [ "$recovered" != true ]; then
  echo "UNATTENDED_RECOVERY=false"
  fail "guard_did_not_restore_vpn"
fi
echo "UNATTENDED_RECOVERY=true"
echo "VPN_TRANSPORT=active"

lockdown_after=$(lockdown_value)
echo "LOCKDOWN_AFTER=$lockdown_after"
[ "$lockdown_after" = 1 ] || fail "lockdown_not_enabled"

observed_ip=$(dxs "$PROBE_CMD" 2>/dev/null | tr -d '\r' | tail -n 1 | tr -d '[:space:]')
echo "ANDROID_EXIT_IP=${observed_ip:-none}"
[ "$observed_ip" = "$EXPECTED_EXIT_IP" ] || fail "android_egress_mismatch"
echo "ANDROID_EXIT_MATCHES_ASSIGNED_PROXY=true"

# ---------------------------------------------------------------- ADB path

adb start-server >/dev/null 2>&1
state=unreachable
waited=0
while [ "$waited" -lt 60 ]; do
  adb connect "127.0.0.1:$BRIDGE_PORT" >/dev/null 2>&1
  candidate=$(timeout 8 adb -s "127.0.0.1:$BRIDGE_PORT" get-state 2>/dev/null | trim)
  if [ "$candidate" = device ]; then
    probe=$(timeout 8 adb -s "127.0.0.1:$BRIDGE_PORT" shell getprop sys.boot_completed 2>/dev/null | trim)
    if [ "$probe" = 1 ]; then state=device; break; fi
  fi
  adb disconnect "127.0.0.1:$BRIDGE_PORT" >/dev/null 2>&1
  sleep 5
  waited=$((waited + 5))
done
echo "ADB_THROUGH_BRIDGE=$state"
echo "ADB_BRIDGE_WAIT_SECONDS=$waited"

if sudo iptables -C "${TEMP_RULE[@]}" >/dev/null 2>&1; then
  echo "TEMP_FIREWALL_RULE=present"
else
  echo "TEMP_FIREWALL_RULE=absent"
fi
echo "DOCKER_USER_RULE_COUNT=$(sudo iptables -S DOCKER-USER 2>/dev/null | grep -c '^-A')"

[ "$state" = device ] || fail "adb_bridge_unreachable"
echo "RESTART_TEST_RESULT=ok"
