#!/usr/bin/env python3
"""
omni-profile-rotator — keep every chamberable account feeding on one vessel.

A vessel holds one profile at a time, so a single account can only ever be live
while it is chambered. This rotates the magazine: chamber an account through the
governed load endpoint, pull its conversations into the inbox, hold it long
enough to collect, then hand the vessel to the next account. Every account in
the rotation therefore feeds messaging on a recurring slice instead of one
account feeding forever and the rest going stale.

Doctrine it obeys:
  - Never mutates the vessel except through the governed load endpoint, so every
    chambering keeps its checkpoint, host-guard check and egress proof.
  - Fail-safe, never fail-open: a load that does not succeed rolls the vessel
    back to the last account known good, so the vessel is never left on a
    half-swapped or unknown profile.
  - Proves the sync actually landed (that account's conversations advanced)
    instead of trusting the HTTP 200.
  - Writes its own state file so the operator can see who is live and when the
    next rotation lands, without tailing logs.
"""

import json
import os
import signal
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

DB = os.environ.get("OMNI_ROTATOR_DB", "/var/lib/omni-hub/omni-inventory.db")
HUB = os.environ.get("OMNI_ROTATOR_HUB", "http://127.0.0.1:3036")
STATE = os.environ.get("OMNI_ROTATOR_STATE", "/var/lib/omni-hub/rotator-state.json")
VESSEL_TT = os.environ.get("OMNI_ROTATOR_TT_VERSION", "2024204030")
VESSEL = os.environ.get("OMNI_ROTATOR_VESSEL", "omni-phone-a11")
DWELL = int(os.environ.get("OMNI_ROTATOR_DWELL_SECONDS", "420"))
SETTLE = int(os.environ.get("OMNI_ROTATOR_SETTLE_SECONDS", "90"))
MAX_WAIT_SYNC = int(os.environ.get("OMNI_ROTATOR_MAX_WAIT_SYNC", "180"))
ACTOR = "operator"

_stop = False


def log(msg):
    ts = datetime.now(timezone.utc).isoformat(timespec="seconds")
    print(f"{ts} {msg}", flush=True)


def handle_stop(signum, _frame):
    global _stop
    _stop = True
    log(f"signal {signum} received; finishing the current chambering then stopping")


def http(method, path, body=None, timeout=600, attempts=4):
    """A hub restart (deploy, crash) drops an in-flight request mid-flight.
    That is a transient transport failure, not a refused load — retry it rather
    than counting it against the account."""
    data = json.dumps(body).encode() if body is not None else None
    last = None
    for attempt in range(1, attempts + 1):
        req = urllib.request.Request(
            HUB + path, data=data, method=method,
            headers={"content-type": "application/json", "x-omni-actor": ACTOR},
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode())
        except (urllib.error.URLError, ConnectionError, TimeoutError, OSError) as exc:
            last = exc
            if attempt >= attempts:
                break
            wait = 10 * attempt
            log(f"  transport error on {path} ({type(exc).__name__}); "
                f"retry {attempt}/{attempts - 1} in {wait}s")
            time.sleep(wait)
    raise RuntimeError(f"hub unreachable for {path}: {last}")


def query(sql, args=()):
    conn = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        return [dict(r) for r in conn.execute(sql, args).fetchall()]
    finally:
        conn.close()


def chambered_profile():
    try:
        out = subprocess.run(
            ["sed", "-n", "s/^profile=//p",
             f"/srv/redroid/account-profiles/runtime/{VESSEL}-current.txt"],
            capture_output=True, text=True, timeout=30,
        ).stdout.strip()
        return out or None
    except Exception:
        return None


def app_running():
    try:
        out = subprocess.run(
            ["docker", "exec", VESSEL, "sh", "-c",
             "pidof com.zhiliaoapp.musically"],
            capture_output=True, text=True, timeout=60,
        ).stdout.strip()
        return out.split()[0] if out else None
    except Exception:
        return None


def rotation():
    """Chamberable accounts: version-fit, linked, with a proxy, not archived."""
    rows = query(
        """SELECT p.id AS profile_id, p.source_label, p.account_id, p.status,
                  p.preferred_proxy_id, p.metadata, p.loaded_device_id,
                  a.username, a.platform, d.id AS device_id
             FROM account_profiles p
             LEFT JOIN platform_accounts a ON a.id = p.account_id
             LEFT JOIN devices d ON d.id = p.loaded_device_id
            WHERE p.status != 'archived' AND p.account_id IS NOT NULL"""
    )
    out = []
    for r in rows:
        try:
            meta = json.loads(r["metadata"]) if r["metadata"] else {}
        except Exception:
            meta = {}
        if str(meta.get("tiktokVersionCode") or "") != VESSEL_TT:
            continue
        if not r["preferred_proxy_id"]:
            continue
        out.append(r)
    out.sort(key=lambda r: int(str(r["source_label"]).lstrip("Aa") or 0))
    return out


def vessel_device_rows():
    """Online redroid rows WITH their identity columns (data_path, container).

    The devices table names each vessel: data_path = /srv/redroid/<vessel> and
    metadata.container = <vessel>. That mapping is the ground truth for which
    device row IS this rotator's vessel — stable across profile swaps, unlike
    receipts or 'loaded' status which are transient mid-chamber.
    """
    return query(
        """SELECT id, data_path, metadata FROM devices
            WHERE provider='redroid' AND status='online' ORDER BY id"""
    )


def pick_device(profiles, online_rows, receipt_label):
    """Resolve which online device IS this rotator's vessel — from ground truth.

    Never fall back to "first online device": with two vessels online that once
    meant a cohort-B profile could be chambered onto the cohort-A device and die
    on the version gate. Resolution order:
      1. the device whose data_path/metadata names VESSEL (stable identity)
      2. the receipt's profile, if it is in this rotation and its device is online
      3. the rotation profile whose status is 'loaded' on an online device
    Anything else raises — an unresolved vessel is an operator problem, not a guess.
    """
    online_ids = {str(r["id"]) for r in online_rows}
    # 1. vessel identity from the devices table itself.
    for row in online_rows:
        data_path = str(row.get("data_path") or "")
        if data_path.rstrip("/").rsplit("/", 1)[-1] == VESSEL:
            return int(row["id"])
        try:
            meta = json.loads(row["metadata"]) if row.get("metadata") else {}
        except Exception:
            meta = {}
        if str(meta.get("container") or "") == VESSEL:
            return int(row["id"])
    # 2. the chambered profile's device, if the DB still points at an online row.
    by_label = {p["source_label"]: p for p in profiles}
    if receipt_label and receipt_label in by_label:
        dev = by_label[receipt_label].get("loaded_device_id")
        if dev is not None and str(dev) in online_ids:
            return int(dev)
    # 3. any rotation profile currently loaded on an online device.
    loaded = [p for p in profiles
              if p["status"] == "loaded" and p["loaded_device_id"]
              and str(p["loaded_device_id"]) in online_ids]
    if loaded:
        return min(int(p["loaded_device_id"]) for p in loaded)
    raise RuntimeError(
        f"cannot resolve which online device is vessel {VESSEL!r}: no device "
        f"row names it, receipt profile {receipt_label!r} is absent/offline, "
        f"and no rotation profile is loaded — refusing to guess")


def device_for(profiles):
    """The online redroid this rotator's vessel actually is — never a dead canary row."""
    online_rows = vessel_device_rows()
    if not online_rows:
        raise RuntimeError("no online redroid vessel in inventory")
    return pick_device(profiles, online_rows, chambered_profile())


def account_conv_freshness(account_id):
    rows = query(
        """SELECT COUNT(*) n, MAX(updated_at) u FROM platform_conversations
            WHERE platform='tiktok' AND account_id = ?""", (account_id,),
    )
    return int(rows[0]["n"] or 0), (rows[0]["u"] or "")


def wait_for_sync(account_id, before, deadline=None):
    """Prove this account's inbox actually advanced, not just that HTTP said ok."""
    end = time.time() + (deadline or MAX_WAIT_SYNC)
    while time.time() < end and not _stop:
        try:
            http("POST", "/api/platforms/tiktok/native/sync", {}, timeout=300)
        except Exception as exc:
            log(f"  sync call failed ({type(exc).__name__}); retrying")
        n, u = account_conv_freshness(account_id)
        if u and (n > before[0] or u > before[1]):
            return True, n, u
        time.sleep(15)
    n, u = account_conv_freshness(account_id)
    return (u == before[1] and n == before[0]) is False, n, u


def chamber(profile, device_id):
    label = profile["source_label"]
    log(f"chambering {label} ({profile['username']}) profile_id={profile['profile_id']} "
        f"device={device_id} proxy={profile['preferred_proxy_id']}")
    res = http("POST", f"/api/inventory/profiles/{profile['profile_id']}/load",
               {"deviceId": device_id, "override": True}, timeout=600)
    if not res.get("ok"):
        raise RuntimeError(f"load refused for {label}: {str(res.get('error'))[-300:]}")
    now = chambered_profile()
    if now != label:
        raise RuntimeError(f"vessel reports {now!r} after loading {label!r}")
    pid = app_running()
    if not pid:
        raise RuntimeError(f"{label} chambered but TikTok is not running")
    log(f"  {label} chambered, TikTok pid={pid}")
    return res


def write_state(payload):
    tmp = STATE + ".tmp"
    payload.setdefault("vessel", VESSEL)
    payload.setdefault("ttVersion", VESSEL_TT)
    payload["updatedAt"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    try:
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, indent=2)
        os.replace(tmp, STATE)
    except Exception as exc:
        log(f"  could not write state file: {exc}")


def main():
    signal.signal(signal.SIGTERM, handle_stop)
    signal.signal(signal.SIGINT, handle_stop)
    log(f"rotator start dwell={DWELL}s settle={SETTLE}s vessel={VESSEL} tt={VESSEL_TT}")

    profiles = rotation()
    if not profiles:
        log("no chamberable profiles; nothing to rotate")
        return 1
    device_id = device_for(profiles)
    log(f"rotation of {len(profiles)} accounts on device {device_id}: "
        + ", ".join(p["source_label"] for p in profiles))

    # Start after whoever is already live so the vessel is not churned on boot.
    start = chambered_profile()
    idx = 0
    for i, p in enumerate(profiles):
        if p["source_label"] == start:
            idx = i
            break
    last_good = None
    consecutive_failures = 0
    per_profile_failures = {}

    while not _stop:
        p = profiles[idx % len(profiles)]
        try:
            before = account_conv_freshness(p["account_id"])
            chamber(p, device_id)
            ok, n, u = wait_for_sync(p["account_id"], before)
            log(f"  {p['source_label']} inbox convs={n} last={str(u)[:19]} "
                f"sync_advanced={ok}")
            last_good = p
            consecutive_failures = 0
            per_profile_failures.pop(p["source_label"], None)
            write_state({
                "live": {"label": p["source_label"], "account": p["username"],
                         "accountId": p["account_id"], "profileId": p["profile_id"],
                         "proxyId": p["preferred_proxy_id"], "deviceId": device_id,
                         "conversations": n, "lastSync": str(u)[:19],
                         "syncAdvanced": bool(ok), "tiktokPid": app_running()},
                "rotationSize": len(profiles),
                "rotation": [x["source_label"] for x in profiles],
                "nextIn": [profiles[(idx + k) % len(profiles)]["source_label"]
                           for k in range(1, min(4, len(profiles)))],
                "dwellSeconds": DWELL,
                "consecutiveFailures": consecutive_failures,
            })
        except Exception as exc:
            consecutive_failures += 1
            fails = per_profile_failures.get(p["source_label"], 0) + 1
            per_profile_failures[p["source_label"]] = fails
            log(f"  FAILED {p['source_label']} (attempt {fails}): {exc}")
            # Never leave the vessel on an unknown/half-swapped profile.
            if last_good and last_good["source_label"] != p["source_label"]:
                try:
                    chamber(last_good, device_id)
                    log(f"  rolled vessel back to {last_good['source_label']}")
                except Exception as exc2:
                    log(f"  ROLLBACK ALSO FAILED ({exc2}); vessel state is "
                        f"{chambered_profile()!r} — needs an operator")
            write_state({
                "live": {"label": chambered_profile(), "error": str(exc)[:300]},
                "rotationSize": len(profiles),
                "rotation": [x["source_label"] for x in profiles],
                "dwellSeconds": DWELL,
                "consecutiveFailures": consecutive_failures,
                "skipped": sorted(per_profile_failures),
            })
            if consecutive_failures >= len(profiles) * 2:
                log("the whole rotation failed twice through; stopping instead "
                    "of churning the vessel")
                return 1
            backoff = min(120, 20 * consecutive_failures)
            time.sleep(backoff)
            # A failure does NOT earn a dwell: retry the same account unless it
            # has failed twice, then move on so one sick profile cannot stall
            # the other ten.
            if fails >= 2:
                log(f"  {p['source_label']} failed twice; moving on")
                idx += 1
            continue

        idx += 1
        # Hold this account live long enough to actually collect.
        waited = 0
        while waited < DWELL and not _stop:
            time.sleep(15)
            waited += 15

    log("rotator stopped by signal")
    return 0


if __name__ == "__main__":
    sys.exit(main())
