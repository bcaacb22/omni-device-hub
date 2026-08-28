#!/usr/bin/env bash
set -euo pipefail

base=${OMNI_BASE_IMAGE:-omni-redroid:15.0.0_64only-vpn-nb2}
target=${OMNI_TARGET_IMAGE:-omni-redroid:15.0.0_64only-vpn-nb2-yv12fix1}
root=$(cd "$(dirname "$0")" && pwd)
work=/tmp/omni-a15-yv12-build
container=omni-a15-yv12-image-source

rm -rf "$work"
mkdir -p "$work"
docker rm -f "$container" >/dev/null 2>&1 || true
docker create --name "$container" "$base" >/dev/null
trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT
docker cp "$container:/system/bin/surfaceflinger" "$work/surfaceflinger.orig"
python3 "$root/patch_surfaceflinger_x86_64.py" \
  "$work/surfaceflinger.orig" "$work/surfaceflinger.patched"
chmod 0755 "$work/surfaceflinger.patched"
cp "$root/Dockerfile" "$work/Dockerfile"
docker build --pull=false --build-arg "BASE_IMAGE=$base" -t "$target" "$work"

label=$(docker image inspect -f '{{index .Config.Labels "com.realomni.android15-yv12-workaround"}}' "$target")
[[ "$label" == surfaceflinger-nonfatal-invalid-texture ]]
docker create --name "${container}-verify" "$target" >/dev/null
docker cp "${container}-verify:/system/bin/surfaceflinger" "$work/surfaceflinger.image"
docker rm -f "${container}-verify" >/dev/null
cmp "$work/surfaceflinger.patched" "$work/surfaceflinger.image"
echo "TARGET_IMAGE=$target"
echo "TARGET_IMAGE_ID=$(docker image inspect -f '{{.Id}}' "$target")"
echo BUILD_ANDROID15_YV12_IMAGE=ok
