# Stale TikTok snapshot false positive — defect record and fix, 2026-09-24

Status: FIXED and deployed the same day. Worker `/usr/local/bin/omni-tiktok-native.py` on `omni-android-worker-1` SHA-256 `6276f7e36ab558cd…` matches the committed file.

## Symptom

`POST /api/platforms/tiktok/native/sync` reported a healthy sync — 224 conversations, 369 messages, `failed:[]` — for assignment 37, whose device (25, `127.0.0.1:5558`) was ADB-`offline` and whose container (`omni-device-2`) exited on 2026-09-18. The returned counts exactly matched the freeze-era store (`docs/FREEZE_2026-09-04.md`: 224 conversations), and the underlying `_im.db`/`-wal` files carried last-write timestamps of 2026-09-05.

## Root cause

The TikTok worker read the IM databases from `ROOTS`, host-side bind-mounts of x86 pilot containers (`/srv/redroid/device-2/data/com.zhiliaoapp.musically/databases`). Two independent defects:

1. **Stale reads.** Bind-mounted files survive a stopped container, and the snapshot path performed no liveness check, so an exited vessel looked like a healthy sync. This is the exact failure class fixed for Instagram in `8540533` ("a terminated VM reported a successful sync with 0 conversations"); the TikTok worker never received the same treatment, and its failure mode was worse — stale *data*, not empty data.
2. **Architecture mismatch.** The live fleet is ARM phones on remote hosts, reached over loopback SSH tunnels (`127.0.0.1:5562`, `:5563`). Worker-1 has no bind-mount of their data at all, so even a liveness fix would leave TikTok DMs structurally impossible on ARM. Instagram already solved this by pulling `direct.db` over ADB (`fetch_direct_db` in `omni-instagram-native.py`).

## Fix

`scripts/worker/omni-tiktok-native.py` now mirrors the Instagram pattern:

- `require_device_online(device_id)` — `adb get-state` must return `device` before any read; raises otherwise.
- `ensure_adb_root(device_id)` / `adb_uid(device_id)` — TikTok's databases are in the app's private dir; adbd root is checked and re-established only when needed (same idempotence rationale as the Instagram worker).
- `fetch_im_databases(device_id, dest_dir)` — lists `REMOTE_DBS` on the device, stages `<uid>_im.db` + `db_im_contact-<uid>` (+WAL sidecars, best-effort) to `/data/local/tmp`, pulls them locally, cleans up the staging dir in all paths. Raises if no IM database exists on the device (profile never materialized its store) or if an IM database fails to pull.
- `snapshot()` / `matching_outbound()` — parse the freshly pulled copies from a per-call temp dir; `ROOTS` is gone entirely, so no code path can read host-side leftovers.
- `locate_im_database(dest_dir)` now takes the pulled directory; its "most conversations wins" account selection is unchanged and remains the known §8 multi-account defect (`docs/REALOMNI_MODEL.md`).
- The Unix-only `Server` class moved inside `main()` so the worker is importable by tests on Windows (the IG worker never had this problem because it constructs `ThreadingUnixStreamServer` inside `main()`).

Tests: `scripts/worker/tests/test_tiktok_native.py` (11 new tests) — liveness gate pass/offline/unreachable, fetch refuses offline before any pull, raises when no IM database exists on the device, pulls only IM/contact files, WAL-sidecar failure tolerated, database selection, empty-dir fail-closed, snapshot parse against synthetic DBs (peer resolution, unread badge, direction), snapshot propagates fetch failure. Full suite: 52 Python tests OK (4 root-only ARM safety tests skipped on the PC), 165 Node tests green.

## Live verification (production, 2026-09-24)

Socket-level probe of the deployed worker:

```text
device 25: {"ok": false, "error": "error: device offline"}
device 28: {"ok": false, "error": "No TikTok IM database is present on device 28; the loaded profile has never materialized its message store."}
```

Hub sync API against assignment 37 now returns `failed:[{"deviceId":25,"error":"error: device offline"}]` instead of the phantom 224-conversation success. Device 28's probe exercised the new chain end-to-end against a remote ARM phone over the SSH tunnel: `get-state` → `adb root` → remote `ls` → fail-closed on the missing store.

## Known gap (operational, not code)

No live device currently carries a logged-in TikTok: the proven `catturd` session sits on the offline x86 device 25, and device 28's TikTok install is not logged in. Restoring the live TikTok vertical requires transplanting a logged-in profile onto an ARM phone and binding an assignment there; the successful pull+parse path is unit-tested but awaits that device state for live acceptance.
