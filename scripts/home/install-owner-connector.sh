#!/usr/bin/env bash
set -euo pipefail

SERVER=''
TOKEN=''
ADB_PATH=''

while [ "$#" -gt 0 ]; do
  case "$1" in
    --server) SERVER=${2:-}; shift 2 ;;
    --token) TOKEN=${2:-}; shift 2 ;;
    --adb-path) ADB_PATH=${2:-}; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

case "$SERVER" in https://*) ;; *) echo 'Server must use HTTPS.' >&2; exit 1 ;; esac
[ "${#TOKEN}" -ge 32 ] || { echo 'Connector token is missing or incomplete.' >&2; exit 1; }
NODE=$(command -v node || true)
[ -n "$NODE" ] || { echo 'Node.js is required.' >&2; exit 1; }
if [ -z "$ADB_PATH" ]; then ADB_PATH=$(command -v adb || true); fi
[ -n "$ADB_PATH" ] || { echo 'Android platform-tools (adb) are required.' >&2; exit 1; }

SOURCE_DIR=$(cd "$(dirname "$0")" && pwd)
SOURCE="$SOURCE_DIR/realomni-home-connector.mjs"
[ -f "$SOURCE" ] || { echo "Missing $SOURCE" >&2; exit 1; }

INSTALL_DIR="$HOME/.local/share/realomni-owner-connector"
CONFIG_DIR="$HOME/.config/realomni-owner-connector"
UNIT_DIR="$HOME/.config/systemd/user"
mkdir -p "$INSTALL_DIR" "$CONFIG_DIR" "$UNIT_DIR"
install -m 0755 "$SOURCE" "$INSTALL_DIR/realomni-home-connector.mjs"

umask 077
cat > "$CONFIG_DIR/connector.json" <<EOF
{"server":"${SERVER%/}","token":"$TOKEN","adbPath":"$ADB_PATH"}
EOF
chmod 0600 "$CONFIG_DIR/connector.json"

cat > "$UNIT_DIR/realomni-owner-connector.service" <<EOF
[Unit]
Description=RealOmni Owner Home Connector
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=$NODE $INSTALL_DIR/realomni-home-connector.mjs $CONFIG_DIR/connector.json
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now realomni-owner-connector.service

LINGER=$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || echo unknown)
if [ "$LINGER" != yes ] && sudo -n true >/dev/null 2>&1; then
  sudo loginctl enable-linger "$USER"
  LINGER=$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || echo unknown)
fi

echo 'CONNECTOR_INSTALLED=true'
echo 'CONNECTOR_SERVICE=realomni-owner-connector.service'
echo "CONNECTOR_CONFIG=$CONFIG_DIR/connector.json"
echo 'CONNECTOR_CONFIG_MODE=600'
echo "CONNECTOR_LINGER=$LINGER"
if [ "$LINGER" != yes ]; then
  echo "NEXT_STEP=sudo loginctl enable-linger $USER"
fi
