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
while sleep 10; do
  for name in "${phones[@]}"; do
    bash "$HERE/omni-ready.sh" "$name"
  done
done
