#!/usr/bin/env bash
set -euo pipefail
account_id=${OMNI_ACCOUNT_ID:?Set OMNI_ACCOUNT_ID.}
account_username=${OMNI_ACCOUNT_USERNAME:?Set OMNI_ACCOUNT_USERNAME.}
proxy_id=${OMNI_PROXY_ID:?Set OMNI_PROXY_ID.}
proxy_host=${OMNI_PROXY_HOST:?Set OMNI_PROXY_HOST.}
proxy_port=${OMNI_PROXY_PORT:?Set OMNI_PROXY_PORT.}
profile=${OMNI_PROFILE_NAME:?Set OMNI_PROFILE_NAME.}
hub=${OMNI_HUB_URL:-http://127.0.0.1:3036}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

curl -fsS "$hub/api/inventory" -o "$work/i.json"
OMNI_ACCOUNT_ID="$account_id" OMNI_ACCOUNT_USERNAME="$account_username" OMNI_PROXY_ID="$proxy_id" \
OMNI_PROXY_HOST="$proxy_host" OMNI_PROXY_PORT="$proxy_port" python3 - "$work/i.json" <<'PY'
import json, os, sys
x=json.load(open(sys.argv[1]))
aid=int(os.environ['OMNI_ACCOUNT_ID']); pid=int(os.environ['OMNI_PROXY_ID'])
a=next((v for v in x['accounts'] if v['id']==aid),None)
p=next((v for v in x['proxies'] if v['id']==pid),None)
d=next((v for v in x['devices'] if v['id']==27),None)
if not a or a.get('username') != os.environ['OMNI_ACCOUNT_USERNAME']: raise SystemExit('FAILED=account_mismatch')
if not p or (p.get('host'),int(p.get('port') or 0)) != (os.environ['OMNI_PROXY_HOST'],int(os.environ['OMNI_PROXY_PORT'])): raise SystemExit('FAILED=proxy_mismatch')
if not d or d.get('status') != 'online': raise SystemExit('FAILED=device_27_not_online')
print('PRECONDITION=ok')
PY

payload=$(printf '{"accountId":%s,"deviceId":27,"proxyId":%s,"override":true,"notes":"%s DuoPlus authenticated profile; authoritative export mapping."}' "$account_id" "$proxy_id" "$profile")
curl -fsS -X POST -H 'content-type: application/json' -d "$payload" "$hub/api/inventory/assignments" -o "$work/r.json"
python3 - "$work/r.json" <<'PY'
import json,sys
x=json.load(open(sys.argv[1])); a=x['assignment']
print(f"ASSIGNMENT={a['id']} ACCOUNT={a['accountId']} DEVICE={a['deviceId']} PROXY={a['proxyId']}")
print('OVERRODE='+','.join(map(str,x.get('overrode') or [])))
PY
