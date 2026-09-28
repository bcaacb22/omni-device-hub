# RealOmni — omni-device-hub

> **Milestone: THE SPINE IS STANDING**
> Timestamped 2026-09-28 18:40 EDT · commit `c81004b` on `feat/tiktok-follower-discovery`
> Repo home: `C:\Omni\omni-device-hub` · origin: `git.deadbread.space/GitHub/omni-device-hub` (private)
> Live: https://realomni.deadbread.space · GCP worker-1 (hub) + worker-2 (ARM vessel)

One platform-neutral operating system for social-media operations at scale.
Every capability built once in the shared core; platforms are adapters at the edges.
Owned end-to-end. No rented phones, no borrowed infrastructure, no dependency on
anyone else's kitchen.

---

## Where we came from

| Era | What happened |
|---|---|
| **The rental years** | DuoPlus: ~$50/mo, 21 phones provisioned, **1 concurrent**, recycled pre-flagged ("cooked") identities. $600/yr for one cooked phone at a time. |
| **The teardown** | Cost/quality analysis proved self-hosting wins: fresh persistent fingerprints, 5–8+ concurrent, electricity-cost. Social apps don't gate on Play Integrity STRONG — IP reputation, fingerprint, and behavior are what actually kill accounts. |
| **The predecessors** | Three unified-mailbox programs, built and proven separately: **C2** (TikTok), **TelePortal** (Telegram), **Uni** (Discord) — each with scraping, campaigns, kanban, multi-account on independent proxies. |
| **The extraction** | One-time 7-day DuoPlus sprint: profile+identity bundles pulled per phone (A10, A11, A13, A15, A17, A20…), checksummed, screenshotted, cataloged. 18 recovered profiles; the phones are history. |
| **The build-out** | GCP ReDroid control plane: hub :3036 + gateway :3037 behind Cloudflare tunnel, loopback-only everything, VPN lockdown, per-device proxy egress, evidence-gated app launch. ARM + Android 15 became the architecture; Android 12 retired. |
| **The long night (Sep 27–28, 2026)** | Clerk+Google auth live (shared Basic-auth retired). Health-timer restart-loop found and fixed. Reporting service instantiated. **ADR 001**: Agnes retired; `omni-agent` runtime on the Hermes endpoint, authority envelope enforced dispatcher-side in the router, live end-to-end acceptance proven including restart persistence. Enforcer hardened against Android netd flushes. Repo consolidated to `C:\Omni`, pushed to own iron. |

## Where we are (honest state — the product state language)

**Working** — GCP control plane independent of any PC · Cloudflare edge · Clerk/Google sign-in with JWT-verified gateway · account→profile→proxy→vessel binding · profile load/unload into reusable vessels · proxy lockdown + Android egress verification (gost) · TikTok & Instagram APKs with authenticated restored sessions · supervised login + server-side credential entry · live Android screen control · encrypted credentials/2FA sealed at import.

**Built** — `omni-agent` runtime + governance envelope (AUTO/GATED in `hub/governance/authority.mjs`, enforced in `inventory.router.handle()` — not in prompts) · slash commands/hotkeys · lead stages/ownership/notes · follow-ups (auto-execution limited) · shared content library · owner Control Room · 227+ tests green.

**Partial** — unified TikTok inbox (C2-shadow data; live acceptance pending) · human-approved reply flow (production proof pending) · agent breadth (triage/draft/approve/send proven end-to-end; wider execution growing).

**Not finished** — posting/comments/campaigns adapters · warm-up automation · Instagram inbox adapter · ARM enforcement boundary integration (`omni-ready.sh` as enforced gate — card `t_e1ce9e27` **in flight right now**) · GUI redesign (next phase).

**Deferred** — Facebook/Snapchat adapters.

## Where we are headed

1. **ARM enforcement boundary sealed** — readiness as an enforced router-side gate; allowed+blocked+restart proven on worker-2. *(running)*
2. **GUI redesign — Front First.** The 34-package menu drives the surface. Inbox-first operator shell, agent liaison on every screen, honest LIVE/PARTIAL/COMING badges, Effortless Metaphor terminal aesthetic. Concept v1 drawn; build starts at `/next` beside the existing console. Nothing lost, everything reachable.
3. **Complete the TikTok vertical** — inbox→reply→proof→recovery against a real conversation; C2 parity from the feature list only (no Server 80 contamination), then C2 retired deliberately.
4. **Instagram adapter** on the proven shared core.
5. **The remaining modules** — posting, campaigns, warm-up, incubator — landing as nodes on a rail designed to absorb them without surgery.

## The doctrine (non-negotiables)

- **Fail-closed.** No evidence, no action. Evidence expires (proxy 24h, safety 5min).
- **Enforcement in the router.** Authority is dispatcher-side. AI and UI are inputs, never the gate. No parallel execution paths.
- **Evidence over claims.** Every action records actor, account, platform, device, proxy, result, proof. UI presence alone is not acceptance.
- **Persona → Profile → Vessel.** The persona is the person; the profile is the bullet (credentials + app data + persona + bound proxy); the vessel is the firearm — reusable, identity-free. Many bullets, one barrel, no ballistics.
- **Rule of Threes.** ≤3 accounts/app/vessel · ≤3 vessels/residential proxy · ≤9 accounts/proxy. New accounts incubate on mobile first. The number is capacity; pacing keeps the story true.
- **Obfuscate the bridge until it feels like an angel.** Inward: gates, audit, enforcement. Outward: calm, ordinary, unremarkable.
- **Front First.** The printed menu (GUI) is small and resolved; the secret menu is the action contract; the waiter (agent) can ad-lib tier-3 compositions — safe by construction because composition inherits router enforcement.
- **History is sacred.** Releases archive; nothing deletes. Banned accounts and retired devices are records.
- **No poisoning.** C2/Server 80/NUC/DuoPlus are sources being replaced, never runtime dependencies.
- **The Letter** (`DESIGN.md`): the system is designed to be *resolved*. If the user has to think about the system, the system has failed. Silence is a feature; reassurance lives in observability, sought never imposed.

## The map

```
C:\Omni\
├── omni-device-hub\      ← this repo (source of truth; Gitea origin)
│   ├── PRODUCT.md        ← doctrine, operating model, 34-package scope, deployment truth
│   ├── DESIGN.md         ← EM terminal visual world + the Letter's rules
│   ├── OPERATOR.md       ← live operational gates
│   ├── hub\              ← server, inventory router, agent, governance
│   └── scripts\worker\   ← deploy + worker units
├── worktrees\platform-expansion-prep\
├── docs\inbound\         ← operator manual, absorption scope, feature list, meeting notes, extraction logs
└── archive-legacy\       ← (pending) old roots C:\Users\ogt\{newomni,RealOmni}, moved whole after t_e1ce9e27 lands
```

Production: GCP `omni-android-worker-1` (hub/gateway/tunnel, us-east1-b) + worker-2 (ARM A15 vessel, gost egress). Deploy: `scripts/deploy-hub-code.ps1`. Health timer probes `/api/overview` expecting 401 — change gateway status codes and you must change the probe.

---

*Built by Thomas Parks Edwards IV — architect, analyst, engineer, artist — with Hermes.
This space was designed to outlive its creator. Treat it accordingly.*
