#!/usr/bin/env bash
# Install Omni Device Hub on the GCP worker as a loopback-only systemd service.
# Does not open firewall ports, weaken VPN lockdown, or restart the VM.

set -euo pipefail

SOURCE_DIR=$(cd "$(dirname "$0")" && pwd)
HUB_CODE_DIR=${OMNI_HUB_CODE_DIR:-/opt/omni-device-hub/hub}
HUB_DATA_DIR=${OMNI_HUB_DATA_DIR:-/var/lib/omni-hub}
HUB_USER=omni-hub
NODE_VERSION=${OMNI_NODE_VERSION:-24.15.0}
NODE_PREFIX=/usr/local/lib/nodejs

fail() { echo "FAILED=$1"; exit 1; }

sudo_ok() { sudo -n true >/dev/null 2>&1 || fail "sudo_required"; }