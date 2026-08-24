#!/usr/bin/env bash
# Read-only: reports which relevant packages are installed on the ReDroid pilot.

set -u

CONTAINER=${OMNI_CONTAINER:-omni-device-1}
PACKAGES="com.aurora.store com.scheler.superproxy com.zhiliaoapp.musically com.ss.android.ugc.trill com.instagram.android"

dx() { docker exec "$CONTAINER" "$@"; }

installed=$(dx cmd package list packages -3 2>/dev/null | tr -d '\r' | sed 's/^package://' | sort)

echo "THIRD_PARTY_PACKAGE_COUNT=$(printf '%s\n' "$installed" | grep -c . )"
for package in $PACKAGES; do
  if printf '%s\n' "$installed" | grep -qx "$package"; then
    version=$(dx dumpsys package "$package" 2>/dev/null | tr -d '\r' | grep -m1 'versionName=' | sed 's/.*versionName=//')
    code=$(dx dumpsys package "$package" 2>/dev/null | tr -d '\r' | grep -m1 'versionCode=' | sed 's/.*versionCode=\([0-9]*\).*/\1/')
    echo "PACKAGE_${package}=installed versionName=${version:-unknown} versionCode=${code:-unknown}"
  else
    echo "PACKAGE_${package}=absent"
  fi
done

echo "---- all third-party packages ----"
printf '%s\n' "$installed" | grep . | sed 's/^/PACKAGE /'
echo "APP_INVENTORY_RESULT=done"
