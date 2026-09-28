#!/usr/bin/env bash
set -euo pipefail

data_dir=${OMNI_HUB_DATA_DIR:-/var/lib/omni-hub}
owner_dir=${OMNI_OWNER_DATA_DIR:-/var/lib/omni-owner-room}
backup_root=${OMNI_HUB_BACKUP_DIR:-/var/backups/omni-hub}
stamp=$(date -u +%Y%m%dT%H%M%SZ)
target="$backup_root/state-$stamp"

sudo install -d -m 0750 "$target"
was_active=false
if systemctl is-active --quiet omni-hub.service; then
  was_active=true
  sudo systemctl stop omni-hub.service
fi
restore_service() { if $was_active; then sudo systemctl start omni-hub.service; fi; }
trap restore_service EXIT

sudo cp -p "$data_dir/omni-inventory.db" "$target/omni-inventory.db"
sudo cp -p "$data_dir/inventory-secret.key" "$target/inventory-secret.key"
if sudo test -f "$data_dir/agnes-api-key"; then
  sudo cp -p "$data_dir/agnes-api-key" "$target/agnes-api-key"
fi
# ADR 001: the agent endpoint config replaced the Agnes key file; back up both
# so nothing is lost during the transition.
if sudo test -f "$data_dir/hermes-agent-config.yaml"; then
  sudo cp -p "$data_dir/hermes-agent-config.yaml" "$target/hermes-agent-config.yaml"
fi
if sudo test -d "$owner_dir"; then
  sudo tar -C "$(dirname "$owner_dir")" -czf "$target/owner-room.tar.gz" "$(basename "$owner_dir")"
fi
if sudo test -d "$data_dir/content-assets"; then
  sudo tar -C "$data_dir" -czf "$target/content-assets.tar.gz" content-assets
fi
if sudo test -d /etc/cloudflared-realomni; then
  sudo tar -C /etc -czf "$target/cloudflared-realomni.tar.gz" cloudflared-realomni
fi
sudo find "$target" -maxdepth 1 -type f ! -name SHA256SUMS -print0 \
  | sudo sort -z \
  | sudo xargs -0 sha256sum \
  | sudo tee "$target/SHA256SUMS" >/dev/null
sudo chmod -R go-rwx "$target"

echo "BACKUP_PATH=$target"
echo "DATABASE_INCLUDED=true"
echo "INVENTORY_KEY_INCLUDED=true"
echo "AGNES_KEY_INCLUDED=$(sudo test -f "$target/agnes-api-key" && echo true || echo false)"
echo "HERMES_AGENT_CONFIG_INCLUDED=$(sudo test -f "$target/hermes-agent-config.yaml" && echo true || echo false)"
echo "OWNER_ROOM_INCLUDED=$(sudo test -f "$target/owner-room.tar.gz" && echo true || echo false)"
echo "CLOUDFLARE_TUNNEL_INCLUDED=$(sudo test -f "$target/cloudflared-realomni.tar.gz" && echo true || echo false)"
echo "CONTENT_ASSETS_INCLUDED=$(sudo test -f "$target/content-assets.tar.gz" && echo true || echo false)"
echo "BACKUP_RESULT=ok"
