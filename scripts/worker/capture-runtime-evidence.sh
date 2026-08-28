#!/usr/bin/env bash
set -u

serial=${OMNI_ADB_SERIAL:-127.0.0.1:5561}
package=${OMNI_PACKAGE:-com.zhiliaoapp.musically}
component=${OMNI_COMPONENT:-$package/com.ss.android.ugc.aweme.splash.SplashActivity}
evidence_prefix=${OMNI_EVIDENCE_PREFIX:-omni-a9-failure}
result=/var/tmp/${evidence_prefix}-state.log
log=/var/tmp/${evidence_prefix}-logcat.log

exec > "$result" 2>&1
adb connect "$serial" >/dev/null 2>&1 || true
timeout 10s adb -s "$serial" get-state | grep -qx device || exit 2
timeout 10s adb -s "$serial" shell am force-stop "$package" >/dev/null 2>&1 || true
timeout 10s adb -s "$serial" logcat -c || true
timeout 70s adb -s "$serial" logcat -v threadtime > "$log" 2>&1 &
logger_pid=$!
before=$(timeout 10s adb -s "$serial" shell pidof system_server 2>/dev/null | tr -d '\r')
echo "SYSTEM_SERVER_BEFORE=${before:-none}"
timeout 15s adb -s "$serial" shell am start -n "$component" >/dev/null 2>&1 || true
sleep 55
after=$(timeout 10s adb -s "$serial" shell pidof system_server 2>/dev/null | tr -d '\r')
app=$(timeout 10s adb -s "$serial" shell pidof "$package" 2>/dev/null | tr -d '\r' || true)
echo "SYSTEM_SERVER_AFTER=${after:-none}"
echo "APP_PID_AFTER_55S=${app:-none}"
timeout 10s adb -s "$serial" shell am force-stop "$package" >/dev/null 2>&1 || true
kill "$logger_pid" >/dev/null 2>&1 || true
wait "$logger_pid" >/dev/null 2>&1 || true
echo "CAPTURE_RUNTIME_EVIDENCE=done prefix=$evidence_prefix"
