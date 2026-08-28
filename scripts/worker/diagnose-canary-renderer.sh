#!/usr/bin/env bash
set -u

container=${OMNI_CONTAINER:-omni-device-15-canary}
log=${OMNI_LOG:-/var/tmp/omni-a2-stability-second-logcat.log}

echo '---- container ----'
docker inspect "$container" --format 'ENV={{json .Config.Env}} DEVICES={{json .HostConfig.Devices}} BINDS={{json .HostConfig.Binds}}'
echo '---- graphics properties ----'
docker exec "$container" sh -c 'getprop | grep -E "egl|gralloc|hwui|render|angle|vulkan|redroid"' || true
echo '---- tombstones ----'
docker exec "$container" sh -c 'ls -lt /data/tombstones 2>/dev/null | head' || true
echo '---- surfaceflinger crash window ----'
grep -n -B40 -A100 'Fatal signal 6.*surfaceflinger' "$log" | head -180 || true
echo DIAGNOSE_CANARY_RENDERER=done
