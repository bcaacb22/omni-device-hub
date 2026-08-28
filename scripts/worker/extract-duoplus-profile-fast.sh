#!/usr/bin/env bash
set -euo pipefail

SERIAL=${DUO_ADB_SERIAL:?Set DUO_ADB_SERIAL to the enabled DuoPlus ADB endpoint.}
PHONE_NAME=${DUO_PHONE_NAME:-A1}
PHONE_ID=${DUO_PHONE_ID:-Qg56Y}
ROOT=${DUO_EXTRACT_ROOT:-/srv/redroid/duoplus-extracts}
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
DEST="$ROOT/${PHONE_NAME}-${PHONE_ID}/$STAMP"
REMOTE_APP=/data/local/tmp/omni-a1-app-profile.tar.gz
REMOTE_ID=/data/local/tmp/omni-a1-device-identity.tar.gz

command -v adb >/dev/null
adb -s "$SERIAL" get-state | grep -qx device
adb -s "$SERIAL" shell id | tr -d '\r' | grep -q '^uid=0(root)'

sudo mkdir -p "$DEST"
sudo chown "$(id -u):$(id -g)" "$DEST"
chmod 0700 "$DEST"

for package in com.zhiliaoapp.musically com.instagram.android; do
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
for package in com.zhiliaoapp.musically com.instagram.android; do
  adb -s "$SERIAL" shell dumpsys package "$package" </dev/null > "$DEST/package-${package}.txt"
done

adb -s "$SERIAL" shell rm -f "$REMOTE_APP" "$REMOTE_ID" </dev/null

# Compress on A1. This retains session-bearing state and excludes large,
# regenerable creative media, offline resource packs, caches and native libs.
adb -s "$SERIAL" shell tar --selinux --numeric-owner -C /data -czf "$REMOTE_APP" \
  --exclude=user/0/com.zhiliaoapp.musically/cache \
  --exclude=user/0/com.zhiliaoapp.musically/code_cache \
  --exclude=user/0/com.zhiliaoapp.musically/oat \
  --exclude=user/0/com.zhiliaoapp.musically/app_assets \
  --exclude=user/0/com.zhiliaoapp.musically/app_live_res \
  --exclude=user/0/com.zhiliaoapp.musically/app_librarian \
  --exclude=user/0/com.zhiliaoapp.musically/app_textures \
  --exclude=user/0/com.zhiliaoapp.musically/app_live_capture_video \
  --exclude=user/0/com.zhiliaoapp.musically/files/CreativeTool \
  --exclude=user/0/com.zhiliaoapp.musically/files/offlineX_us_ttp \
  --exclude=user/0/com.zhiliaoapp.musically/files/effect \
  --exclude=user/0/com.zhiliaoapp.musically/files/effectmodel \
  --exclude=user/0/com.zhiliaoapp.musically/files/music \
  --exclude=user/0/com.zhiliaoapp.musically/files/font \
  --exclude=user/0/com.instagram.android/cache \
  --exclude=user/0/com.instagram.android/code_cache \
  --exclude=user/0/com.instagram.android/lib-compressed \
  user/0/com.zhiliaoapp.musically \
  user_de/0/com.zhiliaoapp.musically \
  misc/profiles/cur/0/com.zhiliaoapp.musically \
  user/0/com.instagram.android \
  user_de/0/com.instagram.android \
  misc/profiles/cur/0/com.instagram.android </dev/null

identity_paths=(property system/users/0 misc/keystore misc_ce/0 misc_de/0)
adb -s "$SERIAL" shell tar --selinux --numeric-owner -C /data -czf "$REMOTE_ID" "${identity_paths[@]}" </dev/null

remote_app_bytes=$(adb -s "$SERIAL" shell stat -c %s "$REMOTE_APP" </dev/null | tr -d '\r')
remote_id_bytes=$(adb -s "$SERIAL" shell stat -c %s "$REMOTE_ID" </dev/null | tr -d '\r')
echo "REMOTE_APP_PROFILE_BYTES=$remote_app_bytes"
echo "REMOTE_DEVICE_IDENTITY_BYTES=$remote_id_bytes"

adb -s "$SERIAL" pull "$REMOTE_APP" "$DEST/app-profiles.tar.gz" </dev/null >/dev/null
adb -s "$SERIAL" pull "$REMOTE_ID" "$DEST/device-identity.tar.gz" </dev/null >/dev/null
adb -s "$SERIAL" shell rm -f "$REMOTE_APP" "$REMOTE_ID" </dev/null

gzip -t "$DEST/app-profiles.tar.gz"
gzip -t "$DEST/device-identity.tar.gz"
tar -tzf "$DEST/app-profiles.tar.gz" > "$DEST/app-profile-files.txt"
tar -tzf "$DEST/device-identity.tar.gz" > "$DEST/device-identity-files.txt"
(cd "$DEST" && sha256sum ./*.txt ./*.gz > SHA256SUMS && sha256sum -c SHA256SUMS >/dev/null)

echo "EXTRACT_DIR=$DEST"
echo "APP_PROFILE_BYTES=$(stat -c %s "$DEST/app-profiles.tar.gz")"
echo "DEVICE_IDENTITY_BYTES=$(stat -c %s "$DEST/device-identity.tar.gz")"
echo "APP_ARCHIVE_FILE_COUNT=$(wc -l < "$DEST/app-profile-files.txt")"
echo "IDENTITY_ARCHIVE_FILE_COUNT=$(wc -l < "$DEST/device-identity-files.txt")"
echo "ARCHIVE_TEST=ok"
echo "CHECKSUM_TEST=ok"
echo "DUOPLUS_PROFILE_EXTRACT=ok"
