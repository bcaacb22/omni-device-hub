# Discovery Acceptance Record — 2026-09-04

This record closes the resume point in `FREEZE_2026-09-04.md`: the Discovery UI was reviewed, the bounded TikTok follower adapter was finished through the real ReDroid app, and one bounded live scrape was proven on production.

## What was deployed

- Branch: `feat/tiktok-follower-discovery` (from `milestone/realomni-freeze-2026-09-04`)
- Deployed commit: `ab724f2` (adapter commit `ee4ac1f` plus the launcher-exit fix)
- Pre-deploy backup: `/var/backups/omni-hub/state-20260904T231021Z` (database, key, Agnes key, Owner Room, content assets, tunnel config; checksummed)
- Deploy path: `scripts/deploy-hub-code.ps1` → `install-hub.sh`; the native TikTok worker was restarted because its script changed (`TIKTOK_NATIVE_WORKER_RESTARTED=true`)
- Test suite before deploy: 159 tests, 159 pass, 0 fail (31 suites)
- Deployed worker `/usr/local/bin/omni-tiktok-native.py` SHA-256 prefix `7049e494ced6b951` matches the committed file

## Changes

| Area | Change |
|---|---|
| `hub/platform/tiktok-discovery.mjs` | New `tiktok:followers` adapter. Parses exactly one seed handle or profile URL, caps each run (default 100 followers, 25 scrolls, hard maximum 500/100), normalizes handles, drops the seed and invalid rows, returns stable `profile:<username>` ids, and rejects any worker evidence that is not certified `sideEffects=none` or whose seed follow state changed. |
| `scripts/worker/omni-tiktok-native.py` | New `followers` action. Returns to the launcher, opens the seed profile by deep link, waits for the `Followers` stat, taps it, reads rows from uiautomator dumps while scrolling within the cap, records the profile's follow button state before and after, and always exits to the launcher (also on error). Only taps performed: the Followers stat and Back. Scrolling uses swipes on the list area. |
| `hub/server.mjs` | Registers the adapter on the discovery runner behind `authorizeDiscoveryJob`, which requires the job's account, device, and proxy to be one active assignment and re-runs the proxy check and Android safety inspection until `READY`. Worker socket timeout for discovery raised to 10 minutes. |
| `hub/public/discovery.js` | `Run now` / `Retry now` action on jobs whose platform has an adapter (or seed lists). Live runs require an explicit confirmation naming the account and device and stating that no follow, message, post, or comment is performed. Reads `/api/discovery/status` so the action only appears when an adapter exists. |
| `scripts/worker/install-hub.sh` | Restarts `omni-tiktok-native.service` when its script changed (previously only `enable --now`, which left the old code running). |
| Tests | `hub/tests/tiktok-discovery.test.mjs` (8 tests: seed parsing, normalization, bounding, evidence rejection, runner integration with dedupe, failure without partial writes) and `hub/tests/discovery-ui.test.mjs` (5 static wiring tests). |

## Visual review

Reviewed on a local Hub against a throwaway database seeded with an assignment, a completed seed-list job, a queued follower job, a draft without an adapter, and one lead.

- Desktop 1440×900 and mobile 390×844: no console errors, no horizontal page overflow, all Discovery ids present.
- Queued follower job shows `Run now`; the draft without an adapter shows only `Queue`/`Cancel`.
- Exercised `Run now` in a headless browser: the confirmation dialog fires, the server's gate response is shown verbatim (`Live discovery is blocked: ADB could not complete the live device safety inspection.` on the PC, which has no device), the job is marked failed, and `Retry now` appears.
- The results table scrolls horizontally inside its wrapper on mobile, consistent with the other console tables.

## Live acceptance on production

Binding: assignment 35 = account 29 (`tiktok/catturd`, profile A11, real handle `catturd_officiall`) → device 27 (`omni-device-15-canary`, Android 15, TikTok 42.4.3) → proxy 15 (verified exit `9.142.30.88`).

Both jobs were created and run through the deployed Hub API on loopback, actor `operator:claude-acceptance`. The runner re-checked proxy 15 and re-inspected device 27 before each run and required `READY`.

| Run | Job | Seconds | Observed | Stored | Duplicates | Rejected | Scrolls | Follow state before → after | Side effects |
|---|---|---|---|---|---|---|---|---|---|
| 1 | `6649b6fd…` (`@catturd_officiall`) | 80 | 25 | 25 | 0 | 0 | 5 | Edit → Edit | none |
| 2 | `2d22ed96…` (profile URL form of the same seed) | 73 | 25 | 0 | 25 | 0 | 4 | Edit → Edit | none |

- Both jobs link to the same 25 `scrape_results` rows; global result count stayed at 25 after the rerun (stable ids, deduplicated).
- Seed follow button remained `Edit` (own profile) before and after each run: no follow occurred. No message, post, or comment path exists in the followers action.
- Assignment 35 was `READY` with no blockers immediately after run 2, so VPN lockdown, transport, and Android egress still matched proxy 15.
- Device 27 was left on the launcher.
- Audit: `scrape.job.created`, `scrape.job.state`, and `scrape.results.ingested` events recorded for both jobs; a scan of stored result metadata found zero secret-like fields.
- Screenshot SHA-256 of the list at end of run 1: `b782f6112cc3d98aa20c6936d5ba7f6ea0fc9cd289ec5dc0ac5649e0532025bd` (hash only; the image is not retained).

## Boundaries that remain

- Only `tiktok:followers` has a live adapter. Following, hashtag, keyword, post, comment, and every Instagram target still have no adapter and will not run.
- Runs are bounded to the adapter cap per run; there is no resume-from-cursor yet, so a large follower list is collected by repeated runs that deduplicate.
- The worker recognizes the follower list by the `Followers <count>` tab and rows shaped as display name over username with a `Follow`/`Follow back`/`Following`/`Friends` button. A TikTok layout change will make runs fail closed rather than misparse.
- Device 25 (`omni-device-2`, TikTok 45.3.2) was not exercised. The worker supports it, but its uiautomator dump was not reliable while the feed was playing during this session's read-only probe; verify before relying on it.
