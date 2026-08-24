#!/usr/bin/env bash
# RealOmni pilot: read-only worker state report. Changes nothing.
# Used to capture before/after evidence around restart recovery tests.

set -u

CONTAINER=${OMNI_CONTAINER:-omni-device-1}
BRIDGE_PORT=${OMNI_BRIDGE_PORT:-5556}
TEMP_RULE=(DOCKER-USER -s 172.17.0.2 ! -d 172.17.0.0/16 -j DROP)

dx() { docker exec "$CONTAINER" "$@"; }
trim() { tr -d '\r\n'; }

echo "REPORT_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "HOST_BOOT_ID=$(cat /proc/sys/kernel/random/boot_id)"
echo "HOST_UPTIME_SECONDS=$(cut -d' ' -f1 /proc/uptime)"

echo "DOCKER_UNIT_ENABLED=$(systemctl is-enabled docker.service 2>/dev/null)"
echo "DOCKER_UNIT_ACTIVE=$(systemctl is-active docker.service 2>/dev/null)"
echo "BINDERFS_UNIT_ENABLED=$(systemctl is-enabled dev-binderfs.mount 2>/dev/null)"
echo "BINDERFS_UNIT_ACTIVE=$(systemctl is-active dev-binderfs.mount 2>/dev/null)"
echo "GUARD_UNIT_ENABLED=$(systemctl is-enabled omni-pilot-vpn-guard.service 2>/dev/null)"
echo "GUARD_UNIT_ACTIVE=$(systemctl is-active omni-pilot-vpn-guard.service 2>/dev/null)"
echo "BRIDGE_UNIT_ENABLED=$(systemctl is-enabled omni-pilot-adb-bridge.service 2>/dev/null)"
echo "BRIDGE_UNIT_ACTIVE=$(systemctl is-active omni-pilot-adb-bridge.service 2>/dev/null)"
echo "BRIDGE_LISTENING_ON=$(ss -ltn "sport = :$BRIDGE_PORT" 2>/dev/null | tail -n +2 | awk '{print $4}')"

echo "CONTAINER_STATUS=$(docker inspect -f '{{.State.Status}}' "$CONTAINER" 2>/dev/null)"
echo "CONTAINER_RESTART_POLICY=$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$CONTAINER" 2>/dev/null)"
echo "CONTAINER_STARTED_AT=$(docker inspect -f '{{.State.StartedAt}}' "$CONTAINER" 2>/dev/null)"
echo "PUBLISHED_ADBD_PORT=$(docker inspect -f '{{json .HostConfig.PortBindings}}' "$CONTAINER" 2>/dev/null)"

echo "ANDROID_BOOT_COMPLETED=$(dx getprop sys.boot_completed 2>/dev/null | trim)"
echo "ANDROID_BOOT_TOKEN=$(dx getprop ro.boottime.init 2>/dev/null | trim)"
echo "ALWAYS_ON_PACKAGE=$(dx settings get secure always_on_vpn_app 2>/dev/null | trim)"
echo "LOCKDOWN=$(dx settings get secure always_on_vpn_lockdown 2>/dev/null | trim)"
echo "VPN_TRANSPORT=$(dx dumpsys connectivity 2>/dev/null | grep -q 'VPN CONNECTED' && echo active || echo down)"
echo "DEV_TUN_TARGET=$(dx readlink /dev/tun 2>/dev/null | trim)"
echo "RP_FILTER_ALL=$(dx cat /proc/sys/net/ipv4/conf/all/rp_filter 2>/dev/null | trim)"
echo "RP_FILTER_ETH0=$(dx cat /proc/sys/net/ipv4/conf/eth0/rp_filter 2>/dev/null | trim)"
echo "INIT_FRAGMENT_SHA256=$(dx sha256sum /vendor/etc/init/omni-vpn-compat.rc 2>/dev/null | awk '{print $1}')"
echo "TIKTOK_RUNNING=$(dx pidof com.zhiliaoapp.musically >/dev/null 2>&1 && echo true || echo false)"

if sudo iptables -C "${TEMP_RULE[@]}" >/dev/null 2>&1; then
  echo "TEMP_FIREWALL_RULE=present"
else
  echo "TEMP_FIREWALL_RULE=absent"
fi
echo "DOCKER_USER_RULE_COUNT=$(sudo iptables -S DOCKER-USER 2>/dev/null | grep -c '^-A')"
echo "STATE_REPORT=done"
