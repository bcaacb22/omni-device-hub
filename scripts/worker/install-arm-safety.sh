#!/usr/bin/env bash
# Install from a staged repository tree. Run as root on the ARM worker only.
# Keeps matched config, original scripts, firewall snapshot and phone data locally.
set -euo pipefail
[[ $EUID == 0 && $(uname -m) == aarch64 ]] || exit 1
SOURCE=$(cd "$(dirname "$0")/../.." && pwd)
BACKUP=/var/backups/realomni-arm-safety/$(date -u +%Y%m%dT%H%M%SZ)
umask 077
mkdir -p "$BACKUP"
python3 -m unittest discover -s "$SOURCE/scripts/worker/tests" -p test_egress_safety.py
for script in "$SOURCE"/scripts/worker/*.sh "$SOURCE/redroid/enforcer/entrypoint.sh"; do
  bash -n "$script"
done
docker image inspect omni-egress-enforcer:2 >/dev/null
command -v nft >/dev/null
# Tolerate a first-time provision: the supervisor is installed below and does not
# exist yet. `stop` on an unloaded unit fails, and set -e would abort the install.
systemctl stop omni-phones.service 2>/dev/null || true
shopt -s nullglob
for config in /etc/realomni/phones.d/*.env; do
  phone=$(basename "$config" .env)
  [[ "$phone" =~ ^omni-phone-[a-z0-9_-]{1,48}$ ]] || exit 1
  for name in "$phone" "omni-enf-${phone#omni-phone-}"; do
    if docker inspect "$name" >"$BACKUP/$name.inspect.json" 2>/dev/null; then
      docker update --restart=no "$name" >/dev/null
      docker stop -t 5 "$name" >/dev/null
    fi
  done
  if [[ -d /srv/redroid/$phone ]]; then
    tar -czf "$BACKUP/$phone.data.tar.gz" -C /srv/redroid "$phone"
  fi
done
files=(/etc/realomni /etc/systemd/system/omni-phones.service
       /usr/local/bin/omni*.sh /usr/local/bin/launch-identity-device.sh
       /usr/local/bin/launch-egress-enforcer.sh)
# A first-time provision has no prior config to preserve. Back up only what
# exists so the install cannot abort on an absent path.
existing=()
shopt -s nullglob
for candidate in "${files[@]}"; do
  [[ -e "$candidate" ]] && existing+=("$candidate")
done
if ((${#existing[@]})); then
  tar -czf "$BACKUP/config-and-scripts.tar.gz" "${existing[@]}"
fi
nft list ruleset >"$BACKUP/firewall.nft"
shopt -s nullglob
backups=("$BACKUP"/*.tar.gz)
if ((${#backups[@]})); then
  sha256sum "${backups[@]}" >"$BACKUP/SHA256SUMS"
  sha256sum -c "$BACKUP/SHA256SUMS" >/dev/null
fi
for name in omni-host-guard.py omni-readiness.py omni-ready.sh omni-phone-up.sh \
            omni-phones-up.sh launch-identity-device.sh launch-egress-enforcer.sh \
            omni-gate-ssh.sh; do
  install -m 0755 "$SOURCE/scripts/worker/$name" "/usr/local/bin/$name"
done
install -m 0644 "$SOURCE/scripts/worker/omni-host-guard.service" /etc/systemd/system/
install -m 0644 "$SOURCE/scripts/worker/omni-phones.service" /etc/systemd/system/
mkdir -p /etc/systemd/system/docker.service.d
cat >/etc/systemd/system/docker.service.d/20-realomni-host-guard.conf <<'EOF'
[Unit]
Requires=omni-host-guard.service
After=omni-host-guard.service
EOF
systemctl daemon-reload
systemctl enable --now omni-host-guard.service
systemctl enable omni-phones.service
systemctl start omni-phones.service
echo "BACKUP=$BACKUP"
echo 'INSTALL=started; readiness must be verified separately'
