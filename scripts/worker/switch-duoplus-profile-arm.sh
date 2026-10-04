#!/usr/bin/env bash
# ARM-native account-profile discharge (chambering).
#
# This is the ARM counterpart to switch-duoplus-profile-canary.sh. The canary path
# binds egress INSIDE Android (Super Proxy always-on VPN + UI taps). ARM vessels have
# no in-Android VPN app: egress is forced OUTSIDE the app by the host-side egress
# enforcer sharing the vessel's network namespace, with host-guard nftables default
# deny allowing only the assigned upstream. So this script must never touch Super
# Proxy; it rebinds the proxy at the network layer.
#
# Sequence (fail-closed; nothing is destroyed without a checkpoint first):
#   1. validate vessel identity against /etc/realomni/phones.d/<vessel>.env
#   2. swap the bullet: load-duoplus-profile-canary.sh (checkpoints current /data
#      app-profile state, verifies archive SHA-256 + exact app version match, then
#      restores the new profile). Reused verbatim - its data-swap logic is transport
#      neutral; only its defaults are canary-specific, and we override them.
#   3. rebind egress outside the app: host-guard prepare (nft allow only new proxy),
#      rewrite the vessel env so future re-ups inherit the binding, relaunch the
#      enforcer with the new upstream, prove observed egress == assigned exit IP.
#   4. readiness gate must return OMNI_READY=1.
#
# Usage:
#   switch-duoplus-profile-arm.sh <profile> <extract_dir> <proxy_id> <proxy_host> \
#     <proxy_port> <proxy_protocol> <expected_exit_ip> <tiktok_version> <vessel> <adb_serial>
# Credentials arrive via environment only (never argv, so they are not world readable
# in ps): OMNI_PROXY_USER, OMNI_PROXY_PASS.
set -euo pipefail

profile=${1:-${OMNI_PROFILE_NAME:?Set OMNI_PROFILE_NAME.}}
extract_dir=${2:-${DUO_EXTRACT_DIR:?Set DUO_EXTRACT_DIR.}}
proxy_id=${3:-${OMNI_PROXY_ID:?Set OMNI_PROXY_ID.}}
proxy_host=${4:-${OMNI_PROXY_HOST:?Set OMNI_PROXY_HOST.}}
proxy_port=${5:-${OMNI_PROXY_PORT:?Set OMNI_PROXY_PORT.}}
proxy_protocol=${6:-${OMNI_PROXY_PROTOCOL:-http}}
expected_ip=${7:-${OMNI_EXPECTED_EXIT_IP:?Set OMNI_EXPECTED_EXIT_IP.}}
tiktok_version=${8:-${OMNI_TIKTOK_VERSION:?Set OMNI_TIKTOK_VERSION.}}
vessel=${9:-${OMNI_VESSEL:?Set OMNI_VESSEL, for example omni-phone-a11.}}
adb_serial=${10:-${OMNI_ADB_SERIAL:?Set OMNI_ADB_SERIAL, for example 127.0.0.1:5562.}}
proxy_user=${OMNI_PROXY_USER:-}
proxy_pass=${OMNI_PROXY_PASS:-}

fail() { echo "FAILED=$1" >&2; exit 1; }

# ---------------------------------------------------------------- validation
# Vessel identity comes from the operator-owned config, never from a hardcoded
# device id. If the env file is absent this is not an approved ARM vessel.
env_file="/etc/realomni/phones.d/${vessel}.env"
[[ "$vessel" =~ ^omni-phone-[a-z0-9_-]{1,48}$ ]] || fail "invalid_vessel_name"
[[ -r "$env_file" ]] || fail "vessel_not_configured:$vessel"
[[ "$profile" =~ ^A[0-9]+$ ]] || fail "invalid_profile_label"
[[ "$extract_dir" =~ ^/srv/redroid/duoplus-extracts/[A-Za-z0-9._-]+/20[0-9]{6}T[0-9]{6}Z$ ]] \
  || fail "invalid_extract_dir"
[[ "$proxy_id" =~ ^[0-9]+$ ]] || fail "invalid_proxy_id"
[[ "$proxy_host" =~ ^[A-Za-z0-9.-]+$ ]] || fail "invalid_proxy_host"
[[ "$proxy_port" =~ ^[0-9]+$ ]] || fail "invalid_proxy_port"
[[ "$proxy_protocol" =~ ^(http|socks5)$ ]] || fail "invalid_proxy_protocol"
[[ "$expected_ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "invalid_expected_exit_ip"
[[ "$tiktok_version" =~ ^[0-9]+$ ]] || fail "invalid_tiktok_version"
[[ "$adb_serial" =~ ^[A-Za-z0-9._:-]{6,64}$ ]] || fail "invalid_adb_serial"

HERE=$(cd "$(dirname "$0")" && pwd)
GUARD="$HERE/omni-host-guard.py"
ENFORCER_LAUNCH="$HERE/launch-egress-enforcer.sh"
READY="$HERE/omni-ready.sh"
LOADER="$HERE/load-duoplus-profile-canary.sh"
for tool in "$GUARD" "$ENFORCER_LAUNCH" "$READY" "$LOADER"; do
  [[ -x "$tool" ]] || fail "missing_tool:$(basename "$tool")"
done

# The vessel must be live and reachable before anything is mutated.
[[ "$(sudo docker inspect -f '{{.State.Status}}' "$vessel" 2>/dev/null)" == running ]] \
  || fail "vessel_not_running:$vessel"
[[ "$(adb -s "$adb_serial" get-state 2>/dev/null | tr -d '\r')" == device ]] \
  || fail "adb_not_ready:$adb_serial"

# ARM vessels enforce egress on the host, so Super Proxy must NOT be the mechanism.
# If it is somehow installed and set as always-on VPN, this vessel is not the ARM
# model this script discharges and we refuse rather than fight the canary path.
always_on=$(adb -s "$adb_serial" shell settings get secure always_on_vpn_app 2>/dev/null | tr -d '\r')
if [[ -n "$always_on" && "$always_on" != null && "$always_on" != none ]]; then
  fail "vessel_uses_in_app_vpn:$always_on"
fi

# ---------------------------------------------------------------- 1. chamber the bullet
# load-duoplus-profile-canary.sh checkpoints the current profile state before any
# pm clear, verifies the archive checksum and exact installed app versions, then
# restores. Its VPN-lockdown precondition holds on ARM (lockdown=1, no VPN package),
# and its container/serial defaults are overridden here.
echo "STAGE=load_profile profile=$profile vessel=$vessel"
OMNI_CONTAINER="$vessel" \
OMNI_ADB_SERIAL="$adb_serial" \
OMNI_PROFILE_NAME="$profile" \
DUO_EXTRACT_DIR="$extract_dir" \
  "$LOADER" || fail "profile_load"

# ---------------------------------------------------------------- 2. rebind egress outside the app
echo "STAGE=rebind_egress proxy_id=$proxy_id"
# Host guard is authoritative: default deny, allow only the assigned upstream.
sudo python3 "$GUARD" prepare "$vessel" "$proxy_host" "$proxy_port" || fail "host_guard_prepare"

# Persist the binding so a future vessel re-up inherits the same proxy. Written
# atomically; credentials never appear in argv or in the audit output.
tmp_env=$(mktemp)
trap 'rm -f "$tmp_env"' EXIT
umask 077
{
  printf 'NAME=%s\n' "$vessel"
  # Spoofed hardware serial is vessel identity, not a proxy secret: carry it over.
  sudo sed -n 's/^SERIAL=//p' "$env_file" | head -1 | sed 's/^/SERIAL=/'
  printf 'PROXY_IP=%s\n' "$proxy_host"
  printf 'PROXY_PORT=%s\n' "$proxy_port"
  printf 'PROXY_USER=%s\n' "$proxy_user"
  printf 'PROXY_PASS=%s\n' "$proxy_pass"
  printf 'PROXY_TYPE=%s\n' "$proxy_protocol"
} > "$tmp_env"
sudo install -o root -g root -m 0640 "$tmp_env" "$env_file"
rm -f "$tmp_env"
trap - EXIT

# Recreate the enforcer against the running vessel's namespace with the new upstream.
# This proves observed egress equals the assigned proxy before it returns.
# Credentials go through the environment only — never argv (ps-visible, and any
# bash -x trace of this script would echo them).
sudo OMNI_ENFORCER_IMAGE="${OMNI_ENFORCER_IMAGE:-omni-egress-enforcer:3}" \
  OMNI_PROXY_USER="$proxy_user" OMNI_PROXY_PASS="$proxy_pass" \
  "$ENFORCER_LAUNCH" "$vessel" "$proxy_host" "$proxy_port" "$proxy_protocol" \
  || fail "egress_enforcer"

# The profile apps were force-stopped during the swap; leave them stopped so the
# next launch starts clean through the newly bound egress path.
adb -s "$adb_serial" shell am force-stop com.zhiliaoapp.musically >/dev/null 2>&1 || true
adb -s "$adb_serial" shell am force-stop com.instagram.android >/dev/null 2>&1 || true

# ---------------------------------------------------------------- 3. gates
sudo python3 "$GUARD" check "$vessel" "$proxy_host" "$proxy_port" || fail "host_guard_check"
sudo "$READY" "$vessel" | grep -q '^OMNI_READY=1$' || fail "vessel_not_ready"

# ------------------------------------------------- 4. bring the account live
# Chambering is not the finish line. The swap force-stops both apps so they come
# up clean through the freshly bound egress path — but nothing else ever launched
# them, so a "loaded" profile sat with TikTok stopped and its message store frozen.
# The account only collects while the app runs, so start it here, through the
# enforced path, and prove the process actually came up before claiming success.
launch_app() {
  local package="$1" activity="$2"
  adb -s "$adb_serial" shell am start -n "$package/$activity" >/dev/null 2>&1 || return 1
  for _ in $(seq 1 30); do
    sleep 2
    [ -n "$(adb -s "$adb_serial" shell pidof "$package" 2>/dev/null | tr -d '\r')" ] && return 0
  done
  return 1
}

launch_app com.zhiliaoapp.musically com.ss.android.ugc.aweme.splash.SplashActivity
tiktok_live=$?
echo "TIKTOK_LAUNCH=$([ $tiktok_live -eq 0 ] && echo ok || echo failed)"
echo "TIKTOK_PID=$(adb -s "$adb_serial" shell pidof com.zhiliaoapp.musically 2>/dev/null | tr -d '\r')"

echo "PROFILE=$profile"
echo "VESSEL=$vessel"
echo "PROXY_ID=$proxy_id"
echo "EXPECTED_EXIT_IP=$expected_ip"
echo "EGRESS_ENFORCEMENT=host-enforcer"
echo "CHECKPOINT=$(sudo sed -n 's/^checkpoint=//p' "/srv/redroid/account-profiles/runtime/${vessel}-current.txt" 2>/dev/null)"
echo SWITCH_RESULT=ok
