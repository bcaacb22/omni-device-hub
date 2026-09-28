#!/usr/bin/env bash
# Restricted gate wrapper for the Hub's vessel-readiness SSH key.
#
# This script is the ForcedCommand target in the gate account's
# authorized_keys for the hub-gate key. The Hub's requested command arrives in
# SSH_ORIGINAL_COMMAND. Exactly one verb is accepted — `omni-ready <phone>` —
# where <phone> must already be configured under /etc/realomni/phones.d/
# (root-owned, the same source of truth the supervisor uses). Everything else
# is refused. No shell, no other commands, no forwarding: the Hub can ask "is
# this vessel ready?" and nothing else.
set -euo pipefail

REQUEST=${SSH_ORIGINAL_COMMAND:-}
read -r VERB PHONE EXTRA <<<"$REQUEST" || true

if [[ "${VERB:-}" != "omni-ready" || -z "${PHONE:-}" || -n "${EXTRA:-}" ]]; then
  echo 'GATE_REFUSED=unknown_command' >&2
  exit 126
fi
if [[ ! "$PHONE" =~ ^omni-phone-[a-z0-9_-]{1,48}$ ]]; then
  echo 'GATE_REFUSED=invalid_phone' >&2
  exit 126
fi

# Whitelist from the root-owned phone configuration: the gate can only ask
# about vessels this host is configured to run. phones.d is root-only, so the
# readability test itself goes through the pinned sudo grant.
if ! sudo -n test -r /etc/realomni/phones.d/$PHONE.env; then
  echo 'GATE_REFUSED=unconfigured_phone' >&2
  exit 126
fi

# omni-ready.sh needs root for docker, nft and the host-guard state. sudo is
# already pinned for this account; the command is a fixed absolute path.
exec sudo -n /usr/local/bin/omni-ready.sh "$PHONE"
