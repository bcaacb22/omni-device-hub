#!/usr/bin/env bash
set -euo pipefail

package_name="${1:-}"
version_code="${2:-}"
adb_serial="${3:-}"
archive_root=${OMNI_ARCHIVE_ROOT:-/var/lib/omni-hub/apks}

case "$package_name" in
  com.instagram.android|com.zhiliaoapp.musically) ;;
  *) echo "FAILED=package_not_approved"; exit 2 ;;
esac
case "$archive_root" in
  /var/lib/omni-hub/apks|/srv/redroid/apks/duoplus-source) ;;
  *) echo "FAILED=archive_root_not_approved"; exit 2 ;;
esac
[[ "$version_code" =~ ^[0-9]+$ ]] || { echo "FAILED=invalid_version_code"; exit 2; }
[[ "$adb_serial" =~ ^127\.0\.0\.1:[0-9]+$ ]] || { echo "FAILED=invalid_adb_serial"; exit 2; }

archive="$archive_root/$package_name/$version_code"
sudo test -f "$archive/SHA256SUMS" || { echo "FAILED=archive_not_found"; exit 3; }

work="$(mktemp -d /tmp/omni-social-install.XXXXXX)"
cleanup() { rm -rf "$work"; }
trap cleanup EXIT

sudo find "$archive" -maxdepth 1 -type f -name '*.apk' -exec cp '{}' "$work/" \;
sudo cp "$archive/SHA256SUMS" "$work/"
sudo chown -R "$(id -u):$(id -g)" "$work"
(
  cd "$work"
  sha256sum --check SHA256SUMS
)

mapfile -t apks < <(find "$work" -maxdepth 1 -type f -name '*.apk' -print | sort)
(( ${#apks[@]} > 0 )) || { echo "FAILED=no_apks"; exit 4; }

adb -s "$adb_serial" get-state | grep -qx device
# Account profiles must run against the exact package version they were
# extracted from. Allow a downgrade only after the approved archive and every
# APK in it have passed the checksum gate above.
adb -s "$adb_serial" install-multiple -r -d "${apks[@]}"
installed_code="$(adb -s "$adb_serial" shell dumpsys package "$package_name" | sed -n 's/.*versionCode=\([0-9]*\).*/\1/p' | head -1 | tr -d '\r')"
[[ "$installed_code" == "$version_code" ]] || {
  echo "FAILED=installed_version_mismatch expected=$version_code observed=${installed_code:-missing}"
  exit 5
}
adb -s "$adb_serial" shell am force-stop "$package_name"
running="$(adb -s "$adb_serial" shell pidof "$package_name" 2>/dev/null | tr -d '\r' || true)"

echo "PACKAGE=$package_name"
echo "VERSION_CODE=$installed_code"
echo "ADB_SERIAL=$adb_serial"
echo "SPLIT_COUNT=${#apks[@]}"
echo "APP_RUNNING=$([[ -n "$running" ]] && echo true || echo false)"
echo "INSTALL_RESULT=ok"
