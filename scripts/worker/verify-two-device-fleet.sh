#!/usr/bin/env bash
# Final read-only acceptance report for the two-device ReDroid fleet.

set -euo pipefail

verify_device() {
  local label=$1 container=$2 bridge_port=$3 expected_ip=$4 bridge_unit=$5 guard_unit=$6
  local expect_tiktok=$7 expect_instagram=$8
  local container_status bridge_active guard_active boot lockdown tiktok_installed instagram_installed
  container_status=$(docker inspect -f '{{.State.Status}}' "$container")
  bridge_active=$(systemctl is-active "$bridge_unit")
  guard_active=$(systemctl is-active "$guard_unit")
  boot=$(docker exec "$container" getprop sys.boot_completed | tr -d '\r\n')
  lockdown=$(docker exec "$container" settings get secure always_on_vpn_lockdown | tr -d '\r\n')
  tiktok_installed=$(docker exec "$container" cmd package list packages com.zhiliaoapp.musically | grep -c com.zhiliaoapp.musically || true)
  instagram_installed=$(docker exec "$container" cmd package list packages com.instagram.android | grep -c com.instagram.android || true)
  [ "$container_status" = running ] || { echo "FAILED=${label}_container"; exit 1; }
  [ "$bridge_active" = active ] || { echo "FAILED=${label}_bridge"; exit 1; }
  [ "$guard_active" = active ] || { echo "FAILED=${label}_guard"; exit 1; }
  [ "$boot" = 1 ] || { echo "FAILED=${label}_boot"; exit 1; }
  [ "$lockdown" = 1 ] || { echo "FAILED=${label}_lockdown"; exit 1; }
  [ "$tiktok_installed" = "$expect_tiktok" ] || { echo "FAILED=${label}_tiktok_scope"; exit 1; }
  [ "$instagram_installed" = "$expect_instagram" ] || { echo "FAILED=${label}_instagram_scope"; exit 1; }
  echo "DEVICE=$label"
  echo "CONTAINER_STATUS=$container_status"
  echo "CONTAINER_IMAGE=$(docker inspect -f '{{.Config.Image}}' "$container")"
  echo "CONTAINER_RESTART_POLICY=$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$container")"
  echo "BRIDGE_UNIT_ACTIVE=$bridge_active"
  echo "GUARD_UNIT_ACTIVE=$guard_active"
  echo "BRIDGE_LISTENER=$(ss -ltn "sport = :$bridge_port" | tail -n +2 | awk '{print $4}')"
  echo "BOOT_COMPLETED=$boot"
  echo "ANDROID_BOOT_TOKEN=$(docker exec "$container" getprop ro.boottime.init | tr -d '\r\n')"
  echo "DEV_TUN_TARGET=$(docker exec "$container" readlink /dev/tun | tr -d '\r\n')"
  echo "RP_FILTER_ETH0=$(docker exec "$container" cat /proc/sys/net/ipv4/conf/eth0/rp_filter | tr -d '\r\n')"
  echo "ALWAYS_ON_PACKAGE=$(docker exec "$container" settings get secure always_on_vpn_app | tr -d '\r\n')"
  echo "LOCKDOWN=$lockdown"
  OMNI_CONTAINER="$container" OMNI_EXPECTED_EXIT_IP="$expected_ip" \
    /usr/local/bin/omni-pilot-vpn-start.sh | grep -E '^(VPN_TRANSPORT|ANDROID_EXIT_IP|ANDROID_EXIT_MATCHES_ASSIGNED_PROXY|VPN_START_RESULT)='
  echo "TIKTOK_INSTALLED=$tiktok_installed"
  echo "INSTAGRAM_INSTALLED=$instagram_installed"
  echo "TIKTOK_RUNNING=$([ -z "$(docker exec "$container" pidof com.zhiliaoapp.musically 2>/dev/null || true)" ] && echo false || echo true)"
  echo "INSTAGRAM_RUNNING=$([ -z "$(docker exec "$container" pidof com.instagram.android 2>/dev/null || true)" ] && echo false || echo true)"
}

verify_device device-1 omni-device-1 5556 168.235.150.25 \
  omni-pilot-adb-bridge.service omni-pilot-vpn-guard.service 1 1
verify_device device-2 omni-device-2 5558 199.187.190.17 \
  omni-device-2-adb-bridge.service omni-device-2-vpn-guard.service 0 0

curl -fsS http://127.0.0.1:3036/api/inventory | python3 -c '
import json, sys
d=json.load(sys.stdin)
active=[x for x in d["devices"] if x["status"] != "retired"]
assignments=sorted((x for x in d["assignments"] if x["id"] in (16,17)), key=lambda x:x["id"])
assert d["counts"]["devices"]["activeRedroid"] == 2
assert len(assignments) == 2
assert all(x["launchState"] == "BLOCKED" for x in assignments)
assert all(any("no stored credentials" in blocker for blocker in x["blockers"]) for x in assignments)
assert len({x["deviceId"] for x in assignments}) == 2
assert len({x["accountId"] for x in assignments}) == 2
assert len({x["proxyId"] for x in assignments}) == 2
print("ACTIVE_REDROID_DEVICES="+str(d["counts"]["devices"]["activeRedroid"]))
print("RETIRED_LEGACY_DEVICES="+str(d["counts"]["devices"]["retiredLegacy"]))
for x in active:
    print("INVENTORY_DEVICE_{}=serial={} container={} data={}".format(x["id"], x["adbSerial"], x.get("metadata",{}).get("container"), x.get("dataPath")))
for x in assignments:
    print("ASSIGNMENT_{}=device={} account={} proxy={} state={}".format(x["id"], x["deviceId"], x["accountId"], x["proxyId"], x["launchState"]))
print("ASSIGNMENT_RESOURCES_UNIQUE="+str(len({(x["deviceId"],x["accountId"],x["proxyId"]) for x in assignments}) == 2).lower())
'

firewall_rules=$(sudo iptables -S DOCKER-USER 2>/dev/null | grep -c '^-A' || true)
[ "$firewall_rules" = 0 ] || { echo FAILED=stale_firewall_rules; exit 1; }
echo "DOCKER_USER_RULE_COUNT=$firewall_rules"
echo "VERIFY_TWO_DEVICE_RESULT=ok"
