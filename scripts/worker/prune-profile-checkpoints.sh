#!/usr/bin/env bash
# prune-profile-checkpoints — keep the checkpoint store bounded, forever.
#
# Every chambering writes a pre-clear checkpoint tarball (~170MB) and nothing
# ever removed them: 806 tarballs / 71G filled the production disk in three
# days and froze deploys, scp, and DB writes. Retention: per (vessel, profile)
# prefix keep the 3 NEWEST checkpoints, plus every checkpoint a live runtime
# receipt points at (those are the only guaranteed restore paths). Siblings
# (.sha256) go with their tarball.
#
# Idempotent and safe to run at any time — chambering only ever ADDS files,
# and the protected set is recomputed from the receipts on every run.
# Install: systemd timer omni-checkpoint-prune.timer (every 6h), or run by hand.
set -uo pipefail

CP="${OMNI_CHECKPOINT_DIR:-/srv/redroid/account-profiles/checkpoints}"
RT="${OMNI_CHECKPOINT_RUNTIME:-/srv/redroid/account-profiles/runtime}"
KEEP="${OMNI_CHECKPOINT_KEEP:-3}"

[ -d "$CP" ] || { echo "checkpoint dir absent: $CP"; exit 0; }

before_kb=$(df -k / | awk 'NR==2{print $4}')

# Protected: every checkpoint named by a live runtime receipt.
protected=$(mktemp)
if compgen -G "$RT/*-current.txt" > /dev/null 2>&1; then
  grep -ho 'checkpoint=[^ ]*' "$RT"/*-current.txt 2>/dev/null | cut -d= -f2 |
    while read -r p; do [ -n "$p" ] && basename "$p"; done | sort -u > "$protected"
fi

# Delete list: per prefix (omni-phone-<v>-pre-<label>), newest-first, skip the
# KEEP newest, then subtract the protected set.
candidates=$(mktemp)
ls "$CP" 2>/dev/null | grep '\.tar\.gz$' |
  sed -E 's/-2026[0-9T]+Z-[A-Za-z0-9]+\.tar\.gz$//' | sort -u |
  while read -r prefix; do
    ls -t "$CP" | grep -F "$prefix-2026" | grep '\.tar\.gz$' | tail -n +$((KEEP + 1))
  done | sort -u > "$candidates"

to_delete=$(mktemp)
comm -23 "$candidates" "$protected" > "$to_delete"

n=$(wc -l < "$to_delete")
if [ "$n" -gt 0 ]; then
  while read -r f; do
    rm -f "$CP/$f" "$CP/$f.sha256"
  done < "$to_delete"
  after_kb=$(df -k / | awk 'NR==2{print $4}')
  echo "pruned $n checkpoint tarballs; freed $(( (after_kb - before_kb) / 1024 )) MB"
else
  echo "nothing to prune (candidates=$n)"
fi

rm -f "$protected" "$candidates" "$to_delete"
exit 0
