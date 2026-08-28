#!/usr/bin/env bash
set -euo pipefail

loader=${PROFILE_LOADER:-/tmp/load-duoplus-profile-canary.sh}
root=/srv/redroid/duoplus-extracts
result_root=/srv/redroid/account-profiles/validation
stamp=$(date -u +%Y%m%dT%H%M%SZ)
result="$result_root/structural-$stamp.log"
sudo install -d -m 0700 -o "$(id -u)" -g "$(id -g)" "$result_root"

declare -A ids=(
  [A4]=TAngT
  [A5]=ErOlw
  [A6]=awIpn
  [A7]=KF9CY
  [A8]=N5hao
)

exec > >(tee "$result") 2>&1
for profile in A4 A5 A6 A7 A8; do
  dir=$(find "$root/${profile}-${ids[$profile]}" -mindepth 1 -maxdepth 1 -type d | sort | tail -1)
  [[ -n "$dir" ]]
  echo "VALIDATION_START=$profile"
  env OMNI_PROFILE_NAME="$profile" DUO_EXTRACT_DIR="$dir" bash "$loader"
  for package in com.zhiliaoapp.musically com.instagram.android; do
    uid=$(docker exec omni-device-15-canary cmd package list packages -U "$package" \
      | tr -d '\r' | sed -n 's/.* uid://p' | head -1)
    owner=$(docker exec omni-device-15-canary stat -c %u:%g "/data/user/0/$package")
    [[ "$owner" == "$uid:$uid" ]]
    [[ -z "$(docker exec omni-device-15-canary pidof "$package" 2>/dev/null || true)" ]]
  done
  [[ "$(docker exec omni-device-15-canary settings get secure always_on_vpn_lockdown | tr -d '\r')" == 1 ]]
  echo "STRUCTURAL_VALIDATION=$profile:ok"
done

echo "VALIDATION_LOG=$result"
echo 'PROFILE_SET_VALIDATION=ok'
