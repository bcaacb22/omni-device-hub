#!/usr/bin/env bash
# Linux-safe Omni Device Hub start path. Binds via server.mjs to 127.0.0.1:3036.
# Inventory stays in-process. Secrets are read from a 0600 key file, never printed.

set -euo pipefail

HUB_DIR=${OMNI_HUB_DIR:-/opt/omni-device-hub/hub}
export PORT=${PORT:-3036}
export OMNI_DB_PATH=${OMNI_DB_PATH:-/var/lib/omni-hub/omni-inventory.db}
export OMNI_SECRET_KEY_PATH=${OMNI_SECRET_KEY_PATH:-/var/lib/omni-hub/inventory-secret.key}
export OMNI_ADB_ENDPOINTS=${OMNI_ADB_ENDPOINTS:-127.0.0.1:5556,127.0.0.1:5555}
export OMNI_CONTAINER=${OMNI_CONTAINER:-omni-device-1}
export HOME=${HOME:-/var/lib/omni-hub}

if [ ! -f "$HUB_DIR/server.mjs" ]; then
  echo "omni-hub: missing $HUB_DIR/server.mjs" >&2
  exit 1
fi
if [ ! -f "$OMNI_SECRET_KEY_PATH" ]; then
  echo "omni-hub: missing inventory secret key at configured path" >&2
  exit 1
fi
if [ ! -f "$OMNI_DB_PATH" ]; then
  echo "omni-hub: missing inventory database at configured path" >&2
  exit 1
fi

NODE_BIN=${NODE_BIN:-}
if [ -z "$NODE_BIN" ]; then
  if [ -x /usr/local/bin/node ]; then
    NODE_BIN=/usr/local/bin/node
  elif command -v node >/dev/null 2>&1; then
    NODE_BIN=$(command -v node)
  else
    echo "omni-hub: Node.js is not installed" >&2
    exit 1
  fi
fi

cd "$HUB_DIR"
exec "$NODE_BIN" "$HUB_DIR/server.mjs"
