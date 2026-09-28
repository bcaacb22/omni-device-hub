#!/usr/bin/env bash
set -euo pipefail

ensure_active() {
  local unit=$1
  if ! systemctl is-active --quiet "$unit"; then
    systemctl start "$unit"
    echo "RECOVERED_UNIT=$unit"
  fi
}

ensure_active omni-hub.service
ensure_active omni-hub-gateway.service
ensure_active realomni-cloudflared.service

hub_status=$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:3036/api/ping || true)
[ "$hub_status" = 200 ] || {
  systemctl restart omni-hub.service
  sleep 2
  hub_status=$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:3036/api/ping || true)
}
[ "$hub_status" = 200 ] || { echo "FAILED=hub_http_$hub_status"; exit 1; }

# The gateway serves the static UI shell unauthenticated (Clerk signs in
# in-page) and 401s unauthenticated API calls. Probe the API contract.
gateway_status=$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:3037/api/overview || true)
[ "$gateway_status" = 401 ] || {
  systemctl restart omni-hub-gateway.service
  sleep 2
  gateway_status=$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:3037/api/overview || true)
}
[ "$gateway_status" = 401 ] || { echo "FAILED=gateway_http_$gateway_status"; exit 1; }

systemctl is-active --quiet realomni-cloudflared.service || {
  echo "FAILED=tunnel_inactive"
  exit 1
}

echo "PUBLIC_HEALTH=ok hub=$hub_status gateway=$gateway_status tunnel=active"
