# Egress enforcer image.
#
# gost, not redsocks: redsocks 0.5 reaches the destination through the proxy and
# then dies on "splice(to client): Input/output error" on this arm64 6.17 kernel,
# giving 0/6 successful requests (measured 2026-09-06). gost's transparent
# redirect handler does not use splice and is fast enough for video.
FROM ubuntu:24.04
ARG GOST_VERSION=3.3.0
ARG TARGETARCH
RUN apt-get update -qq \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
      iptables iproute2 util-linux python3-minimal curl ca-certificates >/dev/null \
 && arch="${TARGETARCH:-$(dpkg --print-architecture)}" \
 && case "$arch" in \
      arm64) gost_arch=arm64 ;; \
      amd64|x86_64) gost_arch=amd64 ;; \
      *) echo "unsupported arch: $arch" >&2; exit 1 ;; \
    esac \
 && curl -sL "https://github.com/go-gost/gost/releases/download/v${GOST_VERSION}/gost_${GOST_VERSION}_linux_${gost_arch}.tar.gz" \
      -o /tmp/gost.tar.gz \
 && tar -xzf /tmp/gost.tar.gz -C /usr/local/bin gost \
 && chmod +x /usr/local/bin/gost \
 && rm -f /tmp/gost.tar.gz \
 && apt-get purge -y -qq curl >/dev/null \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -u 7777 -M -s /usr/sbin/nologin omniegress
COPY dns-relay.py /usr/local/bin/dns-relay.py
COPY policy.py /usr/local/bin/policy.py
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /usr/local/bin/dns-relay.py /entrypoint.sh
ENTRYPOINT ["/entrypoint.sh"]
