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
[ -n "$NODE" ] || { echo 'Node.js is required. Install it with: brew install node' >&2; exit 1; }
if [ -z "$ADB_PATH" ]; then ADB_PATH=$(command -v adb || true); fi
[ -n "$ADB_PATH" ] || { echo 'ADB is required. Install it with: brew install android-platform-tools' >&2; exit 1; }

SOURCE_DIR=$(cd "$(dirname "$0")" && pwd)
SOURCE="$SOURCE_DIR/realomni-home-connector.mjs"
[ -f "$SOURCE" ] || { echo "Missing $SOURCE" >&2; exit 1; }

INSTALL_DIR="$HOME/.local/share/realomni-owner-connector"
CONFIG_DIR="$HOME/.config/realomni-owner-connector"
AGENT_DIR="$HOME/Library/LaunchAgents"
LABEL='space.deadbread.realomni.owner-connector'
PLIST="$AGENT_DIR/$LABEL.plist"
mkdir -p "$INSTALL_DIR" "$CONFIG_DIR" "$AGENT_DIR"
install -m 0755 "$SOURCE" "$INSTALL_DIR/realomni-home-connector.mjs"

umask 077
cat > "$CONFIG_DIR/connector.json" <<EOF
{"server":"${SERVER%/}","token":"$TOKEN","adbPath":"$ADB_PATH"}
EOF
chmod 0600 "$CONFIG_DIR/connector.json"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array>
    <string>$NODE</string>
    <string>$INSTALL_DIR/realomni-home-connector.mjs</string>
    <string>$CONFIG_DIR/connector.json</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$INSTALL_DIR/connector.log</string>
  <key>StandardErrorPath</key><string>$INSTALL_DIR/connector-error.log</string>
</dict></plist>
EOF
chmod 0600 "$PLIST"
plutil -lint "$PLIST" >/dev/null

launchctl bootout "gui/$UID/$LABEL" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$UID" "$PLIST"
launchctl enable "gui/$UID/$LABEL"
launchctl kickstart -k "gui/$UID/$LABEL"

echo 'CONNECTOR_INSTALLED=true'
echo "CONNECTOR_LAUNCH_AGENT=$LABEL"
echo "CONNECTOR_CONFIG=$CONFIG_DIR/connector.json"
echo 'CONNECTOR_CONFIG_MODE=600'
