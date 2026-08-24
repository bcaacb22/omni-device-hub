# Reproducible RealOmni ReDroid image.
#
# The pilot proved two things are required before Android's VpnService can hold a
# Super Proxy tunnel inside a ReDroid container:
#
#   1. Android's VpnJni opens /dev/tun, while ReDroid exposes /dev/net/tun.
#      Without the link, establish() fails with "Cannot allocate TUN: Bad file
#      descriptor" even though the app already has VPN consent.
#   2. Strict reverse-path filtering drops the proxy's replies once the VPN route
#      becomes default, so the app's protected sockets time out.
#
# Those fixes previously lived only in device 1's writable container layer, which
# survives docker restart and VM reboot but is lost the moment a container is
# recreated. Baking them into an image makes every new device get them at boot.
#
# init parses /vendor/etc/init as a directory, alongside the stock redroid.*.rc
# service files. The mode matters: an identical fragment copied in at 0664 was
# observed NOT to apply, leaving /dev/tun absent and rp_filter at 1, so
# build-redroid-image.sh forces 0644 in the build context before this COPY.
ARG REDROID_BASE=redroid/redroid:12.0.0_64only-latest
FROM ${REDROID_BASE}

COPY omni-vpn-compat.rc /vendor/etc/init/omni-vpn-compat.rc

LABEL org.opencontainers.image.title="RealOmni ReDroid" \
      org.opencontainers.image.description="ReDroid with VpnService compatibility for Super Proxy lockdown" \
      com.realomni.vpn-compat="dev-tun-symlink,rp_filter-0"
