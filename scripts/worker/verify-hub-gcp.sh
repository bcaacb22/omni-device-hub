#!/usr/bin/env bash
# Verifies the GCP-hosted Omni Device Hub: loopback-only, ReDroid-only, no
# personal-computer dependency, and a working assignment-bound launch gate.
#
# Read-mostly: it performs a device sync and a safety inspection, which are the
# Hub's own idempotent operations. It never weakens lockdown and prints no secrets.

set -u

HUB=http://127.0.0.1:${OMNI_HUB_PORT:-3036}
HUB_CODE_DIR=${OMNI_HUB_CODE_DIR:-/opt/omni-device-hub/hub}
HUB_DATA_DIR=${OMNI_HUB_DATA_DIR:-/var/lib/omni-hub}
EXPECTED_EXIT_IP=${OMNI_EXPECTED_EXIT_IP:-168.235.150.25}
CONTAINER=${OMNI_CONTAINER:-omni-device-1}
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

echo "REPORT_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "HUB_UNIT_ENABLED=$(systemctl is-enabled omni-hub.service 2>/dev/null)"
echo "HUB_UNIT_ACTIVE=$(systemctl is-active omni-hub.service 2>/dev/null)"

listeners=$(ss -ltnH "sport = :3036" 2>/dev/null | awk '{print $4}' | sort -u | tr '\n' ' ')
echo "HUB_LISTENING_ON=${listeners:-none}"
case "$listeners" in
  *0.0.0.0:*|*'[::]:'*) echo "HUB_LOOPBACK_ONLY=false" ;;
  "") echo "HUB_LOOPBACK_ONLY=unknown" ;;
  *) echo "HUB_LOOPBACK_ONLY=true" ;;
esac

echo "HUB_PING=$(curl -fsS --max-time 5 "$HUB/api/ping" 2>/dev/null)"

# ---------------------------------------------------------------- no local-PC deps

for pattern in '127\.0\.0\.1:3035' ':4700' 'duoPhones' 'cloud/start' 'cloud/power'; do
  hits=$(grep -RIl --exclude-dir=tests -E "$pattern" "$HUB_CODE_DIR" 2>/dev/null | wc -l | tr -d ' ')
  echo "DEPLOYED_CODE_MATCHES_${pattern//[^A-Za-z0-9]/_}=$hits"
done

hub_pid=$(systemctl show -p MainPID --value omni-hub.service 2>/dev/null)
echo "HUB_MAIN_PID=$hub_pid"
remote_peers=$(ss -tnp 2>/dev/null | grep -F "pid=$hub_pid" | awk '{print $5}' | grep -v '^127\.0\.0\.1:' | sort -u | tr '\n' ' ')
echo "HUB_NON_LOOPBACK_PEERS=${remote_peers:-none}"

# ---------------------------------------------------------------- fleet reconciliation

curl -fsS --max-time 90 -X POST -H 'content-type: application/json' -d '{}' \
  "$HUB/api/inventory/devices/sync" -o "$WORK/sync.json" 2>/dev/null \
  && echo "DEVICE_SYNC=ok" || echo "DEVICE_SYNC=failed"

if [ -s "$WORK/sync.json" ]; then
  python3 - "$WORK/sync.json" <<'PY'
import json, sys
summary = json.load(open(sys.argv[1]))["summary"]
print("SYNC_" + " SYNC_".join(f"{k}={v}" for k, v in summary.items() if not isinstance(v, list)))
PY
fi

curl -fsS --max-time 30 "$HUB/api/inventory" -o "$WORK/inventory.json" 2>/dev/null
if [ ! -s "$WORK/inventory.json" ]; then
  echo "INVENTORY=unavailable"
  exit 1
fi

python3 - "$WORK/inventory.json" "$EXPECTED_EXIT_IP" <<'PY'
import json, sys

inv = json.load(open(sys.argv[1]))
devices = inv["devices"]
assignments = inv["assignments"]
accounts = inv["accounts"]
proxies = inv.get("proxies", [])

def emit(key, value):
    print(f"{key}={value}")

def is_active_device(d):
    return d.get("provider") == "redroid" and d.get("status") != "retired"

active_devices = [d for d in devices if is_active_device(d)]
retired_devices = [d for d in devices if not is_active_device(d)]

emit("ACTIVE_REDROID_DEVICES", len(active_devices))
emit("RETIRED_LEGACY_DEVICES", len(retired_devices))
emit("ACTIVE_REDROID_SERIALS", ",".join(sorted(str(d.get("adbSerial")) for d in active_devices)) or "none")

def emulator(d):
    return "emulator-" in str(d.get("adbSerial") or "")

emit("ACTIVE_EMULATOR_DEVICES", len([d for d in active_devices if emulator(d)]))
emit("RETIRED_EMULATOR_RECORDS", len([d for d in retired_devices if emulator(d)]))

buckets = {}
for d in devices:
    key = f"{d.get('provider')}/{d.get('status')}"
    buckets[key] = buckets.get(key, 0) + 1
emit("DEVICES_BY_PROVIDER_STATUS", " ".join(f"{k}:{v}" for k, v in sorted(buckets.items())))

account_by_id = {a.get("id"): a for a in accounts}
active_assignments = [a for a in assignments if a.get("active")]
emit("ACTIVE_ASSIGNMENTS", len(active_assignments))
emit("ARCHIVED_ASSIGNMENTS", len([a for a in assignments if not a.get("active")]))
emit("READY_ASSIGNMENTS", len([a for a in active_assignments if a.get("launchState") == "READY"]))
emit("BLOCKED_ASSIGNMENTS", len([a for a in active_assignments if a.get("launchState") != "READY"]))

platforms = {}
for a in active_assignments:
    account = account_by_id.get(a.get("accountId"))
    if account:
        platforms[account.get("platform")] = platforms.get(account.get("platform"), 0) + 1
emit("ACTIVE_ASSIGNMENTS_BY_PLATFORM", " ".join(f"{k}:{v}" for k, v in sorted(platforms.items())) or "none")

by_platform = {}
for a in accounts:
    by_platform[a.get("platform")] = by_platform.get(a.get("platform"), 0) + 1
emit("ACCOUNTS_BY_PLATFORM", " ".join(f"{k}:{v}" for k, v in sorted(by_platform.items())))
emit("ACCOUNTS_WITH_CREDENTIALS", len([a for a in accounts if a.get("hasCredentials")]))

legacy_active = [
    a for a in active_assignments
    if any(d.get("id") == a.get("deviceId") and not is_active_device(d) for d in devices)
]
emit("ACTIVE_ASSIGNMENTS_ON_LEGACY_DEVICES", len(legacy_active))

pilot = next((a for a in assignments if a.get("id") == 16), None)
if pilot:
    emit("ASSIGNMENT_16", "account={} device={} proxy={} active={} state={}".format(
        pilot.get("accountId"), pilot.get("deviceId"), pilot.get("proxyId"),
        pilot.get("active"), pilot.get("launchState")))
    for blocker in pilot.get("blockers") or []:
        emit("ASSIGNMENT_16_BLOCKER", blocker)
else:
    emit("ASSIGNMENT_16", "missing")

device1 = next((d for d in devices if d.get("id") == 1), None)
if device1:
    emit("DEVICE_1", "provider={} serial={} status={}".format(
        device1.get("provider"), device1.get("adbSerial"), device1.get("status")))
else:
    emit("DEVICE_1", "missing")

proxy16 = next((p for p in proxies if p.get("id") == 16), None)
if proxy16:
    emit("PROXY_16", "result={} exitIp={} hasSecret={}".format(
        proxy16.get("lastCheckResult"), proxy16.get("verifiedExitIp"), proxy16.get("hasSecret")))
    if str(proxy16.get("verifiedExitIp")) != sys.argv[2]:
        emit("PROXY_16_EXIT_MATCHES_EXPECTED", False)
    else:
        emit("PROXY_16_EXIT_MATCHES_EXPECTED", True)
PY

# ---------------------------------------------------------------- launch gate

curl -fsS --max-time 120 -X POST -H 'content-type: application/json' -d '{}' \
  "$HUB/api/inventory/devices/1/safety/inspect" -o "$WORK/safety.json" 2>/dev/null
if [ ! -s "$WORK/safety.json" ]; then
  echo "SAFETY_INSPECT=failed"
else
  python3 - "$WORK/safety.json" "$EXPECTED_EXIT_IP" <<'PY'
import json, sys
safety = json.load(open(sys.argv[1]))["safety"]
for key in ("observedAt", "androidBootToken", "bootCompleted", "superProxyInstalled",
            "alwaysOnVpnPackage", "lockdownEnabled", "vpnTransportVisible", "assignmentId",
            "proxyId", "observedExitIp", "assignedProxyExitIp", "evidenceBoundToAssignment",
            "egressMatchesAssignedProxy", "launchVerified"):
    print(f"SAFETY_{key}={safety.get(key)}")
print(f"SAFETY_EXIT_MATCHES_EXPECTED={safety.get('observedExitIp') == sys.argv[2]}")
PY
fi

echo "TIKTOK_INSTALLED=$(docker exec "$CONTAINER" cmd package list packages com.zhiliaoapp.musically 2>/dev/null | grep -c musically)"
echo "INSTAGRAM_INSTALLED=$(docker exec "$CONTAINER" cmd package list packages com.instagram.android 2>/dev/null | grep -c instagram)"
echo "KEY_PERMISSIONS=$(sudo stat -c '%U:%G %a' "$HUB_DATA_DIR/inventory-secret.key" 2>/dev/null)"
echo "VERIFY_RESULT=done"
