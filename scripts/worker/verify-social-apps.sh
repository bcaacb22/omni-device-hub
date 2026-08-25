#!/usr/bin/env bash
# Final acceptance for Play-delivered social APKs and the fail-closed launch gate.

set -euo pipefail

hub=${OMNI_HUB_URL:-http://127.0.0.1:3036}
serial1=${OMNI_DEVICE1_SERIAL:-127.0.0.1:5556}
serial2=${OMNI_DEVICE2_SERIAL:-127.0.0.1:5558}
tiktok=com.zhiliaoapp.musically
instagram=com.instagram.android

package_version() {
  local serial=$1 package=$2
  adb -s "$serial" shell dumpsys package "$package" 2>/dev/null \
    | sed -n 's/^[[:space:]]*versionName=//p' | head -1 | tr -d '\r'
}
package_code() {
  local serial=$1 package=$2
  adb -s "$serial" shell dumpsys package "$package" 2>/dev/null \
    | sed -n 's/^[[:space:]]*versionCode=\([0-9]*\).*/\1/p' | head -1 | tr -d '\r'
}
package_present() {
  local serial=$1 package=$2
  [ "$(adb -s "$serial" shell cmd package list packages "$package" 2>/dev/null | tr -d '\r')" = "package:$package" ]
}
package_stopped() {
  local serial=$1 package=$2
  [ -z "$(adb -s "$serial" shell pidof "$package" 2>/dev/null | tr -d '\r\n')" ]
}

package_present "$serial1" "$tiktok" || { echo FAILED=tiktok_missing; exit 1; }
package_present "$serial1" "$instagram" || { echo FAILED=instagram_missing; exit 1; }
package_stopped "$serial1" "$tiktok" || { echo FAILED=tiktok_running; exit 1; }
package_stopped "$serial1" "$instagram" || { echo FAILED=instagram_running; exit 1; }
! package_present "$serial2" "$tiktok" || { echo FAILED=tiktok_leaked_to_device2; exit 1; }
! package_present "$serial2" "$instagram" || { echo FAILED=instagram_leaked_to_device2; exit 1; }

lockdown1=$(adb -s "$serial1" shell settings get secure always_on_vpn_lockdown | tr -d '\r\n')
vpn1=$(adb -s "$serial1" shell dumpsys connectivity | grep -c 'VPN CONNECTED' || true)
[ "$lockdown1" = 1 ] || { echo FAILED=device1_lockdown; exit 1; }
[ "$vpn1" -gt 0 ] || { echo FAILED=device1_vpn; exit 1; }

python3 - "$hub" <<'PY'
import json, sys, urllib.error, urllib.request

hub = sys.argv[1].rstrip('/')

def request(method, path):
    req = urllib.request.Request(hub + path, data=b'{}' if method == 'POST' else None,
                                 headers={'content-type': 'application/json'}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=60) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as exc:
        return exc.code, json.load(exc)

status, proxy = request('POST', '/api/inventory/proxies/16/check')
assert status == 200 and proxy['check']['passed'] is True, (status, proxy)
assert proxy['check']['exitIp'] == '168.235.150.25', proxy

status, safety = request('POST', '/api/inventory/devices/1/safety/inspect')
assert status == 200 and safety['safety']['launchVerified'] is True, (status, safety)
assert safety['safety']['lockdownEnabled'] is True, safety
assert safety['safety']['observedExitIp'] == '168.235.150.25', safety
assert safety['safety']['egressMatchesAssignedProxy'] is True, safety

status, inventory = request('GET', '/api/inventory')
assert status == 200
assignments = {item['id']: item for item in inventory['assignments']}
assert assignments[16]['launchState'] == 'BLOCKED', assignments[16]
assert any('no stored credentials' in item for item in assignments[16]['blockers']), assignments[16]
assert assignments[17]['launchState'] == 'BLOCKED', assignments[17]
assert any('no stored credentials' in item for item in assignments[17]['blockers']), assignments[17]

status, blocked_tiktok = request('POST', '/api/inventory/devices/1/apps/com.zhiliaoapp.musically/launch')
assert status == 409, (status, blocked_tiktok)
assert any('no stored credentials' in item for item in blocked_tiktok['blockers']), blocked_tiktok

status, blocked_instagram = request('POST', '/api/inventory/devices/1/apps/com.instagram.android/launch')
assert status == 409, (status, blocked_instagram)
assert 'not for instagram' in blocked_instagram['error'].lower(), blocked_instagram

print('PROXY16_EXIT_IP=168.235.150.25')
print('DEVICE1_SAFETY_LAUNCH_VERIFIED=true')
print('ASSIGNMENT16_LAUNCH_STATE=BLOCKED_MISSING_CREDENTIALS')
print('ASSIGNMENT17_LAUNCH_STATE=BLOCKED_MISSING_CREDENTIALS')
print('TIKTOK_GATED_LAUNCH=blocked_missing_credentials')
print('INSTAGRAM_GATED_LAUNCH=blocked_no_matching_assignment')
PY

package_stopped "$serial1" "$tiktok" || { echo FAILED=tiktok_launched_by_gate; exit 1; }
package_stopped "$serial1" "$instagram" || { echo FAILED=instagram_launched_by_gate; exit 1; }

tiktok_dir=/var/lib/omni-hub/apks/com.zhiliaoapp.musically/2024606030
instagram_dir=/var/lib/omni-hub/apks/com.instagram.android/384910610
sudo -u omni-hub sh -c 'cd "$1" && sha256sum -c SHA256SUMS >/dev/null' sh "$tiktok_dir"
sudo -u omni-hub sh -c 'cd "$1" && sha256sum -c SHA256SUMS >/dev/null' sh "$instagram_dir"
sudo -u omni-hub test -s "$tiktok_dir/provenance.json"
sudo -u omni-hub test -s "$tiktok_dir/apksigner-verify.txt"
sudo -u omni-hub test -s "$instagram_dir/provenance.json"
sudo -u omni-hub test -s "$instagram_dir/apksigner-verify.txt"

echo "TIKTOK_VERSION=$(package_version "$serial1" "$tiktok")"
echo "TIKTOK_VERSION_CODE=$(package_code "$serial1" "$tiktok")"
echo "TIKTOK_RUNNING=false"
echo "TIKTOK_ARCHIVE_VERIFIED=true"
echo "INSTAGRAM_VERSION=$(package_version "$serial1" "$instagram")"
echo "INSTAGRAM_VERSION_CODE=$(package_code "$serial1" "$instagram")"
echo "INSTAGRAM_RUNNING=false"
echo "INSTAGRAM_ARCHIVE_VERIFIED=true"
echo "DEVICE1_LOCKDOWN=1"
echo "DEVICE1_VPN_TRANSPORT=active"
echo "DEVICE2_SOCIAL_PACKAGES=absent"
echo "VERIFY_SOCIAL_APPS_RESULT=ok"
