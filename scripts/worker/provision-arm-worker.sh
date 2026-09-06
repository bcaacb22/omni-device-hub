#!/usr/bin/env bash
# Provision an ARM64 RealOmni worker: kernel binder, binderfs, Docker, ADB, and the
# directory layout the Hub expects. Idempotent — safe to re-run.
#
# ARM is required, not preferred:
#   - TikTok/Instagram are ARM apps; on ARM they install natively (arm64-v8a) from a
#     stock ReDroid image with no libndk translator and no custom per-version build.
#   - The x86 Android 15 compositor aborts on the first screen capture with video on
#     screen; ARM survived 80 captures with zero crashes.
#   - A Pixel 6 identity is incoherent on x86 because the ABI list gives it away.
#
# Ubuntu is required over Debian: Debian's cloud kernel ships with
# CONFIG_ANDROID_BINDER_IPC unset and no binder module, so ReDroid cannot run at all.
#
# Binder is NOT persistent by default. The lab needed a manual modprobe after every
# reboot; on production that would silently break every device on any restart, so this
# installs a modules-load entry and a systemd mount unit.

set -euo pipefail

fail() { echo "FAILED=$1" >&2; exit 1; }
[[ "$(uname -m)" == "aarch64" ]] || fail "not_arm64:$(uname -m)"
. /etc/os-release
[[ "${ID:-}" == "ubuntu" ]] || fail "not_ubuntu:${ID:-unknown}"

echo "ARCH=$(uname -m) KERNEL=$(uname -r) OS=$PRETTY_NAME"

# ---------------------------------------------------------------- packages
export DEBIAN_FRONTEND=noninteractive
sudo apt-get update -qq >/dev/null 2>&1 || fail "apt_update"
sudo apt-get install -y -qq \
  "linux-modules-extra-$(uname -r)" docker.io adb python3 >/dev/null 2>&1 || fail "apt_install"
echo "DOCKER=$(docker --version | cut -d, -f1)"

# ---------------------------------------------------------------- binder
sudo modinfo binder_linux >/dev/null 2>&1 || fail "binder_module_unavailable"
if ! lsmod | grep -q '^binder_linux'; then
  sudo modprobe binder_linux devices="binder,hwbinder,vndbinder" || fail "binder_modprobe"
fi

# Persist across reboot: load the module and pass its device list.
echo 'binder_linux' | sudo tee /etc/modules-load.d/realomni-binder.conf >/dev/null
echo 'options binder_linux devices=binder,hwbinder,vndbinder' \
  | sudo tee /etc/modprobe.d/realomni-binder.conf >/dev/null

# binderfs must be mounted before Docker starts containers.
#
# /dev is a fresh tmpfs on every boot, so the mount point does not survive and any
# ConditionPathExists guard on it will skip the unit at boot (caught by a reboot
# test 2026-09-05: module loaded, mount skipped, no /dev/binderfs). systemd creates
# the directory for a mount unit itself, so no condition and no pre-created dir.
sudo install -d -m 0755 /dev/binderfs
sudo tee /etc/systemd/system/dev-binderfs.mount >/dev/null <<'EOF'
[Unit]
Description=RealOmni binderfs (required by ReDroid)
Before=docker.service
After=systemd-modules-load.service

[Mount]
What=binder
Where=/dev/binderfs
Type=binder

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now dev-binderfs.mount >/dev/null 2>&1 || true
mountpoint -q /dev/binderfs || sudo mount -t binder binder /dev/binderfs || fail "binderfs_mount"
echo "BINDERFS=$(ls /dev/binderfs | tr '\n' ' ')"

# Docker must start after binderfs.
sudo install -d -m 0755 /etc/systemd/system/docker.service.d
sudo tee /etc/systemd/system/docker.service.d/10-realomni-binderfs.conf >/dev/null <<'EOF'
[Unit]
After=dev-binderfs.mount
Requires=dev-binderfs.mount
EOF
sudo systemctl daemon-reload
sudo systemctl enable docker >/dev/null 2>&1 || true
sudo systemctl restart docker || fail "docker_restart"

# ---------------------------------------------------------------- nat / egress
# The egress enforcer redirects all phone TCP into gost with an iptables
# REDIRECT target. xt_REDIRECT is NOT loaded by default on the GCP kernel: the
# first attempt failed with "Extension REDIRECT revision 0 not supported, missing
# kernel module?" and, worse, a missing module means the redirect silently does
# not apply and the phone runs wide open. Load and persist it.
for module in nf_nat xt_nat xt_REDIRECT; do
  sudo modprobe "$module" || fail "modprobe_$module"
done
printf 'nf_nat\nxt_nat\nxt_REDIRECT\n' \
  | sudo tee /etc/modules-load.d/realomni-nat.conf >/dev/null
echo "NAT_MODULES=$(lsmod | grep -c -E '^(xt_REDIRECT|xt_nat|nf_nat) ')"

# ---------------------------------------------------------------- layout
sudo install -d -m 0755 /srv/redroid /srv/redroid/profiles /srv/redroid/apks /srv/redroid/baselines
sudo install -d -m 0700 /var/lib/omni-hub 2>/dev/null || true

echo "DOCKER_ACTIVE=$(systemctl is-active docker)"
echo "BINDERFS_ACTIVE=$(systemctl is-active dev-binderfs.mount)"
echo "BINDER_PERSISTED=true"
echo "PROVISION_ARM_WORKER=ok"
