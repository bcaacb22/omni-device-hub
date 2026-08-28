#!/usr/bin/env bash
set -euo pipefail

serial=${DUO_ADB_SERIAL:?Set DUO_ADB_SERIAL.}
phone=${DUO_PHONE_NAME:?Set DUO_PHONE_NAME.}
root=${DUO_APK_ROOT:-/srv/redroid/apks/duoplus-source}
packages=(com.zhiliaoapp.musically com.instagram.android)

adb -s "$serial" get-state | grep -qx device

for package in "${packages[@]}"; do
  version_name=$(adb -s "$serial" shell dumpsys package "$package" \
    | sed -n 's/^[[:space:]]*versionName=//p' | head -1 | tr -d '\r')
  version_code=$(adb -s "$serial" shell dumpsys package "$package" \
    | sed -n 's/^[[:space:]]*versionCode=\([0-9]*\).*/\1/p' | head -1 | tr -d '\r')
  [[ -n "$version_code" ]]

  dest="$root/$package/$version_code"
  sudo install -d -m 0700 -o "$(id -u)" -g "$(id -g)" "$dest"
  mapfile -t paths < <(adb -s "$serial" shell pm path "$package" | tr -d '\r' | sed -n 's/^package://p')
  [[ "${#paths[@]}" -gt 0 ]]

  for path in "${paths[@]}"; do
    adb -s "$serial" pull "$path" "$dest/$(basename "$path")" >/dev/null
  done

  {
    echo "package=$package"
    echo "versionName=$version_name"
    echo "versionCode=$version_code"
    echo "sourcePhone=$phone"
    echo "capturedAt=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf 'sourcePath=%s\n' "${paths[@]}"
  } > "$dest/provenance.txt"
  (cd "$dest" && sha256sum -- *.apk > SHA256SUMS && sha256sum -c SHA256SUMS >/dev/null)
  chmod 0600 "$dest"/*.apk "$dest/provenance.txt" "$dest/SHA256SUMS"

  echo "PACKAGE=$package"
  echo "VERSION_CODE=$version_code"
  echo "APK_COUNT=${#paths[@]}"
  echo "ARCHIVE_DIR=$dest"
  echo "APK_CHECKSUMS=ok"
done

echo 'DUOPLUS_APK_ARCHIVE=ok'
