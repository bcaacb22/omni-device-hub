#!/usr/bin/env bash
set -euo pipefail

ROOT=${OMNI_NATIVE_BRIDGE_ROOT:-/srv/redroid/native-bridge/api35-r09}
ARCHIVE=${OMNI_TRANSLATOR_ARCHIVE:-$ROOT/libndk_translation-api35-r09.tar}
BASE_IMAGE=${OMNI_BASE_IMAGE:-omni-redroid:15.0.0_64only-vpn1}
TARGET_IMAGE=${OMNI_TARGET_IMAGE:-omni-redroid:15.0.0_64only-vpn-nb2}
EXPECTED_SHA256=${OMNI_TRANSLATOR_SHA256:-a2b83a2dd8d2c642f3fce1cce5c894ec77ba6cf74b81aa32f5135715ec59105e}
CONTEXT="$ROOT/build"

[[ -f "$ARCHIVE" ]]
actual=$(sha256sum "$ARCHIVE" | cut -d' ' -f1)
[[ "$actual" == "$EXPECTED_SHA256" ]]

rm -rf "$CONTEXT"
install -d -m 0750 "$CONTEXT"
cp "$ARCHIVE" "$CONTEXT/native-bridge.tar"
cat > "$CONTEXT/Dockerfile" <<EOF
FROM $BASE_IMAGE
ADD native-bridge.tar /
LABEL com.realomni.native-bridge="libndk_translation-api35-r09" \
      com.realomni.native-bridge.sha256="$EXPECTED_SHA256"
EOF

docker build --pull=false -t "$TARGET_IMAGE" "$CONTEXT"
image_id=$(docker image inspect -f '{{.Id}}' "$TARGET_IMAGE")
label=$(docker image inspect -f '{{index .Config.Labels "com.realomni.native-bridge"}}' "$TARGET_IMAGE")
[[ "$label" == libndk_translation-api35-r09 ]]

echo "BASE_IMAGE=$BASE_IMAGE"
echo "TARGET_IMAGE=$TARGET_IMAGE"
echo "TARGET_IMAGE_ID=$image_id"
echo "TRANSLATOR_SHA256=$actual"
echo 'NATIVE_BRIDGE_IMAGE_BUILD=ok'
