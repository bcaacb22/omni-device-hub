#!/usr/bin/env bash
set -euo pipefail

SERIAL=${DUO_ADB_SERIAL:?Set DUO_ADB_SERIAL to the enabled DuoPlus ADB endpoint.}
PHONE_NAME=${DUO_PHONE_NAME:-A1}
PHONE_ID=${DUO_PHONE_ID:-Qg56Y}
ROOT=${DUO_EXTRACT_ROOT:-/srv/redroid/duoplus-extracts}
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
DEST="$ROOT/${PHONE_NAME}-${PHONE_ID}/$STAMP"

PACKAGES=(com.zhiliaoapp.musically com.instagram.android)

command -v adb >/dev/null
command -v zstd >/dev/null
adb -s "$SERIAL" get-state | grep -qx device
[[ "$(adb -s "$SERIAL" shell id | tr -d '\r')" == uid=0\(root\)* ]]

sudo mkdir -p "$DEST"
sudo chown "$(id -u):$(id -g)" "$DEST"
chmod 0700 "$DEST"

for package in "${PACKAGES[@]}"; do
  adb -s "$SERIAL" shell am force-stop "$package" </dev/null >/dev/null 2>&1 || true
done
adb -s "$SERIAL" shell sync </dev/null

{
  echo "PHONE_NAME=$PHONE_NAME"
  echo "PHONE_ID=$PHONE_ID"
  echo "SOURCE_ADB_SERIAL=$SERIAL"
  echo "CAPTURED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "ANDROID_RELEASE=$(adb -s "$SERIAL" shell getprop ro.build.version.release </dev/null | tr -d '\r')"
  echo "BUILD_FINGERPRINT=$(adb -s "$SERIAL" shell getprop ro.build.fingerprint </dev/null | tr -d '\r')"
  echo "MODEL=$(adb -s "$SERIAL" shell getprop ro.product.model </dev/null | tr -d '\r')"
  echo "BRAND=$(adb -s "$SERIAL" shell getprop ro.product.brand </dev/null | tr -d '\r')"
  echo "ANDROID_ID=$(adb -s "$SERIAL" shell settings get secure android_id </dev/null | tr -d '\r')"
} > "$DEST/manifest.txt"

adb -s "$SERIAL" shell pm list packages -U </dev/null > "$DEST/packages-with-uids.txt"
adb -s "$SERIAL" shell getprop </dev/null > "$DEST/getprop.txt"
adb -s "$SERIAL" shell settings list secure </dev/null > "$DEST/settings-secure.txt"
adb -s "$SERIAL" shell settings list system </dev/null > "$DEST/settings-system.txt"
adb -s "$SERIAL" shell settings list global </dev/null > "$DEST/settings-global.txt"

app_paths=()
for package in "${PACKAGES[@]}"; do
  adb -s "$SERIAL" shell dumpsys package "$package" </dev/null > "$DEST/package-${package}.txt"
  for path in \
    "user/0/$package" \
    "user_de/0/$package" \
    "media/0/Android/data/$package" \
    "misc/profiles/cur/0/$package"; do
    if adb -s "$SERIAL" shell test -e "/data/$path" </dev/null; then
      app_paths+=("$path")
    fi
  done
done

[[ ${#app_paths[@]} -gt 0 ]]
tar_excludes=(
  --exclude=user/0/com.zhiliaoapp.musically/cache
  --exclude=user/0/com.zhiliaoapp.musically/code_cache
  --exclude=user/0/com.zhiliaoapp.musically/oat
  --exclude=user/0/com.zhiliaoapp.musically/app_assets
  --exclude=user/0/com.zhiliaoapp.musically/app_live_res
  --exclude=user/0/com.zhiliaoapp.musically/app_librarian
  --exclude=user/0/com.zhiliaoapp.musically/app_textures
  --exclude=user/0/com.zhiliaoapp.musically/app_live_capture_video
  --exclude=user/0/com.zhiliaoapp.musically/files/CreativeTool
  --exclude=user/0/com.zhiliaoapp.musically/files/offlineX_us_ttp
  --exclude=user/0/com.zhiliaoapp.musically/files/effect
  --exclude=user/0/com.zhiliaoapp.musically/files/effectmodel
  --exclude=user/0/com.zhiliaoapp.musically/files/music
  --exclude=user/0/com.zhiliaoapp.musically/files/font
  --exclude=media/0/Android/data/com.zhiliaoapp.musically/cache
  --exclude=user/0/com.instagram.android/cache
  --exclude=user/0/com.instagram.android/code_cache
  --exclude=user/0/com.instagram.android/lib-compressed
)
printf '%s\n' "${tar_excludes[@]}" > "$DEST/app-profile-excludes.txt"

adb -s "$SERIAL" exec-out tar --selinux --numeric-owner -C /data -cf - "${tar_excludes[@]}" "${app_paths[@]}" \
  | zstd -T0 -8 -q -o "$DEST/app-profiles.tar.zst"

identity_paths=()
for path in property system/users/0 misc/keystore misc_ce/0 misc_de/0; do
  if adb -s "$SERIAL" shell test -e "/data/$path" </dev/null; then
    identity_paths+=("$path")
  fi
done
adb -s "$SERIAL" exec-out tar --selinux --numeric-owner -C /data -cf - "${identity_paths[@]}" \
  | zstd -T0 -8 -q -o "$DEST/device-identity.tar.zst"

(cd "$DEST" && sha256sum ./*.txt ./*.zst > SHA256SUMS)
zstd -tq "$DEST/app-profiles.tar.zst"
zstd -tq "$DEST/device-identity.tar.zst"
(cd "$DEST" && sha256sum -c SHA256SUMS >/dev/null)

echo "EXTRACT_DIR=$DEST"
echo "APP_PROFILE_BYTES=$(stat -c %s "$DEST/app-profiles.tar.zst")"
echo "DEVICE_IDENTITY_BYTES=$(stat -c %s "$DEST/device-identity.tar.zst")"
echo "APP_PATH_COUNT=${#app_paths[@]}"
echo "IDENTITY_PATH_COUNT=${#identity_paths[@]}"
echo "ARCHIVE_TEST=ok"
echo "CHECKSUM_TEST=ok"
echo "DUOPLUS_PROFILE_EXTRACT=ok"
