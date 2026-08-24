#!/usr/bin/env bash
# RealOmni pilot: keep Super Proxy's saved profile up inside omni-device-1.
#
# Runs as a worker-side service because Android always-on VPN lockdown makes TCP
# ADB unusable until the VPN is already established. Control path is docker exec.
#
# Invariants: lockdown is only ever re-asserted to 1, never lowered. No secrets.

set -u

CONTAINER=${OMNI_CONTAINER:-omni-device-1}
STARTER=${OMNI_STARTER:-/usr/local/bin/omni-pilot-vpn-start.sh}
INTERVAL=${OMNI_GUARD_INTERVAL:-30}

dx() { docker exec "$CONTAINER" "$@"; }
trim() { tr -d '\r\n'; }
stamp() { date -u +%Y-%m-%dT%H:%M:%SZ; }
log() { echo "$(stamp) $*"; }

container_running() {
  [ "$(docker inspect -f '{{.State.Status}}' "$CONTAINER" 2>/dev/null)" = running ]
}
boot_completed() { [ "$(dx getprop sys.boot_completed 2>/dev/null | trim)" = 1 ]; }
vpn_active() { dx dumpsys connectivity 2>/dev/null | grep -q 'VPN CONNECTED'; }
lockdown_value() { dx settings get secure always_on_vpn_lockdown 2>/dev/null | trim; }

log "guard=starting container=$CONTAINER interval=${INTERVAL}s"
last_state=unknown

while true; do
  if ! container_running; then
    if [ "$last_state" != container-down ]; then
      log "container=not-running action=waiting"
      last_state=container-down
    fi
    sleep "$INTERVAL"
    continue
  fi

  if ! boot_completed; then
    if [ "$last_state" != booting ]; then
      log "android=booting action=waiting"
      last_state=booting
    fi
    sleep "$INTERVAL"
    continue
  fi

  if [ "$(lockdown_value)" != 1 ]; then
    dx settings put secure always_on_vpn_lockdown 1 >/dev/null 2>&1
    log "lockdown=reasserted"
  fi

  if vpn_active; then
    if [ "$last_state" != up ]; then
      log "vpn=active lockdown=$(lockdown_value)"
      last_state=up
    fi
  else
    log "vpn=down action=restoring-saved-profile"
    if output=$("$STARTER" 2>&1); then
      printf '%s\n' "$output" | while IFS= read -r line; do log "  starter $line"; done
      log "vpn=restored"
      last_state=up
    else
      printf '%s\n' "$output" | while IFS= read -r line; do log "  starter $line"; done
      log "vpn=restore-failed action=retry-next-cycle"
      last_state=down
    fi
  fi

  sleep "$INTERVAL"
done
