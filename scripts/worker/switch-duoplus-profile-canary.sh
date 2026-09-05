#!/usr/bin/env bash
set -euo pipefail

profile=${1:-${OMNI_PROFILE_NAME:?Set OMNI_PROFILE_NAME.}}
extract_dir=${2:-${DUO_EXTRACT_DIR:?Set DUO_EXTRACT_DIR.}}
proxy_id=${3:-${OMNI_PROXY_ID:?Set OMNI_PROXY_ID.}}
proxy_host=${4:-${OMNI_PROXY_HOST:?Set OMNI_PROXY_HOST.}}
proxy_port=${5:-${OMNI_PROXY_PORT:?Set OMNI_PROXY_PORT.}}
proxy_protocol=${6:-${OMNI_PROXY_PROTOCOL:-retain}}
expected_ip=${7:-${OMNI_EXPECTED_EXIT_IP:?Set OMNI_EXPECTED_EXIT_IP.}}
tiktok_version=${8:-${OMNI_TIKTOK_VERSION:?Set OMNI_TIKTOK_VERSION.}}
device_id=${9:-${OMNI_DEVICE_ID:-27}}

case "$device_id" in
  25)
    serial=127.0.0.1:5558
    container=omni-device-2
    unit=omni-device-2-vpn-guard.service
    env_file=/etc/realomni/omni-device-2.env
    ;;
  27)
    serial=127.0.0.1:5561
    container=omni-device-15-canary
    unit=omni-device-15-canary-vpn-guard.service
    env_file=/etc/realomni/omni-device-15-canary.env
    ;;
  *) echo "FAILED=device_not_allowlisted"; exit 2 ;;
esac
env_dir=/etc/realomni

[[ "$profile" =~ ^A[0-9]+$ ]]
[[ "$extract_dir" == /srv/redroid/duoplus-extracts/* ]]
[[ "$proxy_id" =~ ^[0-9]+$ ]]
[[ "$proxy_host" =~ ^[A-Za-z0-9.-]+$ ]]
[[ "$proxy_port" =~ ^[0-9]+$ ]]
[[ "$proxy_protocol" =~ ^(retain|http|socks5)$ ]]
[[ "$expected_ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ "$tiktok_version" =~ ^[0-9]+$ ]]
[[ "$device_id" =~ ^(25|27)$ ]]
[[ "$(docker inspect -f '{{.State.Status}}' "$container")" == running ]]
[[ "$(docker exec "$container" settings get secure always_on_vpn_lockdown | tr -d '\r')" == 1 ]]

sudo systemctl stop "$unit"
ensure_app() {
  local package=$1 version=$2 current
  current=$(adb -s "$serial" shell dumpsys package "$package" \
    | sed -n 's/.*versionCode=\([0-9]*\).*/\1/p' | head -1 | tr -d '\r')
  if [[ "$current" == "$version" ]]; then
    echo "PACKAGE_VERSION_ALREADY_MATCHED=$package:$version"
  else
    OMNI_ARCHIVE_ROOT=/srv/redroid/apks/duoplus-source \
      /usr/local/bin/install-verified-social-app.sh "$package" "$version" "$serial"
  fi
}
ensure_app com.zhiliaoapp.musically "$tiktok_version"
ensure_app com.instagram.android 383611231

OMNI_CONTAINER="$container" OMNI_ADB_SERIAL="$serial" OMNI_PROFILE_NAME="$profile" \
  DUO_EXTRACT_DIR="$extract_dir" /usr/local/bin/load-duoplus-profile-canary.sh

adb -s "$serial" shell am force-stop com.scheler.superproxy
adb -s "$serial" shell am start -n com.scheler.superproxy/.activity.MainActivity >/dev/null
sleep 45
focus=$(adb -s "$serial" shell dumpsys window | sed -n '/mCurrentFocus/{p;q;}')
[[ "$focus" == *com.scheler.superproxy* ]] || { echo "FAILED=superproxy_not_foreground"; exit 1; }
# Skip the UI edit when the visible profile already carries this endpoint; the
# edit path taps fixed coordinates and must not run against an already-correct profile.
adb -s "$serial" shell uiautomator dump /sdcard/omni-sp-check.xml >/dev/null 2>&1 || true
visible=$(adb -s "$serial" shell cat /sdcard/omni-sp-check.xml 2>/dev/null || true)
adb -s "$serial" shell rm -f /sdcard/omni-sp-check.xml >/dev/null 2>&1 || true
if [[ "$visible" == *"${proxy_host}:${proxy_port}"* ]] || { [[ "$visible" == *"text=\"${proxy_host}\""* ]] && [[ "$visible" == *"text=\"${proxy_port}\""* ]]; }; then
  echo "VISIBLE_PROXY_ALREADY_MATCHED=${proxy_host}:${proxy_port}"
else
  OMNI_ADB_SERIAL="$serial" OMNI_PROFILE_NAME="$profile" OMNI_PROXY_HOST="$proxy_host" OMNI_PROXY_PORT="$proxy_port" \
    OMNI_PROXY_PROTOCOL="$proxy_protocol" \
    /usr/local/bin/edit-visible-superproxy.sh
fi
adb -s "$serial" shell am force-stop com.scheler.superproxy

sudo install -d -o root -g root -m 0750 "$env_dir"
tmp=$(mktemp)
printf 'OMNI_CONTAINER=%s\nOMNI_EXPECTED_EXIT_IP=%s\n' "$container" "$expected_ip" > "$tmp"
sudo install -o root -g root -m 0640 "$tmp" "$env_file"
rm -f "$tmp"

sudo systemctl daemon-reload
sudo systemctl restart "$unit"
OMNI_CONTAINER="$container" OMNI_EXPECTED_EXIT_IP="$expected_ip" /usr/local/bin/omni-pilot-vpn-start.sh
docker exec "$container" am force-stop com.zhiliaoapp.musically >/dev/null 2>&1 || true
docker exec "$container" am force-stop com.instagram.android >/dev/null 2>&1 || true

echo "PROFILE=$profile"
echo "PROXY_ID=$proxy_id"
echo "EXPECTED_EXIT_IP=$expected_ip"
echo "LOCKDOWN=$(docker exec "$container" settings get secure always_on_vpn_lockdown | tr -d '\r')"
echo SWITCH_RESULT=ok
