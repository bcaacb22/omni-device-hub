# ADR 001 — AI Backbone: Hermes-Endpoint Agent with Exclusive System Control

Status: ACCEPTED (design lock; implementation in kanban t_310dc0d4 / t_a35552c5 / t_f9e5011e / t_14eac7a8)
Date: 2026-09-28
Decides for: omni-device-hub AI spine (Agnes retired per keystone decision t_3c29775a)
Supersedes: Section 11 "Agnes AI" of the platform absorption scope, in name only — the execution policy in that section is adopted verbatim for the new agent.

---

## 1. Context

Agnes is out as the AI. The Omni AI must run against the same custom
chat-completions endpoint that Hermes runs through, configured on Thomas's
machine. Its known weak points to remove: the API key lived only in hub memory
(lost on restart, manual re-entry via /api/agnes/connect), and its authority was
partial ("broader execution remains").

The replacement agent must hold EXCLUSIVE ability to drive and maintain the full
weight of the system — fleet/vessels, profile load/unload, proxy health, inbox
triage, messaging/posting/campaigns/warm-up as adapters land, maintenance,
recovery, reporting — through the platform-neutral action contract, with no
parallel execution paths, under the 34-package authority envelope.

Ground truth examined before deciding:

- `hub/agnes/service.mjs` — existing tool loop: AUTO_TOOLS (fleet_status,
  device_status, sync_fleet, inspect_safety, check_proxy) execute directly;
  APPROVAL_TOOLS become pending action cards with 15-minute expiry; all phone
  work goes through `inventory.handle({... actor})`, never direct ADB.
- `hub/server.mjs` — Agnes key handling: env var or `AGNES_API_KEY_PATH` file,
  hardcoded vendor URL, `sk-` prefix check, runtime connect endpoint.
- `hub/inventory/router.mjs` — the real contract surface: devices sync /
  safety inspect / gated app launch / screen / supervised input / proxies check
  + import / accounts import + credentials + session confirm / profiles
  register + load / assignments create + release.
- `docs-inbound/absorption.txt` §11 and §17 — AI execution policy and the
  20-package product index (the "34-package doctrine" capability list).
- Hermes endpoint config as it actually exists on this machine:
  `%LOCALAPPDATA%\hermes\config.yaml`, keys `model.base_url`, `model.default`,
  `model.api_mode: chat_completions`, `model.key_env` (key resolved from the
  named environment variable / Hermes auth store). `~/.hermes/` on Windows
  holds skills only — no config.yaml. Endpoint values are deliberately NOT
  reproduced in this document.

## 2. Decision 1 — Placement

**Recommendation (one-liner for Thomas): hub-side process on the worker — the
agent runs as a supervised subsystem of the hub, calls the Hermes
chat-completions endpoint over the network, and drives everything through the
same in-process action contract (`inventory.handle`) that the operator UI
already uses.**

Alternatives considered:

| Option | Verdict | Why |
|---|---|---|
| A. Hub-side agent process (chosen) | ACCEPT | Exclusive control is enforceable in-process: agent and UI share one dispatcher, one gate set, one audit writer. Key/state persistence becomes a hub-storage concern alongside the existing DB. No new network surface, no second authenticated caller. The hub and the Hermes config already live on the same machine (DESKTOP worker), so config is a local file read. |
| B. External harness driving hub HTTP APIs | REJECT | Creates exactly the parallel execution path the doctrine forbids: two callers, a second auth story, hub APIs become an external surface, and "exclusive control" degrades into "well-behaved tenant." Restart-persistence and audit would have to be duplicated outside the hub. |
| C. Reuse Hermes itself as the agent (gateway/tool bridge) | REJECT | Couples fleet control to a chat-runtime lifecycle Hermes doesn't own, and Hermes's tool surface is not the action contract. The requirement is that the Omni AI runs *from the same endpoint*, not *inside the same harness*. |

Consequences of A:

- The agent replaces `hub/agnes/service.mjs` in place (new module, same socket
  into `inventory.handle`); Agnes HTTP execution paths are disabled, Agnes UI
  surfaces become inert placeholders (scoped in t_f9e5011e).
- Agent crash = hub subsystem crash, contained: the operator UI keeps working,
  the action contract keeps enforcing gates regardless of who calls it.
- The endpoint is remote from the worker's perspective (network call to the
  custom base_url); the agent must treat endpoint downtime as a degraded state
  (queue drafts, keep automatic reads serving cached inventory) — never as a
  reason to bypass the contract.

## 3. Decision 2 — Config and secrets handling

Source of truth is Thomas's Hermes config, read at runtime. Nothing is
committed, nothing is hardcoded.

1. **Resolution order** (first hit wins):
   - `OMNI_HERMES_CONFIG` env var (explicit override path),
   - `~/.hermes/config.yaml` (portable/Unix hosts),
   - `%LOCALAPPDATA%\hermes\config.yaml` (this Windows worker — where the file
     actually lives today).
2. **Fields consumed**: `model.base_url`, `model.default` (model name),
   `model.api_mode` (expect `chat_completions`), and `model.key_env` →
   the API key is resolved from the environment variable that name points at
   (falling back to Hermes's own auth store for the same provider). The config
   file is parsed read-only; the agent never writes to it.
3. **Never**: hardcode base_url/model/key in source; copy them into the repo,
   DB migrations, logs, error messages, audit rows, or the UI; accept an API
   key through any HTTP endpoint (the `/api/agnes/connect` pattern is deleted,
   not rebranded).
4. **Restart persistence** (the Agnes failure mode): the key is re-read from
   config/env on every boot — persistence comes from the source, not from hub
   memory. A startup self-check verifies the endpoint answers one minimal
   chat-completions call; failure is reported as `agent: degraded (endpoint
   unreachable)`, never silently. Agent conversational state, pending action
   cards, and audit rows persist in the existing hub SQLite storage, as today.
5. If the config or key env var is missing at boot, the hub still starts; the
   agent reports `not configured` and all gated UI paths remain operator-only.
   No crash, no prompt wizard — identity without interrogation.

## 4. Decision 3 — Capability-to-action-contract mapping (exclusive control)

One rule above the table: **every agent act is one `inventory.handle({method,
path, body, actor: 'omni-agent'})` call.** No direct ADB, no side channels, no
second HTTP client. The actor string is a fixed named identity so every audit
row distinguishes agent from human operator. The table maps each control domain
to contract routes and its authority class; routes marked *(new)* are added to
the same router as adapters land — they extend the contract, never bypass it.

| Domain | Contract route(s) | Class |
|---|---|---|
| Fleet status / reporting | `GET /api/inventory`, `fleet_status`, `device_status` | AUTO (read) |
| Fleet sync / observation refresh | `POST /api/inventory/devices/sync` | AUTO |
| Vessel control (wake/sleep/home/back/reboot) | `device_action` → gated device control | GATED |
| Screen read / capture evidence | `GET /api/inventory/devices/{id}/screen` | AUTO (read) |
| Supervised phone input (tap/type/swipe) | `POST /api/inventory/devices/{id}/input` | GATED |
| App launch | `POST /api/inventory/devices/{id}/apps/{pkg}/launch` (server gate: session, lockdown, proxy, egress) | GATED (double-gated: agent approval card + server launch gate) |
| Safety inspection | `POST /api/inventory/devices/{id}/safety/inspect` | AUTO |
| Proxy health check | `POST /api/inventory/proxies/{id}/check` | AUTO |
| Proxy reassignment *recommendation* | analysis over AUTO reads | AUTO (advice only — the rebind itself is a gated assignment change) |
| Profile register | `POST /api/inventory/profiles/register` | GATED (mutation) |
| Profile load/unload | `POST /api/inventory/profiles/{id}/load`, assignment release | GATED |
| Assignment create/release (account↔device↔proxy binding) | `POST/DELETE /api/inventory/assignments` | GATED |
| Account import / credentials / session confirm | `POST /api/inventory/accounts/import`, `.../credentials*`, `.../session/confirm` | GATED (credentials: operator-only, agent may trigger flow but never holds plaintext) |
| Inbox triage: sync, read, search, summarize | messaging sync/read routes *(new with inbox adapter)* | AUTO (read/analysis) |
| Draft reply / follow-up production | drafts routes *(new)* — draft creation only | AUTO (drafts; per §11 doctrine drafts still require operator review before send) |
| Send message / reply | send routes *(new)* | GATED |
| Post / publish content | posting routes *(new)* | GATED |
| Comment / engage | comment routes *(new)* | GATED |
| Login / re-auth on platform | session confirm + gated launch | GATED |
| Campaign create / schedule / warm-up step | campaign routes *(new, per Campaign & Automation Package)* | GATED (plus the package's own operator approval gates and rate limits) |
| Maintenance (container rebuild, image swap, recovery runs) | recovery/maintenance routes *(new)*; today: reboot + profile reload via rows above | GATED |
| Recovery diagnostics | safety inspect, proxy check, inventory reads | AUTO |
| Reporting / exports | reporting reads *(new)* | AUTO (read) |

No parallel execution paths — concretely:

- The Agnes vendor call path (`apihub.agnes-ai.com`) and its connect endpoint
  are removed; the only LLM egress is the configured Hermes endpoint, and the
  only action egress is `inventory.handle`.
- The operator UI and the agent hit identical gates; the agent gets no
  privileged route and no gate exemption. "Exclusive control" means the agent
  is the only *AI* execution path, operating on the same contract the human
  uses — not a bypass of it.
- Any capability that has no contract route does not exist for the agent. New
  capability = new router entry + class assignment in this table, never an
  in-agent shortcut.

## 5. Decision 4 — Authority envelope (34-package doctrine)

Adopted verbatim from the absorption scope §11 execution policy, enforced at
the dispatcher (not by prompt discipline):

1. **Reads and analysis run automatically.** Inventory, status, safety,
   proxy health, inbox contents, summaries, recommendations.
2. **Drafts require operator review** before they become sends.
3. **Sends, posts, comments, logins, and every account/system mutation
   require approval**: the agent emits an approval card (label + concrete
   effect description, as Agnes's `describeApproval` does today) with a
   15-minute expiry; expired/denied cards are recorded as `cancelled`/
   `denied` and never execute.
4. **Every action records**: actor (`omni-agent` as named actor), account,
   platform, device, proxy, result, and evidence. Blocked and denied attempts
   are recorded as blocked — the audit trail shows what the agent *tried*.
5. **Never invent results.** The agent reports the contract's actual return
   (status, body, evidence artifacts). A failed or partial execution is
   reported as failed or partial — this directly retires the Agnes "partial:
   broader execution remains" weak point. Reporting truthfully that an action
   was blocked is a success condition, not a degradation.
6. Gate classification lives in server-side sets (today: `AUTO_TOOLS` /
   `APPROVAL_TOOLS`; going forward: a per-route class in the router), so a
   prompt-injected or hallucinated tool call cannot reclassify itself. Unknown
   tool → rejected and logged.

## 6. Acceptance (carried to t_14eac7a8)

- Scenario A end-to-end: triage inbox → draft reply → operator approval →
  send → evidence recorded with `omni-agent` as actor.
- Scenario B maintenance: proxy health check → failing proxy flagged →
  reassignment recommendation (AUTO), actual rebind blocked without approval
  and logged as blocked.
- Restart proof: kill the hub process, restart, agent operational with no
  manual key entry (config re-read), pending cards and history intact.
- Negative proof: an unapproved send attempt is provably blocked, recorded as
  blocked, and never reaches a device.

## 7. Open question — answered

Where does the agent run? **Hub-side process on the worker calling the
endpoint (§2, Option A).** One line for Thomas, recorded here so the root task
can close it: *run it inside the hub on the worker — same box as your Hermes
config, same in-process action contract the UI uses; an external harness would
be a second execution path, which the doctrine forbids.*
