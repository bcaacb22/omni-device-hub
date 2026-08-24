#!/usr/bin/env bash
# Builds the reproducible RealOmni ReDroid image on the GCP worker.
# Only adds a small init fragment on top of the pinned upstream base image.

set -euo pipefail

CONTEXT_DIR=$(cd "$(dirname "$0")" && pwd)
BASE_IMAGE=${OMNI_REDROID_BASE:-redroid/redroid:12.0.0_64only-latest}
IMAGE=${OMNI_REDROID_IMAGE:-omni-redroid:12.0.0_64only-vpn1}
TARGET_RC=/vendor/etc/init/omni-vpn-compat.rc
FRAGMENT="$CONTEXT_DIR/omni-vpn-compat.rc"

fail() { echo "FAILED=$1"; exit 1; }

[ -f "$CONTEXT_DIR/Dockerfile" ] || fail "missing_dockerfile"
[ -f "$FRAGMENT" ] || fail "missing_init_fragment"

# The legacy builder takes modes from the build context, and a 0664 fragment was
# observed not to apply. Force 0644 before building.
chmod 0644 "$FRAGMENT" "$CONTEXT_DIR/Dockerfile"
echo "FRAGMENT_MODE=$(stat -c '%a' "$FRAGMENT")"
echo "FRAGMENT_SHA256=$(sha256sum "$FRAGMENT" | awk '{print $1}')"
grep -q 'sys.boot_completed=1' "$FRAGMENT" || fail "fragment_missing_late_trigger"

echo "BASE_IMAGE=$BASE_IMAGE"
docker image inspect "$BASE_IMAGE" >/dev/null 2>&1 || docker pull "$BASE_IMAGE"
echo "BASE_IMAGE_ID=$(docker image inspect -f '{{.Id}}' "$BASE_IMAGE")"

docker build --build-arg "REDROID_BASE=$BASE_IMAGE" -t "$IMAGE" "$CONTEXT_DIR" >/dev/null
echo "IMAGE=$IMAGE"
echo "IMAGE_ID=$(docker image inspect -f '{{.Id}}' "$IMAGE")"
echo "IMAGE_VPN_COMPAT_LABEL=$(docker image inspect -f '{{index .Config.Labels "com.realomni.vpn-compat"}}' "$IMAGE")"

# Confirm the fragment is in the image with the right mode, not just in the context.
# A ReDroid image cannot run a bare command without its init, so extract it from a
# created-but-never-started container.
verify_id=$(docker create "$IMAGE" 2>/dev/null) || fail "verification_container_create_failed"
baked=$(mktemp)
docker cp "$verify_id:$TARGET_RC" "$baked" >/dev/null 2>&1 || {
  docker rm -f "$verify_id" >/dev/null 2>&1; rm -f "$baked"; fail "baked_fragment_missing"
}
docker rm -f "$verify_id" >/dev/null 2>&1
echo "BAKED_FRAGMENT_SHA256=$(sha256sum "$baked" | awk '{print $1}')"
[ "$(sha256sum "$baked" | awk '{print $1}')" = "$(sha256sum "$FRAGMENT" | awk '{print $1}')" ] \
  || { rm -f "$baked"; fail "baked_fragment_sha_mismatch"; }
rm -f "$baked"
echo "BUILD_RESULT=ok"
