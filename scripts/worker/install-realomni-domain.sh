#!/usr/bin/env bash
# Installs an authenticated loopback gateway and a dedicated Cloudflare Tunnel.
# Expected secret payload (never committed):
#   <payload>/auth.json
#   <payload>/credentials.json
#   <payload>/config.yml

set -euo pipefail

SOURCE_DIR=$(cd "$(dirname "$0")" && pwd)
PAYLOAD_DIR=${OMNI_DOMAIN_PAYLOAD_DIR:-$(cd "$SOURCE_DIR/../.." && pwd)/domain-secrets}
GATEWAY_USER=omni-hub-gateway
TUNNEL_USER=realomni-cloudflared

fail() { echo "FAILED=$1"; exit 1; }
sudo -n true >/dev/null 2>&1 || fail sudo_required

for file in omni-hub-gateway.mjs omni-hub-gateway.service realomni-cloudflared.service realomni-public-health.sh realomni-public-health.service realomni-public-health.timer; do
  [ -f "$SOURCE_DIR/$file" ] || fail "missing_$file"
done
for file in auth.json credentials.json config.yml; do
  [ -f "$PAYLOAD_DIR/$file" ] || fail "missing_secret_$file"
done
for file in "$SOURCE_DIR/omni-hub-gateway.service" "$SOURCE_DIR/realomni-cloudflared.service" "$SOURCE_DIR/realomni-public-health.sh" "$SOURCE_DIR/realomni-public-health.service" "$SOURCE_DIR/realomni-public-health.timer"; do
  grep -q "$(printf '\r')" "$file" && fail "crlf_in_$(basename "$file")"
done

if ! id -u "$GATEWAY_USER" >/dev/null 2>&1; then
  sudo useradd --system --home-dir /var/lib/omni-hub-gateway --create-home --shell /usr/sbin/nologin "$GATEWAY_USER"
fi
if ! id -u "$TUNNEL_USER" >/dev/null 2>&1; then
  sudo useradd --system --home-dir /var/lib/realomni-cloudflared --create-home --shell /usr/sbin/nologin "$TUNNEL_USER"
fi

if command -v cloudflared >/dev/null 2>&1; then
  echo "CLOUDFLARED_ALREADY_PRESENT=$(cloudflared --version | awk '{print $3}')"
else
  # Architecture-aware asset: x86_64 -> amd64, aarch64 -> arm64. The ARM vessel
  # host runs the same tunnel as the x86 host.
  case "$(uname -m)" in
    x86_64)  CF_ARCH=amd64 ;;
    aarch64) CF_ARCH=arm64 ;;
    *) fail "unsupported_arch:$(uname -m)" ;;
  esac
  workdir=$(mktemp -d)
  trap 'rm -rf "$workdir"' EXIT
  CF_ARCH=$CF_ARCH python3 - "$workdir/release.env" <<'PY'
import json, os, re, sys, urllib.request
url = 'https://api.github.com/repos/cloudflare/cloudflared/releases/latest'
with urllib.request.urlopen(url, timeout=30) as response:
    release = json.load(response)
tag = release['tag_name']
arch = os.environ['CF_ARCH']
pattern = rf'^cloudflared-linux-{arch}:\s*([0-9a-f]{{64}})$'
match = re.search(pattern, release.get('body', ''), re.M)
if not match:
    raise SystemExit(f'checksum_missing_from_release:{arch}')
with open(sys.argv[1], 'w', encoding='utf-8') as output:
    output.write(f'VERSION={tag}\nSHA256={match.group(1)}\n')
PY
  # shellcheck disable=SC1090
  source "$workdir/release.env"
  curl -fsSL --retry 3 -o "$workdir/cloudflared" \
    "https://github.com/cloudflare/cloudflared/releases/download/${VERSION}/cloudflared-linux-${CF_ARCH}" \
    || fail cloudflared_download
  echo "$SHA256  $workdir/cloudflared" | sha256sum -c - >/dev/null || fail cloudflared_checksum
  sudo install -o root -g root -m 0755 "$workdir/cloudflared" /usr/local/bin/cloudflared
  echo "CLOUDFLARED_INSTALLED=$VERSION"
fi

sudo install -d -o root -g root -m 0755 /opt/omni-device-hub/gateway
sudo install -o root -g root -m 0644 "$SOURCE_DIR/omni-hub-gateway.mjs" /opt/omni-device-hub/gateway/omni-hub-gateway.mjs
sudo install -d -o "$GATEWAY_USER" -g "$GATEWAY_USER" -m 0750 /var/lib/omni-hub-gateway
sudo install -o "$GATEWAY_USER" -g "$GATEWAY_USER" -m 0600 "$PAYLOAD_DIR/auth.json" /var/lib/omni-hub-gateway/auth.json

sudo install -d -o "$TUNNEL_USER" -g "$TUNNEL_USER" -m 0750 /etc/cloudflared-realomni
sudo install -o "$TUNNEL_USER" -g "$TUNNEL_USER" -m 0600 "$PAYLOAD_DIR/credentials.json" /etc/cloudflared-realomni/credentials.json
sudo install -o "$TUNNEL_USER" -g "$TUNNEL_USER" -m 0640 "$PAYLOAD_DIR/config.yml" /etc/cloudflared-realomni/config.yml

sudo install -o root -g root -m 0644 "$SOURCE_DIR/omni-hub-gateway.service" /etc/systemd/system/omni-hub-gateway.service
sudo install -o root -g root -m 0644 "$SOURCE_DIR/realomni-cloudflared.service" /etc/systemd/system/realomni-cloudflared.service
sudo install -o root -g root -m 0755 "$SOURCE_DIR/realomni-public-health.sh" /usr/local/bin/realomni-public-health.sh
sudo install -o root -g root -m 0644 "$SOURCE_DIR/realomni-public-health.service" /etc/systemd/system/realomni-public-health.service
sudo install -o root -g root -m 0644 "$SOURCE_DIR/realomni-public-health.timer" /etc/systemd/system/realomni-public-health.timer
sudo systemctl daemon-reload
sudo systemctl enable omni-hub-gateway.service realomni-cloudflared.service realomni-public-health.timer >/dev/null
sudo systemctl restart omni-hub-gateway.service

waited=0
# `/` serves the console shell publicly (200) by design — the authenticated
# boundary is the API. Probe /api/overview, which must 401 without a session
# token. This mirrors scripts/worker/realomni-public-health.sh; probing `/`
# here once caused a 60s gateway restart-loop (see that script's history).
while ! curl -fsS --max-time 3 -o /dev/null http://127.0.0.1:3037/api/overview; do
  status=$(curl -sS --max-time 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:3037/api/overview || true)
  [ "$status" = 401 ] && break
  sleep 2
  waited=$((waited + 2))
  [ "$waited" -lt 30 ] || fail gateway_not_ready
done
status=$(curl -sS --max-time 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:3037/api/overview || true)
[ "$status" = 401 ] || fail gateway_not_protected
echo "GATEWAY_UNAUTHENTICATED_STATUS=$status"

sudo systemctl restart realomni-cloudflared.service
sudo systemctl restart realomni-public-health.timer
sleep 3
echo "GATEWAY_UNIT=$(systemctl is-active omni-hub-gateway.service)"
echo "TUNNEL_UNIT=$(systemctl is-active realomni-cloudflared.service)"
echo "PUBLIC_HEALTH_TIMER=$(systemctl is-active realomni-public-health.timer)"
echo "GATEWAY_LISTENER=$(ss -ltnH 'sport = :3037' | awk '{print $4}' | tr '\n' ' ')"
echo "AUTH_PERMISSIONS=$(sudo stat -c '%U:%G %a' /var/lib/omni-hub-gateway/auth.json)"
echo "TUNNEL_CREDENTIAL_PERMISSIONS=$(sudo stat -c '%U:%G %a' /etc/cloudflared-realomni/credentials.json)"
[ "$(systemctl is-active omni-hub-gateway.service)" = active ] || fail gateway_inactive
[ "$(systemctl is-active realomni-cloudflared.service)" = active ] || fail tunnel_inactive
echo "INSTALL_REALOMNI_DOMAIN_RESULT=ok"
