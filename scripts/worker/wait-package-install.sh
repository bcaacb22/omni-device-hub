#!/usr/bin/env bash
# Waits for an Aurora-delivered package to finish installing without launching it.

set -euo pipefail

serial=${OMNI_ADB_SERIAL:?Set OMNI_ADB_SERIAL.}
package=${OMNI_PACKAGE:?Set OMNI_PACKAGE.}
timeout_seconds=${OMNI_INSTALL_TIMEOUT_SECONDS:-1200}
interval_seconds=${OMNI_INSTALL_POLL_SECONDS:-15}

started=$(date +%s)
while true; do
  if adb -s "$serial" shell cmd package list packages "$package" 2>/dev/null | tr -d '\r' | grep -qx "package:$package"; then
    version_name=$(adb -s "$serial" shell dumpsys package "$package" 2>/dev/null | sed -n 's/^[[:space:]]*versionName=//p' | head -1 | tr -d '\r')
    version_code=$(adb -s "$serial" shell dumpsys package "$package" 2>/dev/null | sed -n 's/^[[:space:]]*versionCode=\([0-9]*\).*/\1/p' | head -1 | tr -d '\r')
    echo "PACKAGE_INSTALLED=true"
    echo "PACKAGE_NAME=$package"
    echo "VERSION_NAME=$version_name"
    echo "VERSION_CODE=$version_code"
    echo "INSTALL_WAIT_SECONDS=$(($(date +%s) - started))"
    echo "WAIT_RESULT=ok"
    exit 0
  fi
  elapsed=$(($(date +%s) - started))
  if [ "$elapsed" -ge "$timeout_seconds" ]; then
    echo "PACKAGE_INSTALLED=false"
    echo "INSTALL_WAIT_SECONDS=$elapsed"
    echo "FAILED=install_timeout"
    exit 1
  fi
  echo "WAITING_FOR_PACKAGE=$package ELAPSED_SECONDS=$elapsed"
  sleep "$interval_seconds"
done
