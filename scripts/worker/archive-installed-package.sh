#!/usr/bin/env bash
# Archives the exact APK split set installed in a ReDroid container.
# This script never starts the package and never reads application data.

set -euo pipefail

container=${OMNI_CONTAINER:?Set OMNI_CONTAINER.}
serial=${OMNI_ADB_SERIAL:?Set OMNI_ADB_SERIAL.}
package=${OMNI_PACKAGE:?Set OMNI_PACKAGE.}
archive_root=${OMNI_ARCHIVE_ROOT:-/var/lib/omni-hub/apks}

case "$archive_root" in
  /var/lib/omni-hub/apks|/var/lib/omni-hub/apks/*) ;;
  *) echo "FAILED=unsafe_archive_root"; exit 1 ;;
esac

package_line=$(adb -s "$serial" shell cmd package list packages "$package" 2>/dev/null | tr -d '\r')
[ "$package_line" = "package:$package" ] || { echo "FAILED=package_not_installed"; exit 1; }

version_name=$(adb -s "$serial" shell dumpsys package "$package" | sed -n 's/^[[:space:]]*versionName=//p' | head -1 | tr -d '\r')
version_code=$(adb -s "$serial" shell dumpsys package "$package" | sed -n 's/^[[:space:]]*versionCode=\([0-9]*\).*/\1/p' | head -1 | tr -d '\r')
[ -n "$version_code" ] || { echo "FAILED=version_code_missing"; exit 1; }

archive_dir="$archive_root/$package/$version_code"
sudo install -d -m 0750 -o omni-hub -g omni-hub "$archive_dir"

mapfile -t paths < <(adb -s "$serial" shell pm path "$package" | tr -d '\r' | sed -n 's/^package://p')
[ "${#paths[@]}" -gt 0 ] || { echo "FAILED=no_apk_paths"; exit 1; }

for source_path in "${paths[@]}"; do
  name=$(basename "$source_path")
  target="$archive_dir/$name"
  sudo docker cp "$container:$source_path" "$target" >/dev/null
  sudo chown omni-hub:omni-hub "$target"
  sudo chmod 0640 "$target"
done

{
  echo "package=$package"
  echo "versionName=$version_name"
  echo "versionCode=$version_code"
  echo "container=$container"
  echo "adbSerial=$serial"
  echo "archivedAt=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'sourcePath=%s\n' "${paths[@]}"
} | sudo tee "$archive_dir/installed-package.txt" >/dev/null
sudo chown omni-hub:omni-hub "$archive_dir/installed-package.txt"
sudo chmod 0640 "$archive_dir/installed-package.txt"

sudo -u omni-hub sh -c 'cd "$1" && sha256sum -- *.apk' sh "$archive_dir" \
  | sudo tee "$archive_dir/SHA256SUMS" >/dev/null
sudo chown omni-hub:omni-hub "$archive_dir/SHA256SUMS"
sudo chmod 0640 "$archive_dir/SHA256SUMS"

echo "ARCHIVE_DIR=$archive_dir"
echo "PACKAGE_NAME=$package"
echo "VERSION_NAME=$version_name"
echo "VERSION_CODE=$version_code"
echo "APK_COUNT=${#paths[@]}"
echo "TOTAL_APK_BYTES=$(sudo find "$archive_dir" -maxdepth 1 -type f -name '*.apk' -printf '%s\n' | awk '{s+=$1} END {print s+0}')"
echo "ARCHIVE_RESULT=ok"
