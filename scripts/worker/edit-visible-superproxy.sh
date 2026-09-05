#!/usr/bin/env bash
set -euo pipefail
serial=${OMNI_ADB_SERIAL:-127.0.0.1:5561}
profile=${OMNI_PROFILE_NAME:?Set OMNI_PROFILE_NAME.}
host=${OMNI_PROXY_HOST:?Set OMNI_PROXY_HOST.}
port=${OMNI_PROXY_PORT:?Set OMNI_PROXY_PORT.}
protocol=${OMNI_PROXY_PROTOCOL:-retain}
adb=(adb -s "$serial")

[[ "$profile" =~ ^A[0-9]+$ ]]
[[ "$host" =~ ^[A-Za-z0-9.-]+$ ]]
[[ "$port" =~ ^[0-9]+$ ]]
[[ "$protocol" =~ ^(retain|http|socks5)$ ]]
focus=$("${adb[@]}" shell dumpsys window | sed -n '/mCurrentFocus/{p;q;}')
[[ "$focus" == *com.scheler.superproxy* ]] || { echo FAILED=superproxy_not_foreground; exit 1; }

clear_and_type() {
  local x=$1 y=$2 value=$3
  "${adb[@]}" shell input tap "$x" "$y"
  # select-all via keycombination only exists on Android 13+; older builds silently append.
  "${adb[@]}" shell input keyevent 123
  local i
  for i in $(seq 1 64); do "${adb[@]}" shell input keyevent 67; done
  "${adb[@]}" shell input text "$value"
}

# Super Proxy may resume on its proxy list or on profile detail. The row body
# runs a browser test; the chevron opens detail and is inert on detail fields.
"${adb[@]}" shell input tap 672 250
sleep 3
if "${adb[@]}" shell dumpsys connectivity | grep -q 'VPN CONNECTED'; then
  "${adb[@]}" shell input tap 360 882
  sleep 3
fi
"${adb[@]}" shell input tap 672 104
sleep 3
case "$protocol" in
  http)
    "${adb[@]}" shell input tap 360 395
    sleep 1
    "${adb[@]}" shell input tap 120 512
    sleep 1
    ;;
  socks5)
    "${adb[@]}" shell input tap 360 395
    sleep 1
    "${adb[@]}" shell input tap 120 704
    sleep 1
    ;;
esac
clear_and_type 220 259 "Proxy%s${profile#A}"
clear_and_type 220 531 "$host"
clear_and_type 220 668 "$port"
"${adb[@]}" shell input keyevent 4
"${adb[@]}" shell input tap 672 104
sleep 5
# Fail closed: the saved detail must show the requested endpoint.
"${adb[@]}" shell uiautomator dump /sdcard/omni-sp-verify.xml >/dev/null 2>&1 || true
saved=$("${adb[@]}" shell cat /sdcard/omni-sp-verify.xml 2>/dev/null || true)
"${adb[@]}" shell rm -f /sdcard/omni-sp-verify.xml >/dev/null 2>&1 || true
if [[ "$saved" != *"text=\"${host}\""* ]] || [[ "$saved" != *"text=\"${port}\""* ]]; then
  echo "FAILED=visible_proxy_edit_not_saved"
  exit 1
fi
echo "PROFILE=$profile"
echo "PROXY_ENDPOINT=$host:$port"
echo "PROTOCOL_MODE=$protocol"
echo AUTH_MODE=retained
echo VISIBLE_PROXY_EDIT=ok
