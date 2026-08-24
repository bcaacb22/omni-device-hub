#!/usr/bin/env bash
# Creates the second ReDroid from the proven image without giving it a direct-
# egress window. It boots on Docker's none network, installs Super Proxy from
# local APKs, enables always-on lockdown, and only then attaches the bridge network.

set -euo pipefail

SOURCE_DIR=$(cd "$(dirname "$0")" && pwd)
CONTAINER=${OMNI_CONTAINER:-omni-device-2}
IMAGE=${OMNI_REDROID_IMAGE:-omni-redroid:12.0.0_64only-vpn1}
DATA_DIR=${OMNI_DATA_DIR:-/srv/redroid/device-2}
APK_DIR=${OMNI_SUPERPROXY_APK_DIR:-/tmp/device2-apks}
BRIDGE_PORT=${OMNI_BRIDGE_PORT:-5558}
BRIDGE_UNIT=${OMNI_BRIDGE_UNIT:-omni-device-2-adb-bridge.service}
DOCKER_NETWORK=${OMNI_DOCKER_NETWORK:-omni-redroid}
DOCKER_SUBNET=${OMNI_DOCKER_SUBNET:-172.28.0.0/24}
CONTAINER_IP=${OMNI_CONTAINER_IP:-172.28.0.2}
PACKAGE=com.scheler.superproxy
BOOT_TIMEOUT=${OMNI_BOOT_TIMEOUT:-240}

fail() { echo "FAILED=$1"; exit 1; }

docker image inspect "$IMAGE" >/dev/null 2>&1 || fail "image_missing"
[ -d "$APK_DIR" ] || fail "apk_directory_missing"

mapfile -t apks < <(find "$APK_DIR" -maxdepth 1 -type f -name '*.apk' | sort)
[ "${#apks[@]}" -ge 2 ] || fail "complete_split_set_missing"

container_id=$(docker ps -aq -f name=^/${CONTAINER}$)
if [ -z "$container_id" ]; then
  if [ -e "$DATA_DIR" ]; then
    echo "PERSISTENT_DATA_REUSED=true"
  else
    sudo install -d -o root -g root -m 0750 "$DATA_DIR"
  fi
  docker run -d --name "$CONTAINER" --restart unless-stopped --privileged \
    --security-opt label=disable --network none -v "$DATA_DIR:/data" "$IMAGE" \
    androidboot.redroid_width=720 androidboot.redroid_height=1280 \
    androidboot.redroid_dpi=320 androidboot.redroid_fps=30 \
    androidboot.use_memfd=1 >/dev/null || fail "container_start_failed"
  echo "CONTAINER_STARTED=true"
  echo "NETWORK_DURING_SETUP=none"
else
  [ "$(docker inspect -f '{{.Config.Image}}' "$CONTAINER")" = "$IMAGE" ] || fail "existing_container_image_mismatch"
  docker inspect -f '{{json .HostConfig.Binds}}' "$CONTAINER" | grep -Fq "$DATA_DIR:/data" \
    || fail "existing_container_data_bind_mismatch"
  if [ "$(docker inspect -f '{{.State.Status}}' "$CONTAINER")" != running ]; then
    [ "$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$CONTAINER")" = none ] \
      || fail "stopped_networked_container_requires_safe_resume"
    docker start "$CONTAINER" >/dev/null
  fi
  echo "CONTAINER_RESUMED=true"
fi

waited=0
while [ "$waited" -lt "$BOOT_TIMEOUT" ]; do
  [ "$(docker exec "$CONTAINER" getprop sys.boot_completed 2>/dev/null | tr -d '\r\n')" = 1 ] && break
  sleep 5
  waited=$((waited + 5))
done
echo "BOOT_WAIT_SECONDS=$waited"
[ "$(docker exec "$CONTAINER" getprop sys.boot_completed 2>/dev/null | tr -d '\r\n')" = 1 ] || fail "android_did_not_boot"
[ "$(docker exec "$CONTAINER" readlink /dev/tun 2>/dev/null | tr -d '\r\n')" = /dev/net/tun ] || fail "dev_tun_missing"
for scope in all default; do
  [ "$(docker exec "$CONTAINER" cat "/proc/sys/net/ipv4/conf/$scope/rp_filter" 2>/dev/null | tr -d '\r\n')" = 0 ] \
    || fail "rp_filter_not_zero_${scope}"
done

# The worker-side bridge reaches adbd through docker exec and container loopback,
# so split APKs can be installed while the Android container still has no network.
sudo install -o root -g root -m 0644 \
  "$SOURCE_DIR/../scripts/worker/$BRIDGE_UNIT" "/etc/systemd/system/$BRIDGE_UNIT" \
  || fail "bridge_unit_install_failed"
sudo systemctl daemon-reload
sudo systemctl enable --now "$BRIDGE_UNIT" >/dev/null 2>&1 || fail "bridge_unit_start_failed"

adb start-server >/dev/null 2>&1
adb disconnect "127.0.0.1:$BRIDGE_PORT" >/dev/null 2>&1 || true
state=unreachable
for _ in $(seq 1 15); do
  adb connect "127.0.0.1:$BRIDGE_PORT" >/dev/null 2>&1 || true
  candidate=$(timeout 8 adb -s "127.0.0.1:$BRIDGE_PORT" get-state 2>/dev/null | tr -d '\r\n' || true)
  if [ "$candidate" = device ]; then state=device; break; fi
  sleep 2
done
echo "ADB_THROUGH_BRIDGE_DURING_SETUP=$state"
[ "$state" = device ] || fail "adb_bridge_unreachable_during_setup"

if ! docker exec "$CONTAINER" cmd package list packages "$PACKAGE" | grep -q "$PACKAGE"; then
  if ! install_output=$(adb -s "127.0.0.1:$BRIDGE_PORT" install-multiple -r "${apks[@]}" 2>&1); then
    echo "SUPER_PROXY_INSTALL_OUTPUT=$install_output"
    fail "superproxy_install_failed"
  fi
fi
docker exec "$CONTAINER" cmd package list packages "$PACKAGE" | grep -q "$PACKAGE" \
  || fail "superproxy_package_missing"
echo "SUPER_PROXY_INSTALLED=true"

# Fail closed before the container receives a network interface.
docker exec "$CONTAINER" settings put secure always_on_vpn_app "$PACKAGE"
docker exec "$CONTAINER" settings put secure always_on_vpn_lockdown 1
echo "ALWAYS_ON_PACKAGE=$(docker exec "$CONTAINER" settings get secure always_on_vpn_app | tr -d '\r\n')"
echo "LOCKDOWN=$(docker exec "$CONTAINER" settings get secure always_on_vpn_lockdown | tr -d '\r\n')"

network_mode=$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$CONTAINER")
if [ "$network_mode" = none ]; then
  # Docker cannot attach a container using the private `none` network to another
  # network. Recreate only device 2 against its persistent data, and hold a host-
  # level egress drop until Android has loaded the stored lockdown settings.
  docker rm -f "$CONTAINER" >/dev/null || fail "isolated_container_remove_failed"
  if ! docker network inspect "$DOCKER_NETWORK" >/dev/null 2>&1; then
    docker network create --driver bridge --subnet "$DOCKER_SUBNET" "$DOCKER_NETWORK" >/dev/null \
      || fail "dedicated_network_create_failed"
  fi
  docker network inspect -f '{{range .IPAM.Config}}{{.Subnet}}{{end}}' "$DOCKER_NETWORK" \
    | grep -Fxq "$DOCKER_SUBNET" || fail "dedicated_network_subnet_mismatch"
  docker create --name "$CONTAINER" --restart unless-stopped --privileged \
    --security-opt label=disable --network "$DOCKER_NETWORK" --ip "$CONTAINER_IP" \
    -v "$DATA_DIR:/data" "$IMAGE" \
    androidboot.redroid_width=720 androidboot.redroid_height=1280 \
    androidboot.redroid_dpi=320 androidboot.redroid_fps=30 \
    androidboot.use_memfd=1 >/dev/null || fail "networked_container_create_failed"
  if sudo iptables -C DOCKER-USER -s "$CONTAINER_IP" ! -d "$DOCKER_SUBNET" -j DROP >/dev/null 2>&1; then
    firewall_rule_added=false
  else
    sudo iptables -I DOCKER-USER 1 -s "$CONTAINER_IP" ! -d "$DOCKER_SUBNET" -j DROP \
      || fail "temporary_firewall_rule_failed"
    firewall_rule_added=true
  fi
  echo "TEMP_FIREWALL_RULE=active"
  docker start "$CONTAINER" >/dev/null || fail "networked_container_start_failed"
  waited=0
  while [ "$waited" -lt "$BOOT_TIMEOUT" ]; do
    [ "$(docker exec "$CONTAINER" getprop sys.boot_completed 2>/dev/null | tr -d '\r\n')" = 1 ] && break
    sleep 5
    waited=$((waited + 5))
  done
  [ "$(docker exec "$CONTAINER" getprop sys.boot_completed 2>/dev/null | tr -d '\r\n')" = 1 ] \
    || fail "networked_android_did_not_boot"
  [ "$(docker exec "$CONTAINER" settings get secure always_on_vpn_app | tr -d '\r\n')" = "$PACKAGE" ] \
    || fail "always_on_not_persisted"
  [ "$(docker exec "$CONTAINER" settings get secure always_on_vpn_lockdown | tr -d '\r\n')" = 1 ] \
    || fail "lockdown_not_persisted"
  if [ "$firewall_rule_added" = true ]; then
    sudo iptables -D DOCKER-USER -s "$CONTAINER_IP" ! -d "$DOCKER_SUBNET" -j DROP \
      || fail "temporary_firewall_rule_cleanup_failed"
  fi
  echo "TEMP_FIREWALL_RULE=absent"
fi
echo "NETWORK_ATTACHED_AFTER_LOCKDOWN=true"
[ "$(docker exec "$CONTAINER" cat /proc/sys/net/ipv4/conf/eth0/rp_filter 2>/dev/null | tr -d '\r\n')" = 0 ] \
  || fail "rp_filter_not_zero_eth0"

echo "ADB_THROUGH_BRIDGE=$state"
[ "$state" = device ] || fail "adb_bridge_unreachable"

echo "CONTAINER_IMAGE=$(docker inspect -f '{{.Config.Image}}' "$CONTAINER")"
echo "CONTAINER_RESTART_POLICY=$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$CONTAINER")"
echo "CONTAINER_DATA_BIND=$(docker inspect -f '{{json .HostConfig.Binds}}' "$CONTAINER")"
echo "BRIDGE_LISTENING_ON=$(ss -ltn "sport = :$BRIDGE_PORT" | tail -n +2 | awk '{print $4}')"
echo "VPN_TRANSPORT=$(docker exec "$CONTAINER" dumpsys connectivity 2>/dev/null | grep -q 'VPN CONNECTED' && echo active || echo down)"
echo "PROVISION_RESULT=ok"
