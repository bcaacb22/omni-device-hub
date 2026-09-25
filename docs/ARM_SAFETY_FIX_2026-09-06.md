# ARM egress and readiness correction — 2026-09-06

Status: all four reviewed findings corrected; regression, live fault-path and
worker reboot acceptance passed. The infrastructure gate is currently 1.

## Authorization and scope

the owner authorized fixing the consolidated review findings and documenting all work.
Review: `output/reviews/2026-09-06-arm-readiness/consolidated-review.md` in the parent
workspace. Review verdict was REQUEST CHANGES with four P1 findings.

Target: `omni-android-worker-2`, empty `omni-phone-a11` ARM phone. The existing
worker-1 Hub, database, social workflows, accounts and outbound messages are outside
this change. No third-party apps were installed on the target before this work.

## Finding-to-change ledger

| ID | Review finding | Correction |
|---|---|---|
| R1 | Startup, failure and restart leave a phone without enforcement | Host-owned nftables default deny is established before the phone starts on its own named bridge. Only the configured proxy IPv4/TCP endpoint is permitted. Host access, other destinations, UDP and IPv6 are denied. Both containers use restart=no. A service supervises the pair, and failures stop the workload. |
| R2 | IPv6 installation failures are ignored | IPv6 chain, first OUTPUT hook and default DROP are mandatory. Failure returns nonzero and prevents readiness. |
| R3 | Watchdog restores jumps but not chain contents | Complete custom chains are replaced transactionally with iptables-restore. Checks compare every rule and hook ordering. Repair failures terminate the enforcer; the independent host policy remains in place. |
| R4 | Failed network probes are interpreted as successful blocking | Readiness verifies actual host and container policy, matching network namespace, restart settings, sole guarded network, positive assigned-exit evidence, and unchanged container identity before/after the probe. Tool failures and unknown results mean 0. |

The existing phone identity checks are preserved; this change does not implement
new platform identity behavior. The host guard protects the selected bridges only,
not unrelated Docker networks or host SSH access.

## Files and roles

- `scripts/worker/omni-host-guard.py`: atomic, host-owned policy and guarded bridge creation.
- `scripts/worker/omni-host-guard.service`: applies default deny before Docker at boot.
- `scripts/worker/launch-identity-device.sh`: requires host policy; guarded network; no independent restart; stop on launch failure.
- `scripts/worker/omni-phone-up.sh`: ordered launch with stop-on-failure and readiness enforcement.
- `scripts/worker/launch-egress-enforcer.sh`: mandatory host policy, live container policy verification and stop-on-failure.
- `redroid/enforcer/policy.py`: complete policy application and inspection.
- `redroid/enforcer/entrypoint.sh`: supervises proxy and DNS processes and policy integrity.
- `redroid/enforcer/Dockerfile`: includes the policy inspector; deployed as image version 2.
- `scripts/worker/omni-readiness.py` and `omni-ready.sh`: binary infrastructure gate.
- `scripts/worker/omni-phones-up.sh` and `omni-phones.service`: continuous pair supervision. Failures stay stopped until explicitly restarted.
- `scripts/worker/install-arm-safety.sh`: repeatable installation with server-local backups.
- `scripts/worker/tests/test_egress_safety.py`: failure-path regression tests.

## Verification and implementation history

- Initial 14 regression tests passed on Windows and ARM Linux. Final Linux suite:
  **18 passed, 0 failed**, including shell checks that a crashed/missing tool,
  empty successful output, or nonzero exit with a misleading `1` cannot enable go.
- ARM shell syntax checks passed; image `omni-egress-enforcer:2` built successfully.
- Windows WSL test runner was unavailable because its configured VHDX is missing;
  Linux validation used the ARM worker's staging directory instead.
- Before runtime changes, the original phone and enforcer were stopped and their
  independent restart policies disabled.
- Backup: `/var/backups/realomni-arm-safety/20260906T202611Z` on worker-2.
  Includes original scripts/configuration, container inspect records, firewall
  snapshot and phone data archive. Archive checksums verified. Secrets remain
  server-local with restrictive permissions; socket files are deliberately absent
  from the stopped phone's data tar because runtime sockets are regenerated.
- Initial staging: `/tmp/arm-safety-fix-20260906` on worker-2. The reboot removed
  temporary staging as expected; final staging was recreated at `/tmp/arm-safety-final`.
- The first local test import exposed a Linux-only `fcntl` import on Windows;
  moving it into the Linux runtime entry point made portable tests possible.
- The first live stricter UDP rules exposed DNS local delivery incompatibilities.
  Both loopback destinations and loopback output must be allowed inside the phone;
  the host guard still denies all external UDP. The relay's wildcard bind also
  allowed responses to originate from the bridge IP, which Android rejected.
  It now binds explicitly to `127.0.0.1` to preserve the reverse NAT tuple.
  These intermediate configurations never achieved readiness and were replaced.
- Policy apply/check use a shared lock so the watchdog and readiness cannot
  mistake each other's intermediate rule updates for a completed configuration.

### Live acceptance (20:35–20:36 UTC)

Nine recorded checks passed. Machine-readable evidence is in the parent workspace
at `output/reviews/2026-09-06-arm-readiness/live-acceptance.json`.

1. Three consecutive positive readiness checks.
2. A separate empty container on the guarded bridge, with no enforcer, could not
   connect directly. The host deny counter increased by two packets. This proves
   the host denied packets rather than merely relying on an unanswered probe.
3. Empty TCP chain rejected, completely rebuilt and verified in an isolated test container.
4. Empty UDP chain rejected, completely rebuilt and verified in that test container.
5. Empty IPv6 chain rejected, completely rebuilt and verified in that test container.
6. Stopped live enforcer produced no-go and the supervisor stopped the empty phone.
7. Explicit service restart restored readiness.
8. Independent phone restart produced no-go and the supervisor stopped the pair.
9. Explicit service restart restored final readiness.

The fault tests require an explicit empty-phone flag, check that no third-party apps
are installed, and refuse to interrupt a service managing other phones.

### Genuine host reboot (20:37 UTC)

- Before boot ID: `2db90c6d-079c-4a0e-a550-2ceeb4cffc8b`.
- After boot ID: `79bc8ece-ce46-4252-9ab7-e20b7108ee55`.
- Host guard active at **20:37:18 UTC**; Docker and phone supervisor active at
  **20:37:20 UTC**, confirming the required order.
- The assigned exit was verified on startup attempt 2. Repeated subsequent
  checks returned `OMNI_READY=1` without manual recovery.
- Both containers report restart policy `no`; the phone is on its guarded named
  bridge and the enforcer is attached to that exact container.
- Final image ID: `sha256:824e05eca484036c195263d1c3e635f8353716dcd79bcd2d8542d0522107013a`.

The final shell output-contract hardening was deployed after the reboot and passed
the 18-test Linux suite plus a fresh live readiness check. It did not alter startup
ordering, networking or the image exercised by the reboot.

## Operational meaning

`sudo /usr/local/bin/omni-ready.sh omni-phone-a11` prints `OMNI_READY=1` only after
the infrastructure conditions are verified. Otherwise it prints `OMNI_READY=0`
and exits nonzero. It is an infrastructure gate, not proof that Instagram is
installed, credentials are valid, or a social workflow is operational.

`omni-phones.service` runs readiness after startup and periodically thereafter.
No-go stops the managed phones and enforcers; it does not remove host restrictions.
An operator restarts it with `systemctl restart omni-phones.service` after resolving
the cause. A point-in-time readiness result is not a permanent authorization token.
The host policy remains enforced between supervisor checks. This work does not
connect the ARM worker into the worker-1 Hub action pipeline; future ARM account
actions must invoke the gate at their own execution boundary as well.

## Recovery and rollback

1. Stop `omni-phones.service`; confirm phones and enforcers are stopped.
2. Preserve `/srv/redroid` and `/etc/realomni`; never restore data over a running phone.
3. The server backup preserves the old scripts and matched configuration. Restore
   selected files only after inspecting the archive. Original image version 1 is retained.
4. Do not resume the old unguarded launcher with account data. A code rollback should
   remain stopped at 0 until equivalent host isolation has been verified.
5. Keep the host guard and Docker dependency installed while guarded phones exist.
   Do not flush the host firewall or remove the guard as a troubleshooting shortcut.

## References

- [Docker bridge configuration](https://docs.docker.com/engine/network/drivers/bridge/)
- [Docker firewall behavior](https://docs.docker.com/engine/network/firewall-iptables/)
- [nftables atomic replacement](https://wiki.nftables.org/wiki-nftables/index.php/Atomic_rule_replacement)
- [nftables hooks and verdicts](https://netfilter.org/projects/nftables/manpage.html)
