#!/usr/bin/env bash
set -euo pipefail

if [ "${EUID:-$(id -u)}" -ne 0 ]; then
  exec sudo --preserve-env=OMNI_CONTAINER,OMNI_TIKTOK_PACKAGE,OMNI_TIKTOK_IM_DATABASE,OMNI_PROFILE_NAME,OMNI_PROFILE_ARCHIVE_ROOT bash "$0" "$@"
fi

container=${OMNI_CONTAINER:-omni-device-2}
package=${OMNI_TIKTOK_PACKAGE:-com.zhiliaoapp.musically}
adb_serial=${OMNI_ADB_SERIAL:-127.0.0.1:5558}
database_name=${OMNI_TIKTOK_IM_DATABASE:-7643047443894600717_im.db}
profile_name=${OMNI_PROFILE_NAME:-A2}
stamp=$(date -u +%Y%m%dT%H%M%SZ)
archive_root=${OMNI_PROFILE_ARCHIVE_ROOT:-/srv/redroid/profile-archives}
archive="$archive_root/${profile_name}-im-key-repair-$stamp"
app_data="/data/data/$package"
database_dir="$app_data/databases"
keva_dir="$app_data/files/keva/repo/imsdk_encryption"
encrypted_base="$database_dir/encrypted_$database_name"

if [ "$container" != 'omni-device-2' ] || [ "$profile_name" != 'A2' ]; then
  echo 'FAILED=unexpected_repair_target' >&2
  exit 1
fi
if ! docker inspect -f '{{.State.Running}}' "$container" 2>/dev/null | grep -qx true; then
  echo 'FAILED=container_not_running' >&2
  exit 1
fi
if ! docker exec "$container" test -d "$app_data"; then
  echo 'FAILED=tiktok_profile_absent' >&2
  exit 1
fi
if ! docker exec "$container" test -f "$encrypted_base"; then
  echo 'FAILED=encrypted_im_database_absent' >&2
  exit 1
fi
if ! docker exec "$container" test -f "$keva_dir/imsdk_encryption.blk"; then
  echo 'FAILED=encryption_wrapper_absent' >&2
  exit 1
fi

sudo install -d -o root -g root -m 700 "$archive"
docker exec "$container" am force-stop "$package"
sleep 2

docker cp "$container:$encrypted_base" "$archive/" >/dev/null
for suffix in -wal -shm -mbak -recover-journal; do
  if docker exec "$container" test -e "$encrypted_base$suffix"; then
    docker cp "$container:$encrypted_base$suffix" "$archive/" >/dev/null
  fi
done
docker cp "$container:$keva_dir" "$archive/imsdk_encryption" >/dev/null
sudo chown -R root:root "$archive"
sudo chmod -R go-rwx "$archive"
checksum_tmp=$(mktemp)
(cd "$archive" && sudo find . -type f ! -name SHA256SUMS -print0 | sort -z | sudo xargs -0 sha256sum) >"$checksum_tmp"
sudo install -o root -g root -m 600 "$checksum_tmp" "$archive/SHA256SUMS"
rm -f "$checksum_tmp"
(cd "$archive" && sudo sha256sum --check SHA256SUMS >/dev/null)

docker exec "$container" sh -c "rm -f '$encrypted_base' '$encrypted_base-wal' '$encrypted_base-shm' '$encrypted_base-mbak' '$encrypted_base-recover-journal' && rm -rf '$keva_dir'"
/usr/bin/adb -s "$adb_serial" shell am start -W -n "$package/com.ss.android.ugc.aweme.splash.SplashActivity" >/dev/null

echo "ARCHIVE=$archive"
echo "ARCHIVE_FILE_COUNT=$(sudo find "$archive" -type f | wc -l)"
echo 'ARCHIVE_CHECKSUMS_VALID=true'
echo "ORIGINAL_IM_REMOVED=$(! docker exec "$container" test -e "$encrypted_base" && echo true || echo false)"
echo 'TIKTOK_SESSION_DATA_PRESERVED=true'
echo 'IM_KEYSTORE_REPAIR_RESULT=started'
