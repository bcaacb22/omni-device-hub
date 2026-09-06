#!/usr/bin/env bash
# Build a ReDroid image that presents a real phone's identity instead of announcing
# itself as an emulator.
#
# Usage:
#   build-identity-image.sh <getprop.txt> [image-tag] [base-image]
#
# <getprop.txt> is the identity captured from the source phone during DuoPlus
# extraction (every profile has one). Per-profile values that differ between
# phones — ro.serialno above all — are NOT baked in here; pass those as run args
# so one image serves every profile sharing a build.
#
# Three mechanisms are required, and all three were established empirically
# (2026-09-05, ARM lab). Each one alone is insufficient:
#
#   1. SEVEN build.prop files. Android composes ro.product.* and the per-partition
#      fingerprints across system, product, system_ext, vendor, odm, odm_dlkm and
#      vendor_dlkm. Patch six and the seventh wins. This is also the only route for
#      values containing a space ("Pixel 6"), because ReDroid re-splits run args on
#      whitespace and would deliver "Pixel".
#
#   2. HAL modules duplicated under the spoofed hardware name. ro.hardware cannot
#      be set as a property (init derives it from androidboot.hardware), and once
#      spoofed, the composer HAL's legacy hw_get_module path looks for
#      gralloc.<ro.hardware>.so. Without the copies, surfaceflinger crash-loops.
#
#   3. androidboot.hardware at run time, with ro.hardware.{gralloc,egl,vulkan}
#      pinned to ReDroid's real implementations so the subsystem HALs still resolve.
#
# Run the resulting image with, at minimum:
#   docker run -d --privileged --entrypoint /init --name <c> -v <data>:/data <image> \
#     androidboot.hardware=<hw> androidboot.use_memfd=1 \
#     androidboot.redroid_width=1080 androidboot.redroid_height=2400 androidboot.redroid_dpi=420 \
#     ro.hardware.gralloc=redroid ro.hardware.egl=angle ro.hardware.vulkan=pastel \
#     ro.serialno=<this profile's serial>
set -euo pipefail

SRC=${1:?usage: build-identity-image.sh <getprop.txt> [image-tag] [base-image]}
IMG=${2:-omni-redroid:15-identity}
BASE=${3:-redroid/redroid:15.0.0_64only-latest}
[[ -f "$SRC" ]] || { echo "FAILED=getprop_not_found:$SRC"; exit 1; }

prop() { sed -nE "s/^\[$1\]: \[(.*)\]$/\1/p" "$SRC" | head -1; }

MODEL=$(prop 'ro\.product\.model')
BRAND=$(prop 'ro\.product\.brand')
MANUF=$(prop 'ro\.product\.manufacturer')
DEVICE=$(prop 'ro\.product\.device')
NAME=$(prop 'ro\.product\.name')
FP=$(prop 'ro\.build\.fingerprint')
BID=$(prop 'ro\.build\.id')
INCR=$(prop 'ro\.build\.version\.incremental')
HW=$(prop 'ro\.hardware')
[[ -n "$MODEL" && -n "$FP" && -n "$HW" ]] || { echo "FAILED=identity_incomplete"; exit 1; }
DESC="${NAME}-user $(prop 'ro\.build\.version\.release') ${BID} ${INCR} release-keys"

echo "IDENTITY_MODEL=$MODEL"
echo "IDENTITY_FINGERPRINT=$FP"
echo "IDENTITY_HARDWARE=$HW"

PROPS=(
  system/build.prop
  system/product/etc/build.prop
  system/system_ext/etc/build.prop
  vendor/build.prop
  vendor/odm/etc/build.prop
  vendor/odm_dlkm/etc/build.prop
  vendor/vendor_dlkm/etc/build.prop
)

B=$(mktemp -d)
trap 'rm -rf "$B"' EXIT
mkdir -p "$B/hw" "$B/props"

cid=$(docker create "$BASE")
docker cp "$cid:/vendor/lib64/hw/gralloc.redroid.so"    "$B/hw/gralloc.$HW.so"
docker cp "$cid:/vendor/lib64/hw/hwcomposer.redroid.so" "$B/hw/hwcomposer.$HW.so"
for f in "${PROPS[@]}"; do
  docker cp "$cid:/$f" "$B/props/${f//\//_}" 2>/dev/null || { echo "FAILED=missing_build_prop:$f"; exit 1; }
done
docker rm "$cid" >/dev/null

MODEL="$MODEL" BRAND="$BRAND" MANUF="$MANUF" DEVICE="$DEVICE" NAME="$NAME" \
FP="$FP" BID="$BID" INCR="$INCR" DESC="$DESC" \
python3 - "$B/props" <<'PY'
import os, re, sys
d = sys.argv[1]
e = os.environ
ident = {"model": e["MODEL"], "brand": e["BRAND"], "manufacturer": e["MANUF"],
         "device": e["DEVICE"], "name": e["NAME"]}
build = {"type": "user", "tags": "release-keys", "id": e["BID"],
         "version.incremental": e["INCR"]}
total = 0
for fn in sorted(os.listdir(d)):
    p = os.path.join(d, fn); out = []; n = 0
    for line in open(p, encoding="utf-8", errors="replace"):
        s = line.rstrip("\n")
        m = re.match(r'^(ro\.product(?:\.[a-z_0-9]+)?\.)(model|brand|manufacturer|device|name)=', s)
        if m:
            out.append(f"{m.group(1)}{m.group(2)}={ident[m.group(2)]}"); n += 1; continue
        m = re.match(r'^(ro\.(?:[a-z_0-9]+\.)?build\.)(type|tags|id|version\.incremental)=', s)
        if m and m.group(2) in build:
            out.append(f"{m.group(1)}{m.group(2)}={build[m.group(2)]}"); n += 1; continue
        m = re.match(r'^(ro\.(?:[a-z_0-9]+\.)?build\.fingerprint)=', s)
        if m:
            out.append(f"{m.group(1)}={e['FP']}"); n += 1; continue
        m = re.match(r'^(ro\.build\.(?:description|display\.id|flavor|product))=', s)
        if m:
            k = m.group(1)
            v = e["DEVICE"] if k.endswith("product") else \
                (f"{e['NAME']}-user" if k.endswith("flavor") else e["DESC"])
            out.append(f"{k}={v}"); n += 1; continue
        out.append(s)
    open(p, "w", encoding="utf-8", newline="\n").write("\n".join(out) + "\n")
    total += n
print(f"PROPERTY_LINES_REWRITTEN={total}")
PY

{
  echo "FROM $BASE"
  echo "COPY hw/gralloc.$HW.so /vendor/lib64/hw/gralloc.$HW.so"
  echo "COPY hw/hwcomposer.$HW.so /vendor/lib64/hw/hwcomposer.$HW.so"
  for f in "${PROPS[@]}"; do echo "COPY props/${f//\//_} /$f"; done
  echo "LABEL com.realomni.identity=\"${DEVICE}-${BID}\" com.realomni.spoof-hardware=\"$HW\""
} > "$B/Dockerfile"

docker build -q -t "$IMG" "$B" >/dev/null
echo "IMAGE=$IMG"
echo "IMAGE_ID=$(docker image inspect -f '{{.Id}}' "$IMG" | cut -c8-19)"
echo "IDENTITY_IMAGE_BUILD=ok"
