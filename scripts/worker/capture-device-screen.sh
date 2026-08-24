#!/usr/bin/env bash
# Captures a ReDroid screen through a worker-local lockdown-safe ADB bridge.

set -euo pipefail

serial=${OMNI_ADB_SERIAL:-127.0.0.1:5558}
name=${OMNI_CAPTURE_NAME:-device-2}
output=${OMNI_CAPTURE_PATH:-/tmp/${name}.png}

adb connect "$serial" >/dev/null 2>&1 || true
[ "$(timeout 8 adb -s "$serial" get-state 2>/dev/null | tr -d '\r\n')" = device ] || {
  echo "FAILED=adb_unreachable"
  exit 1
}
adb -s "$serial" exec-out screencap -p > "$output"
[ -s "$output" ] || {
  echo "FAILED=empty_capture"
  exit 1
}
echo "CAPTURE_PATH=$output"
echo "CAPTURE_BYTES=$(stat -c '%s' "$output")"
echo "CAPTURE_RESULT=ok"
