#!/usr/bin/env bash
# Build a RealOmni ReDroid image that presents a coherent consumer-phone identity.
#
# Proven on the ARM lab 2026-09-05. Three things have to be true at once, and each
# was learned the hard way:
#
#  1. Android composes ro.product.* and ro.build.fingerprint across SEVEN partition
#     build.prop files. Patching a subset leaves stragglers that win. build.prop also
#     accepts values containing spaces, which docker run args do not — ReDroid's arg
#     parser splits them, so "Pixel 6" arrives as "Pixel". build.prop is therefore the
#     only viable carrier for the model string.
#
#  2. ro.hardware derives from androidboot.hardware, and spoofing it breaks the
#     graphics stack: the composer HAL falls back to the legacy hw_get_module path and
#     resolves gralloc.<ro.hardware>.so. With hardware=oriole it hunts gralloc.oriole.so,
#     fails, tries the framebuffer device, and vendor.hwcomposer-2-1 exits 1, leaving
#     surfaceflinger in a restart loop. Duplicating the HAL modules under the spoofed
#     name fixes it natively — no Xposed, no Magisk, no added detection surface.
#
#  3. VpnService needs /dev/tun and rp_filter=0 or Super Proxy lockdown cannot hold.
#
# ReDroid images contain no /bin/sh, so Dockerfile RUN is impossible. Everything is
# extracted with docker cp, rewritten on the host, and COPYed back.
#
# Usage:
#   build-identity-image.sh [--check]
# Environment:
#   OMNI_BASE_IMAGE      base ReDroid image      (default redroid/redroid:15.0.0_64only-latest)
#   OMNI_IDENTITY_IMAGE  output tag              (default omni-redroid:15-pixel6)
#   OMNI_SPOOF_HARDWARE  ro.hardware value       (default oriole)
#   OMNI_IDENTITY_JSON   identity spec           (default redroid/identity/pixel6-a15.json)

set -euo pipefail

BASE_IMAGE=${OMNI_BASE_IMAGE:-redroid/redroid:15.0.0_64only-latest}
OUT_IMAGE=${OMNI_IDENTITY_IMAGE:-omni-redroid:15-pixel6}
SPOOF_HW=${OMNI_SPOOF_HARDWARE:-oriole}
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
IDENTITY_JSON=${OMNI_IDENTITY_JSON:-$HERE/identity/pixel6-a15.json}
CHECK_ONLY=${1:-}

fail() { echo "FAILED=$1" >&2; exit 1; }

[[ -f "$IDENTITY_JSON" ]] || fail "identity_spec_missing:$IDENTITY_JSON"
[[ -f "$HERE/omni-vpn-compat.rc" ]] || fail "vpn_overlay_missing"
command -v docker >/dev/null || fail "docker_missing"
command -v python3 >/dev/null || fail "python3_missing"

# The seven partition build.prop files Android composes product identity from.
PROP_FILES=(
  system/build.prop
  system/product/etc/build.prop
  system/system_ext/etc/build.prop
  vendor/build.prop
  vendor/odm/etc/build.prop
  vendor/odm_dlkm/etc/build.prop
  vendor/vendor_dlkm/etc/build.prop
)

BUILD_DIR=$(mktemp -d)
trap 'rm -rf "$BUILD_DIR"' EXIT
mkdir -p "$BUILD_DIR/props" "$BUILD_DIR/hw"

echo "BASE_IMAGE=$BASE_IMAGE"
docker image inspect "$BASE_IMAGE" >/dev/null 2>&1 || docker pull -q "$BASE_IMAGE" >/dev/null || fail "base_pull"

cid=$(docker create "$BASE_IMAGE")
trap 'docker rm -f "$cid" >/dev/null 2>&1 || true; rm -rf "$BUILD_DIR"' EXIT

# HAL modules duplicated under the spoofed hardware name.
docker cp "$cid:/vendor/lib64/hw/gralloc.redroid.so"    "$BUILD_DIR/hw/gralloc.$SPOOF_HW.so"    || fail "gralloc_extract"
docker cp "$cid:/vendor/lib64/hw/hwcomposer.redroid.so" "$BUILD_DIR/hw/hwcomposer.$SPOOF_HW.so" || fail "hwcomposer_extract"

extracted=0
for f in "${PROP_FILES[@]}"; do
  if docker cp "$cid:/$f" "$BUILD_DIR/props/${f//\//_}" 2>/dev/null; then
    extracted=$((extracted + 1))
  else
    echo "NOTE: $f absent in this base image"
  fi
done
docker rm -f "$cid" >/dev/null
trap 'rm -rf "$BUILD_DIR"' EXIT
[[ $extracted -ge 5 ]] || fail "too_few_build_props:$extracted"
echo "BUILD_PROP_FILES_EXTRACTED=$extracted"

python3 "$HERE/patch-identity-props.py" "$BUILD_DIR/props" "$IDENTITY_JSON" || fail "prop_patch"

cp "$HERE/omni-vpn-compat.rc" "$BUILD_DIR/omni-vpn-compat.rc"
chmod 0644 "$BUILD_DIR/omni-vpn-compat.rc"

{
  echo "FROM $BASE_IMAGE"
  echo "COPY omni-vpn-compat.rc /vendor/etc/init/omni-vpn-compat.rc"
  echo "COPY hw/gralloc.$SPOOF_HW.so /vendor/lib64/hw/gralloc.$SPOOF_HW.so"
  echo "COPY hw/hwcomposer.$SPOOF_HW.so /vendor/lib64/hw/hwcomposer.$SPOOF_HW.so"
  for f in "${PROP_FILES[@]}"; do
    [[ -f "$BUILD_DIR/props/${f//\//_}" ]] && echo "COPY props/${f//\//_} /$f"
  done
  echo "LABEL com.realomni.identity=\"$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['label'])" "$IDENTITY_JSON")\" \\"
  echo "      com.realomni.spoof-hardware=\"$SPOOF_HW\" \\"
  echo "      com.realomni.vpn-compat=\"dev-tun-symlink,rp_filter-0\""
} > "$BUILD_DIR/Dockerfile"

if [[ "$CHECK_ONLY" == "--check" ]]; then
  echo "--- Dockerfile"; cat "$BUILD_DIR/Dockerfile"
  echo "CHECK_ONLY=true"; exit 0
fi

docker build -q -t "$OUT_IMAGE" "$BUILD_DIR" >/dev/null || fail "docker_build"
echo "IDENTITY_IMAGE=$OUT_IMAGE"
echo "IMAGE_ID=$(docker image inspect -f '{{.Id}}' "$OUT_IMAGE" | cut -c8-19)"
echo "SPOOF_HARDWARE=$SPOOF_HW"
echo "BUILD_IDENTITY_IMAGE=ok"
