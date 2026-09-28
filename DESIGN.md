# DESIGN.md — RealOmni visual world

## Authority
Effortless Metaphor house style (effortlessmetaphor.org) + the Letter's doctrine.
Dark terminal console. The system is a control plane; it should look like one that
has nothing to prove. Quiet, resolved, dense-but-legible. No SaaS gloss, no
gradient marketing shine, no decorative motion.

## Palette
- Ground: near-black `#0a0d12` / panel `#10141c` / raised `#161b26`
- Lines: hairline borders `#232a38`; never shadows-as-depth, borders-as-depth
- Text: primary `#e8ebf0`, secondary `#9aa3b2`, faint `#5c6575`
- Signal green (life/ready/active): `#4ade80` family — used SPARINGLY: status
  strip, active-nav accent bar, READY state. Green is meaning, never decoration.
- Amber (attention/stale/partial): one accent, for warn states and the Admin marker
- Red (blocked/failure/banned): reserved for actual refusal; fail-closed states
- The top transmission strip: solid green band — the system's pulse. Alive = green.

## Typography
- Display/headers: Unbounded (existing) — uppercase, letter-spaced, heavy
- UI/body: Outfit (existing) — calm, readable at density
- Data/terminal: JetBrains Mono — ids, IPs, timestamps, counts, code chips
- Eyebrow pattern: `// section` markers in mono, uppercase, secondary color —
  the EM voice ("// nodes", "// operator", "// transmit")

## Patterns
- Section markers as `//` eyebrows, numbered subsystems (01, 02, 03…) for
  navigation groups — modules as nodes, per EM "Enter the system"
- Status badges: LIVE / WORKING / BUILT / PARTIAL / COMING — the honest product
  state language, mono, hairline-bordered, color = state
- Cards = terminal panels: flat, bordered, corner-tick or left accent bar for
  active; no rounded-pill softness
- Empty states speak in the voice: absence is a signal — "quiet here. nothing
  needs you." never apologetic filler
- Motion: near-zero. State transitions only. Nothing animates to be noticed.

## Layout doctrine
- Inbox-first: the operator lands in the work, not a status board
- Two-pane app shell: nav rail (nodes) + workspace; third pane (conversation
  detail / device screen) slides in only when summoned
- Density with breathing room: mono data tables tight, prose sections generous
- Every surface answers without asking: state legible at a glance; depth on
  demand (observability sought, never imposed)
- Approval gates are the ONLY ceremony permitted: one clear card, before/after
  state, approve/refuse, evidence attached. No confirm dialogs anywhere else.

## Voice (copy)
- Second person, present tense, no exclamation, no apology
- System speaks like equipment, not like a service: "3 vessels ready",
  "egress verified 2m ago", "blocked: proxy evidence stale"
- Agent copy: liaison, not assistant. It reports outcomes, not effort.
