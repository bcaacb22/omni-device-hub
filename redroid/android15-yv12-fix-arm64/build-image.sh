#!/usr/bin/env bash
# Build the ARM64 Android 15 YV12 nonfatal-image from the stock identity image.
# Runs ON worker-2 (aarch64). Binaries must already be extracted to EXTRACT_DIR
# (docker cp from the base image); the patcher refuses unexpected hashes.
set -euo pipefail

base=${OMNI_BASE_IMAGE:-omni-redroid:15-pixel6}
target=${OMNI_TARGET_IMAGE:-omni-redroid:15-pixel6-yv12fix-arm64-1}
extract=${OMNI_EXTRACT_DIR:-/tmp/yv12-arm}
root=$(cd "$(dirname "$0")" && pwd)
work=/tmp/omni-a15-yv12-arm-build

rm -rf "$work"; mkdir -p "$work"
python3 "$root/patch_binaries_arm64.py" "$extract" "$work"
chmod 0755 "$work/surfaceflinger.patched" "$work/libhwui.patched"
cp "$root/Dockerfile" "$work/Dockerfile"
docker build --pull=false --build-arg "BASE_IMAGE=$base" -t "$target" "$work"

label=$(docker image inspect -f '{{index .Config.Labels "com.realomni.android15-yv12-workaround-arm64"}}' "$target")
[[ "$label" == nonfatal-invalid-texture-sf-and-hwui ]]

# Prove the image carries the patched binaries.
container=omni-a15-yv12-arm-verify
docker rm -f "$container" >/dev/null 2>&1 || true
docker create --name "$container" "$target" >/dev/null
docker cp "$container:/system/bin/surfaceflinger" "$work/surfaceflinger.image"
docker cp "$container:/system/lib64/libhwui.so" "$work/libhwui.image"
docker rm -f "$container" >/dev/null
cmp "$work/surfaceflinger.patched" "$work/surfaceflinger.image"
cmp "$work/libhwui.patched" "$work/libhwui.image"
echo "TARGET_IMAGE=$target"
echo "TARGET_IMAGE_ID=$(docker image inspect -f '{{.Id}}' "$target")"
echo BUILD_ARM64_YV12_IMAGE=ok
