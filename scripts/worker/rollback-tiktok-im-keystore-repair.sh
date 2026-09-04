#!/usr/bin/env bash
set -euo pipefail

if [ "${EUID:-$(id -u)}" -ne 0 ]; then exec sudo bash "$0" "$@"; fi
container=omni-device-2
package=com.zhiliaoapp.musically
base=/data/data/$package
db_dir=$base/databases
keva_parent=$base/files/keva/repo
archive=$(find /srv/redroid/profile-archives -maxdepth 2 -type f -name SHA256SUMS -path '*/A2-im-key-repair-*/*' -printf '%h\n' | sort | tail -1)
[ -n "$archive" ] || { echo 'FAILED=verified_archive_absent' >&2; exit 1; }
(cd "$archive" && sha256sum --check SHA256SUMS >/dev/null)
uid=$(docker exec "$container" stat -c %u "$base")
gid=$(docker exec "$container" stat -c %g "$base")
adb -s 127.0.0.1:5558 shell am force-stop "$package"
sleep 2
for source in "$archive"/encrypted_7643047443894600717_im.db*; do
  [ -f "$source" ] || continue
  name=$(basename "$source")
  docker cp "$source" "$container:/data/local/tmp/$name" >/dev/null
  docker exec "$container" sh -c "cp '/data/local/tmp/$name' '$db_dir/$name'; chown '$uid:$gid' '$db_dir/$name'; chmod 660 '$db_dir/$name'; rm -f '/data/local/tmp/$name'"
done
docker exec "$container" rm -rf "$keva_parent/imsdk_encryption"
docker cp "$archive/imsdk_encryption" "$container:/data/local/tmp/imsdk_encryption" >/dev/null
docker exec "$container" sh -c "cp -a /data/local/tmp/imsdk_encryption '$keva_parent/imsdk_encryption'; chown -R '$uid:$gid' '$keva_parent/imsdk_encryption'; chmod -R u+rwX,g+rwX,o-rwx '$keva_parent/imsdk_encryption'; rm -rf /data/local/tmp/imsdk_encryption"
adb -s 127.0.0.1:5558 shell am start -W -n "$package/com.ss.android.ugc.aweme.splash.SplashActivity" >/dev/null
echo "ROLLBACK_ARCHIVE=$archive"
echo 'ROLLBACK_CHECKSUMS_VALID=true'
echo 'A2_IM_KEYSTORE_ROLLBACK=ok'
