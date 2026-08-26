# C2 TikTok Capability Matrix

Status: execution baseline  
Audit mode: read-only  
Live system: `https://tiktok.deadbread.space`  
Captured: 2026-08-26

## Purpose

This document is the implementation contract for absorbing C2 TikTok into RealOmni. It separates capabilities proven through the live C2 HTTP surface from capabilities that still require source/runtime inspection on the NUC where C2 runs. C2 remains operational until the corresponding Omni acceptance tests pass.

## Evidence summary

- C2 health endpoint is live and reports process uptime and browser-pool state.
- 28 TikTok accounts are registered; all use the Playwright transport.
- Account runtime states observed: 17 disconnected, 8 connected, 3 connecting.
- 30 conversations are present: 21 inbound-last and 9 outbound-last.
- Conversation states observed: 21 read and 9 replied.
- 38 proxies are registered.
- 50 lead records were returned by the paginated lead endpoint.
- Five pipeline stages and one campaign are present.
- Automation rule and automation log endpoints exist but currently contain no records.
- The ordinary account response includes `password`, `totp_secret`, and `session_data` fields.
- The ordinary proxy response includes a `password` field.
- No standalone JSON routes were observed for templates, content library, posts, comments, reports, jobs, schedules, or warm-up. Those URLs returned the frontend HTML fallback.

## Evidence labels

- **LIVE-HTTP** — proven against the running protected C2 service.
- **BUNDLE** — proven by references in the deployed C2 frontend bundle.
- **OMNI-CODE** — proven in the current RealOmni codebase.
- **SOURCE-PENDING** — requires read-only NUC source, database, service, worker, or log access.
- **NOT-OBSERVED** — no dedicated live API was found; this does not prove that no internal implementation exists.

## Capability matrix

| Capability | Live C2 evidence | Omni replacement | Current gap | Acceptance test | Evidence |
|---|---|---|---|---|---|
| Service health | `/api/health` reports `status`, `uptime`, and `pool` | `platform.health`, adapter health, worker/pool telemetry | Shared platform-adapter health contract not implemented | Omni reports API, adapter, worker, browser/device pool, last success, and actionable failure reason | LIVE-HTTP |
| Account inventory | `/api/accounts` returns 28 TikTok accounts | Account Profile + unified account inventory | Omni inventory exists, but it does not yet ingest C2 runtime/session state | All 28 accounts map to one durable Omni profile each with no duplicates | LIVE-HTTP, OMNI-CODE |
| Account connection state | 17 disconnected, 8 connected, 3 connecting | `profile.verify_session` with explicit credential/session/device states | Imported status and Android session are separated in Omni UI, but C2 session verification is not integrated | Each account shows credentials, profile availability, device readiness, and verified platform session independently | LIVE-HTTP, OMNI-CODE |
| Connect/disconnect account | Frontend references `/accounts/:id/connect` and `/disconnect` | `profile.open`, `profile.login`, `profile.verify_session`, `profile.close` | TikTok adapter and supervised login workflow missing | Controlled account connects, verifies identity, disconnects safely, and records evidence | BUNDLE |
| QR login | Frontend references `connect-qr` and `cancel-qr` | Supervised login method in TikTok adapter | No Omni TikTok login adapter | Operator can start/cancel QR login and Omni records the verified resulting account | BUNDLE |
| Password + 2FA login | Frontend references `fill-2fa`; account records contain encrypted-target fields | Encrypted Account Profile secrets + supervised TOTP generation | Encrypted storage exists; platform login execution is missing | Password and current TOTP are used inside the controlled executor, never returned to browser/API/logs | LIVE-HTTP, BUNDLE, OMNI-CODE |
| Save/reuse session | Frontend references `save-session`; account response contains `session_data` | Persistent per-account Android app-data profile and recovery snapshot | A1 migration proved; reusable load/unload pipeline not productionized | Same account reloads from its profile after app, Android, container, and VM restart without profile crossover | LIVE-HTTP, BUNDLE |
| Account sync toggle | Account response contains `sync_enabled` | Per-profile sync policy and scheduler | No platform-neutral scheduler yet | Toggle changes only the selected profile; scheduler obeys it and records each run | LIVE-HTTP |
| Inbox sync telemetry | Account response contains `last_inbox_sync` | `conversation.sync` receipt and per-account cursor | Shared conversation store/sync cursor missing | Sync is incremental, idempotent, observable, and produces no duplicate messages | LIVE-HTTP |
| DM limits and counters | `daily_dm_limit`, `dms_sent_today`, `dms_sent_reset` | Per-account/platform rate policy | Omni lacks messaging rate enforcement | Send is blocked before platform action when quota is exhausted; reset is deterministic | LIVE-HTTP |
| Cooldown/backoff | `cooldown_until`, `cooldown_step` | Adapter failure classification and retry policy | Retry worker and cooldown state missing | Transient failure backs off; permanent/auth failure stops; no duplicate send occurs | LIVE-HTTP, SOURCE-PENDING |
| Proxy assignment | Account records include `proxy_id`; 38 proxies are returned | Permanent account-profile-to-proxy binding | Omni binding and health checks exist; C2 mapping import still required | Every migrated account resolves its assigned proxy before profile launch | LIVE-HTTP, OMNI-CODE |
| Proxy health/egress | Proxy records include status and `last_checked` | Proxy check + Android-side egress verification + VPN lockdown | Device gate exists; platform workflow must invoke it before every profile open | TikTok cannot open unless VPN lockdown is on and Android exit matches assigned proxy | LIVE-HTTP, OMNI-CODE |
| Account secret redaction | Ordinary C2 account response includes `password`, `totp_secret`, `session_data` | Write-only encrypted secrets, public availability flags only | C2 fails this requirement; Omni inventory already redacts imported secrets | Automated test proves no normal response, log, audit row, or UI payload contains secret values | LIVE-HTTP, OMNI-CODE |
| Proxy secret redaction | Ordinary C2 proxy response includes `password` | Write-only encrypted proxy secret and `hasSecret` flag | C2 fails this requirement; Omni inventory redacts secret values | Automated response scan finds no proxy password in normal APIs or UI | LIVE-HTTP, OMNI-CODE |
| Conversation list | `/api/conversations` returns 30 records with account, peer, unread, archive, labels, stage, status | `conversation.sync` + unified inbox | Platform-neutral conversation schema/workspace not implemented | All C2 conversations appear once with correct account, participant, order, unread, labels, and stage | LIVE-HTTP |
| Pipeline inbox | `/api/conversations/pipeline` returns five stage groups plus unassigned | Priority Chats + Lead Pipeline | Omni has no shared conversation pipeline store/UI | Drag/change stage persists, audits actor, and remains correct after refresh/restart | LIVE-HTTP |
| Fetch message history | `/api/messages?conversation_id=...` returns message records; frontend references `fetch-messages` | Incremental message sync with platform IDs | Shared message repository and TikTok fetch adapter missing | Thread opens with complete ordered history and no duplicate platform IDs | LIVE-HTTP, BUNDLE |
| Send message | Frontend references `/messages/send` | `message.send` through TikTok adapter | No TikTok action adapter or receipt verifier | Human-approved test message sends from correct account/profile/proxy and is verified in thread | BUNDLE |
| Reply | Message/conversation model and send route support thread-scoped execution | `message.reply` | No TikTok reply executor | Real inbound conversation is replied to from Omni and verified by platform message ID/evidence | LIVE-HTTP, BUNDLE |
| Delivery/execution state | Messages include `status`, `sent_at`, `tiktok_msg_id` | Durable action receipt, platform ID, retry/idempotency key | Shared execution ledger missing | Every send has queued/running/succeeded/failed state and never duplicates after retry | LIVE-HTTP |
| Media attachment | Messages include `media_url` | `content.attach` + Content Library | Content Library and TikTok media-send path missing | Approved image/video can be selected, previewed, sent, and verified | LIVE-HTTP |
| Mark read/unread | Conversation records contain unread/status state | `conversation.mark_read` | Shared action not implemented | State changes on platform and in Omni; failed platform change is not shown as success | LIVE-HTTP |
| Archive/unarchive | Conversation records contain `archived` | `conversation.archive` | Shared action not implemented | Archive state round-trips and is auditable | LIVE-HTTP |
| Labels/tags | Frontend references `/conversations/:id/labels`; conversations contain labels | Conversation tags and saved filters | Shared conversation tags missing | Add/remove labels persists, filters correctly, and records actor | LIVE-HTTP, BUNDLE |
| Internal notes | Frontend references `/conversations/:id/notes`; leads contain notes | Internal notes with authorship/history | Shared notes store missing | Notes never send externally; edits retain actor and timestamp | LIVE-HTTP, BUNDLE |
| Lead stage change | Frontend references `/conversations/:id/stage`; five stages live | `conversation.stage_change` | Shared stage configuration and transition history missing | Stage transition updates pipeline, logs before/after state, and survives restart | LIVE-HTTP, BUNDLE |
| Lead inventory/search | `/api/leads` returns paginated lead records; frontend references search | Lead Pipeline + unified contact identity | Shared lead/contact model missing | Leads search by identity, account, tag, stage, status; pagination and totals are correct | LIVE-HTTP, BUNDLE |
| Lead import/bulk operations | Frontend references `/leads/import` and `/leads/bulk` | Preview-first lead import + bulk actions | Account/proxy imports exist; lead import does not | Downloadable template, preview, row errors, duplicate detection, explicit commit, audit | BUNDLE, OMNI-CODE |
| Follower scraping | Frontend references `/accounts/:id/scrape-followers` | Adapter-specific lead-source action | No TikTok follower ingestion adapter | Controlled scrape respects limits, deduplicates leads, records source and evidence | BUNDLE, SOURCE-PENDING |
| Pipeline stage configuration | `/api/pipeline-stages` returns five ordered/color-coded stages | Configurable shared lead stages | Not implemented | Create/reorder/rename without losing conversation assignments; changes audited | LIVE-HTTP |
| Campaign inventory | `/api/campaigns` returns one campaign | Campaign and Automation Package | Shared campaign model/worker missing | Campaign imports with assignments, status, steps, filters, and limits intact | LIVE-HTTP |
| Campaign definition | Record contains `assigned_account_ids`, `steps`, `target_filters`, `daily_send_limit` | Platform-neutral campaign plan and per-platform adapter execution | No implementation | Preview resolves audience/accounts/steps before activation; invalid plan cannot run | LIVE-HTTP |
| Campaign lifecycle | Frontend references activate, pause, resume and campaign CRUD | `campaign.create`, `activate`, `pause`, `resume`, `cancel` | No shared campaign service | State transitions are atomic, permissioned, audited, and honored by workers | BUNDLE |
| Campaign execution worker | Campaign exists, but exact worker/timer behavior is not observable via HTTP | Durable job queue, leasing, retries, idempotency | Source/runtime inspection required; Omni worker missing | Restart-safe worker resumes without duplicate sends and exposes queue/failure state | SOURCE-PENDING |
| Automation rules | `/api/automation-rules` and toggle route exist; zero current records | Automation rules over platform-neutral events/actions | Shared rule engine missing | Rule can be previewed, enabled/disabled, and cannot bypass approvals/rate limits | LIVE-HTTP, BUNDLE |
| Automation log | Paginated endpoint exists; zero current records | Complete execution/audit history | Omni audit exists for fleet actions, not platform workflow executions | Each automation attempt records trigger, decision, action, result, account, actor, and evidence | LIVE-HTTP, OMNI-CODE |
| Quick messages/hotkeys | No dedicated JSON endpoint observed; bundle contains generic template term only | Hotkeys and Command + Quick Messages packages | Not implemented | Configurable shortcut inserts an editable quick reply; nothing sends on insertion | NOT-OBSERVED |
| Stored messages/sequences | No dedicated templates JSON route observed | Stored Messages and Sequences Package | Not implemented | Versioned template/sequence supports variables, approval, pause/cancel, and reply-stop | NOT-OBSERVED |
| Follow-ups | No dedicated follow-up route observed | `followup.schedule`, `followup.cancel`, reminder/draft modes | Not implemented | “After no reply for X” schedules once, cancels on reply, respects business hours | NOT-OBSERVED |
| Content library | Dedicated routes returned HTML fallback | Shared Content Library | Not implemented | Searchable assets/templates have tags, compatibility, approval, source, and version history | NOT-OBSERVED |
| Posting | Dedicated posts route returned HTML fallback; bundle contains generic `post` term | `post.create`, schedule/publish/verify | Not implemented | Controlled post publishes from correct profile and stores platform ID/evidence | NOT-OBSERVED, SOURCE-PENDING |
| Comments | Dedicated comments route returned HTML fallback | `comment.create`, `comment.reply`, handling state | Not implemented | Sync/reply prevents duplicate replies and can escalate to inbox | NOT-OBSERVED, SOURCE-PENDING |
| Reports | Dedicated reports route returned HTML fallback | Reporting Package | Not implemented | Workload, reply, lead, operator, account, proxy, device, campaign, failure reports reconcile to source records | NOT-OBSERVED |
| Warm-up | Dedicated warm-up route returned HTML fallback | Policy-controlled campaign workflow if still required | Exact C2 behavior requires source audit | Approved parity test is defined only after current schedule/steps/limits are read from source | NOT-OBSERVED, SOURCE-PENDING |

## First production vertical

The first complete implementation is deliberately narrow and real:

1. Select one TikTok account with a complete encrypted password and 2FA seed.
2. Resolve its permanent account profile, proxy, and available ReDroid execution slot.
3. Load its persistent Android app-data profile.
4. Verify boot, VPN lockdown, assigned-proxy egress, app version, and account identity.
5. Synchronize its conversation list and one complete message thread.
6. Display the thread in Omni with unread state, priority, stage, owner, labels, and internal notes.
7. Insert an editable quick message through the command/hotkey system.
8. Require explicit operator approval.
9. Send one controlled TikTok reply.
10. Verify the reply by platform message ID and post-action thread sync.
11. Schedule a follow-up draft, then prove it cancels if a reply arrives.
12. Unload the account profile without cross-account data leakage.
13. Reload the same profile after restart and prove the session, proxy binding, history, and audit trail remain correct.

Completion means a real TikTok conversation is read and replied to from Omni. A UI mock, local-only database write, or unverified device tap does not pass.

## Source/runtime audit still required

HTTP evidence is sufficient to begin the shared schema and first vertical, but the following must be read from the NUC before C2 parity is declared:

- Backend route handlers and request validation.
- Database schema, constraints, indexes, and migrations.
- Browser/session pool implementation.
- Inbox synchronization loop and cursors.
- Campaign worker, leases, timers, retry rules, and idempotency behavior.
- Automation rule evaluator and execution log writer.
- Login, QR, TOTP, session-save, and follower-scrape implementation.
- Live systemd unit, process environment feature flags, timers, and restart policy.
- Failure classification, cooldown escalation, daily-limit reset, and recovery logic.
- Redacted operational logs for representative success and failure cases.

Current access fact: the protected HTTP service is reachable. C2 runs on the NUC, not Server 80. Source/runtime items remain pending until direct NUC access or its Owner Room connector is available from the execution environment. Server 80 is outside this C2 audit target.

## Non-negotiable cutover gates

1. **No secret exposure.** Passwords, TOTP seeds, proxy credentials, and session material never appear in normal APIs, UI payloads, logs, or audit rows.
2. **Correct identity.** The selected account always loads its own profile, proxy, device persona, conversations, and content context.
3. **Fail-closed egress.** TikTok cannot open without fresh VPN-lockdown and assigned-exit evidence.
4. **Verified execution.** A send succeeds only after platform-side confirmation; retries cannot duplicate it.
5. **Human approval.** Login, send, post, comment, and account mutation require named-operator approval at launch.
6. **Restart recovery.** Account/profile state and queued work survive app, Android, container, and VM restart.
7. **C2 stays live.** C2 is retired only after the capability matrix has no unapproved gaps and controlled TikTok cutover passes.
