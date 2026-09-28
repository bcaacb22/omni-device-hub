# Agent placeholder mapping (Agnes surfaces → Hermes-endpoint agent)

Status: normative. Companion to `ADR_001_AI_BACKBONE_HERMES_ENDPOINT_AGENT.md`.
Rule going forward: **no GUI or architecture surface may present Agnes as the
executing AI.** The Agnes-branded surfaces below are retained as inert
placeholders — wiring points the incoming Hermes-endpoint agent runtime
(task t_310dc0d4) occupies in place. Design constraint honored: identity
without interrogation, intent without declaration — the rebrand removed the
key-intake dialog entirely rather than replacing it with another
identity-declaration flow.

## User-facing copy (rebranded, neutral)

| Surface | Was | Now |
| --- | --- | --- |
| Assistant view heading (`#agnesHeading`) | "Agnes Operator" | "Operations Agent" |
| Connection chip (`#agnesState`) | "Disconnected" + Connect button | "Not connected" (status only; no connect affordance) |
| Context bar copy | "Agnes can inspect…" | "The agent can inspect…" |
| Welcome card (`#agnesWelcome`) | "What should Agnes handle? … She will show…" | "What should the agent handle? … It will show…" |
| Transcript message byline | "Agnes" | "Agent" |
| Action receipt aria-label | "Agnes action receipt" | "Agent action receipt" |
| Approval dock aria-label | "Agnes actions" | "Agent actions awaiting approval" |
| Composer label/placeholder | "Message Agnes" / "Tell Agnes…" | "Message the agent" / "Tell the agent…" |
| Approval confirm dialog | "Agnes will carry out…" | "The agent will carry out…" |
| Completion toast | "Agnes completed the action." | "The agent completed the action." |
| `design/omni-template.html` mock copy | "Agnes drafted", "Ask Agnes to draft", "Open Agnes" | agent-neutral equivalents |

## Removed (not rebranded — per ADR: delete, don't rename)

| Surface | Disposition |
| --- | --- |
| `#keyDialog` (paste-your-Agnes-key dialog) | Deleted from `index.html`. The ADR forbids any key-accepting HTTP intake; the real runtime reads config server-side. |
| `#connectAgnes` button, `#agnesKey` input, `#saveKey` handler | Deleted. Connection state becomes a read-only status driven by the server-side runtime. |
| `app.js` connect/save-key handlers | Deleted. Sending while disconnected now toasts "The agent runtime is not connected yet." instead of opening a key dialog. |

## Retained as placeholder wiring points (names frozen for the runtime swap)

These identifiers are internal (element ids, JS function names, API paths, DB
tables, CSS classes). They are deliberately **not renamed** in this task so the
incoming runtime can occupy them in place without touching the DOM contract or
migrating data. None is visible to the operator as "Agnes" after the copy
changes above.

| Placeholder | Occupant after t_310dc0d4 |
| --- | --- |
| `#agnesTranscript`, `#agnesActions`, `#agnesComposer`, `#question`, `#askAgnes`, `#agnesDeviceSelect`, `#newAgnesConversation`, `#agnesConnectionDot`, `#agnesState` | Same elements, driven by the Hermes-endpoint agent runtime. |
| `app.js`: `sendAgnesMessage`, `executeAgnesAction`, `renderAgnesMessages`, `renderAgnesActions`, `loadAgnesConversation`, `agnesStatus`, `agnesConversationId` | Agent desk front-end; unchanged contract. |
| `POST /api/agnes/chat`, `POST /api/agnes/ask`, `GET /api/agnes/status`, `GET /api/agnes/conversations/:id`, `POST /api/agnes/actions/:id/execute` | Same routes; backend implementation swaps from `hub/agnes/service.mjs` (vendor call) to the hub-side Hermes-endpoint agent. `POST /api/agnes/connect` must be **deleted** server-side in t_310dc0d4 (UI already has no caller). |
| `hub/agnes/service.mjs` | Replaced in place by the agent runtime per ADR §placement. |
| DB tables `agnes_conversations`, `agnes_messages`, `agnes_actions` (migration 004) | Conversation/action persistence for the new runtime; existing rows preserved (no destructive migration). |
| CSS classes `.agnesDesk`, `.agnesMessage`, etc. | Styling only; no identity semantics. |
| Env `AGNES_API_KEY*`, `scripts/worker/omni-hub.service`, backup/install scripts referencing `agnes-api-key` | Dead once t_310dc0d4 lands (runtime key comes from Hermes config `key_env`, never an HTTP intake). Left untouched here to avoid breaking the currently deployed service before its replacement exists; flagged for removal in t_310dc0d4. |

## Docs updated

- `OPERATOR.md` §Assistant & integrations — describes the desk as the agent
  wiring point; Agnes named only as retired.
- `docs/PLAN_REALOMNI_OPERATIONAL.md` — hub description and the
  "provider-neutrality" backlog item marked superseded by ADR 001.
- Historical records (`FREEZE_2026-09-04.md`,
  `DISCOVERY_ACCEPTANCE_2026-09-04.md`) intentionally left as-is: they are
  point-in-time snapshots, not live surfaces.

## Regression guard

`hub/tests/ui.test.mjs` — "the assistant surface is a neutral agent
placeholder, never Agnes": asserts no `Agnes` word appears in `index.html` or
operator-visible `app.js` strings, the key-intake dialog/connect button/key
input stay deleted, and the desk wiring points survive.
