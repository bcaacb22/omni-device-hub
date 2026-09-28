#!/usr/bin/env bash
# Root-owned configurations are the source of truth. Any failure stops the fleet
# managed by this service; host default deny is retained during and after cleanup.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
phones=()
cleanup() {
  trap - EXIT TERM INT
  for name in "${phones[@]}"; do
    docker stop -t 2 "$name" >/dev/null 2>&1 || :
    docker stop -t 2 "omni-enf-${name#omni-phone-}" >/dev/null 2>&1 || :
  done
  echo OMNI_READY=0
}
trap cleanup EXIT
trap 'exit 1' TERM INT
shopt -s nullglob
configs=(/etc/realomni/phones.d/*.env)
[[ ${#configs[@]} -gt 0 ]] || exit 1
for config in "${configs[@]}"; do
  name=$(basename "$config" .env)
  [[ "$name" =~ ^omni-phone-[a-z0-9_-]{1,48}$ ]] || exit 1
  phones+=("$name")
  (
    set -a; . "$config"; set +a
    [[ "$NAME" == "$name" ]] || exit 1
    bash "$HERE/omni-phone-up.sh" "$NAME" "$SERIAL" "$PROXY_IP" "$PROXY_PORT" \
      "${PROXY_USER:-}" "${PROXY_PASS:-}" "${PROXY_TYPE:-socks5}"
  )
done
# Readiness polling with re-apply-and-reverify, then one full re-up.
#
# An Android framework restart (netd rewrite) transiently flushes the in-phone
# policy chains and the default route; the enforcer container re-applies within
# seconds (entrypoint.sh repair loop). A restarted/stopped vessel leaves the
# enforcer attached to a dead namespace; only a re-up (phone + enforcer)
# reattaches it. Tearing the fleet down on the first failed poll turns
# recoverable drift into an outage — that is exactly how omni-phones.service
# died on 2026-09-24. Escalation:
#   1. failed poll -> actively re-apply enforcer policy, reverify immediately
#   2. sustained failure (MAX_FAILS polls, ~5 min) -> one full omni-phone-up
#      re-up for that phone, counter reset
#   3. second sustained failure -> stop the workload; service exits and stays
#      stopped (Restart=no). Fail-closed throughout: the host guard (nft
#      default deny) is authoritative, and the Hub's enforced readiness gate
#      refuses launches whenever this switch reports 0.
MAX_FAILS=${OMNI_READY_MAX_FAILS:-30}
declare -A fails=() reupped=()
for name in "${phones[@]}"; do fails["$name"]=0; reupped["$name"]=0; done

re_up() { # re_up <name> — rebuild phone + enforcer from its root-owned config
  local name=$1
  (
    set -a; . "/etc/realomni/phones.d/$name.env"; set +a
    [[ "$NAME" == "$name" ]] || exit 1
    bash "$HERE/omni-phone-up.sh" "$NAME" "$SERIAL" "$PROXY_IP" "$PROXY_PORT" \
      "${PROXY_USER:-}" "${PROXY_PASS:-}" "${PROXY_TYPE:-socks5}"
  )
}

while sleep 10; do
  for name in "${phones[@]}"; do
    if verdict=$(bash "$HERE/omni-ready.sh" "$name"); then
      echo "$verdict"
      fails["$name"]=0
      continue
    fi
    # Policy absent/flushed is a re-apply-and-reverify condition, not a hard
    # error. Trigger the enforcer's own apply, then re-verify immediately.
    docker exec "omni-enf-${name#omni-phone-}" \
      python3 /usr/local/bin/policy.py apply >/dev/null 2>&1 || true
    if verdict=$(bash "$HERE/omni-ready.sh" "$name"); then
      echo "$verdict"
      fails["$name"]=0
      continue
    fi
    fails["$name"]=$(( ${fails["$name"]} + 1 ))
    echo "OMNI_READY_RETRY=${name} count=${fails[$name]} max=$MAX_FAILS reupped=${reupped[$name]}" >&2
    if (( ${fails["$name"]} >= MAX_FAILS )); then
      if (( ${reupped["$name"]} == 0 )); then
        reupped["$name"]=1
        fails["$name"]=0
        echo "OMNI_READY_REUP=${name}" >&2
        if re_up "$name"; then
          echo "OMNI_READY_REUP=ok:$name" >&2
        else
          echo "OMNI_READY_REUP=failed:$name" >&2
        fi
      else
        echo "OMNI_READY=0 reason=sustained_failure:$name" >&2
        exit 1
      fi
    fi
  done
done
