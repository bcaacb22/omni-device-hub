#!/usr/bin/env bash
set -euo pipefail

CONTAINER=omni-device-15-canary
IMAGE=omni-redroid:15.0.0_64only-vpn-nb1
DATA_DIR=/srv/redroid/device-15-canary
CHECKPOINT_ROOT=/srv/redroid/baselines/canary-checkpoints
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
CHECKPOINT="$CHECKPOINT_ROOT/android15-canary-post-A1-pre-native-bridge-$STAMP.tar.zst"
OLD_CONTAINER="${CONTAINER}-pre-native-bridge-$STAMP"

[[ "$(docker inspect -f '{{.State.Status}}' "$CONTAINER")" == running ]]
[[ "$(docker image inspect -f '{{index .Config.Labels "com.realomni.native-bridge"}}' "$IMAGE")" == libndk_translation-api35-r09 ]]
sudo install -d -m 0700 -o "$(id -u)" -g "$(id -g)" "$CHECKPOINT_ROOT"

sudo systemctl stop omni-device-15-canary-vpn-guard.service omni-device-15-canary-adb-bridge.service
services_stopped=true
paused=false
cleanup() {
  if [[ "$paused" == true ]]; then docker unpause "$CONTAINER" >/dev/null 2>&1 || true; fi
  if [[ "$services_stopped" == true ]]; then
    sudo systemctl start omni-device-15-canary-adb-bridge.service omni-device-15-canary-vpn-guard.service >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

docker pause "$CONTAINER" >/dev/null
paused=true
sudo tar -C "$DATA_DIR" -cf - . | zstd -T2 -1 -q -o "$CHECKPOINT"
docker unpause "$CONTAINER" >/dev/null
paused=false
sha256sum "$CHECKPOINT" > "$CHECKPOINT.sha256"
zstd -tq "$CHECKPOINT"

docker stop -t 20 "$CONTAINER" >/dev/null
docker rename "$CONTAINER" "$OLD_CONTAINER"

docker run -d \
  --privileged \
  --name "$CONTAINER" \
  --restart unless-stopped \
  -v "$DATA_DIR:/data" \
  -p 127.0.0.1:5560:5555 \
  "$IMAGE" \
  androidboot.redroid_width=720 \
  androidboot.redroid_height=1280 \
  androidboot.redroid_dpi=320 \
  androidboot.redroid_fps=30 \
  androidboot.use_memfd=1 \
  ro.enable.native.bridge.exec=1 \
  ro.dalvik.vm.isa.arm64=x86_64 \
  ro.dalvik.vm.native.bridge=libndk_translation.so \
  ro.ndk_translation.version=0.2.3 >/dev/null

booted=false
for ((i=1; i<=60; i++)); do
  if [[ "$(docker exec "$CONTAINER" getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == 1 ]]; then
    booted=true
    echo "ANDROID_BOOT_WAIT_SECONDS=$((i * 2))"
    break
  fi
  sleep 2
done
[[ "$booted" == true ]]

[[ "$(docker exec "$CONTAINER" getprop ro.dalvik.vm.native.bridge | tr -d '\r')" == libndk_translation.so ]]
docker exec "$CONTAINER" test -f /system/lib64/libndk_translation.so

sudo systemctl start omni-device-15-canary-adb-bridge.service omni-device-15-canary-vpn-guard.service
services_stopped=false
trap - EXIT

echo "CHECKPOINT=$CHECKPOINT"
echo "CHECKPOINT_SHA256=$(cut -d' ' -f1 "$CHECKPOINT.sha256")"
echo "OLD_CONTAINER=$OLD_CONTAINER"
echo "NEW_IMAGE_ID=$(docker inspect -f '{{.Image}}' "$CONTAINER")"
echo "NATIVE_BRIDGE=$(docker exec "$CONTAINER" getprop ro.dalvik.vm.native.bridge | tr -d '\r')"
echo "NDK_TRANSLATION_VERSION=$(docker exec "$CONTAINER" getprop ro.ndk_translation.version | tr -d '\r')"
echo 'CANARY_NATIVE_BRIDGE_RECREATE=ok'
