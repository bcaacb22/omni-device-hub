# RealOmni → Fully Operational — Execution Plan
**Date:** 2026-09-21 · **Spec authority:** `inbox-from-sol/REALOMNI_FINAL_PRODUCT_HANDOFF.md` Section 29
**Status of research:** verified against both local clones, origin refs, live hub endpoint, runtime processes, and all acceptance docs.

---

## PROGRESS — 2026-09-24 (ARM recovery and acceptance correction)

- Device 28 ADB recovered with the same loopback-only `docker exec` bridge used by device 29. Fixed and deployed A11's one-byte relay bottleneck: a 1 MiB real-pipe/socket smoke fell from 1,048,581 writes to 17 with identical bytes and prompt short-message delivery. Persistent proxy configuration matches assignment 41/account 29/proxy 15; host guard and Android egress passed without weakening IPv6, QUIC, or VPN-lockdown controls.
- Live video is browser-proven on the public gateway: decoded frames, a late second viewer, focused console, and scaled touch. Session-specific jars and a private scrcpy control channel provide clean idle-capture shutdown; three transport restarts received frames and exited normally, and three deployed browser Refresh cycles returned to Live. Explicit session confirmation succeeded after viewing the assigned TikTok Profile and obtaining the server-required fresh capture. Final integrated Node suite: 196/196 passed.
- A11 was visually verified as `catturd_officiall`, UID `7454145068153963563`; the historical inventory alias remains `catturd`. The owner authorized the displayed daily-screen-time continuation code but explicitly selected **Do not send**. No delivery acceptance is claimed.
- Foreground UID now determines TikTok DB selection and the approved sender. The hub pins verified account identity and requires a receipt in the correct conversation. These replace the largest-database heuristic.
- **Instagram regression, not acceptance:** the previous transplant cleared both apps and released assignment 40. Its checkpoint omitted credential-encrypted app data. No worker-2 disk snapshot exists; a surviving empty `direct.db` identifies the original Instagram account but cannot restore its full login state. Original artifacts and credentials remain; the false session-confirmed flag was cleared.
- Profile loading now captures inside the Android container and validates every selected package's private backup before any `pm clear`. The Linux isolated harness passed both backup/clear-boundary tests, including failure subcases; no real account was cleared to test the fix.
- **Discord/Telegram absorption note:** neither platform was migrated or accepted in this recovery. `.gitignore` still excludes the standalone `Discord/`, `Telegram/`, and `TikTok/` trees. Treat legacy parity/absorption as unverified, not as delivered adapters; this update does not change the shared-core-first roadmap.
- Complete gate-by-gate evidence: `REPLY_LOOP_ACCEPTANCE_TIKTOK_2026-09-24.md`. Historical claims below do not override this recovery record.

---

## PROGRESS — 2026-09-24 (housekeeping + TikTok snapshot defect)

- **Docs converged.** OPERATOR.md §1/§2/§20/§21 refreshed to the live ARM fleet; this plan committed into `docs/`; `origin/main` fast-forwarded to the mainline (`feat/tiktok-follower-discovery`), so main is no longer 24 commits behind. Both PC clones converged.
- **Orphaned IG unit removed** from worker-2 (`omni-instagram-native.service` was restart-looping 50k+ times against a wiped `/tmp/arm-safety-final` path; the real IG worker runs on worker-1). `omni-phone-u4` host placed under the fail-closed `omni-phones` supervisor — device 29 relaunches cleanly and reports `OMNI_READY=1`.
- **TikTok snapshot false-positive FIXED (live).** The worker read host bind-mounts (`ROOTS`) of the retired x86 devices, so it reported a healthy 224-conversation sync from five-day-old files of an *exited* container, and could never reach the remote ARM phones at all. Rewritten to pull the IM databases off the device over ADB (mirrors the Instagram `fetch_direct_db` pattern) with a `get-state` liveness gate. Deployed, hash-matched, 11 new worker tests (52 Python + 165 Node green). Live proof: device 25 → `device offline`; device 28 → "never materialized its message store"; both fail closed. See `docs/STALE_TIKTOK_SNAPSHOT_FIX_2026-09-24.md`.
- **Operational gap surfaced (needs a decision, not code).** No live device carries a logged-in TikTok: the proven `catturd` session is on the offline x86 device 25 and device 28's TikTok is not logged in. Restoring the live TikTok vertical means transplanting a logged-in profile onto an ARM phone (device 29 is free capacity, no social apps) and binding an assignment. This touches a real logged-in account, so it is flagged for the owner rather than executed blind.

---

## PROGRESS — 2026-09-22 (Phases 0–1 code work DONE and DEPLOYED)

**Update (later 2026-09-22): Instagram gate re-pointed + third ARM worker online.**

- **The logged-in Instagram account is `raya.sage_j55`, NOT `jigmaster321`.** Proven from the phone: `direct.db` session `user_id = 40973713297` matches `ds_user_id` in `secrets/ig-raya.sage_j55.cred`. Assignment 40 now binds account 41 (`raya.sage_j55`) → device 28 → proxy 74, **launchState READY**, `login_verification_required` cleared. jigmaster321 released — the owner's owed password/2FA for it is no longer on the critical path for the gate. Its DM inbox is genuinely empty (threads=0, messages=0), so a real inbound DM is still needed before the approve→send→verify loop can run.
- **Two real bugs found and fixed while doing this.** (1) The scrcpy live-view rewrite had left `screenCaptureBinding` with no writer, permanently disabling **Confirm Android session** in supervised login for both platforms — the session-verification step of the Section 29 gate was dead in production (`c4e888c`). (2) `snapshot_db` swallowed every ADB failure and returned an empty snapshot, so a *terminated VM* reported a successful sync with 0 conversations (`8540533`). Also fixed: `install-arm-safety.sh` aborted on any fresh host (`7497260`).
- **adbd root is now self-maintaining.** `direct.db` sits in Instagram's private dir; uid 2000 gets Permission denied. The worker previously only worked because an operator had run `adb root` by hand, which does not survive a container/VM restart. `ensure_adb_root()` checks the live uid and re-roots only when needed; verified by deliberately unrooting device 28 and confirming the sync recovered by itself.
- **Third ARM worker online:** VM `fuck` (us-east4-a, 10.150.0.2), 4 vCPU, Ubuntu 24.04 aarch64. Was **not** actually ready — it was in a kernel-panic crash loop (~every 315s, 13 pstore dumps), caused by a leftover `dockerify-android` compose stack running a privileged stock ReDroid without binderfs or `use_memfd=1`; Android init's reboot wrote to `/proc/sysrq-trigger` and, being privileged, panicked the host. Loop broken, VM provisioned: 375G local SSD mounted at `/mnt/scratch` with `/srv/redroid` bind-mounted onto it (root disk was 78% full and Docker's data-root was pointing at it unmounted), binder/binderfs/NAT applied, canonical safety scripts installed, YV12-patched image + enforcer transferred VM-to-VM from worker-2 (sha256-verified, so no rebuild needed).
- **Vessel `omni-phone-u4` booted and verified** (device id 29, serial `u4a15f9c2d7e`, Pixel 6 identity, dedicated proxy `107.180.182.243:5914`, egress observed == assigned, `OMNI_READY=1` in 15s, **6 sequential real screencaps OK** — the operation that aborts the x86 compositor). ADB chain: phone → `omni-phone-u4-adb-bridge` (docker-exec bridge, survives lockdown) → `omni-adb-tunnel-u4` on worker-1 → hub. **Enrollment requires appending the serial to `OMNI_ADB_ENDPOINTS` in `/etc/systemd/system/omni-hub.service.d/20-arm-phone.conf`** — the hub silently ignores unlisted serials.
- **Fleet now: 2 live ARM phones** (device 28 = production Instagram, device 29 = new capacity, no account yet). Quota note: global `CPUS_ALL_REGIONS` limit is 12 vCPU and is now fully consumed (worker-1 2 + worker-2 2 after resize to n4a-standard-2 + arm-lab 4 + this VM 4). **Adding another ARM phone host requires freeing or raising quota.**

---

- **Phase 0 COMPLETE.** Both clones converged on `origin/feat/tiktok-follower-discovery` (HEAD `ad04929`), clean. RealOmni = production checkout, NewOmni = mirror. All previously-unpushed work is on origin (incl. backup refs `backup/newomni-ffce1d7-20260921`, `wip/newomni-local-20260921`, `wip/nav-rewrite-20260921` — the nav branch holds a broken half-rewrite, DO NOT MERGE). Suite was failing 7/163 after convergence; fixed → **165/165 Node + 33/33 Python**.
- **Regression found and fixed (`c4e888c`):** the scrcpy live-view rewrite had silently killed the Confirm-Android-Session gate in supervised login (no writer for `screenCaptureBinding` → button permanently disabled, both platforms). Live frames now record the observation; fails closed on stream loss. Six stale UI tests realigned to the plain-language nav rename (no security assertion weakened).
- **Phase 1 code COMPLETE (`a13ad9b`) and DEPLOYED.** Instagram worker rewritten: real direct.db parsing (self-id from `session`, direction from message-JSON sender, unread badge, peer from `thread_info`), send verification polls direct.db and returns Instagram's own `server_item_id` under sentinel `native-instagram-direct-db` (hub adapter now requires exactly that — UI-only claims fail closed). `omni-instagram-native.service` created + installer wired; deploy guard fixed (`ad04929`). Production deploy verified: all services active, IG + TikTok endpoints `configured:true, sending:true`, UI 200.
- **Live end-to-end probe:** `POST /api/platforms/instagram/native/sync` succeeded through the whole chain (hub → socket → worker → adb → device 28 → parse → ingest) — 0 conversations, correctly: the phone's Instagram has a session but an empty DM inbox, and assignment 39 (`jigmaster321`) is `login_verification_required` / launch BLOCKED.
- **Phase 1 remaining = the acceptance run itself (operator-gated):** (1) supervised login verification for `jigmaster321` (human step — CAPTCHA/2FA are human-only by design; password/2FA still owed by the owner, or use another already-logged-in IG account), (2) a real DM in the inbox, (3) approve→execute→direct.db-verify loop + `REPLY_LOOP_ACCEPTANCE_INSTAGRAM_<date>.md`. Then Phase 2 (re-logins, proxies, the owner ask list) and Phase 3 per below.

---

## Historical planning baseline (superseded by progress above)

**Done and accepted (TikTok vertical — the first Section 29 gate is effectively passed):**
- ARM Android 15 production phone `omni-phone-a11` (worker-2): TikTok 42.4.3 logged in, YV12 renderer crash patched (`docs/ARM15_TIKTOK_DIAGNOSIS_2026-09-14.md`), proxy egress 82.23.103.150 verified, fail-closed lifecycle.
- Native DM sync + approval-gated reply loop reading TikTok's IM SQLite directly (`docs/REPLY_LOOP_ACCEPTANCE_2026-09-05.md`).
- Follower discovery bounded + accepted (`docs/DISCOVERY_ACCEPTANCE_2026-09-04.md`).
- Hub (Node ESM, 127.0.0.1:3036, Cloudflare at realomni.deadbread.space): full operator SPA, Owner Room with separate auth, inventory + launch safety gate, supervised login, C2-shadow workflow module, content library, operations-agent assistant desk (placeholder for the Hermes-endpoint agent runtime, ADR 001).
- Tests: 162/163 green. The one failure is a stale assertion (`inbox-ui.test.mjs:33` vs the intentional `?v=2` cache-bust from `abc92c6`).
- GCP-side cloudflared tunnel means public reachability does NOT depend on the PC.

**In flight, uncommitted/unpushed (Instagram vertical — second gate, ~70% built):**
- Hub side complete and LIVE in production: `native-instagram.mjs` + 6 routes in `server.mjs`; `/api/platforms/instagram/native/status` already answers `configured:true, sending:true`.
- Device side: `snapshot_db()` reading Instagram `direct.db` committed in RealOmni only (`df011d8`, **unpushed**); NewOmni's copy is still the empty `snapshot_ui` stub. A real `direct.db` fixture was pulled 9/21 03:07 to `NewOmni/.tmp/direct.db`.
- Missing: systemd unit for the IG worker, strict DB-based verification sentinel, end-to-end acceptance run + doc, direction/unreadCount inference in snapshot_db.

**The acute problem — git divergence (verified):**
| Clone | HEAD | Unique commits |
|---|---|---|
| RealOmni (production) | `f2f52f7` | 6 unpushed: IG direct.db snapshot, scrcpy live view (4 commits), nav UI |
| NewOmni (dev) | `ffce1d7` | 3 not on origin: YV12 patcher `c235484`, tunnel fixes `ffce1d7`, UI fix `abc92c6` + uncommitted IG hub files |
| origin | `ed14d70` | has RealOmni's 9/17 IG selector fixes that NewOmni lacks |

Neither clone is an ancestor of the other. A stray `pull`/`reset` on either side risks losing the YV12 fix or the IG snapshot work.

**Blocked on the owner (per `inbox-from-sol/NOTES.md`):** 16 TikTok credential sets, `jigmaster321` IG password/2FA, full 77-proxy export (39 "Good" rows importable now), approved message-library copy (CSV is header-only).
**Local partial mitigation:** `tiktok-login/real-accounts.json` holds ~18 active accounts with password+TOTP+proxy (3 banned); 17 session blobs all dated 2026-07-11 → treat as expired.

---

## Phase 0 — Converge and stabilize (1 session, do first, nothing else is safe until done)

1. **Commit RealOmni's loose ends:** fold the uncommitted `hub/public/index.html` nav edits into a commit; decide `hub/fifo.mjs` (unreferenced orphan) — wire to scrcpy live view or delete. Do not commit orphans.
2. **Push RealOmni:** `git push origin feat/tiktok-follower-discovery` (gets `df011d8` IG snapshot + live-view work off the laptop).
3. **Cherry-pick NewOmni's 3 unique commits onto the same branch** (push them to a scratch ref from NewOmni, fetch in RealOmni, cherry-pick `abc92c6`, `c235484`, `ffce1d7` — all additive, conflicts unlikely). Before discarding NewOmni's uncommitted `server.mjs` +63 lines, diff against RealOmni's committed `2249fe3` version and reconcile any route differences. Push again.
4. **NewOmni becomes a mirror:** stash/backup local files → `git fetch && git reset --hard origin/feat/tiktok-follower-discovery`.
5. **Fix the failing test** — `hub/tests/inbox-ui.test.mjs:33`: relax regex to `/<script src="\/inbox\.js(\?v=\d+)?"\s*>/` (fix the test, not the intentional cache-bust). Target: **163/163**.
6. **`feat/platform-expansion-prep`:** rebase onto converged branch in its worktree, leave parked. Merge deferred to Phase 3 (merging 6-platform scaffolding before platform #2 passes its gate is premature).
7. **Rule going forward:** RealOmni = production checkout, all pushes originate there; NewOmni = mirror. Note in OPERATOR.md.

**Exit criteria:** both clones' HEAD == origin HEAD; both trees clean; 163/163 green in both; `df011d8`, `c235484`, `ffce1d7` all reachable from origin.

## Phase 1 — Finish the Instagram vertical (2–3 sessions; the second Section 29 gate)

1. **Complete `snapshot_db`** (`scripts/worker/omni-instagram-native.py`, production version `df011d8`) against the real fixture `NewOmni/.tmp/direct.db`:
   - Inspect actual schema (`threads`, `messages`) read-only; validate assumed columns.
   - Resolve `direction` (currently hardcoded `None`) via self-user id vs `recipient_ids`/sender — decide hub-side vs worker-side inference and implement it.
   - Derive `unreadCount` from the thread read-state column instead of hardcoded 0 (needed for the inbox `unread` filter).
   - Confirm sent messages carry `server_item_id` (client sends may only have `client_item_id` until IG syncs); message `externalId` must be Instagram's own ID.
   - Add a scrubbed 2–3-thread slice as a checked-in test fixture under `hub/tests/fixtures/` (**never commit `.tmp/direct.db`** — live user data) + a parser unit test.
2. **Tighten verification** (`hub/platform/native-instagram.mjs` ~line 144): require a DB sentinel (`verification === 'native-instagram-direct-db'`) emitted only when the sent message is confirmed in a re-pulled `direct.db` by `server_item_id` — parity with TikTok's `native-tiktok-im-db` check. Fix the stale `verifiedBy: 'instagram-ui-thread'` label. Add a negative test: missing/wrong sentinel must not mark a reply `sent`.
3. **Create `scripts/worker/omni-instagram-native.service`** mirroring `omni-tiktok-native.service` (Restart=always, hardened flags); confirm the worker install/deploy step copies the IG script to `/usr/local/bin/`. Deploy on **worker-2 only**.
4. **Run the acceptance loop** on `omni-phone-a11` (worker-2; **never worker-1/x86** — Thomas's hard rule): verify which IG account is actually logged in on the device first → `native/sync` → conversations stored → Unified Inbox shows IG threads + history → approve a reply via `approve-and-execute` → re-pull `direct.db` and assert the `server_item_id` is present → capture evidence.
5. **Write `docs/REPLY_LOOP_ACCEPTANCE_INSTAGRAM_<date>.md`** structured like the TikTok acceptance doc, recording each of the 15 Section 29 gate points pass/fail. Update OPERATOR.md.

**Exit:** IG passes the same gate TikTok did; acceptance doc written; suite green; `systemctl status omni-instagram-native` healthy on worker-2; everything committed AND pushed.

## Phase 2 — Data unblocking (parallel with Phase 1)

**Without the owner:**
- Supervised re-login of the ~18 active accounts in `tiktok-login/real-accounts.json` (creds+TOTP on hand; July sessions presumed dead). Skip the 3 banned. This converts "16 accounts missing" into "accounts re-logged from creds we hold" — **caveat:** confirm with the owner whether his 16 are the same identities before burning logins.
- Validate the 39 importable proxies (`proxies-import.csv`) through the existing proxy-check path; mark Good/Dead; import via the existing UI so fleet state reflects reality.
- Draft a message library by mining already-synced TikTok DM threads for the operator's real phrasing → load into C2-shadow templates, every row flagged `pending_approval`. This is a draft for the owner's review, not a substitute for approved copy.

**Ask list for the owner (send as one message):**
1. Are the 16 TikTok accounts the same identities as the 18 in `real-accounts.json`? If yes → just authorization to re-login; if no → user/pass/2FA for the new ones.
2. `jigmaster321` IG password + 2FA seed. (Blocks *production* IG account, NOT necessarily the IG acceptance gate if another IG account is already logged in on the device.)
3. Full 77-proxy export in `proxies-import.csv` format (we have 39).
4. Approved message-library copy (40–60 rows: opener, reply_interested, reply_objection, follow_up_1/2, close, caption) to replace the pending_approval drafts.
5. Is his account list reconciled against the 3 known bans?

**Blocked markers:** the owner's items gate *scale and final copy*, not the Section 29 functional gates — those test workflow, not volume.

## Phase 3 — Remaining gates, prioritized

**Build next (low effort, explicit gate lines):**
1. **Profile save/unload + restore-after-restart verification** — machinery exists (`hub/inventory/service.mjs`, profile capture scripts); write `scripts/worker/verify-profile-restore.sh`: save profile → restart container/device → restore → assert identity+login survive → evidence. Unblocks two Section 29 lines.
2. **Egress/VPN fail-closed re-verification on the IG path** (units exist; assert no egress without proxy, exercise in the gate).

**Assess before building:**
3. **Posting / comments / campaigns** — the largest remaining chunk (discovery is done). One scope spike session: do these ride the same native-DB adapter pattern or need app-automation paths (posting via ReDroid automation is materially harder than DM reading)? Output a scope doc; implement only after the IG gate passes — proving the adapter pattern twice beats half-building a third workflow.
4. **Incubator lifecycle** — distinct subsystem, vague gate language; defer pending clarification.
5. **AI Workspace provider-neutrality** — superseded by ADR 001 (`docs/ADR_001_AI_BACKBONE_HERMES_ENDPOINT_AGENT.md`): the Agnes vendor integration is retired and `hub/agnes/service.mjs` is replaced in place by the Hermes-endpoint agent runtime; no provider interface needed.

**Defer (valuable, not gate-blocking):** reporting suite; import-template UI; DuoPlus extraction completion + NUC/LDPlayer/PC retirement (bundle as the "dependency retirement" workstream — note public hub access already doesn't depend on the PC thanks to GCP-side cloudflared; `Create-OmniTunnel.ps1` + the 5-min SSH task are dev conveniences for local device viewing, candidate for retirement once hub-side scrcpy live view is proven); hotkeys/command palette.

**Then:** merge `feat/platform-expansion-prep` (rebased in Phase 0) and PR the converged branch to `main`.

---

## Risks
1. **Git divergence (SEVERE, active)** — until Phase 0 lands, both clones can lose unique commits. Nothing else first.
2. **Expired sessions** (all 7/11) — never trust a session blob without live re-auth.
3. **Banned accounts** (3) — filter `status=="active"` everywhere; never login banned creds.
4. **ARM bridge/netns coupling** — after any phone recreation, recreate `omni-adbbridge-a11`; extend the health probe to assert bridge↔serial↔egress alignment before allowing launch.
5. **worker-1/x86 is off-limits** without Thomas's explicit permission — all device work on worker-2 ARM.
6. **Real user data in `.tmp/`** — never commit; fixtures must be scrubbed slices.

## Verification (end-to-end)
- Phase 0: `git log --oneline -1` identical in both clones and == origin; `git status` clean ×2; `cd hub && node --test "tests/*.test.mjs"` → 163/163 ×2.
- Phase 1: live acceptance run on worker-2 with DB-level proof (re-pulled `direct.db` contains the sent `server_item_id`); acceptance doc with all 15 gate points; `systemctl status omni-instagram-native` healthy; IG conversations visible in Unified Inbox at realomni.deadbread.space.
- Phase 2: proxy-check results recorded for 39 proxies; re-logged accounts show verified sessions in inventory; draft library visible in Content Library with pending_approval flags.
- Phase 3 item 1: profile-restore evidence doc (save → restart → restore → verified).

## Suggested session cadence
S1: Phase 0.1–0.4 (converge, push, mirror) · S2: Phase 0.5–0.7 (test fix, rebase, rules) · S3: Phase 1.1–1.2 (snapshot_db + verification + tests) · S4: Phase 1.3–1.5 (unit, acceptance run, doc) · S5 (parallel): Phase 2 (re-logins, proxies, draft library, the owner ask list) · S6+: Phase 3.
