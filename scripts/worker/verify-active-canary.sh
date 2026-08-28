#!/usr/bin/env bash
set -euo pipefail
assignment_id=${OMNI_ASSIGNMENT_ID:?Set OMNI_ASSIGNMENT_ID.}
proxy_id=${OMNI_PROXY_ID:?Set OMNI_PROXY_ID.}
expected_ip=${OMNI_EXPECTED_EXIT_IP:?Set OMNI_EXPECTED_EXIT_IP.}
hub=${OMNI_HUB_URL:-http://127.0.0.1:3036}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

docker exec omni-device-15-canary am force-stop com.zhiliaoapp.musically >/dev/null 2>&1 || true
docker exec omni-device-15-canary am force-stop com.instagram.android >/dev/null 2>&1 || true
curl -fsS --max-time 120 -X POST -H 'content-type: application/json' -d '{}' \
  "$hub/api/inventory/devices/27/safety/inspect" -o "$work/safety.json"
curl -fsS "$hub/api/inventory" -o "$work/inventory.json"

OMNI_ASSIGNMENT_ID="$assignment_id" OMNI_PROXY_ID="$proxy_id" OMNI_EXPECTED_EXIT_IP="$expected_ip" \
python3 - "$work/safety.json" "$work/inventory.json" <<'PY'
import json, os, sys
s=json.load(open(sys.argv[1]))['safety']
x=json.load(open(sys.argv[2]))
assignment=int(os.environ['OMNI_ASSIGNMENT_ID']); proxy=int(os.environ['OMNI_PROXY_ID']); expected=os.environ['OMNI_EXPECTED_EXIT_IP']
a=next(v for v in x['assignments'] if v['id']==assignment)
checks={
 'assignment': s.get('assignmentId')==assignment,
 'proxy': s.get('proxyId')==proxy,
 'exit': s.get('observedExitIp')==expected and s.get('assignedProxyExitIp')==expected,
 'lockdown': s.get('lockdownEnabled') is True,
 'launch': s.get('launchVerified') is True,
 'ready': a.get('launchState')=='READY' and not (a.get('blockers') or []),
}
for key,value in checks.items(): print(f'{key.upper()}={value}')
if not all(checks.values()): raise SystemExit('FAILED=canary_verification')
print('CANARY_VERIFY=ok')
PY
echo "TIKTOK_RUNNING=$(docker exec omni-device-15-canary pidof com.zhiliaoapp.musically >/dev/null 2>&1 && echo true || echo false)"
echo "INSTAGRAM_RUNNING=$(docker exec omni-device-15-canary pidof com.instagram.android >/dev/null 2>&1 && echo true || echo false)"
