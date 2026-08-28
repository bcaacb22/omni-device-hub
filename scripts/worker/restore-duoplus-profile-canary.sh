#!/usr/bin/env bash
set -euo pipefail

CONTAINER=${OMNI_CONTAINER:-omni-device-15-canary}
SERIAL=${OMNI_ADB_SERIAL:-127.0.0.1:5561}
EXTRACT_DIR=${DUO_EXTRACT_DIR:?Set DUO_EXTRACT_DIR to the validated A1 extraction directory.}
PACKAGE=com.zhiliaoapp.musically
EXPECTED_VERSION_CODE=2024204030
DATA_DIR=/srv/redroid/device-15-canary
CHECKPOINT_ROOT=/srv/redroid/baselines/canary-checkpoints
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
CHECKPOINT="$CHECKPOINT_ROOT/android15-canary-pre-A1-$STAMP.tar.zst"

archive="$EXTRACT_DIR/app-profiles.tar.gz"
[[ -f "$archive" && -f "$EXTRACT_DIR/SHA256SUMS" ]]
(cd "$EXTRACT_DIR" && sha256sum -c SHA256SUMS >/dev/null)
gzip -t "$archive"

[[ "$(docker inspect -f '{{.State.Status}}' "$CONTAINER")" == running ]]
[[ "$(adb -s "$SERIAL" get-state 2>/dev/null)" == device ]]

version_code=$(adb -s "$SERIAL" shell dumpsys package "$PACKAGE" </dev/null | sed -n 's/.*versionCode=\([0-9]*\).*/\1/p' | head -1 | tr -d '\r')
[[ "$version_code" == "$EXPECTED_VERSION_CODE" ]]

sudo install -d -m 0700 -o "$(id -u)" -g "$(id -g)" "$CHECKPOINT_ROOT"
paused=false
resume() {
  if [[ "$paused" == true ]]; then docker unpause "$CONTAINER" >/dev/null 2>&1 || true; fi
}
trap resume EXIT
docker pause "$CONTAINER" >/dev/null
paused=true
sudo tar -C "$DATA_DIR" -cf - . | zstd -T2 -1 -q -o "$CHECKPOINT"
docker unpause "$CONTAINER" >/dev/null
paused=false
trap - EXIT
sha256sum "$CHECKPOINT" > "$CHECKPOINT.sha256"
zstd -tq "$CHECKPOINT"

docker exec "$CONTAINER" am force-stop "$PACKAGE" >/dev/null 2>&1 || true
docker exec "$CONTAINER" pm clear "$PACKAGE" >/dev/null

gzip -dc "$archive" | docker exec -i "$CONTAINER" tar --selinux --numeric-owner -C /data -xf - \
  user/0/com.zhiliaoapp.musically \
  user_de/0/com.zhiliaoapp.musically \
  misc/profiles/cur/0/com.zhiliaoapp.musically

uid=$(docker exec "$CONTAINER" cmd package list packages -U "$PACKAGE" \
  | tr -d '\r' | sed -n 's/.* uid://p' | head -1)
[[ "$uid" =~ ^[0-9]+$ ]]

for path in \
  /data/user/0/com.zhiliaoapp.musically \
  /data/user_de/0/com.zhiliaoapp.musically \
  /data/misc/profiles/cur/0/com.zhiliaoapp.musically; do
  if docker exec "$CONTAINER" test -e "$path"; then
    docker exec "$CONTAINER" chown -R "$uid:$uid" "$path"
    docker exec "$CONTAINER" restorecon -RF "$path" >/dev/null 2>&1 || true
  fi
done

docker exec "$CONTAINER" sync

echo "CHECKPOINT=$CHECKPOINT"
echo "CHECKPOINT_SHA256=$(cut -d' ' -f1 "$CHECKPOINT.sha256")"
echo "TARGET_UID=$uid"
echo "TARGET_VERSION_CODE=$version_code"
echo "VPN_LOCKDOWN=$(docker exec "$CONTAINER" settings get secure always_on_vpn_lockdown | tr -d '\r')"
echo 'PROFILE_RESTORE=ok'
