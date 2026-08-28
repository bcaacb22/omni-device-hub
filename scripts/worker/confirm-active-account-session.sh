#!/usr/bin/env bash
set -euo pipefail
account_id=${OMNI_ACCOUNT_ID:?Set OMNI_ACCOUNT_ID.}
hub=${OMNI_HUB_URL:-http://127.0.0.1:3036}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
curl -fsS "$hub/api/inventory/devices/27/screen" -o "$work/screen.json"
curl -fsS -X POST -H 'content-type: application/json' -d '{}' \
  "$hub/api/inventory/accounts/$account_id/session/confirm" -o "$work/confirm.json"
OMNI_ACCOUNT_ID="$account_id" python3 - "$work/confirm.json" <<'PY'
import json,os,sys
x=json.load(open(sys.argv[1])); a=x['account']; expected=int(os.environ['OMNI_ACCOUNT_ID'])
print(f"ACCOUNT_ID={a['id']}")
print(f"USERNAME={a['username']}")
print(f"ANDROID_SESSION_CONFIRMED={a['androidSessionConfirmed']}")
if a['id']!=expected or not a['androidSessionConfirmed']: raise SystemExit('FAILED=session_not_confirmed')
PY
docker exec omni-device-15-canary am force-stop com.zhiliaoapp.musically >/dev/null 2>&1 || true
echo TIKTOK_RUNNING=false
