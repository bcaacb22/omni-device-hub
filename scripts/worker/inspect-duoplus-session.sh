#!/usr/bin/env bash
set -euo pipefail

serial=${1:?serial required}
package=${2:?package required}
label=${3:?label required}
out=/tmp/omni-duo-inspect
mkdir -p "$out"

activity=$(adb -s "$serial" shell cmd package resolve-activity --brief "$package" | tr -d '\r' | tail -1)
echo "PACKAGE=$package"
echo "ACTIVITY=$activity"
adb -s "$serial" shell am force-stop "$package" >/dev/null 2>&1 || true
adb -s "$serial" shell am start -W -n "$activity" >/dev/null
sleep 8
adb -s "$serial" exec-out screencap -p > "$out/$label.png"
echo "SCREENSHOT=$out/$label.png"

