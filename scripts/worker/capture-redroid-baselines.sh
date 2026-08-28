#!/usr/bin/env bash
set -euo pipefail

stamp="${1:-$(date -u +%Y%m%dT%H%M%SZ)}"
baseline_root="/srv/redroid/baselines/${stamp}"

containers=(omni-device-1 omni-device-2 omni-device-15-canary)
data_names=(device-1 device-2 device-15-canary)
images=(
  redroid/redroid:12.0.0_64only-latest
  omni-redroid:12.0.0_64only-vpn1
  redroid/redroid:15.0.0_64only-latest
)
archive_names=(
  android12-stock-image.tar
  android12-omni-vpn1-image.tar
  android15-stock-image.tar
)

if sudo test -e "$baseline_root"; then
  echo "FAILED=baseline_already_exists"
  exit 1
fi

for container in "${containers[@]}"; do
  docker container inspect "$container" >/dev/null
  if [ "$(docker inspect -f '{{.State.Status}}' "$container")" != running ]; then
    echo "FAILED=${container}_not_running"
    exit 1
  fi
done
for image in "${images[@]}"; do
  docker image inspect "$image" >/dev/null
done

sudo install -d -m 0750 "$baseline_root"
manifest="$baseline_root/manifest.txt"

{
  echo "BASELINE_CREATED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "HOST=$(hostname)"
  echo "KERNEL=$(uname -r)"
  echo "DOCKER=$(docker --version)"
  echo
  echo "[containers]"
  for container in "${containers[@]}"; do
    docker inspect "$container" --format '{{.Name}}|image={{.Config.Image}}|image_id={{.Image}}|started={{.State.StartedAt}}|restart={{.HostConfig.RestartPolicy.Name}}|mounts={{range .Mounts}}{{.Source}}->{{.Destination}};{{end}}'
    docker exec "$container" sh -c 'echo "android=$(getprop ro.build.version.release)|sdk=$(getprop ro.build.version.sdk)|patch=$(getprop ro.build.version.security_patch)|fingerprint=$(getprop ro.build.fingerprint)"'
  done
  echo
  echo "[images]"
  for image in "${images[@]}"; do
    docker image inspect "$image" --format '{{index .RepoTags 0}}|id={{.Id}}|created={{.Created}}|size={{.Size}}|digests={{json .RepoDigests}}'
  done
} | sudo tee "$manifest" >/dev/null

echo "BASELINE_ROOT=$baseline_root"
echo "SAVING_DOCKER_IMAGES=true"
for index in "${!images[@]}"; do
  image="${images[$index]}"
  archive="$baseline_root/${archive_names[$index]}"
  echo "IMAGE_SAVE_START=$image"
  sudo docker image save -o "$archive" "$image"
  echo "IMAGE_SAVE_DONE=$archive"
done

paused=""
resume_if_needed() {
  if [ -n "$paused" ]; then
    docker unpause "$paused" >/dev/null 2>&1 || true
    paused=""
  fi
}
trap resume_if_needed EXIT

echo "SAVING_DATA_SNAPSHOTS=true"
for index in "${!containers[@]}"; do
  container="${containers[$index]}"
  data_name="${data_names[$index]}"
  archive="$baseline_root/${data_name}-data.tar"
  docker exec "$container" sync
  docker pause "$container" >/dev/null
  paused="$container"
  sudo tar --numeric-owner --xattrs --acls -C /srv/redroid -cf "$archive" "$data_name"
  docker unpause "$container" >/dev/null
  paused=""
  echo "DATA_SAVE_DONE=$archive"
done
trap - EXIT

echo "CALCULATING_SHA256=true"
sudo sha256sum "$baseline_root"/*.tar | sudo tee "$baseline_root/SHA256SUMS" >/dev/null
sudo chmod 0640 "$baseline_root"/manifest.txt "$baseline_root"/SHA256SUMS "$baseline_root"/*.tar

echo "BASELINE_FILES"
sudo find "$baseline_root" -maxdepth 1 -type f -printf '%f|%s bytes\n' | sort
echo "CONTAINER_STATE"
for container in "${containers[@]}"; do
  echo "$container|$(docker inspect -f '{{.State.Status}}' "$container")|restarts=$(docker inspect -f '{{.RestartCount}}' "$container")|boot=$(docker exec "$container" getprop sys.boot_completed)"
done
echo "BASELINE_RESULT=ok"
