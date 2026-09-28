# ARM enforcement boundary — omni-ready.sh as the enforced launch gate

Date: 2026-09-28 (UTC). Task: t_e1ce9e27. Commit: `a00c49b` (+ this doc).

Closes the Sept 6 stopping point: "The file exists, but there is no integration
calling it from the Hub or launch scripts... A standalone checker is not the
enforced switch." The switch is now an enforced input to the hub's gated
launch path and to every platform-execution path, proven ALLOWED / BLOCKED /
RESTART on worker-2 with real command output below.

## What the switch checks (inventory, verified against live code — deliverable 1)

`omni-ready.sh` → `omni-readiness.py` (both installed on worker-2, md5-matched
against repo HEAD before this task changed anything):

1. Binary contract: `OMNI_READY=1` only on a clean exit; missing config, failed
   tool, or any exception is `OMNI_READY=0 reason=...`.
2. binderfs mounted.
3. Host guard (`omni-host-guard.py check`): nft `realomni_guard` table matches
   the recorded expected snapshot, the phone's bridge is the guarded bridge,
   and the assignment (proxy IP+port) matches. Default deny for everything
   else, including IPv6/UDP/private.
4. Phone + enforcer containers: running, not paused, `RestartPolicy=no` (no
   independent auto-restart), phone attached ONLY to its guarded network,
   enforcer sharing the phone's exact network namespace (`container:<id>`,
   `/proc/<pid>/ns/net` compared live).
5. Android identity: `sys.boot_completed=1`, `ro.product.model=Pixel 6`,
   `ro.hardware=oriole`, `ro.build.tags=release-keys`, `ro.serialno` == the
   assigned serial.
6. In-phone gost policy (`policy.py check` inside the enforcer): OMNI_EGRESS
   nat chain, OMNI_UDP filter chain, OMNI_IPV6 ip6tables chain, the three
   OUTPUT hooks in position, IPv6 default deny (`-P OUTPUT DROP`), the
   uidrange 7777 ip rule and the proxy table default route. DNS is forced
   through the enforcer's TCP relay (UDP/53 redirected to dns-relay.py), so
   DNS exits via the proxy like everything else; UDP is dropped except
   loopback (QUIC dead) and IPv6 is dropped.
7. Positive egress evidence: HTTP probe from inside Android to api.ipify.org,
   observed exit IP must equal the profile-bound proxy exit (3 attempts).
8. Re-verification after the probe: container epochs unchanged (no restart or
   policy swap mid-probe), attachment revalidated, host guard and gost policy
   re-checked.

Gaps vs. the card's prerequisite list: lockdown state and "egress container
healthy" are covered structurally (item 4/6 — ARM vessels have no VPN
lockdown; the guarantee IS the host enforcement, recorded as
`egressEnforcement=host-enforcer`). The hub's ADB-side `inspectSafety` covers
boot, QUIC/IPv6 blocked observations, and exit-IP match for the launch
record. Nothing was missing from the switch itself; what was missing was that
the operational path never called it. That is what this task added.

## Integration (deliverable 2)

- `hub/vessel-readiness.mjs`: SSH transport to the vessel host running the
  switch through a restricted forced-command key. Config (operator env, never
  committed): `OMNI_VESSEL_READINESS="<adb-serial>|<ssh-target>|<phone>[;...]"`,
  `OMNI_VESSEL_GATE_SSH_KEY=<path>`. Fail-closed on every ambiguous input:
  transport error, nonzero exit (even with GO text), unparsable output,
  reason with unexpected characters → all no-go.
- Gate transport on the workers: `omni-gate@worker-2` with
  `command="/usr/local/bin/omni-gate-ssh.sh",restrict` authorized_keys entry;
  the wrapper accepts exactly `omni-ready <phone>` with `<phone>` whitelisted
  against root-owned `/etc/realomni/phones.d/`, then `exec sudo -n
  /usr/local/bin/omni-ready.sh`. sudoers pinned to that one command + the
  phones.d readability test. No shell, no PTY, no forwarding, no exposed port.
  Hub key: `/var/lib/omni-hub/vessel-gate-key` (0600 omni-hub), drop-in
  `40-vessel-readiness.conf` on `omni-hub.service`.
- `service.launchApp`: calls the switch AFTER proxy freshness and BEFORE the
  ADB safety inspection; a non-GO verdict returns 409
  `The server-side launch gate is BLOCKED.` with the switch's reason as the
  blocker and records an `app.launch blocked` event. Same check inside
  `requireReadyAssignment` (discovery jobs, native TikTok/Instagram
  execution) — no parallel paths (doctrine: enforcement in the router/server,
  not prompts).
- Unconfigured serials (x86 pilot vessels) keep the existing ADB-only gate;
  `applicable:false` never blocks and never passes.
- Supervisor (`omni-phones-up.sh`): failed readiness poll → active enforcer
  `policy.py apply` + immediate reverify; sustained failure (~5 min,
  `OMNI_READY_MAX_FAILS=30` × 10s) → one full `omni-phone-up` re-up per phone
  (reattaches the enforcer to a fresh namespace); second sustained failure →
  workload stopped, service exits and stays stopped (`Restart=no`). Policy
  absence is a repair condition, not a hard error (Sep 24 lesson, t_a8faa89a).
  Host guard default-deny stays authoritative throughout, so riding out the
  repair window leaks nothing.

## Stale redsocks (deliverable 3)

Implementation is gost (transparent redirect handler; redsocks 0.5 dies on
`splice` on this arm64 kernel — see `redroid/enforcer/Dockerfile` header).
The only stale artifact was the dead `redroid/enforcer/redsocks.conf.tmpl`
(never COPYed by any Dockerfile): removed. `provision-arm-worker.sh` already
said gost. No comment now claims redsocks anywhere in scripts/hub/redroid.

## Reconciliation (deliverable 4)

- Repo was clean at start: 17 local commits ahead of origin, no uncommitted
  Sept 6 work — it had all been committed (ARM_SAFETY_FIX / PRODUCTION_PROOF
  era) or superseded. `stash@{0}` is a pre-HEAD WIP (Agnes era); every unique
  hunk (motion/swipe/double_tap actions, automations migrations) is already in
  HEAD; the stash itself was left untouched (nothing destroyed).
- worker-2 `/home/ogt/omni` staging tree carried superseded Sept 6 script
  variants (old long-form omni-ready.sh, `--restart unless-stopped`, a
  redsocks comment in provision). Verified: the INSTALLED `/usr/local/bin`
  copies md5-matched repo HEAD, so the staging tree is stale scratch, not
  lost work. The updated `omni-phones-up.sh` and `omni-gate-ssh.sh` were
  installed to `/usr/local/bin` (previous version kept as
  `omni-phones-up.sh.bak-20260928`).
- `C:\Omni\omni-device-hub` (the deploy clone) had one commit (`0d51b4a`
  README) not in `C:\Users\ogt\newomni`; cherry-picked into the working repo
  as `2b6c13e`, and `a00c49b` cherry-picked into the deploy clone as
  `6a899a8`. Both trees now carry identical content; tests green in both.

## Proof on worker-2 (deliverable 5) — real output

Vessel: `omni-phone-a11` (Android 15, ARM), device 28, assignment 41
(account 29 / TikTok, proxy 15, exit 9.142.30.88). Hub: worker-1, production.

### ALLOWED — prerequisites pass → readiness ok → gated launch permitted

```
PROOF_STEP=ALLOWED at 2026-09-28T23:48:51Z
--- gate readiness ---
OMNI_READY=1
GATE_EXIT=0
--- gated launch POST device 28 com.zhiliaoapp.musically ---
{"ok":true,"packageName":"com.zhiliaoapp.musically","assignmentId":41,"launchState":"READY","launch":{"component":"com.zhiliaoapp.musically/com.ss.android.ugc.aweme.splash.SplashActivity","output":"Starting: Intent { cmp=com.zhiliaoapp.musically/com.ss.android.ugc.aweme.splash.SplashActivity }"}}
HTTP=200
PROOF_STEP=ALLOWED_DONE at 2026-09-28T23:48:59Z
```

### BLOCKED — enforcer paused → readiness fails → launch REFUSED, fail-closed

Break chosen: `docker pause omni-enf-a11` (egress enforcement layer down).
Lockdown NOT weakened; host nft default-deny remained authoritative the whole
time, so the phone had no unguarded egress even while the switch said 0.

```
PROOF_STEP=BLOCKED at 2026-09-28T23:50:25Z
--- break prerequisite: pause the egress enforcer (host default-deny stays authoritative) ---
omni-enf-a11
ENFORCER_PAUSED
--- gate readiness while broken ---
OMNI_READY=0 reason=container_not_running
GATE_EXIT=1
--- gated launch attempt (must be REFUSED) ---
{"error":"The server-side launch gate is BLOCKED.","blockers":["The vessel readiness switch is not GO (reason: container_not_running)."]}
HTTP=409
--- block event recorded? ---
EVENT 2026-09-28T23:50:27.124Z blocked | com.zhiliaoapp.musically blocked: vessel readiness container_not_running
EVENT 2026-09-28T23:48:59.839Z ok | com.zhiliaoapp.musically launched through assignment 41
```

The correct blocker (`container_not_running`) surfaced verbatim through the
router; the app was never started (`launches=0` equivalent: no ok event after
the break).

### RESTART — framework-restart flush simulated → auto-recovery → launch permitted

Break: unpause, then replicate the exact Sep 24 pattern — flush the
`OMNI_EGRESS` nat chain and the default route inside the phone's network
namespace (`nsenter`). No manual repair afterwards; only polling.

```
PROOF_STEP=RESTART at 2026-09-28T23:51:15Z
--- remove the artificial break (unpause), then simulate the Sep 24 framework-restart flush ---
omni-enf-a11
ENFORCER_UNPAUSED
phone netns pid=3844177
FLUSH_SIMULATED
2026-09-28T23:51:15Z
--- no manual repair from here: only polling readiness ---
poll#1 23:51:16 OMNI_READY=0 reason=CalledProcessError
poll#2 23:51:30 OMNI_READY=1
```

Supervisor journal across the same window (pause phase + flush phase): the
new re-apply-and-reverify loop rode the pause out with bounded retries
(`OMNI_READY_RETRY ... count=5 max=30`), the enforcer's own repair loop
restored the flushed chains in <10s, and readiness returned to 1 with zero
manual intervention and no service teardown:

```
Sep 28 23:50:18 omni-android-worker-2 bash[3843785]: OMNI_READY=1
Sep 28 23:50:29 omni-android-worker-2 bash[3843785]: OMNI_READY_RETRY=omni-phone-a11 count=1 max=30 reupped=0
...
Sep 28 23:51:09 omni-android-worker-2 bash[3843785]: OMNI_READY_RETRY=omni-phone-a11 count=5 max=30 reupped=0
Sep 28 23:51:22 omni-android-worker-2 bash[3843785]: OMNI_READY=1
```

Enforcer log confirms real proxied traffic resumed through gost immediately
after recovery (`dst 9.142.30.88:5746` = assigned proxy 15 exit).

Full container restart was also exercised at 23:42 UTC: `systemctl restart
omni-phones.service` → supervisor re-ran `omni-phone-up.sh` (vessel + enforcer
rebuilt from the root-owned config) → `OMNI_READY=1` steady, containers
`Up`, gate returned 1.

### Launch permitted again after recovery

```
PROOF_STEP=ALLOWED_AFTER_RESTART at 2026-09-28T23:52:08Z
{"ok":true,"packageName":"com.zhiliaoapp.musically","assignmentId":41,"launchState":"READY","launch":{"component":"com.zhiliaoapp.musically/com.ss.android.ugc.aweme.splash.SplashActivity","output":"Starting: Intent { cmp=com.zhiliaoapp.musically/com.ss.android.ugc.aweme.splash.SplashActivity }"}}
HTTP=200
PROOF_STEP=ALL_DONE at 2026-09-28T23:52:13Z
```

### Production continuity + gate surface minimization

```
=== production serving check ===
active            # omni-hub.service
active            # omni-hub-gateway.service
active            # realomni-cloudflared.service
0                 # gateway restarts in last 10 min (no restart loop)
PUBLIC=401        # expected unauth status on the probed path
```

Forced-command surface verified from worker-1 as the hub user:

```
=== gate test: allowed verb ===
OMNI_READY=1
EXIT=0
=== gate test: refused verb ===
GATE_REFUSED=unknown_command
EXIT=126
=== gate test: refused shell ===
GATE_REFUSED=unknown_command
=== gate test: unconfigured phone ===
GATE_REFUSED=unconfigured_phone
EXIT=126
```

## Test evidence

- Hub suite: `node --test "hub/tests/*.test.mjs"` → 242/242 pass (was 229 +
  9 new vessel-readiness transport tests + 3 launch-gate integration tests:
  refused-before-evidence with the exact switch reason, transport failure
  fail-closed then GO passes, unconfigured vessel keeps ADB-only gate).
- Worker suite: `python -m unittest ... test_egress_safety.py` → 18 tests OK
  (4 shell-contract skipped on Windows by design; they run on the ARM worker).
- Deploy: `run-deploy.ps1` → `DEPLOY_RESULT=ok DEPLOY_EXIT=0`,
  `HUB_PING_READY=true`, DB/keys preserved.

## Hard rules compliance

No secrets in commits or logs (gate key generated on-host, 0600, pubkey only
in authorized_keys; proxy credentials never touched). No port exposed
(loopback SSH tunnel + forced command only; wrapper refuses shells). Lockdown
never weakened for testing (breaks were pause + in-netns flush; host guard
default-deny authoritative throughout). Production hub on worker-1 served
continuously (verified above).
