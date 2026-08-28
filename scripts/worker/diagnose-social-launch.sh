#!/usr/bin/env bash
set -euo pipefail

serial=${OMNI_ADB_SERIAL:-127.0.0.1:5561}
package=${1:?package required}
activity=$(adb -s "$serial" shell cmd package resolve-activity --brief \
  -a android.intent.action.MAIN -c android.intent.category.LAUNCHER "$package" \
  | tr -d '\r' | tail -1)

echo "PACKAGE=$package"
echo "ACTIVITY=$activity"
adb -s "$serial" logcat -c
adb -s "$serial" shell am force-stop "$package" >/dev/null 2>&1 || true
adb -s "$serial" shell am start -W -n "$activity" || true
sleep 6
echo "FOCUS=$(adb -s "$serial" shell dumpsys window | sed -n '/mCurrentFocus/{p;q;}')"
pid=$(adb -s "$serial" shell pidof "$package" 2>/dev/null | tr -d '\r' || true)
echo "PID=${pid:-none}"
adb -s "$serial" logcat -d -v threadtime > /tmp/omni-social-launch.log
echo '---- crash evidence ----'
grep -n -A60 -B15 -E "FATAL EXCEPTION|Process: $package|Force finishing activity" \
  /tmp/omni-social-launch.log | head -220 || true
echo DIAGNOSE_LAUNCH_RESULT=done
