# RealOmni Delivery Checklist — LIVE STATUS

Canonical feature list from `docs/inbound/RealOmni-Delivery-Checklist.docx` (original untouched),
re-verified against the deployed fleet on **2026-10-04**. This file is the living checklist:
update it whenever a feature ships or regresses.

Legend: ✅ done · ⚠️ partial · ❌ not started/not done

---

## Completed and verified

### Core infrastructure
- ✅ Omni Hub deployed to the Google Cloud worker (ARM: omni-android-worker-2, prod origin since 2026-09-29)
- ✅ Hub runs through omni-hub.service
- ✅ Hub survives VM restarts
- ✅ SQLite database and encryption key on the server
- ✅ Database and key permissions restricted
- ✅ Hub bound to 127.0.0.1:3036 (gateway :3037 fronts it)
- ✅ Cloudflare Tunnel/public gateway for realomni.deadbread.space
- ✅ PC-disconnected operation proven
- ✅ Deployment script preserves SQLite WAL data
- ✅ Automated database backup script
- ✅ DB passes PRAGMA integrity_check
- ✅ Node 24 installed and checksum-verified (arm64)
- ✅ No production dependency on LDPlayer or DuoPlus
- ✅ Legacy DuoPlus/LDPlayer records retained as history only
- ✅ **(new)** Checkpoint retention timer (6h) — disk-full incident fixed permanently 2026-10-02
- ✅ **(new)** Repo mirrored to GitHub (private, bcaacb22/omni-device-hub) — Gitea origin down (530), mirror is current

### ReDroid fleet
- ✅ Android 15 ReDroid vessels established (a11 = device 28, a13 = device 30; both ARM-native, no translation)
- ✅ Multiple ReDroid devices discovered as separate devices
- ✅ Lockdown-safe ADB bridges + self-healing re-registration (deploy-blind fleet bug fixed)
- ✅ Docker/ADB bridge recovery services enabled
- ✅ Always-on VPN lockdown (ARM path: enforcer container + nftables default-deny, outside the app)
- ✅ Proxy egress verification (observed exit IP == assigned)
- ✅ App launch fails closed on any invalid evidence
- ✅ Recovery tested after app / container / VM restart
- ✅ Host and Android boot identities independently tracked
- ✅ **(new)** Vessel Wall GUI — both models live side-by-side (/wall.html)
- ✅ **(new)** Pop-out phone windows — draggable on desktop, full-screen on mobile
- ⚠️ Video playback visible in streams — blocked by upstream Redroid ARM64 bug (YV12/protected layer renders black in capture; redroid-doc #920). `gpu_mode=guest` test on a13 pending Thomas's go.

### Account, proxy, and assignment management
- ✅ Downloadable account/proxy import workbooks
- ✅ Account template: platform, username, password, 2FA seed, status, transport, external ID
- ✅ Proxy template: type, address, port, username, password
- ✅ Preview-before-commit import, duplicate detection, row-level validation
- ✅ Passwords/2FA seeds encrypted at rest; secrets excluded from API responses
- ✅ Assignment conflict protection; account → device → proxy stored
- ✅ Assignment release and historical auditing
- ✅ Proxy checks verify actual exit IP
- ✅ Supervised login controls assignment-bound
- ✅ 77 proxies, 29 devices, 18 profiles registered

### Account/session profiles (firearm/bullet model)
- ✅ Profile bundles registered as first-class Omni Account Profiles (18, checksum-verified)
- ✅ Encrypted profile-bundle storage + checkpoint manifests
- ✅ Dynamic profile loading (chambering) into ReDroid slots through the governed endpoint
- ✅ Safe unloading; snapshot/rollback (checkpoint-first, fail-closed before any pm clear)
- ✅ Capacity scheduler: rotator cycles all 11 cohort-A accounts through a11 (dwell 420s, full cycle ~77 min)
- ✅ Proxy binds to PROFILE, outside the app (enforcer + nftables)
- ✅ Restore proven end-to-end on ARM (cross-profile discharge + restore, egress verified)
- ✅ **(new 2026-10-04)** Cohort B rotation LIVE — all 7 encrypted-store accounts (A2, A4, A5, A6, A7, A8, A21) cycling through a13; A6/A7 fed for the first time since August
- ❌ Restore/recovery testing through the Omni UI (currently CLI/socket)

### TikTok/C2 absorption
- ✅ Omni synchronizes TikTok conversations + threads (idempotent, no invented accounts)
- ✅ No C2 credentials copied through the shadow sync
- ✅ Unified Inbox deployed (1000+ conversations, 1600+ messages)
- ✅ Conversation search; all/unread/needs-reply/priority/archive filters
- ✅ Full thread display; account + peer identity visible
- ✅ Priority, assigned operator, lead stages (5), labels, internal notes stored natively
- ✅ Mark-read and archive/unarchive bridge
- ✅ Reply queue + explicit review + guarded approve-and-execute endpoint
- ✅ Action receipts and evidence stored (7 historical send receipts)
- ✅ Browser never calls C2 directly
- ✅ Platform-neutral action contract (router-side enforcement tiers)
- ✅ Automated suite: 256 hub tests + 56 worker tests passing
- ✅ **(new)** NATIVE ReDroid conversation sync — cohort A (db-pull, TikTok 42.4.3) AND cohort B (accessibility-tree reader for the encrypted 45.3.2 store); C2 no longer needed for reading
- ✅ **(new 2026-10-04)** Keyboard-first messages workspace (j/k, Enter, /, hotkeys; master-detail, no navigation to switch threads) + P priority hotkey (cycles low→normal→high→urgent, badge, audit event)
- ✅ **(new 2026-10-04)** 224 catturd misattributed conversations cleaned (twin-check: all 367 messages verified identical under the real account first; backup taken + integrity-verified before delete; acct 16 now 14 real rows, total 1030→806)
- ✅ **(corrected 2026-10-04)** Native ReDroid send/reply executor — BUILT, DEPLOYED, repo==worker md5 (no drift), `sending:true`. Worker `send` action drafts, verifies the draft matches the approved text, taps Send, re-reads TikTok's own DB to confirm the outbound persisted (matching body+sender+timestamp), hashes a screenshot as evidence. Hub `approveAndExecuteReply` wired to it. 3 receipts succeeded, 3 failed honestly (ASCII-only, shell-escape, Inbox-control-unavailable), 5 pending, 1 operator-rejected.
- ✅ **(new 2026-10-04)** Approve-and-execute gate in the operator messages workspace — queue shows a NOT-SENT approval card (15-min expiry), Approve & execute sends on the device and renders the verified receipt (green + evidence sha) or the failure reason; button-only, hotkeys can never execute.
- ✅ **(new 2026-10-04)** Screenshot/evidence capture after sends (sha256 in the receipt, part of the executor above)
- ✅ **(new 2026-10-04)** Retry + duplicate-prevention engine for sends — atomic queued→running claim (double-approval cannot double-send), crash-mid-send recovery (landed outbound closes the receipt, never re-sends), pre-send dedupe against ingested messages. 258/258 tests.
- ❌ Remove final C2 runtime dependency / retire C2
- ⚠️ One controlled live reply acceptance test — proven once historically, NOT re-proven on ARM
- ❌ Cohort B message bodies/timestamps (encrypted store; needs thread-open = OPERATOR_INTENT action)

### Quick-response groundwork
- ✅ Starter quick messages in composer; insertion; slash-command menu
- ✅ Keyboard navigation between conversations; search hotkey
- ✅ Hotkeys cannot send or approve
- ✅ Priority hotkey (P cycles priority; shipped 2026-10-04)
- ⚠️ Stored quick messages: 4 templates live in Omni's DB + served via API (verified 2026-10-04); team/personal collections, favorites/recents ❌
- ❌ Full template library: categories, tags, variables, platform variants, version history, usage reporting, multi-message sequences

### Follow-ups
- ✅ Platform-neutral follow-up actions defined; UI says "not active" (honest)
- ✅ Durable follow-up database model
- ❌ Everything else: conversation toggle, date/time + "after no reply for X" scheduling, reminder/AI-draft/approved-template modes, cancel-on-reply, business hours, max attempts, snooze, overdue queue, execution history, controlled auto-send

### Owner-only area
- ✅ Owner Room / Command Lab as separate security surface (own auth + CSRF boundary)
- ✅ Expiring emergency credentials, revocable
- ✅ Home connector enrollment + Windows/Linux/macOS installers
- ✅ Connector commands constrained (no arbitrary shell)

### Agent (omni-agent; Agnes retired per Thomas)
- ✅ Conversational request parsing; context across turns
- ✅ Safe observations execute automatically; mutations queued for approval
- ✅ Reports tool results, not claims
- ✅ Runs on Thomas's custom endpoint (same as Hermes), not Agnes
- ✅ Agent endpoint healthy — the Oct-2 "degraded" log was one boot inside a deploy window; every boot since passes self-check and `/api/agent/status` reports ready/connected with all 8 automatic tools (verified 2026-10-04)
- ❌ Expanded functionality: search-all, summarize, context-aware drafts, recommendations, follow-up prep, content-library lookup, posting packages, approval queue in conversation UI, named actor attribution, multi-step recovery

### Public access and authentication
- ✅ Cloudflare gateway/tunnel; realomni.deadbread.space live
- ✅ Clerk sign-in (Google OAuth); **captcha/Turnstile disabled 2026-10-02 — sign-in fast for all users**
- ✅ Gateway verifies RS256 session JWTs via JWKS; real actor recorded from Clerk identity
- ✅ Owner Room separate credentials
- ⚠️ Google OAuth app in Testing mode (non-test Google accounts blocked at Google) — needs Publishing or test-user adds
- ⚠️ Sign-up mode restricted (invite-only) — intentional for now
- ❌ Role-based permissions; named operator accounts beyond Clerk users; operator onboarding/password-reset docs
- ❌ `__clerk_ticket` invite-link handling in the sign-in overlay (invited users must sign in via Google instead)

### Operator documentation
- ✅ Operator-manual content drafted; PDF tooling established
- ❌ Polished operator PDF, pagination QA, current URLs/procedures, connector procedures, publish for download

### Android images
- ✅ Android 15 working vessels (ARM); baseline capture tooling
- ✅ TikTok 45.3.2 (2024503020) arm64 bundle staged + cert-verified; Instagram 383611231 archived from live vessel
- ❌ Immutable Android 12/15 baseline images; production-default decision doc; additional A15 slots from verified image; profile-slot capacity reporting

---

## Not yet completed (untouched)

### Instagram — all ❌
Import inventory · verify real APK + provenance · restore A1 session · adapter · inbox sync · replies · posting · comments · execution proof/recovery
(Current state: 4 IG accounts imported, all login_verification_required, no profiles, IG worker exists but unused.)

### Content library — all ❌
Shared images/videos/captions/hashtags/documents/notes · posting packages · search/tags/folders/favorites · approval status · version history · platform compatibility · usage rights · object storage

### Posting and comments — all ❌
Post drafts · media upload · captions/hashtags · scheduled + immediate publishing · published-result verification · post history · comment sync/replies · duplicate-reply protection · lead escalation from comments

### Campaigns and automation — all ❌
Campaign creation · account selection · audience/lead lists · message sequences · timing windows · concurrency + per-account rate limits · pause/resume/cancel · warm-up replacement · failure/retry queue · reporting · C2 parity acceptance

### Other platforms — all ❌
Facebook adapter · Snapchat adapter · Discord absorption · Telegram/TelePortal absorption · Rekindle absorption · cross-platform reporting

### Reporting — all ❌
Needs-reply workload · overdue follow-ups · lead-stage/conversion · operator workload · template usage · campaign performance · posting/comment results · failure/retry · exportable audit reports

### DuoPlus — CLOSED (long gone)
Extraction complete, access cancelled, no production dependency. Nothing owed; kept as history only.

### Acceptance gates (spec §29 / absorption §18)
- ⚠️ Gate C (one controlled live reply with platform-side confirmation) — proven once pre-ARM, not re-proven
- ❌ Gate E (full circle survives restart: read → send → verify on-platform → receipt → unload → restore same profile after restart) — never run; this is the bar for the word "operational"
