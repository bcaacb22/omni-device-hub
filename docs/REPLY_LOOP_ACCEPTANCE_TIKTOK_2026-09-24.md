# TikTok recovery and Section 29 acceptance — 2026-09-24

## Verdict

**Partial recovery, not full TikTok acceptance. No reply was sent.** The owner explicitly selected **Do not send**. The assistant-invented pending action `34b483ac-4d4d-4493-b832-68c8f640e61f` was audited and moved to `rejected/cancelled`.

Device 28 is reachable over ADB, its persisted proxy matches Android egress, public live video renders, and the signed-in A11 identity is verified. Cached inbox records were synchronized and compared to the live foreground-account database. Full server-side history, media contents, destructive profile recovery, and the remaining business workflows are not claimed.

## Fifteen required gates

Authority: `inbox-from-sol/REALOMNI_FINAL_PRODUCT_HANDOFF.md`, Section 29, numbered TikTok requirements.

| # | Requirement | Result | Evidence or limit |
|---|---|---|---|
| 1 | Select a TikTok account | PASS | Public Device Control selected account 29, historical alias `catturd`. |
| 2 | Resolve Account Profile and dedicated proxy | PASS | A11/profile 10; active assignment 41 binds account 29 → device 28 → proxy 15, HTTP `9.142.30.88:5746`. |
| 3 | Load into a compatible ReDroid slot | PARTIAL | A11 runs on ARM Android 15 Pixel 6, device 28. The earlier load also cleared Instagram and produced an incomplete checkpoint; the migration as a whole is not accepted. |
| 4 | Verify VPN lockdown and Android egress | PASS | Android safety reports lockdown enabled, host-enforcer mode, matching assigned/observed `9.142.30.88`, IPv6/QUIC blocked, `launchVerified=true`. Root-owned phone configuration persists that endpoint; host guard check passed. Evidence expires normally. |
| 5 | Verify TikTok session or complete approved login | PASS — visual identity | TikTok's own Profile screen displayed `@catturd_officiall` with Edit control. Foreground UID `7454145068153963563` matches its local user record. Owner authorized the app-displayed daily-screen-time continuation code; the limit was not changed. Cached preferences alone were not treated as login proof. |
| 6 | Synchronize and store real conversations | PASS — local cache | Deployed native sync: one assignment, 225 conversations and 370 messages updated, zero failures. Independent worker socket snapshot returned the same UID, handle, and counts. |
| 7 | Display full history | PARTIAL | The sampled conversation rendered all six cached records. Its six platform message IDs matched an independent live-device snapshot; all three available text bodies matched the displayed text. Three non-text/placeholder records remain placeholders. Completeness against TikTok's server and original media contents is not proven. |
| 8 | Ownership, priority, stages, notes, tags, follow-ups | NOT EXERCISED | Controls exist in the inbox; this recovery did not mutate real conversation workflow state to claim acceptance. |
| 9 | Quick Messages, Stored Messages, Content Library assets | NOT EXERCISED | No template insertion or asset delivery acceptance was performed. |
| 10 | Send a controlled reply | BLOCKED BY OWNER | Explicit instruction: Do not send. Earlier invented draft action cancelled. |
| 11 | Verify reply in the correct conversation | NOT PASSED | No send means no new outbound platform receipt. Sender-switch rejection and correct-conversation receipt checks were tested without contacting a recipient. |
| 12 | Store result and evidence in Omni | PARTIAL | Native sync, verified UID binding, cancellation, and Instagram confirmation invalidation were audited. There is no successful-send result/evidence to store. |
| 13 | Safely save and unload profile | NOT PASSED | Fixed pre-clear checkpoint gate passed an isolated Linux harness. No real profile was cleared, saved/unloaded, or restored during verification. |
| 14 | Restore after app/Android/container/VM restart | NOT PASSED | ADB bridge and proxy settings are persistent, but a full login-preserving restart/restore cycle was not performed. |
| 15 | Discovery, campaign, posting, comment workflows | NOT EXERCISED | Historical discovery records do not satisfy this combined gate; no campaign, post, or comment was issued. |

## Recovery implementation and exercised evidence

- **ADB:** `omni-adb-socket-a11.service` runs the lockdown-safe `omni-adb-bridge.py`. Host listener is `127.0.0.1:5562`; transport is `docker exec` to Android `127.0.0.1:5555`. Reconnect from worker-1 returned `connected`, `sys.boot_completed=1`, and `Pixel 6`. Fixed the relay's one-byte write path: unbuffered `FileIO` has no `read1()`, so the previous batching helper never batched. A real pipe/socket smoke transferred the same 1 MiB in 17 writes/0.004 seconds instead of 1,048,581 writes/4.003 seconds, while forwarding a short first message before producer EOF. Applied to A11's relay; no firewall rule was weakened.
- **Proxy:** copied the running enforcer's verified proxy fields into `/etc/realomni/phones.d/omni-phone-a11.env` atomically, mode 0600; original config and old bridge unit remain under `/var/backups/realomni-recovery-20260924/`. Guard and persisted endpoint were checked independently of the running enforcer.
- **Video:** real Chromium sessions authenticated through `https://realomni.deadbread.space` decoded 324×720 frames in Device Control and `console.html`. A second viewer joined an existing stream; focused-view transition worked. A scaled touch opened Android Contacts and its notification-permission dialog; no permission was granted. Each capture uses its own jar path and a scrcpy control channel with clipboard sync and automatic power-on disabled. Control EOF ends an idle capture; replacement waits for retirement. After the relay correction, three consecutive real WebSocket sessions each received 85,435 bytes in 12 encoded packets; all three Android capture processes exited normally with code 0, without the host kill fallback.
- **Confirmation and final UI check:** after deployment, three consecutive public-browser Refresh cycles returned to Live at 324×720. Scaled touch opened the assigned TikTok Profile. The explicit confirmation prompt was accepted only after viewing `@catturd_officiall`; the UI reported authenticated Android session confirmed. The confirmation requests the server-required fresh Android capture, preserving that gate without a screenshot-based video loop. Stale view callbacks cannot replace the active view, and an idle frame observation expires visibly.
- **Native identity:** no largest-database heuristic remains. Read the foreground UID, require matching user records, pull only its IM/contact stores, and reject identity changes during pull. Hub metadata pins `nativeSelfExternalId`; the A11 alias binding was explicitly audited after visual verification. Send requests require `expectedSelfExternalId`, checked before navigation, before the send tap, and during receipt lookup. A result must identify the approved sender and be stored in the approved conversation.
- **Checkpoint:** capture app data inside the container, not through host `/data/user/0` links. Stop selected apps, create the archive mode 0600, verify both pipeline success and every selected app's private contents, then permit `pm clear`. Isolated fake Docker/ADB harness passed both tests and failure subcases using real tar/gzip; no phone was involved.
- **Deployment:** exclude `hub/data` before staging; the previous copy-then-delete order exhausted the operator disk on private APK data. Deployment preserved the inventory database, sidecars, key, and owner state. Public authentication was retained.

## Instagram damage and remaining recovery prerequisite

The earlier A11 transplant defaulted to both TikTok and Instagram, cleared both apps, and released Instagram assignment 40. The only worker-2 checkpoint, `omni-phone-a11-pre-A11-20260924T114645Z.tar.gz`, is 714,398 bytes with 15 entries under `user_de` and `misc`; it contains no credential-encrypted Instagram database. It is not a full session backup.

The surviving private `C:/Users/ogt/NewOmni/.tmp/direct.db` identifies original Instagram UID `40973713297`, with zero threads/messages. It does not contain all login state. GCP snapshot inventory contains worker-1 and `fuck` snapshots, none for worker-2. Existing artifacts and credentials were retained. Account 41's false session confirmation was cleared through the audited inventory API, setting verification required.

Recovery requires an additional pre-transplant full app/disk backup or a supervised re-login of `raya.sage_j55`; neither a blind archive restore nor a claimed recovered session is justified.

## Verification record

- Final integrated Node suite: 196 tests passed, zero failures or skips.
- Python worker suite: 62 tests discovered, 56 passed and 6 Linux-only cases skipped on Windows.
- Linux checkpoint harness: 2 tests passed, including its all-package failure subcases.
- Actual surfaces: public browser video, late viewer, focused console, Android touch response, TikTok Profile identity, public native sync, real inbox rendering, and independent live-DB message-ID comparison.
- No successful real reply, full media history, account-preserving VM reboot, or Instagram session restoration was verified.

Raw screenshots, app databases, and credentials remain outside Git; throwaway recovery programs and the isolated checkpoint harness were removed after verification. Original backups and private evidence were retained. Discord/Telegram absorption was not implemented or accepted in this recovery; the operational plan records that boundary explicitly.
