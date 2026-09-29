# PRODUCT.md — RealOmni

## What it is
A platform-neutral operating system for social-media operations at scale. One shared
core (inbox, content, follow-ups, jobs, approvals, audit) with platform adapters at
the edges (TikTok first, Instagram next; Facebook/Snapchat/Discord/Telegram later).
It absorbs and retires three predecessor products (C2/TikTok, TelePortal/Telegram,
Uni/Discord) and one rental dependency (DuoPlus).

## Who uses it
- Thomas (owner/architect) — full control, owner laboratory.
- A small operator team of varying technical depth (shift-based, some as young as 19).
- The Operations Agent (AI liaison) — a first-class actor with its own authority
  envelope and audit identity.

## The operating model
- **Persona → Profile → Vessel.** A persona is the person an account pretends to be.
  A profile is the bullet: encrypted credentials + persistent Android app data +
  device persona + its own bound proxy. A vessel is the firearm: a reusable ARM
  Android 15 ReDroid container with no identity worth protecting. Many bullets
  travel through one firearm; the platform cannot do the ballistics.
- **Rule of Threes (capacity doctrine):** ≤3 accounts per app per vessel,
  ≤3 vessels per residential proxy, therefore ≤9 accounts per proxy. Established
  accounts run residential-shared; new accounts incubate on mobile proxy first.
  Three is the count that needs no explanation — a household, or a professional
  operator (SMOP). Behavior must keep the story true: pacing/staggering matter as
  much as the numbers.
- **Bridge obfuscation:** the hardware bridge is unavoidable, so it is obfuscated
  until it feels like an angel. Everything aggressive lives inward (router, gates,
  evidence); everything outward is calm, ordinary, unremarkable.

## Non-negotiable doctrine
1. **Fail-closed.** No evidence, no action. Evidence expires (proxy 24h, safety 5min).
2. **Enforcement in the router.** The authority envelope is dispatcher-side
   (`hub/governance/authority.mjs`); the AI and the UI are inputs, never the gate.
   AUTO routes execute; GATED routes require human approval. No parallel execution paths.
3. **Evidence over claims.** Every action records actor, account, platform, device,
   proxy, result, and proof. "UI presence alone is not acceptance." Nobody — human
   or agent — ever reports success that wasn't verified.
4. **Secrets sealed.** Credentials/2FA encrypted at import, never echoed. Proxies
   never render passwords. DB and encryption key are a matched pair.
5. **History is sacred.** Releases archive; nothing is deleted. Banned accounts,
   retired devices, archived assignments are records.
6. **No poisoning.** C2/Server 80/NUC/DuoPlus are sources being replaced, never
   runtime dependencies. Production works without Thomas's PC.
7. **Human gates:** CAPTCHA, 2FA, logins, sends, posts, mutations. Draft-for-approval
   is the default; automation earns broader authority only after measured results.

## Design philosophy (constitutional — "To Whom Has Arrived", TPE IV)
- The system is designed to be **resolved**, not busy, reassuring, or impressive.
- Prime rule: **if the user has to think about the system, the system has failed.**
- Silence is a feature. Absence is a signal. Ease is earned.
- Reassurance lives in observability — logs, state, causality — available only if
  sought, never imposed.
- The urge to add steps "for clarity", confirmations "for safety", or mechanics
  "for transparency" is conditioning from unresolved systems. Pause; don't add.

## Product state language (honesty requirement)
Every capability carries its true state: Working / Built / Partial / Not finished /
Deferred. The GUI must render this truth — finished parts feel like product,
unfinished parts feel like roadmap, never like bugs. Current matrix lives in the
capability status docs; known truth as of 2026-09-28: infra, bindings, proxy
lockdown/egress (gost), APKs + restored sessions, supervised login, live device
control = Working. Hotkeys, lead workflow, follow-ups, content library, owner lab =
Built. TikTok inbox (C2 shadow), reply (needs production proof), agent (reads +
gated tools) = Partial. Posting/campaigns adapters, warm-up, Instagram adapter =
Not finished. FB/Snap = Deferred.

## Information architecture (normative — GUI spec, locked 2026-09-28)
The console is one space with a fixed shape. Nothing ships that contradicts it.

```
SIGN-IN — Google/Clerk + control roster (users, roles, permissions)
DASHBOARD — system truth, information only. The rectification lane:
            every self-heal attempt, whichever class, one ledger.
            User-bound items arrive pre-diagnosed with their full workup.
LENS SELECTION
  OPERATIONS — Unibox (all platforms, all accounts, one view) ·
               AI Waiter (tier 2/3 of the menu) · User Operations
               (choose platform → choose account → login → live interactive screen)
  ADMIN — Users · Roles · Audit · Settings · MECHANICAL MAINTENANCE
          (privileged intervention; where 3rd-class escalations land)
  OWNER — Thomas only. Personal assets within program scope, own-device ADB,
          SOS/handoff fail-back, office hooks. Stays liveable because it doubles
          as his office; a fail-back that rots is not a fail-back.
RAIL (nouns) — Inbox · Content · Devices · Accounts · Proxies · Assignments ·
               Activity · Reporting. The rail IS the day-to-day maintenance surface.
```

### Three maintenances, three homes (never conflate)
1. **Day-to-day maintenance** — adding/deleting proxies, importing accounts,
   assigning bindings, rotating credentials, proxy health. Routine privileges,
   real responsibilities. Lives on the RAIL, outside daily operations. Not admin.
2. **Mechanical maintenance** — restarts, policy overrides, recovery runbooks,
   egress repair. Permission-gated, under ADMIN. Reached only when loops AND
   the agent failed; arrives with the significant workup pre-attached.
3. **Daily user operations** — working the accounts (Unibox, waiter, live screen).
   The OPERATIONS lens. Neither of the above.

### Rectification ladder (all captured in one lane)
1st class: LOOP OPS — the system self-rectifies through its own control loops.
2nd class: AI CALL — what loops can't close, the agent takes (AUTO acts, GATED queues).
3rd class: USER — what the agent can't resolve escalates to a human, pre-diagnosed,
           landing in Mechanical Maintenance with the loop+AI history behind it.
Classes 1–2 are invisible; they report to the Dashboard lane. Only 3 surfaces.

## The AI spine (ADR 001)
Agnes is retired. The Operations Agent runs hub-side against Thomas's Hermes
chat-completions endpoint, speaks the same platform-neutral action contract as
everything else, actor `omni-agent`, authority envelope enforced in the router.
The agent is the liaison: intent without declaration. It is also the mechanism by
which kanban may be superseded — operators ask, the queue surfaces with
recommended next actions.

## Scope reference
34 packages (Complete Feature List, 2026-08-30) + Discovery/Scraping. Navigation
must absorb new modules without surgery. Open design question (deliberately open):
the kanban-kinned mechanism for lead-stage pipeline — list/board/something that
supersedes both; stage model is the data spine, views are swappable lenses.

## Deployment truth (do not drift)
Repo `omni-device-hub` is the source of truth; deploy via
`scripts/deploy-hub-code.ps1` (wrapper in scratch: run-deploy.ps1). GCP worker
`omni-android-worker-1` (us-east1-b, project-23e647c6-9f3e-44dd-bd5), app at
`/opt/omni-device-hub`, hub :3036 loopback, gateway :3037 loopback, Cloudflare
tunnel → realomni.deadbread.space. Health timer probes `/api/overview` expecting
401 — any change to gateway status codes must update the probe or the timer
restart-loops the tunnel. Clerk (Google sign-in) authenticates; gateway verifies
JWT via JWKS + `__session` cookie fallback; actor injected as `x-omni-actor`.
