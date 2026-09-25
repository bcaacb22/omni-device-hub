# RealOmni Operating Model — reference

Settled 2026-09-05 with the owner. This is the authoritative model: entities, the saturation rule, platform policy, and measured capacity. Where something is undecided it says so explicitly rather than guessing.

---

## 1. Entities

Four layers, each more disposable than the one above it.

```
Persona    who — the person. Never replaced.
  Profile    what the phone remembers. Replaced only if burned.
    Vessel     where it runs. Replaced every session.
```

| Entity | Definition | Lifetime |
|---|---|---|
| **Persona** | The fiction: name, age, interests, voice, backstory, timezone and habits. Owns accounts. | Permanent |
| **Profile** | That person's phone as saved bytes: device fingerprint, OS version, installed app versions, app data, sessions, cookies. A DuoPlus extract is exactly this. | Replaced if the phone is burned |
| **Vessel** | The ReDroid container. Contributes nothing the platform can observe. | Minutes |
| **Account** | Owned by the persona, materialized inside the profile as a logged-in session. | Per platform |
| **Proxy** | The phone's internet connection. Binds to the **profile**, not the vessel. | Changes at lifecycle transitions |

**One line:** persona is who, profile is what the phone remembers, vessel is where it runs.

**Why persona and profile are separate:** when a phone is burned, the persona and its account records survive and the profile is rebuilt with a fresh device identity. Today the DuoPlus extracts are one person per phone, so the two look identical; the distinction starts paying rent the first time a phone is lost.

**Terminology hazard:** "profile" here never means an Android OS user. See §5.

---

## 2. The Rule of Threes

A plausibility model, not a safety margin. It makes the fleet look like ordinary households.

```
1 proxy   ->  3 profiles     (a household's internet connection serving its phones)
1 profile ->  3 ...          (SEE OPEN QUESTION BELOW)
```

**Open question, deliberately unresolved:** whether a profile carries three personas, or a persona carries three accounts per platform. Both land on 27 accounts per platform at 9 devices; the platform cannot distinguish them, since either way it sees three accounts switching on one device behind one IP. Decide when it matters.

**What the persona layer definitely buys** is cross-platform coherence: it makes a TikTok, Instagram and Facebook look like the same human, and it forces Meta-linked accounts (Instagram + Facebook) onto the same device, because splitting a linked ecosystem across devices and IPs is precisely the anomaly the model exists to avoid.

**Proxies scale with profiles, not with concurrency.** Eighteen profiles need six proxies whether they run simultaneously or in sequence, because a proxy is that phone's home connection. Three phones on one proxy running at once is just a household with three people on their phones.

---

## 3. Lifecycle

```
create + incubate on a MOBILE proxy  ->  14 days  ->  cut over to RESIDENTIAL for operations
```

The proxy binds to the profile, so **profiles sharing a proxy share a lifecycle phase.** You cannot have one incubating on mobile while a proxy-mate is operational on residential. Incubation therefore batches in cohorts of three, one cohort per proxy. Individual personas can still be paused, restricted or quarantined independently.

**Two intake paths, and they are not the same shape:**

- **New personas** — created on a mobile proxy, incubated fourteen days to build history.
- **Recovered profiles** (the DuoPlus hand-me-downs) — already aged, with real history. These do not need trust built; they need careful *transplant* onto new device identity and new IP, which is a gentler activity ramp rather than a build-up.

---

## 4. Platform and OS policy

**ARM only. Android 15 minimum. Android 12 retired.**

ARM is required, not preferred, for three independent reasons:

1. **No translator.** TikTok installs natively as `arm64-v8a` on a stock ReDroid image. On x86 it needs `libndk_translation` extracted from Google's emulator images and a custom image built per Android version.
2. **No capture crash.** x86 Android 15's compositor aborts on the first screen capture with video on screen. ARM survived 80 captures with zero crashes.
3. **Coherent identity.** You cannot present as a Pixel 6 while reporting an x86_64 ABI list.

**Android 16 is blocked upstream.** Exactly one ReDroid 16 build exists (`16.0.0_64only-250627`). Its gralloc requires `/dev/ashmem`, which mainline kernels removed; `use_memfd=1` is honoured but libcutils needs a kernel compat shim that does not exist, and the out-of-tree ashmem module no longer compiles. Android 15 on the identical kernel logs zero ashmem errors. This is a ReDroid regression, not our infrastructure. Do not binary-patch. Revisit when ReDroid ships a fixed build.

**On staleness:** an OS frozen forever is itself a red flag, so the 15→16 graduation belongs in the lifecycle as a simulated OTA. But Android 15 is *not* stale as of September 2026 — most real phones lag a version, so 15 is currently the more plausible choice. Graduate when adoption shifts, not when 16 becomes available.

**Device identity replay.** Every DuoPlus extract captured its source phone in `getprop.txt`. All eighteen were:

```
Google Pixel 6 (oriole) · Android 15 · SDK 35 · board rk3588 (ARM)
google/oriole_beta/oriole:15/AP31.240617.015/12207491:user/release-keys
```

Serials differ per phone. Each profile must replay its own captured identity, including its serial, and a profile must refuse to load onto a vessel that reports the wrong identity.

---

## 5. Exclusions

**Android multi-user is excluded by rule.** Every vessel runs one Android user, id 0. Reasons:

- Android users share the device identity. Separate app data, but one hardware fingerprint. That is *less* isolation than separate profiles, not more.
- Trivially detectable: an app can read its own user handle, and a secondary user has a non-zero id.
- Nobody runs multiple Android users on a personal phone.

If multiple identities ever need to share one phone, use the app's own account switcher, never an OS user. Verified 2026-09-05: all production containers are single-user, owner only.

**Our "profile" never means an Android OS user.** Ours is the phone's saved state.

---

## 6. Measured capacity

Measured 2026-09-05 on `n4a-standard-4` (4 vCPU, 16 GB, Ubuntu 24.04 ARM64), Android 15 phones each running TikTok 42.4.3:

| Phones | Host RAM used | Load (4 vCPU) | Boot | TikTok alive |
|---|---|---|---|---|
| 1 | 1.9 GB | 1.53 | 13s | 1/1 |
| 4 | 5.0 GB | 4.14 | 15s | 4/4 |
| 6 | 7.0 GB | 4.32 | 14s | 6/6 |
| 8 | 9.2 GB | 3.87 | 17s | 8/8 |

**Per phone: ~1.2 GB RAM, ~0.5 vCPU.** Boot time did not degrade with load.

**CPU binds before memory.** At eight phones the box is saturated on CPU with 6.7 GB of RAM still free; memory alone would allow about twelve.

### Build metric

**Roughly two concurrent phones per vCPU. Budget 1.2 GB each.**

| Box | Max concurrent | Safe with Hub co-resident |
|---|---|---|
| 4 vCPU / 16 GB | 8 | 6 |
| 8 vCPU / 32 GB | ~16 | ~14 |
| 16 vCPU / 64 GB | ~30 | ~28 |

This also explains the old production box: 2 vCPU supports about four phones, which is why three felt like the ceiling.

### With time-slicing

A profile swap measured **under four minutes** (2m49s and 3m40s in production). At roughly forty-five minutes of activity per phone per day, six concurrent slots serve about **130 phone-sessions per day** over a sixteen-hour waking window, or about 190 over twenty-four hours.

**Eighteen profiles therefore need about two concurrent slots.** One 4 vCPU box covers the current fleet many times over and would still cover a hundred-plus profiles once the scheduler exists.

**Conclusion: physical resources are not the constraint at current scale.** The constraints are credentials, message content, and personas.

---

## 7. Scheduling model

The vessel is invisible to the platform, so phones time-share vessels.

- **Micro schedule** — per phone: session length, actions per session, wake time matched to that persona's supposed timezone and habits.
- **Macro schedule** — fleet: which profile occupies which vessel when, staggered so the fleet never acts in unison, coordinated with proxy IP rotation.

Mobile proxies fit incubation because per-session IP rotation is what a real phone does when it reconnects to a carrier.

Constraints that survive: concurrency is bounded by CPU (§6); swap cost is about four minutes, so sessions should not be shorter than roughly twenty; and macro IP coordination depends on the mobile provider exposing rotation via API, which is unverified.

---

## 8. Native TikTok account identity

The worker reads the foreground UID and matching user records from Android's `aweme_user.xml`, then pulls only that UID's IM/contact databases. A missing, inconsistent, or switched identity fails closed; a larger foreign database is never a fallback. Empty conversations are valid for the selected account.

Omni pins `platform_accounts.metadata.nativeSelfExternalId` after a matching handle is observed. Historical aliases require an explicitly verified, audited UID binding rather than a guessed handle match. Account 29's alias `catturd` refers to verified A11 identity `catturd_officiall`, UID `7454145068153963563`.

Replies carry required `expectedSelfExternalId` from the bound conversation. The worker checks it before navigation, immediately before the send tap, and during database verification; the hub requires the returned UID and receipt in the correct conversation. These safeguards do not prove server login from cached preferences, and do not authorize multi-account scaling or a real message send.

---

## 9. Current state vs the model

| | Now | Model |
|---|---|---|
| Architecture | x86 | ARM |
| Android | 12 (two devices), 15 (one, parked) | 15 everywhere |
| Device identity | `redroid` / `userdebug` / `test-keys` | Per-profile Pixel 6, `user` / `release-keys` |
| Persona object | Does not exist | Required |
| Assignment model | Strict 1:1:1, conflicts rejected | Quota-based under the Rule of Threes |
| Proxy type | Not modelled | Mobile vs residential, lifecycle-driven |
| Scheduler | Does not exist | Micro + macro |
