#!/usr/bin/env bash
set -euo pipefail

container=${OMNI_CONTAINER:-omni-device-15-canary}
serial=${OMNI_ADB_SERIAL:-127.0.0.1:5561}
extract_dir=${DUO_EXTRACT_DIR:?Set DUO_EXTRACT_DIR to a verified profile directory.}
profile_name=${OMNI_PROFILE_NAME:?Set OMNI_PROFILE_NAME, for example A2.}
packages_csv=${OMNI_PROFILE_PACKAGES:-com.zhiliaoapp.musically,com.instagram.android}
runtime_root=/srv/redroid/account-profiles/runtime
checkpoint_root=/srv/redroid/account-profiles/checkpoints
stamp=$(date -u +%Y%m%dT%H%M%SZ)

archive="$extract_dir/app-profiles.tar.gz"
[[ -f "$archive" && -f "$extract_dir/SHA256SUMS" ]]
(cd "$extract_dir" && sha256sum -c SHA256SUMS >/dev/null)
gzip -t "$archive"
[[ "$(docker inspect -f '{{.State.Status}}' "$container")" == running ]]
[[ "$(adb -s "$serial" get-state 2>/dev/null)" == device ]]
[[ "$(docker exec "$container" settings get secure always_on_vpn_lockdown | tr -d '\r')" == 1 ]]

IFS=',' read -r -a packages <<< "$packages_csv"
for package in "${packages[@]}"; do
  source_file="$extract_dir/package-${package}.txt"
  [[ -f "$source_file" ]]
  source_version=$(sed -n 's/.*versionCode=\([0-9]*\).*/\1/p' "$source_file" | head -1 | tr -d '\r')
  target_version=$(adb -s "$serial" shell dumpsys package "$package" \
    | sed -n 's/.*versionCode=\([0-9]*\).*/\1/p' | head -1 | tr -d '\r')
  [[ -n "$source_version" && -n "$target_version" ]]
  if [[ "$source_version" != "$target_version" ]]; then
    echo "FAILED=version_mismatch package=$package source=$source_version target=$target_version"
    exit 1
  fi
  echo "VERSION_MATCH=$package:$source_version"
done

sudo install -d -m 0700 -o "$(id -u)" -g "$(id -g)" "$runtime_root" "$checkpoint_root"
# Stop every selected app before taking a consistent checkpoint. A failed stop
# or missing credential-encrypted directory must prevent every pm clear.
for package in "${packages[@]}"; do
  docker exec "$container" am force-stop "$package"
done
paths=()
# Record how many regular files each package actually has on disk BEFORE capture.
# A never-used package (e.g. Instagram on a TikTok-only account) legitimately has
# zero data; the completeness gate below must not demand data that does not exist,
# but it MUST still fail when a package that DOES have on-disk data is missing
# from the checkpoint (that is the destructive-loss case the gate exists to stop).
declare -A disk_files=()
for package in "${packages[@]}"; do
  path="user/0/$package"
  if ! docker exec "$container" test -d "/data/$path" \
    || docker exec "$container" test -L "/data/$path"; then
    echo "FAILED=checkpoint_missing_app_data package=$package" >&2
    exit 1
  fi
  count=$(docker exec "$container" sh -c "find /data/$path -type f 2>/dev/null | wc -l" | tr -d '\r' | tr -dc '0-9')
  disk_files["$package"]="${count:-0}"
  paths+=("$path")
  for path in "user_de/0/$package" "misc/profiles/cur/0/$package"; do
    if docker exec "$container" test -e "/data/$path"; then paths+=("$path"); fi
  done
done
docker exec "$container" sync

# /data/user/0 can be an absolute Android symlink: resolve it in the same
# container namespace used by restore, never through the host bind mount.
# mktemp creates the backup with mode 0600 before any account bytes are written.
checkpoint=$(mktemp "$checkpoint_root/${container}-pre-${profile_name}-${stamp}-XXXXXX.tar.gz")
# Live apps leave unix sockets/FIFOs in their data dirs (e.g. TikTok's
# files/socket_pipe). Toybox tar cannot archive type 140000 and aborts the
# whole capture. They are runtime IPC state, not account data: exclude them
# from the checkpoint. Discovery runs per capture path inside the container;
# the exclude list lives in the container's own tmp and is removed after.
exclude_file=/data/local/tmp/omni-checkpoint-exclude-$$.txt
if docker exec "$container" sh -c \
  "find $(printf '/data/%s ' "${paths[@]}") \\( -type s -o -type p \\) 2>/dev/null | sed 's#^/data/##' > $exclude_file"; then
  exclude_args=(-X "$exclude_file")
else
  exclude_args=()
fi
if ! docker exec "$container" tar -C /data "${exclude_args[@]}" -cf - "${paths[@]}" | gzip > "$checkpoint"; then
  docker exec "$container" rm -f "$exclude_file" >/dev/null 2>&1 || true
  echo "FAILED=checkpoint_capture checkpoint=$checkpoint" >&2
  exit 1
fi
docker exec "$container" rm -f "$exclude_file" >/dev/null 2>&1 || true
if ! checkpoint_members=$(gzip -dc "$checkpoint" | tar -tf -); then
  echo "FAILED=checkpoint_invalid checkpoint=$checkpoint" >&2
  exit 1
fi
for package in "${packages[@]}"; do
  root="user/0/$package/"
  has_directory=false
  has_data=false
  while IFS= read -r member; do
    if [[ "$member" == "$root" ]]; then has_directory=true; fi
    if [[ "$member" == "$root"* && "$member" != */ ]]; then has_data=true; fi
  done <<< "$checkpoint_members"
  # A package with zero regular files on disk (never-used app on this account)
  # cannot lose data, so its directory alone satisfies the gate. A package that
  # DID have on-disk data must have that data in the checkpoint or we refuse to
  # pm clear it — that is the destructive-loss case this gate exists to stop.
  if [[ "${disk_files[$package]:-0}" == 0 ]]; then
    if [[ "$has_directory" != true ]]; then
      echo "FAILED=checkpoint_incomplete package=$package checkpoint=$checkpoint" >&2
      exit 1
    fi
    echo "CHECKPOINT_EMPTY_PACKAGE_OK=$package"
  elif [[ "$has_directory" != true || "$has_data" != true ]]; then
    echo "FAILED=checkpoint_incomplete package=$package checkpoint=$checkpoint" >&2
    exit 1
  fi
done
(umask 077; sha256sum "$checkpoint" > "$checkpoint.sha256")

for package in "${packages[@]}"; do
  docker exec "$container" pm clear "$package" >/dev/null
done

members=()
for package in "${packages[@]}"; do
  members+=("user/0/$package" "user_de/0/$package" "misc/profiles/cur/0/$package")
done
# Android 12 images use toybox tar, which does not implement GNU tar's
# --selinux/--numeric-owner flags. Extraction runs as root; the explicit UID
# repair and restorecon pass below establish the correct runtime ownership and
# labels on every restored package path.
gzip -dc "$archive" | docker exec -i "$container" tar -C /data -xf - "${members[@]}"

for package in "${packages[@]}"; do
  # Device-specific render/JIT caches are not portable account state. DuoPlus
  # generated these on a different Android/GPU/ABI stack; retaining them can
  # crash translated social apps after an otherwise valid session restore.
  # Credentials, cookies, preferences, databases and normal files remain.
  root="/data/user/0/$package"
  for disposable in \
    "$root/cache" \
    "$root/code_cache" \
    "$root/files/.msm_cache" \
    "$root/app_webview/Default/GPUCache" \
    "$root/app_webview/Default/Code Cache" \
    "$root/app_webview/GPUCache"; do
    docker exec "$container" rm -rf "$disposable"
  done

  uid=$(docker exec "$container" cmd package list packages -U "$package" \
    | tr -d '\r' | sed -n 's/.* uid://p' | head -1)
  [[ "$uid" =~ ^[0-9]+$ ]]
  docker exec "$container" mkdir -p "$root/cache" "$root/code_cache"
  for path in "/data/user/0/$package" "/data/user_de/0/$package" "/data/misc/profiles/cur/0/$package"; do
    if docker exec "$container" test -e "$path"; then
      docker exec "$container" chown -R "$uid:$uid" "$path"
      docker exec "$container" restorecon -RF "$path" >/dev/null 2>&1 || true
    fi
  done
done
docker exec "$container" sync

cat > "$runtime_root/${container}-current.txt" <<EOF
profile=$profile_name
extractDir=$extract_dir
loadedAt=$(date -u +%Y-%m-%dT%H:%M:%SZ)
packages=$packages_csv
checkpoint=$checkpoint
EOF
chmod 0600 "$runtime_root/${container}-current.txt"

echo "PROFILE=$profile_name"
echo "CHECKPOINT=$checkpoint"
echo "VPN_LOCKDOWN=1"
echo 'PROFILE_LOAD=ok'
