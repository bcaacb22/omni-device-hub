#!/usr/bin/env bash
set -euo pipefail

serial=${OMNI_ADB_SERIAL:-127.0.0.1:5561}
container=${OMNI_CONTAINER:-omni-device-15-canary}
package=com.zhiliaoapp.musically
component=$package/com.ss.android.ugc.aweme.splash.SplashActivity
result=${OMNI_RESULT_PATH:-/var/tmp/omni-a9-runtime-stability.log}
screenshot=/var/tmp/omni-a9-runtime-stability.png

exec > "$result" 2>&1
echo "STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
adb connect "$serial" >/dev/null 2>&1 || true
adb -s "$serial" get-state | grep -qx device
before=$(adb -s "$serial" shell pidof system_server | tr -d '\r')
echo "SYSTEM_SERVER_BEFORE=$before"
adb -s "$serial" shell am force-stop "$package" >/dev/null 2>&1 || true
adb -s "$serial" shell am start -n "$component" >/dev/null
sleep 45
after=$(adb -s "$serial" shell pidof system_server | tr -d '\r')
app=$(adb -s "$serial" shell pidof "$package" 2>/dev/null | tr -d '\r' || true)
echo "SYSTEM_SERVER_AFTER=$after"
echo "APP_PID_AFTER_45S=${app:-none}"
if ! timeout 10s adb -s "$serial" exec-out screencap -p > "$screenshot"; then
  : > "$screenshot"
fi
png=$(od -An -tx1 -N8 "$screenshot" | tr -d ' \n')
echo "SCREENSHOT_PNG=$([[ "$png" == 89504e470d0a1a0a ]] && echo true || echo false)"
echo "LOCKDOWN=$(docker exec "$container" settings get secure always_on_vpn_lockdown | tr -d '\r')"
adb -s "$serial" shell am force-stop "$package" >/dev/null 2>&1 || true
if [[ "$before" == "$after" && -n "$app" && "$png" == 89504e470d0a1a0a && \
      "$(docker exec "$container" settings get secure always_on_vpn_lockdown | tr -d '\r')" == 1 ]]; then
  echo RUNTIME_STABILITY=ok
else
  echo RUNTIME_STABILITY=failed
  exit 1
fi
