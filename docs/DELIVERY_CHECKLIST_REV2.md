# RealOmni Delivery Checklist — Rev 2 (2026-09-29)

Supersedes the era-1 checklist (117-tests / Agnes / Android 12). Every item re-based
against live production state. Three statuses: [x] done & verified · [~] in progress ·
[ ] open. Superseded-era items are annotated, never silently dropped.

---

## 0. Doctrine objects (new in Rev 2)

- [~] **Watcher/Overseer agent** — autonomous extension of Thomas (Tier 0). Watches the
      fleet, holds continuity, acts under owner authority through the hub API
      (`actor=thomas-owner`) so the audit lane records everything; raw system access
      reserved for hub-down emergencies (the SOS condition). Spec → ADR 002.
- [ ] **ADR 002** — two waiters, one kitchen: Tier 0 (owner/watcher) vs Tier 1
      (governed omni-agent); lane doctrine from R&D verdicts (Discord no-mix;
      TikTok API attribution MATERIAL → multi-app if ever scaled).
- [ ] **Telegram bridge** — operator messages → `/api/agent/chat` → omni-agent,
      so every surface shares one governed waiter.
- [x] **Owner/SOS concept** — spec'd in PRODUCT.md IA (owner lens: personal assets,
      own-device ADB, SOS/handoff, quarterly drill). Build pending.
- [ ] **Owner Room reconciliation** — existing `/owner` (connector tokens, emergency
      access) folds into the Owner lens; SOS button becomes real.

## 1. Core infrastructure — DONE (era-1 items, re-verified)

- [x] Hub on GCP worker-1 (omni-hub.service), survives VM restarts, loopback :3036
- [x] Gateway :3037 + Cloudflare tunnel → realomni.deadbread.space
- [x] PC-disconnected independence proven
- [x] SQLite + encryption key on server, restricted perms, WAL-preserving deploys, backups
- [x] Health probe fixed (the 60s restart-loop bug — probe expects 401 on /api/overview)
- [x] **Clerk + Google sign-in replaced shared Basic-auth** (era-1 "named operator
      accounts" objective — done, roles/permissions UI pending under Admin lens)
- [x] Repo on own iron: private Gitea, all branches/tags; C:\Omni single root
- [x] 242 tests green (era-1: 117), run before every deploy

## 2. Fleet & enforcement — DONE, upgraded past era-1

- [x] ARM + Android 15 is the architecture (era-1 A12 pilot + "decide default" — decided, A12 retired)
- [x] VPN lockdown, Super Proxy always-on, Android-side egress verification (gost)
- [x] **omni-ready.sh enforced router-side** on launch + all platform paths;
      allowed/blocked/restart proven on worker-2 (era-1 "fails closed" — now a hard gate)
- [x] Enforcer survives Android netd flushes (policy re-apply, not error)
- [ ] Rule of Threes as router-side refusals (≤3 accounts/app/device, ≤9/proxy) —
      doctrine only today; enforcement card pending
- [ ] Additional A15 execution slots from verified image; capacity scheduler

## 3. GUI — NEW SHAPE, live at / (era-1 console parked at /console)

- [x] Hub station 0: big dashboard + track chooser + "Needs attention" with routed fixes
- [x] Operator track: Overview → Messages → Platform → Pick account → live phone (scrcpy,
      gated app launch, ask-box wired to omni-agent)
- [x] Maintenance track (day-to-day): device sync, proxy import/check, account import
      (preview-before-commit), assignment create/release — all real CRUD
- [x] Agent proven reachable from Telegram + ask-box (grounded, states its envelope)
- [ ] Unibox flesh: conversation click-through hardening, filters (all/unread/needs-reply/
      priority), stages, notes, approve-and-send flow in-GUI (era-1 items, re-based)
- [x] Quick/stored messages: **managed response library live** (09ac369, a041700) —
      team/personal persistent templates, slash shortcuts w/ collision refusal, safe
      variables, use tracking, create/edit/deactivate; non-sending live acceptance passed
- [x] Follow-ups: durable model, schedule/replace/cancel, stop-on-reply, due/overdue
      queue with red indicators in inbox (0d6d303). Remaining: AI-draft mode,
      business-hour rules, max attempts, controlled auto-send (gated decision)
- [ ] Surface response library + follow-up queue in the NEW GUI (built into /console
      inbox.js; port to next.html Unibox station)
- [ ] Admin lens: Users/Roles/Audit/Settings + **Mechanical Maintenance** (3rd-class
      escalations land here pre-diagnosed with workup)
- [ ] Owner lens build (see §0)
- [ ] Role-layered presentation: operators never see admin/owner doors

## 4. Profile system — THE next deep build (era-1 open, unchanged)

- [x] A1 restore proved (TikTok live as @rocketlegend123 behind lockdown + assigned proxy)
- [x] **15 extraction bundles located & safe**: worker-1 `/srv/redroid/duoplus-extracts/`
      (A1,A2,A4–A9,A13–A17,A19–A21; ~1.3GB); catalog + checksums in archive-legacy
      `.tmp/duoplus-migration-catalog.json`; A2–A9 TikTok-authenticated per catalog,
      A5 also IG (@meetspeedyy). A3 EXCLUDED — account banned (per 8/28 sprint log,
      not lost). A10–A21 awaited DuoPlus refund/reactivation; A13+ later extracted.
      Open question: A10/A11/A12/A18 not on disk despite A10/A11 extraction activity
      in the logs. Known issue: A5 proxy passes server-side check but fails through
      Android — documented, fail-closed.
- [ ] Pull bundles + catalog into durable C:\Omni storage (off the worker's /srv)
- [ ] Register bundles as first-class Account Profiles (encrypted store, manifest, checksums)
- [ ] UID/ownership/SELinux validation on restore
- [ ] Dynamic load/unload into vessels (the chambering ceremony) + snapshot/rollback
- [ ] Validate which sessions are still authenticated (A1-era proof is weeks old)
- [ ] DuoPlus account: cancel permanently once bundles verified off-platform

## 5. TikTok vertical — era-1 "partially completed", re-based

- [x] C2 shadow sync: 30+ real conversations, threads, idempotent, no secret copy-through
- [x] Unified inbox deployed (filters/stages/notes native to Omni)
- [x] Reply queue + guarded approve-and-execute + evidence receipts
- [x] **Agent execution proven end-to-end** (triage → draft → operator approve → send,
      live acceptance incl. restart) — era-1 "one controlled live reply" — DONE by omni-agent
- [ ] Native ReDroid executor replaces C2 send bridge (sync, send, read/archive,
      selector compat, screenshot evidence, retry/dedup)
- [ ] C2 parity proven → C2 retired deliberately (no poisoning: feature-list parity only)

## 6. Platform expansion — open (era-1 "not yet completed", still true)

- [ ] Instagram: APK provenance/hash, adapter, inbox sync, replies, posting, evidence
      (native APKs installed; adapter not finished)
- [ ] Lane R&D program (`t_60db6255`, blocked on budget approval): API tolerance
      baselines (TikTok, Telegram), mixing matrix, multi-app attribution strategy
- [x] Discord verdict recorded: user-token automation fatal, zero carve-outs —
      bots via bot tokens, user accounts vessel-only (era-1 "Discord absorption" — reshaped)
- [ ] Facebook, Snapchat adapters (deferred by choice)
- [ ] TelePortal/Uni/Rekindle absorption scoping

## 7. Content, posting, campaigns — open (era-1 unchanged)

- [ ] Content library: media, captions, hashtags, posting packages, tags, approvals,
      rights/provenance, object storage
- [ ] Posting & comments: drafts, scheduling, publish, verify, history, comment sync,
      duplicate protection, lead escalation from comments
- [ ] Campaigns: sequences, timing windows, concurrency + per-account rate limits
      (respecting per-client API caps if API lane ever runs), pause/resume, warm-up
      replacement, failure/retry queue, reporting
- [ ] Incubator absorption (`C:\Omni\reference\Incubator`): ramp-up policy
      (1/day → +1 per 7d → max 5), drip schedules, claim concurrency → Omni packages;
      incubation = account lifecycle state, not a separate product

## 8. Reporting & audit — partial

- [x] Audit trail: every action, actor-attributed (`omni-agent` named, era-1 "record the
      real actor" — done), 16k+ events
- [x] Rectification lane concept locked (loops → AI → user, one ledger) — Dashboard shows it
- [ ] Reporting depth: workload, conversions, template usage, campaign performance,
      exportable audit reports (era-1 open)
- [ ] Watcher/Overseer consumes the lane: autonomous triage of 2nd-class events

## 9. Docs & handoff

- [x] Operator manual PDF (17pp) + PRODUCT.md (doctrine + normative IA) + DESIGN.md + README memorial
- [ ] Delivery checklist Rev 2 = this document — living acceptance backlog of record
- [ ] Publish operator PDF where operators can download it
- [ ] Operator onboarding + password-reset procedures (Clerk-based now)
- [ ] Connector procedures (Windows/Linux/macOS) — fold into Owner lens docs
- [ ] SOS drill runbook + first quarterly drill
