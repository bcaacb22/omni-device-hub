#!/usr/bin/env bash
# Read-only runtime report used to reproduce the pilot as device 2.

set -euo pipefail

container=${OMNI_CONTAINER:-omni-device-1}

docker inspect "$container" >/dev/null 2>&1 || {
  echo "FAILED=container_missing"
  exit 1
}

echo "CONTAINER=$container"
docker inspect --format 'IMAGE={{.Config.Image}}' "$container"
docker inspect --format 'RESTART_POLICY={{.HostConfig.RestartPolicy.Name}}' "$container"
docker inspect --format 'PRIVILEGED={{.HostConfig.Privileged}}' "$container"
docker inspect --format 'BINDS={{json .HostConfig.Binds}}' "$container"
docker inspect --format 'PORT_BINDINGS={{json .HostConfig.PortBindings}}' "$container"
docker inspect --format 'CMD={{json .Config.Cmd}}' "$container"
echo "INSPECT_RESULT=ok"
