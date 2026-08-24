#!/usr/bin/env bash
# RealOmni pilot: bring Super Proxy's saved profile back up inside omni-device-1.
#
# Control path is docker exec only, so this works while always-on VPN lockdown
# is blocking every network path into Android.
#
# Invariants:
# - always_on_vpn_lockdown is read and re-asserted, never lowered.
# - No proxy credential is read or printed.
# - Only non-secret verification lines are emitted.

set -u

CONTAINER=${OMNI_CONTAINER:-omni-device-1}
PACKAGE=com.scheler.superproxy
SERVICE="${PACKAGE}/.service.ProxyVpnService"
ACTIVITY="${PACKAGE}/.activity.MainActivity"
SERVICE_ACTION=activity.MainActivity
EXPECTED_EXIT_IP=${OMNI_EXPECTED_EXIT_IP:-168.235.150.25}
STEP_WAIT=30
PROBE_CMD='(printf "GET / HTTP/1.0\r\nHost: api.ipify.org\r\nConnection: close\r\n\r\n"; sleep 2) | toybox nc -4 -w 10 -W 10 api.ipify.org 80'

dx() { docker exec "$CONTAINER" "$@"; }
dxs() { docker exec "$CONTAINER" sh -c "$1"; }
trim() { tr -d '\r\n'; }
first_line() { tr -d '\r' | head -n 1; }

lockdown_value() { dx settings get secure always_on_vpn_lockdown 2>/dev/null | trim; }
vpn_active() { dx dumpsys connectivity 2>/dev/null | grep -q 'VPN CONNECTED'; }

assert_lockdown() {
  if [ "$(lockdown_value)" != 1 ]; then
    dx settings put secure always_on_vpn_lockdown 1 >/dev/null 2>&1
    echo "LOCKDOWN_REASSERTED=true"
  fi
}

wait_for_vpn() {
  local waited=0
  while [ "$waited" -lt "$STEP_WAIT" ]; do
    if vpn_active; then return 0; fi
    sleep 3
    waited=$((waited + 3))
  done
  return 1
}

boot_completed() { [ "$(dx getprop sys.boot_completed 2>/dev/null | trim)" = 1 ]; }

# ---------------------------------------------------------------- preflight

status=$(docker inspect -f '{{.State.Status}}' "$CONTAINER" 2>/dev/null)
if [ "$status" != running ]; then
  echo "FAILED=container_not_running"
  exit 1
fi

waited=0
while [ "$waited" -lt 180 ]; do
  if boot_completed; then break; fi
  sleep 5
  waited=$((waited + 5))
done
if ! boot_completed; then
  echo "FAILED=android_boot_not_completed"
  exit 1
fi
echo "ANDROID_BOOT_COMPLETED=1"
echo "ANDROID_BOOT_ID=$(dx cat /proc/sys/kernel/random/boot_id | trim)"
echo "ALWAYS_ON_PACKAGE=$(dx settings get secure always_on_vpn_app 2>/dev/null | trim)"
echo "LOCKDOWN_BEFORE=$(lockdown_value)"
assert_lockdown
echo "DEV_TUN_TARGET=$(dx readlink /dev/tun 2>/dev/null | trim)"
echo "RP_FILTER_ETH0=$(dx cat /proc/sys/net/ipv4/conf/eth0/rp_filter 2>/dev/null | trim)"

if vpn_active; then
  echo "VPN_ALREADY_ACTIVE=true"
  echo "START_METHOD=none-needed"
else
  echo "VPN_ALREADY_ACTIVE=false"

  # A: ask the app's own VpnService to start, the same intent the app uses.
  out=$(dx am start-foreground-service -a "$SERVICE_ACTION" -n "$SERVICE" 2>&1 | first_line)
  echo "STEP_A_START_FOREGROUND_SERVICE=${out}"
  if wait_for_vpn; then
    echo "START_METHOD=start-foreground-service"
  else
    # B: legacy service start for the same component.
    out=$(dx am startservice -a "$SERVICE_ACTION" -n "$SERVICE" 2>&1 | first_line)
    echo "STEP_B_STARTSERVICE=${out}"
    if wait_for_vpn; then
      echo "START_METHOD=startservice"
    else
      # C: cold restart the app, then press the profile's Start control.
      dx am force-stop "$PACKAGE" >/dev/null 2>&1
      sleep 2
      out=$(dx am start -n "$ACTIVITY" 2>&1 | first_line)
      echo "STEP_C_ACTIVITY_START=${out}"
      sleep 5
      out=$(dx input tap 360 882 2>&1 | first_line)
      echo "STEP_C_INPUT_TAP=${out:-ok}"
      if wait_for_vpn; then
        echo "START_METHOD=activity-plus-tap"
      else
        out=$(dx am start-foreground-service -a "$SERVICE_ACTION" -n "$SERVICE" 2>&1 | first_line)
        echo "STEP_D_START_FOREGROUND_SERVICE=${out}"
        if wait_for_vpn; then
          echo "START_METHOD=activity-then-service"
        else
          assert_lockdown
          echo "VPN_TRANSPORT=down"
          echo "FAILED=vpn_did_not_establish"
          exit 1
        fi
      fi
    fi
  fi
fi

# ---------------------------------------------------------------- verification

echo "VPN_TRANSPORT=active"
echo "SUPER_PROXY_RUNNING=$(dx pidof "$PACKAGE" >/dev/null 2>&1 && echo true || echo false)"
assert_lockdown
lockdown_after=$(lockdown_value)
echo "LOCKDOWN_AFTER=$lockdown_after"
if [ "$lockdown_after" != 1 ]; then
  echo "FAILED=lockdown_not_enabled"
  exit 1
fi

observed_ip=$(dxs "$PROBE_CMD" 2>/dev/null | tr -d '\r' | tail -n 1 | tr -d '[:space:]')
echo "ANDROID_EXIT_IP=${observed_ip:-none}"
if [ "$observed_ip" = "$EXPECTED_EXIT_IP" ]; then
  echo "ANDROID_EXIT_MATCHES_ASSIGNED_PROXY=true"
else
  echo "ANDROID_EXIT_MATCHES_ASSIGNED_PROXY=false"
  echo "FAILED=android_egress_mismatch"
  exit 1
fi

echo "VPN_START_RESULT=ok"
