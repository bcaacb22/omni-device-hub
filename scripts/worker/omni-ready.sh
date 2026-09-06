#!/usr/bin/env bash
# One binary result; a missing configuration or failed tool is always no-go.
set -euo pipefail
PHONE=${1:-}
if [[ ! "$PHONE" =~ ^omni-phone-[a-z0-9_-]{1,48}$ ]]; then
  echo 'OMNI_READY=0 reason=invalid_phone'; exit 1
fi
HERE=$(cd "$(dirname "$0")" && pwd)
# Launch may supply its exact assignment directly; standalone checks load config.
if [[ -z "${SERIAL:-}" || -z "${PROXY_IP:-}" || -z "${PROXY_PORT:-}" ]]; then
  ENV_FILE=${OMNI_PHONE_ENV:-/etc/realomni/phones.d/$PHONE.env}
  if [[ ! -r "$ENV_FILE" ]]; then echo 'OMNI_READY=0 reason=config'; exit 1; fi
  trap 'echo "OMNI_READY=0 reason=config"' EXIT
  . "$ENV_FILE"
  trap - EXIT
fi
export SERIAL PROXY_IP PROXY_PORT
rc=0
result=$(python3 "$HERE/omni-readiness.py" "$PHONE" 2>/dev/null) || rc=$?
if [[ "$rc" == 0 && "$result" == OMNI_READY=1 ]]; then
  echo OMNI_READY=1
  exit 0
fi
if [[ "$result" == OMNI_READY=0* ]]; then echo "$result"
else echo 'OMNI_READY=0 reason=readiness_tool_failed'; fi
exit 1
