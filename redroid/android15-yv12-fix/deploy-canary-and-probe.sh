#!/usr/bin/env bash
set -euo pipefail

container=omni-device-15-canary
image=${OMNI_TARGET_IMAGE:-omni-redroid:15.0.0_64only-vpn-nb2-yv12fix1}
data_dir=/srv/redroid/device-15-canary
checkpoint_root=/srv/redroid/baselines/canary-checkpoints
stamp=$(date -u +%Y%m%dT%H%M%SZ)
checkpoint=$checkpoint_root/android15-canary-pre-yv12fix-$stamp.tar.zst
old=${container}-pre-yv12fix-$stamp
guard=omni-device-15-canary-vpn-guard.service
bridge=omni-device-15-canary-adb-bridge.service
new_started=false
old_renamed=false
services_stopped=false
paused=false

[[ "$data_dir" == /srv/redroid/device-15-canary ]]
[[ "$checkpoint_root" == /srv/redroid/baselines/canary-checkpoints ]]
[[ "$(docker inspect -f '{{.State.Status}}' "$container")" == running ]]
[[ "$(docker exec "$container" settings get secure always_on_vpn_lockdown | tr -d '\r')" == 1 ]]
[[ -z "$(docker exec "$container" pidof com.zhiliaoapp.musically 2>/dev/null || true)" ]]
[[ -z "$(docker exec "$container" pidof com.instagram.android 2>/dev/null || true)" ]]
label=$(docker image inspect -f '{{index .Config.Labels "com.realomni.android15-yv12-workaround"}}' "$image")
[[ "$label" == surfaceflinger-nonfatal-invalid-texture ]]

rollback() {
  status=$?
  if [[ $status -eq 0 ]]; then return; fi
  echo "ROLLBACK_TRIGGERED=exit_$status"
  if [[ "$paused" == true ]]; then docker unpause "$container" >/dev/null 2>&1 || true; fi
  if [[ "$new_started" == true ]]; then docker rm -f "$container" >/dev/null 2>&1 || true; fi
  if [[ "$old_renamed" == true ]]; then
    docker rename "$old" "$container" >/dev/null
    docker start "$container" >/dev/null
  fi
  if [[ "$services_stopped" == true ]]; then
    sudo systemctl start "$bridge" "$guard" >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap rollback EXIT

sudo install -d -m 0700 -o "$(id -u)" -g "$(id -g)" "$checkpoint_root"
docker pause "$container" >/dev/null
paused=true
sudo tar -C "$data_dir" -cf - . | zstd -T2 -1 -q -o "$checkpoint"
docker unpause "$container" >/dev/null
paused=false
sha256sum "$checkpoint" > "$checkpoint.sha256"
zstd -tq "$checkpoint"
echo "CHECKPOINT=$checkpoint"

sudo systemctl stop "$guard" "$bridge"
services_stopped=true
docker stop -t 20 "$container" >/dev/null
docker rename "$container" "$old"
old_renamed=true

docker run -d \
  --privileged \
  --name "$container" \
  --restart unless-stopped \
  -v "$data_dir:/data" \
  -p 127.0.0.1:5560:5555 \
  "$image" \
  androidboot.redroid_width=720 \
  androidboot.redroid_height=1280 \
  androidboot.redroid_dpi=320 \
  androidboot.redroid_fps=30 \
  androidboot.use_memfd=1 \
  ro.enable.native.bridge.exec=1 \
  ro.dalvik.vm.isa.arm64=x86_64 \
  ro.dalvik.vm.native.bridge=libndk_translation.so \
  ro.ndk_translation.version=0.2.3 >/dev/null
new_started=true

booted=false
for ((i=1; i<=90; i++)); do
  if [[ "$(docker exec "$container" getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == 1 ]]; then
    booted=true
    echo "ANDROID_BOOT_WAIT_SECONDS=$((i * 2))"
    break
  fi
  sleep 2
done
[[ "$booted" == true ]]
[[ "$(docker exec "$container" getprop ro.dalvik.vm.native.bridge | tr -d '\r')" == libndk_translation.so ]]
[[ "$(docker exec "$container" settings get secure always_on_vpn_lockdown | tr -d '\r')" == 1 ]]

sudo systemctl start "$bridge" "$guard"
services_stopped=false
sleep 20
OMNI_ASSIGNMENT_ID=32 OMNI_PROXY_ID=50 OMNI_EXPECTED_EXIT_IP=72.1.182.188 \
  /usr/local/bin/verify-active-canary.sh

OMNI_EVIDENCE_PREFIX=omni-a2-yv12fix \
  bash /tmp/android15-yv12-fix/capture-runtime-evidence.sh
cat /var/tmp/omni-a2-yv12fix-state.log
before=$(sed -n 's/^SYSTEM_SERVER_BEFORE=//p' /var/tmp/omni-a2-yv12fix-state.log)
after=$(sed -n 's/^SYSTEM_SERVER_AFTER=//p' /var/tmp/omni-a2-yv12fix-state.log)
app=$(sed -n 's/^APP_PID_AFTER_55S=//p' /var/tmp/omni-a2-yv12fix-state.log)
[[ -n "$before" && "$before" == "$after" ]]
[[ -n "$app" && "$app" != none ]]
if grep -q 'Fatal signal 6.*surfaceflinger' /var/tmp/omni-a2-yv12fix-logcat.log; then
  echo FAILED=surfaceflinger_still_aborted
  exit 1
fi
docker exec "$container" screencap -p > /tmp/a2-yv12fix-proof.png
docker exec "$container" am force-stop com.zhiliaoapp.musically >/dev/null 2>&1 || true
docker exec "$container" am force-stop com.instagram.android >/dev/null 2>&1 || true

trap - EXIT
echo "OLD_CONTAINER=$old"
echo "ACTIVE_IMAGE=$(docker inspect -f '{{.Config.Image}}' "$container")"
echo "SURFACEFLINGER_SHA256=$(docker exec "$container" sha256sum /system/bin/surfaceflinger | cut -d' ' -f1)"
echo DEPLOY_ANDROID15_YV12_FIX=ok
