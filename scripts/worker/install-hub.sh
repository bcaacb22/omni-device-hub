#!/usr/bin/env bash
# Install Omni Device Hub on the GCP worker as a loopback-only systemd service.
# Does not open firewall ports, weaken VPN lockdown, or restart the VM.
#
# Expected payload layout (scp'd to the worker):
#   <payload>/hub/                 Hub code (no data directory)
#   <payload>/data/                omni-inventory.db and inventory-secret.key
#   <payload>/scripts/worker/      this script, omni-hub.service, omni-hub-start.sh
#
# Prints non-secret verification lines only. The encryption key is never read here.

set -euo pipefail

SOURCE_DIR=$(cd "$(dirname "$0")" && pwd)
PAYLOAD_DIR=${OMNI_PAYLOAD_DIR:-$(cd "$SOURCE_DIR/../.." && pwd)}
HUB_CODE_DIR=${OMNI_HUB_CODE_DIR:-/opt/omni-device-hub/hub}
HUB_DATA_DIR=${OMNI_HUB_DATA_DIR:-/var/lib/omni-hub}
OWNER_DATA_DIR=${OMNI_OWNER_DATA_DIR:-/var/lib/omni-owner-room}
HUB_USER=omni-hub
HUB_PORT=${OMNI_HUB_PORT:-3036}
NODE_VERSION=${OMNI_NODE_VERSION:-24.15.0}
NODE_PREFIX=/usr/local/lib/nodejs

fail() { echo "FAILED=$1"; exit 1; }

sudo_ok() { sudo -n true >/dev/null 2>&1 || fail "sudo_required"; }

# ---------------------------------------------------------------- preflight

sudo_ok
[ -d "$PAYLOAD_DIR/hub" ] || fail "payload_missing_hub_code"
[ -f "$PAYLOAD_DIR/hub/server.mjs" ] || fail "payload_missing_server_mjs"
[ -f "$SOURCE_DIR/omni-hub.service" ] || fail "payload_missing_unit"
[ -f "$SOURCE_DIR/omni-hub-start.sh" ] || fail "payload_missing_start_script"

for asset in "$SOURCE_DIR/omni-hub.service" "$SOURCE_DIR/omni-hub-start.sh"; do
  if grep -q "$(printf '\r')" "$asset"; then fail "crlf_in_$(basename "$asset")"; fi
done
echo "PAYLOAD_LINE_ENDINGS=lf"
echo "PAYLOAD_DIR=$PAYLOAD_DIR"

command -v adb >/dev/null 2>&1 || fail "adb_missing_on_worker"
echo "ADB_PATH=$(command -v adb)"
ARCH=$(uname -m)
echo "ARCH=$ARCH"
# Node dist naming per architecture. ARM64 is a first-class target: the ARM
# vessel host (worker-2) runs the same hub as the x86 host (provision-arm-worker.sh
# documents why ARM is required for the phones; the brain lives with the body).
case "$ARCH" in
  x86_64)  NODE_ARCH=linux-x64 ;;
  aarch64) NODE_ARCH=linux-arm64 ;;
  *) fail "unsupported_arch:$ARCH" ;;
esac

# ---------------------------------------------------------------- Node.js 24

node_ok() {
  local binary=$1
  [ -x "$binary" ] || return 1
  case "$("$binary" --version 2>/dev/null)" in
    v24.*) ;;
    *) return 1 ;;
  esac
  # node:sqlite backs the inventory store, so prove it is importable.
  "$binary" -e 'import("node:sqlite").then(m=>{if(!m.DatabaseSync)process.exit(1)}).catch(()=>process.exit(1))' >/dev/null 2>&1
}

if node_ok /usr/local/bin/node; then
  echo "NODE_ALREADY_PRESENT=$(/usr/local/bin/node --version)"
else
  tarball="node-v${NODE_VERSION}-${NODE_ARCH}.tar.xz"
  workdir=$(mktemp -d)
  trap 'rm -rf "$workdir"' EXIT
  echo "NODE_DOWNLOADING=v${NODE_VERSION}"
  curl -fsSL --retry 3 -o "$workdir/$tarball" "https://nodejs.org/dist/v${NODE_VERSION}/${tarball}" \
    || fail "node_download_failed"
  curl -fsSL --retry 3 -o "$workdir/SHASUMS256.txt" "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt" \
    || fail "node_checksum_download_failed"
  ( cd "$workdir" && grep " ${tarball}\$" SHASUMS256.txt | sha256sum -c - ) >/dev/null 2>&1 \
    || fail "node_checksum_mismatch"
  echo "NODE_CHECKSUM_VERIFIED=true"
  sudo mkdir -p "$NODE_PREFIX"
  sudo tar -xJf "$workdir/$tarball" -C "$NODE_PREFIX"
  for binary in node npm npx; do
    if [ -e "$NODE_PREFIX/node-v${NODE_VERSION}-${NODE_ARCH}/bin/$binary" ]; then
      sudo ln -sfn "$NODE_PREFIX/node-v${NODE_VERSION}-${NODE_ARCH}/bin/$binary" "/usr/local/bin/$binary"
    fi
  done
  node_ok /usr/local/bin/node || fail "node_install_verification_failed"
  echo "NODE_INSTALLED=$(/usr/local/bin/node --version)"
fi

# ---------------------------------------------------------------- service account

if id -u "$HUB_USER" >/dev/null 2>&1; then
  echo "HUB_USER_EXISTS=true"
else
  sudo useradd --system --home-dir "$HUB_DATA_DIR" --create-home --shell /usr/sbin/nologin "$HUB_USER" \
    || fail "useradd_failed"
  echo "HUB_USER_CREATED=true"
fi

# Container status and the ADB bridge both go through Docker.
if getent group docker >/dev/null 2>&1; then
  sudo usermod -aG docker "$HUB_USER" || fail "docker_group_failed"
  echo "HUB_USER_IN_DOCKER_GROUP=true"
else
  fail "docker_group_missing"
fi

# ---------------------------------------------------------------- code + data

sudo mkdir -p "$HUB_CODE_DIR" "$HUB_DATA_DIR" "$HUB_DATA_DIR/backups" "$OWNER_DATA_DIR"
sudo rsync -a --delete --exclude 'data/' "$PAYLOAD_DIR/hub/" "$HUB_CODE_DIR/" || fail "code_sync_failed"
sudo chown -R root:root "$HUB_CODE_DIR"
sudo find "$HUB_CODE_DIR" -type d -exec chmod 0755 {} +
sudo find "$HUB_CODE_DIR" -type f -exec chmod 0644 {} +
echo "HUB_CODE_DIR=$HUB_CODE_DIR"
echo "HUB_CODE_FILE_COUNT=$(sudo find "$HUB_CODE_DIR" -type f | wc -l | tr -d ' ')"
[ -d "$HUB_CODE_DIR/data" ] && fail "code_dir_contains_data"

stamp=$(date -u +%Y%m%dT%H%M%SZ)
database_replaced=false

# Replacing data underneath a live process risks losing WAL-resident commits, so the
# service is stopped first whenever the payload actually carries data files.
if [ -f "$PAYLOAD_DIR/data/omni-inventory.db" ] || [ -f "$PAYLOAD_DIR/data/inventory-secret.key" ]; then
  if systemctl is-active --quiet omni-hub.service; then
    sudo systemctl stop omni-hub.service
    echo "HUB_STOPPED_FOR_DATA_INSTALL=true"
  fi
fi

install_data_file() {
  local source=$1 target=$2 mode=$3 label=$4
  # The data directory is 0750 omni-hub, so existence checks need root.
  if [ ! -f "$source" ]; then
    if sudo test -f "$target"; then
      echo "${label}=kept-existing"
      return 0
    fi
    fail "missing_${label}"
  fi
  if sudo test -f "$target"; then
    sudo cp -p "$target" "$HUB_DATA_DIR/backups/$(basename "$target").$stamp"
    echo "${label}_BACKED_UP=true"
  fi
  sudo install -o "$HUB_USER" -g "$HUB_USER" -m "$mode" "$source" "$target" || fail "install_${label}"
  echo "${label}=installed"
}

install_data_file "$PAYLOAD_DIR/data/omni-inventory.db" "$HUB_DATA_DIR/omni-inventory.db" 0640 DATABASE
[ -f "$PAYLOAD_DIR/data/omni-inventory.db" ] && database_replaced=true
install_data_file "$PAYLOAD_DIR/data/inventory-secret.key" "$HUB_DATA_DIR/inventory-secret.key" 0600 SECRET_KEY

# Only a freshly copied database can have stale sidecars from another host. Deleting
# them for a code-only deploy would discard commits the running Hub holds in its WAL.
if [ "$database_replaced" = true ]; then
  sudo rm -f "$HUB_DATA_DIR/omni-inventory.db-wal" "$HUB_DATA_DIR/omni-inventory.db-shm"
  echo "DATABASE_SIDECARS_RESET=true"
else
  echo "DATABASE_SIDECARS_PRESERVED=true"
fi
sudo chown -R "$HUB_USER:$HUB_USER" "$HUB_DATA_DIR"
sudo chmod 0750 "$HUB_DATA_DIR"
sudo chmod 0600 "$HUB_DATA_DIR/inventory-secret.key"
# ADR 001: the agent endpoint config (base_url/model/key_env) lives here on the
# worker; the API key comes from an env var injected via systemd drop-in.
# Permissions are tightened the same way the old agnes-api-key file was.
if sudo test -f "$HUB_DATA_DIR/hermes-agent-config.yaml"; then
  sudo chown "$HUB_USER:$HUB_USER" "$HUB_DATA_DIR/hermes-agent-config.yaml"
  sudo chmod 0600 "$HUB_DATA_DIR/hermes-agent-config.yaml"
fi

# Owner Room has its own credential boundary and database. The bootstrap hash is
# installed only on first setup; code-only deploys preserve the existing identity.
if [ -f "$PAYLOAD_DIR/owner-secrets/bootstrap.json" ]; then
  if ! sudo test -f "$OWNER_DATA_DIR/bootstrap.json"; then
    sudo install -o "$HUB_USER" -g "$HUB_USER" -m 0600 "$PAYLOAD_DIR/owner-secrets/bootstrap.json" "$OWNER_DATA_DIR/bootstrap.json"
    echo "OWNER_BOOTSTRAP=installed"
  else
    echo "OWNER_BOOTSTRAP=kept-existing"
  fi
elif sudo test -f "$OWNER_DATA_DIR/bootstrap.json"; then
  echo "OWNER_BOOTSTRAP=kept-existing"
elif [ -f "$HUB_CODE_DIR/owner/service.mjs" ]; then
  fail "missing_OWNER_BOOTSTRAP"
fi
sudo chown -R "$HUB_USER:$HUB_USER" "$OWNER_DATA_DIR"
sudo chmod 0750 "$OWNER_DATA_DIR"
sudo test ! -f "$OWNER_DATA_DIR/bootstrap.json" || sudo chmod 0600 "$OWNER_DATA_DIR/bootstrap.json"

# ---------------------------------------------------------------- units

sudo install -o root -g root -m 0755 "$SOURCE_DIR/omni-hub-start.sh" /usr/local/bin/omni-hub-start.sh \
  || fail "install_start_script"
if [ -f "$SOURCE_DIR/omni-profile-worker.py" ]; then
  sudo install -o root -g root -m 0755 "$SOURCE_DIR/omni-profile-worker.py" /usr/local/bin/omni-profile-worker.py \
    || fail "install_profile_worker"
  sudo install -o root -g root -m 0755 "$SOURCE_DIR/switch-duoplus-profile-canary.sh" /usr/local/bin/switch-duoplus-profile-canary.sh \
    || fail "install_profile_switch"
  sudo install -o root -g root -m 0755 "$SOURCE_DIR/load-duoplus-profile-canary.sh" /usr/local/bin/load-duoplus-profile-canary.sh \
    || fail "install_profile_loader"
  if [ -f "$SOURCE_DIR/switch-duoplus-profile-arm.sh" ]; then
    # ARM host-enforcer discharge path. Only meaningful on hosts that define
    # vessels in /etc/realomni/phones.d, but installing it everywhere keeps the
    # worker's dual-schema contract satisfied on every hub host.
    sudo install -o root -g root -m 0755 "$SOURCE_DIR/switch-duoplus-profile-arm.sh" /usr/local/bin/switch-duoplus-profile-arm.sh \
      || fail "install_profile_switch_arm"
  fi
  if [ -f "$SOURCE_DIR/launch-egress-enforcer.sh" ]; then
    # Egress enforcer launcher — the ARM discharge calls it with creds via env.
    # Kept in the deploy path so the two scripts never drift apart (the
    # env-only credential contract spans both).
    sudo install -o root -g root -m 0755 "$SOURCE_DIR/launch-egress-enforcer.sh" /usr/local/bin/launch-egress-enforcer.sh \
      || fail "install_launch_egress_enforcer"
  fi
  sudo install -o root -g root -m 0644 "$SOURCE_DIR/omni-profile-worker.service" /etc/systemd/system/omni-profile-worker.service \
    || fail "install_profile_worker_unit"
fi
TIKTOK_NATIVE_CHANGED=false
if [ -f "$SOURCE_DIR/omni-tiktok-native.py" ]; then
  if ! sudo cmp -s "$SOURCE_DIR/omni-tiktok-native.py" /usr/local/bin/omni-tiktok-native.py; then
    TIKTOK_NATIVE_CHANGED=true
  fi
  sudo install -o root -g root -m 0755 "$SOURCE_DIR/omni-tiktok-native.py" /usr/local/bin/omni-tiktok-native.py \
    || fail "install_tiktok_native_worker"
  sudo install -o root -g root -m 0644 "$SOURCE_DIR/omni-tiktok-native.service" /etc/systemd/system/omni-tiktok-native.service \
    || fail "install_tiktok_native_unit"
fi
INSTAGRAM_NATIVE_CHANGED=false
if [ -f "$SOURCE_DIR/omni-instagram-native.py" ]; then
  if ! sudo cmp -s "$SOURCE_DIR/omni-instagram-native.py" /usr/local/bin/omni-instagram-native.py; then
    INSTAGRAM_NATIVE_CHANGED=true
  fi
  sudo install -o root -g root -m 0755 "$SOURCE_DIR/omni-instagram-native.py" /usr/local/bin/omni-instagram-native.py \
    || fail "install_instagram_native_worker"
  sudo install -o root -g root -m 0644 "$SOURCE_DIR/omni-instagram-native.service" /etc/systemd/system/omni-instagram-native.service \
    || fail "install_instagram_native_unit"
fi
sudo install -o root -g root -m 0644 "$SOURCE_DIR/omni-hub.service" /etc/systemd/system/omni-hub.service \
  || fail "install_unit"

# Keep the public gateway's narrow connector pass-through in sync. The endpoint
# still requires the separate hashed connector token at the Owner Room service.
if [ -f "$SOURCE_DIR/omni-hub-gateway.mjs" ] && sudo test -d /opt/omni-device-hub/gateway; then
  sudo install -o root -g root -m 0644 "$SOURCE_DIR/omni-hub-gateway.mjs" /opt/omni-device-hub/gateway/omni-hub-gateway.mjs
  echo "GATEWAY_CODE=updated"
fi
# The gateway unit carries the Clerk environment (JWKS URL, issuer). Install it
# whenever the payload ships one so unit + code always move together.
if [ -f "$SOURCE_DIR/omni-hub-gateway.service" ]; then
  sudo install -o root -g root -m 0644 "$SOURCE_DIR/omni-hub-gateway.service" /etc/systemd/system/omni-hub-gateway.service \
    || fail "install_gateway_unit"
  echo "GATEWAY_UNIT=updated"
fi

if [ -f "$SOURCE_DIR/omni-profile-rotator.py" ]; then
  sudo install -o root -g root -m 0755 "$SOURCE_DIR/omni-profile-rotator.py" /usr/local/bin/omni-profile-rotator.py \
    || fail "install_profile_rotator"
  sudo install -o root -g root -m 0644 "$SOURCE_DIR/omni-profile-rotator.service" /etc/systemd/system/omni-profile-rotator.service \
    || fail "install_profile_rotator_unit"
  echo "PROFILE_ROTATOR=installed"
fi

# Cohort-B rotator: same binary, env-pointed at vessel a13 / TikTok 45.3.2.
# Installed but NOT auto-started here; `systemctl enable --now` is a deliberate
# fleet decision (it puts a13 on a rotation slice — card4life38 goes dark
# between its turns). Thomas gave the go 2026-10-02.
if [ -f "$SOURCE_DIR/omni-profile-rotator-b.service" ]; then
  sudo install -o root -g root -m 0644 "$SOURCE_DIR/omni-profile-rotator-b.service" /etc/systemd/system/omni-profile-rotator-b.service \
    || fail "install_profile_rotator_b_unit"
  echo "PROFILE_ROTATOR_B=installed"
fi

# Checkpoint retention: chambering writes a ~170MB pre-clear checkpoint every
# rotation and nothing ever pruned them (806 files / 71G filled the disk in
# three days). Keep 3 newest per profile + receipt-referenced ones, every 6h.
if [ -f "$SOURCE_DIR/prune-profile-checkpoints.sh" ]; then
  sudo install -o root -g root -m 0755 "$SOURCE_DIR/prune-profile-checkpoints.sh" /usr/local/bin/prune-profile-checkpoints.sh \
    || fail "install_checkpoint_prune"
  sudo install -o root -g root -m 0644 "$SOURCE_DIR/omni-checkpoint-prune.service" /etc/systemd/system/omni-checkpoint-prune.service \
    || fail "install_checkpoint_prune_unit"
  sudo install -o root -g root -m 0644 "$SOURCE_DIR/omni-checkpoint-prune.timer" /etc/systemd/system/omni-checkpoint-prune.timer \
    || fail "install_checkpoint_prune_timer"
  echo "CHECKPOINT_PRUNE=installed"
fi

sudo systemctl daemon-reload || fail "daemon_reload"
if sudo test -f /etc/systemd/system/omni-profile-rotator.service; then
  sudo systemctl enable --now omni-profile-rotator.service >/dev/null 2>&1 || fail "start_profile_rotator"
  echo "PROFILE_ROTATOR_ACTIVE=$(systemctl is-active omni-profile-rotator.service)"
fi
if sudo test -f /etc/systemd/system/omni-checkpoint-prune.timer; then
  sudo systemctl enable --now omni-checkpoint-prune.timer >/dev/null 2>&1 || fail "start_checkpoint_prune_timer"
  echo "CHECKPOINT_PRUNE_TIMER=$(systemctl is-active omni-checkpoint-prune.timer)"
fi
if sudo test -f /etc/systemd/system/omni-profile-worker.service; then
  sudo systemctl enable --now omni-profile-worker.service >/dev/null 2>&1 || fail "start_profile_worker"
  echo "PROFILE_WORKER_ACTIVE=$(systemctl is-active omni-profile-worker.service)"
fi
if sudo test -f /etc/systemd/system/omni-tiktok-native.service; then
  sudo systemctl enable --now omni-tiktok-native.service >/dev/null 2>&1 || fail "start_tiktok_native_worker"
  # A running worker keeps the old script in memory; restart only when it changed.
  if [ "$TIKTOK_NATIVE_CHANGED" = true ]; then
    sudo systemctl restart omni-tiktok-native.service || fail "restart_tiktok_native_worker"
    echo "TIKTOK_NATIVE_WORKER_RESTARTED=true"
  fi
  echo "TIKTOK_NATIVE_WORKER_ACTIVE=$(systemctl is-active omni-tiktok-native.service)"
fi
if sudo test -f /etc/systemd/system/omni-instagram-native.service; then
  sudo systemctl enable --now omni-instagram-native.service >/dev/null 2>&1 || fail "start_instagram_native_worker"
  if [ "$INSTAGRAM_NATIVE_CHANGED" = true ]; then
    sudo systemctl restart omni-instagram-native.service || fail "restart_instagram_native_worker"
    echo "INSTAGRAM_NATIVE_WORKER_RESTARTED=true"
  fi
  echo "INSTAGRAM_NATIVE_WORKER_ACTIVE=$(systemctl is-active omni-instagram-native.service)"
fi
sudo systemctl enable omni-hub.service >/dev/null 2>&1 || fail "enable_hub"
sudo systemctl restart omni-hub.service || fail "start_hub"
if systemctl is-enabled --quiet omni-hub-gateway.service 2>/dev/null; then
  sudo systemctl restart omni-hub-gateway.service || fail "restart_gateway"
  echo "GATEWAY_UNIT_ACTIVE=$(systemctl is-active omni-hub-gateway.service)"
  # Restarting a required origin stops its dependent tunnel. systemd does not
  # automatically start that dependent again when the origin returns.
  if systemctl is-enabled --quiet realomni-cloudflared.service 2>/dev/null; then
    sudo systemctl restart realomni-cloudflared.service || fail "restart_cloudflared"
    echo "TUNNEL_UNIT_ACTIVE=$(systemctl is-active realomni-cloudflared.service)"
  fi
fi

# ---------------------------------------------------------------- verification

ready=false
waited=0
while [ "$waited" -lt 60 ]; do
  if curl -fsS --max-time 5 "http://127.0.0.1:${HUB_PORT}/api/ping" 2>/dev/null | grep -q '"ready":true'; then
    ready=true
    break
  fi
  sleep 3
  waited=$((waited + 3))
done

echo "HUB_UNIT_ENABLED=$(systemctl is-enabled omni-hub.service 2>/dev/null)"
echo "HUB_UNIT_ACTIVE=$(systemctl is-active omni-hub.service 2>/dev/null)"
echo "HUB_PING_READY=$ready"
echo "HUB_PING_WAIT_SECONDS=$waited"

listeners=$(ss -ltnH "sport = :${HUB_PORT}" 2>/dev/null | awk '{print $4}' | sort -u | tr '\n' ' ')
echo "HUB_LISTENING_ON=${listeners:-none}"
case "$listeners" in
  *0.0.0.0:*|*'[::]:'*|*'*:'*) fail "hub_not_loopback_only" ;;
esac
[ -n "$listeners" ] || fail "hub_not_listening"
echo "HUB_LOOPBACK_ONLY=true"

echo "DB_PERMISSIONS=$(sudo stat -c '%U:%G %a' "$HUB_DATA_DIR/omni-inventory.db")"
echo "KEY_PERMISSIONS=$(sudo stat -c '%U:%G %a' "$HUB_DATA_DIR/inventory-secret.key")"
[ "$(sudo stat -c '%a' "$HUB_DATA_DIR/inventory-secret.key")" = 600 ] || fail "key_permissions_not_0600"
echo "DATA_DIR_PERMISSIONS=$(sudo stat -c '%U:%G %a' "$HUB_DATA_DIR")"
if sudo test -f "$OWNER_DATA_DIR/bootstrap.json"; then
  echo "OWNER_DIR_PERMISSIONS=$(sudo stat -c '%U:%G %a' "$OWNER_DATA_DIR")"
  echo "OWNER_BOOTSTRAP_PERMISSIONS=$(sudo stat -c '%U:%G %a' "$OWNER_DATA_DIR/bootstrap.json")"
  owner_status=$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${HUB_PORT}/api/owner/session" || true)
  [ "$owner_status" = 401 ] || fail "owner_api_not_protected"
  echo "OWNER_API_UNAUTHENTICATED_STATUS=$owner_status"
fi

echo "JOURNAL_LINE_COUNT=$(journalctl -u omni-hub.service -n 20 --no-pager -o cat 2>/dev/null | wc -l | tr -d ' ')"
[ "$ready" = true ] || fail "hub_not_ready"
echo "INSTALL_HUB_RESULT=ok"
