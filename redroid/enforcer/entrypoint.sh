#!/bin/bash
# Supervise policy, DNS relay and proxy together. Host guard remains authoritative
# even while Android rebuilds its own firewall. No child failure is ignored.
set -euo pipefail
: "${PROXY_IP:?PROXY_IP required}"
: "${PROXY_PORT:?PROXY_PORT required}"
export PROXY_TYPE=${PROXY_TYPE:-socks5}
export PROXY_USER=${PROXY_USER:-} PROXY_PASS=${PROXY_PASS:-}
export LOCAL_PORT=${LOCAL_PORT:-12345} DNS_PORT=${DNS_PORT:-5353}
export DNS_UPSTREAM=${DNS_UPSTREAM:-1.1.1.1}
export EGRESS_UID=${EGRESS_UID:-7777} EGRESS_TABLE=${EGRESS_TABLE:-555}
children=()
cleanup() {
  trap - EXIT TERM INT
  for pid in "${children[@]}"; do kill "$pid" 2>/dev/null || :; done
  wait 2>/dev/null || :
}
trap cleanup EXIT
trap 'exit 1' TERM INT
# Android can need time to publish its first route. Every unsuccessful attempt
# remains no-go; the independent host guard permits only the proxy endpoint.
initialized=0
for _ in $(seq 1 60); do
  if python3 /usr/local/bin/policy.py apply; then initialized=1; break; fi
  sleep 2
 done
[[ "$initialized" == 1 ]] || exit 1
FORWARD=$(python3 - "$PROXY_TYPE" "$PROXY_USER" "$PROXY_PASS" "$PROXY_IP" "$PROXY_PORT" <<'PYQ'
import sys, urllib.parse
scheme, user, password, host, port = sys.argv[1:6]
auth = ""
if user:
    auth = urllib.parse.quote(user, safe="")
    if password:
        auth += ":" + urllib.parse.quote(password, safe="")
    auth += "@"
print(f"{scheme}://{auth}{host}:{port}")
PYQ
)

python3 /usr/local/bin/dns-relay.py "$DNS_PORT" "$DNS_UPSTREAM" &
children+=("$!")
setpriv --reuid="$EGRESS_UID" --regid="$EGRESS_UID" --clear-groups \
  gost -L "red://127.0.0.1:$LOCAL_PORT" -F "$FORWARD" &
children+=("$!")
echo ENFORCER_RULES_APPLIED
# Android netd rewrites (framework restarts) transiently flush the chains and
# the default route; a single failed repair in that window must not kill the
# enforcer. The host guard remains authoritative (default deny) while in-phone
# policy is drifted, so bounded retries are fail-closed. Persistent breakage
# still exits and stays exited.
repair_failures=0
while sleep 2; do
  for pid in "${children[@]}"; do kill -0 "$pid" || exit 1; done
  # Rebuild COMPLETE chains if drifted, then verify. Never hide repair failure.
  if ! python3 /usr/local/bin/policy.py check >/dev/null; then
    if python3 /usr/local/bin/policy.py apply >/dev/null; then
      repair_failures=0
    else
      repair_failures=$((repair_failures + 1))
      echo "ENFORCER_POLICY_RETRY=$repair_failures" >&2
      if [[ "$repair_failures" -ge 150 ]]; then exit 1; fi
    fi
  else
    repair_failures=0
  fi
done
