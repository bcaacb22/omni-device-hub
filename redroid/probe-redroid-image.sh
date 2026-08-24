#!/usr/bin/env bash
# Proves a freshly created container from the RealOmni image gets the VpnService
# prerequisites at boot, with no manual post-start fixes.
#
# Uses a throwaway container and a throwaway data directory, then removes both.
# Never touches omni-device-1 and never registers anything in the Hub inventory.

set -uo pipefail

IMAGE=${OMNI_REDROID_IMAGE:-omni-redroid:12.0.0_64only-vpn1}
NAME=${OMNI_PROBE_NAME:-omni-redroid-probe}
DATA_DIR=${OMNI_PROBE_DATA:-/srv/redroid/.probe-$$}
BOOT_TIMEOUT=${OMNI_PROBE_BOOT_TIMEOUT:-240}

fail() { echo "FAILED=$1"; cleanup; exit 1; }

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1
  sudo rm -rf "$DATA_DIR"
  echo "PROBE_CLEANED_UP=true"
}
trap cleanup EXIT

docker image inspect "$IMAGE" >/dev/null 2>&1 || fail "image_missing"
docker rm -f "$NAME" >/dev/null 2>&1
sudo mkdir -p "$DATA_DIR"

# No published port: the probe never needs to be reachable off-host.
docker run -d --name "$NAME" --privileged --security-opt label=disable \
  -v "$DATA_DIR:/data" "$IMAGE" \
  androidboot.redroid_width=720 androidboot.redroid_height=1280 \
  androidboot.redroid_dpi=320 androidboot.redroid_fps=30 androidboot.use_memfd=1 >/dev/null \
  || fail "probe_container_start_failed"
echo "PROBE_CONTAINER_STARTED=true"

waited=0
while [ "$waited" -lt "$BOOT_TIMEOUT" ]; do
  if [ "$(docker exec "$NAME" getprop sys.boot_completed 2>/dev/null | tr -d '\r\n')" = 1 ]; then
    break
  fi
  sleep 5
  waited=$((waited + 5))
done
echo "PROBE_BOOT_WAIT_SECONDS=$waited"
[ "$(docker exec "$NAME" getprop sys.boot_completed 2>/dev/null | tr -d '\r\n')" = 1 ] || fail "probe_did_not_boot"
echo "PROBE_BOOT_COMPLETED=1"

tun_target=$(docker exec "$NAME" readlink /dev/tun 2>/dev/null | tr -d '\r\n')
echo "PROBE_DEV_TUN_TARGET=${tun_target:-absent}"
[ "$tun_target" = /dev/net/tun ] || fail "dev_tun_symlink_missing_from_image"

for scope in all default eth0; do
  value=$(docker exec "$NAME" cat "/proc/sys/net/ipv4/conf/$scope/rp_filter" 2>/dev/null | tr -d '\r\n')
  echo "PROBE_RP_FILTER_${scope}=${value:-unreadable}"
  [ "$value" = 0 ] || fail "rp_filter_not_zero_${scope}"
done

echo "PROBE_FRAGMENT_SHA256=$(docker exec "$NAME" sha256sum /vendor/etc/init/omni-vpn-compat.rc 2>/dev/null | awk '{print $1}')"
echo "PROBE_TOUCHED_PILOT=false"
echo "PROBE_RESULT=ok"
