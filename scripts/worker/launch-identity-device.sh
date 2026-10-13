#!/usr/bin/env bash
# Launch one RealOmni phone (vessel) from the identity image.
#
# The image carries the shared phone identity (Pixel 6 / Android 15). Everything
# unique to a profile is passed here: its serial and its persistent data directory.
#
# ro.hardware is spoofed via androidboot.hardware, which requires --entrypoint /init
# and requires the HAL modules to exist under the spoofed name (the image provides
# them). The ro.hardware.<subsystem> props are pinned to ReDroid's real
# implementations so the graphics stack keeps resolving.
#
# Usage: launch-identity-device.sh <device-name> <serial> [adb-port]
set -euo pipefail

NAME=${1:?usage: launch-identity-device.sh <device-name> <serial> [adb-port]}
SERIAL=${2:?serial required}
ADB_PORT=${3:-}
IMAGE=${OMNI_IDENTITY_IMAGE:-omni-redroid:15-pixel6}
DATA_ROOT=${OMNI_REDROID_DATA_ROOT:-/srv/redroid}
DATA_DIR="$DATA_ROOT/$NAME"
HERE=$(cd "$(dirname "$0")" && pwd)

fail() { echo "FAILED=$1" >&2; exit 1; }
[[ "$NAME"   =~ ^[a-z0-9][a-z0-9_-]*$ ]] || fail "bad_device_name"
[[ "$SERIAL" =~ ^[A-Za-z0-9]{6,32}$   ]] || fail "bad_serial"
# A persistent workload must never start on the unguarded default bridge.
python3 "$HERE/omni-host-guard.py" check "$NAME" "${PROXY_IP:?}" "${PROXY_PORT:?}" || fail "host_guard_not_ready"
cleanup() {
  rc=$?
  if [[ "$rc" != 0 ]]; then docker stop -t 2 "$NAME" >/dev/null 2>&1 || :; fi
}
trap cleanup EXIT
docker image inspect "$IMAGE" >/dev/null 2>&1 || fail "identity_image_missing:$IMAGE"
mountpoint -q /dev/binderfs || fail "binderfs_not_mounted"

SPOOF_HW=$(docker image inspect -f '{{index .Config.Labels "com.realomni.spoof-hardware"}}' "$IMAGE")
[[ -n "$SPOOF_HW" ]] || fail "image_missing_spoof_hardware_label"

# Screen geometry comes from the identity spec; a Pixel 6 is 1080x2400 @ 420dpi.
W=${OMNI_SCREEN_W:-1080}; H=${OMNI_SCREEN_H:-2400}; DPI=${OMNI_SCREEN_DPI:-420}

sudo install -d -m 0755 "$DATA_DIR"
docker rm -f "$NAME" >/dev/null 2>&1 || true

PORT_ARGS=()
[[ -n "$ADB_PORT" ]] && PORT_ARGS=(-p "127.0.0.1:$ADB_PORT:5555")

# x86_64 hosts run the ARM-only app payloads through libndk_translation (baked
# into the nb2 image layer). ARM hosts need none of this — native.bridge stays 0.
X86_ARGS=()
if [[ "$(uname -m)" == "x86_64" ]]; then
  X86_ARGS=(
    ro.enable.native.bridge.exec=1
    ro.dalvik.vm.isa.arm64=x86_64
    ro.dalvik.vm.native.bridge=libndk_translation.so
    ro.ndk_translation.version=0.2.3
    ro.product.cpu.abilist=arm64-v8a,x86_64
    ro.product.cpu.abilist64=arm64-v8a,x86_64
    ro.product.cpu.abi=arm64-v8a
    androidboot.redroid_gpu_mode=guest
  )
fi

docker run -d --privileged --entrypoint /init \
  --name "$NAME" \
  --restart no \
  --network "$NAME" \
  -v "$DATA_DIR:/data" \
  "${PORT_ARGS[@]}" \
  "$IMAGE" \
  ${X86_ARGS[@]+"${X86_ARGS[@]}"} \
  "androidboot.hardware=$SPOOF_HW" \
  "androidboot.redroid_width=$W" \
  "androidboot.redroid_height=$H" \
  "androidboot.redroid_dpi=$DPI" \
  androidboot.redroid_fps=30 \
  androidboot.use_memfd=1 \
  ro.hardware.gralloc=redroid \
  ro.hardware.egl=angle \
  ro.hardware.vulkan=pastel \
  "ro.serialno=$SERIAL" >/dev/null || fail "docker_run"

booted=no
for i in $(seq 1 60); do
  if [[ "$(docker exec "$NAME" getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == "1" ]]; then
    booted=yes; echo "BOOT_SECONDS=$((i * 3))"; break
  fi
  sleep 3
done
[[ "$booted" == yes ]] || { echo "SF=$(docker exec "$NAME" getprop init.svc.surfaceflinger 2>/dev/null)"; fail "boot_timeout"; }

# Fail closed on identity: a vessel that does not present the expected phone must
# not be handed a profile.
model=$(docker exec "$NAME" getprop ro.product.model | tr -d '\r')
hw=$(docker exec "$NAME" getprop ro.hardware | tr -d '\r')
tags=$(docker exec "$NAME" getprop ro.build.tags | tr -d '\r')
got_serial=$(docker exec "$NAME" getprop ro.serialno | tr -d '\r')
echo "DEVICE=$NAME MODEL=$model HARDWARE=$hw TAGS=$tags SERIAL=$got_serial"
[[ "$hw"         == "$SPOOF_HW"     ]] || fail "hardware_mismatch:$hw"
[[ "$tags"       == "release-keys"  ]] || fail "build_tags_mismatch:$tags"
[[ "$got_serial" == "$SERIAL"       ]] || fail "serial_mismatch:$got_serial"
[[ "$model"      != *redroid*       ]] || fail "model_not_spoofed:$model"

# VpnService prerequisites for Super Proxy lockdown.
tun=$(docker exec "$NAME" sh -c 'ls -l /dev/tun 2>/dev/null | head -1' || true)
rp=$(docker exec "$NAME" cat /proc/sys/net/ipv4/conf/all/rp_filter 2>/dev/null | tr -d '\r')
echo "DEV_TUN=${tun:-absent} RP_FILTER=$rp"
[[ -n "$tun" ]] || fail "dev_tun_missing"
[[ "$rp" == "0" ]] || fail "rp_filter_not_zero:$rp"

echo "SF=$(docker exec "$NAME" getprop init.svc.surfaceflinger | tr -d '\r') ZYGOTE=$(docker exec "$NAME" getprop init.svc.zygote | tr -d '\r')"
echo "LAUNCH_IDENTITY_DEVICE=ok"
