#!/usr/bin/env bash
set -euo pipefail
assignment=${OMNI_ASSIGNMENT_ID:?Set OMNI_ASSIGNMENT_ID.}
output=${OMNI_SCREENSHOT_PATH:-/tmp/tiktok-profile-proof.png}
hub=${OMNI_HUB_URL:-http://127.0.0.1:3036}
serial=${OMNI_ADB_SERIAL:-127.0.0.1:5561}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

curl -fsS -X POST -H 'content-type: application/json' -d '{}' \
  "$hub/api/inventory/devices/27/apps/com.zhiliaoapp.musically/launch" -o "$work/launch.json"
OMNI_ASSIGNMENT_ID="$assignment" python3 - "$work/launch.json" <<'PY'
import json,os,sys
x=json.load(open(sys.argv[1])); expected=int(os.environ['OMNI_ASSIGNMENT_ID'])
print('LAUNCH_STATE='+str(x.get('launchState')))
print('ASSIGNMENT='+str(x.get('assignmentId')))
if x.get('launchState')!='READY' or x.get('assignmentId')!=expected: raise SystemExit('FAILED=launch_gate')
PY
sleep 18
adb -s "$serial" shell input tap 650 1135
sleep 8
adb -s "$serial" exec-out screencap -p > "$output"
echo "SCREENSHOT=$output"
