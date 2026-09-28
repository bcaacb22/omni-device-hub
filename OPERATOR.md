# RealOmni Operator Manual

Last verified: 2026-09-24 (America/New_York) — §1, §2, §20, §21 reflect the live ARM fleet; mid-manual procedure sections (§5–§19) still describe the August x86 pilot workflow and are being updated.

This is the operating manual for the GCP-hosted RealOmni ReDroid control plane. It covers the system that exists now, identifies features that are not finished, and gives safe operating, recovery, backup, and rollback procedures.

## 1. Read this first

RealOmni currently manages **two live ARM Android 15 phones** (device 28 `omni-phone-a11`, device 29 `omni-phone-u4`), reached through loopback SSH tunnels to the Hub host. It does **not** use DuoPlus or LDPlayer as live devices; those rows remain visible only as retired history. The x86 ReDroid pilot devices are offline.

The most important rules are:

- Never expose GCP ports `3036`, `3037`, the ADB tunnels (`5555`–`5563`), or ADB to the public Internet. ARM phones reach the Hub only over loopback SSH tunnels (`127.0.0.1:5562`, `:5563`); never publish ADB to the network.
- Never disable Android VPN lockdown to make ADB easier.
- Check the proxy **before** inspecting Android safety. A new proxy check invalidates earlier safety evidence.
- Do not launch a social app unless the server launch gate is `READY`.
- `READY` proves current device, VPN, proxy, Android-egress safety, and that the assigned account has stored credentials or a confirmed Android session. It does **not** by itself prove that the requested APK is installed or that a new login succeeded.
- Do not delete assignments 1–15 or retired DuoPlus/LDPlayer records. They are historical records.
- Do not scale past two devices until every new device has independent proxy, restart, and egress proof.
- Do not replace `inventory-secret.key` by itself. The SQLite database and encryption key are a matched pair.
- No CAPTCHA bypass or solver is permitted. CAPTCHA and interactive 2FA are human-in-the-loop steps.

## 2. Current live state

> **Refreshed 2026-09-24 (America/New_York).** The fleet moved from the August x86 ReDroid pilot to **ARM Android 15 phones**. Production device work happens on ARM only (see `docs/REALOMNI_MODEL.md` §4 — no `libndk_translation`, no x86 capture crash, coherent Pixel 6 identity). The x86 devices (1, 2, 25, 27) are offline/retired; the x86 Android 15 canary (device 27) stays parked. Historical acceptance/diagnosis records are dated files under `docs/`.

### Fleet (verified live)

| Resource | Current state |
|---|---|
| Public URL | `https://realomni.deadbread.space` — returns `401` unauthenticated (auth intact) |
| Public authentication | One shared HTTP Basic-auth account (every actor recorded as `operator`) |
| Hub host | `omni-android-worker-1` (`e2-standard-2`, `us-east1-b`) — runs the Hub, gateway, cloudflared, **and both native workers** |
| ARM phone hosts | `omni-android-worker-2` (`n4a-standard-2`) = `omni-phone-a11`; `fuck` (`c4a-standard-4-lssd`, `us-east4-a`) = `omni-phone-u4`; `omni-arm-lab` (`n4a-standard-4`) idle |
| Hub | `omni-hub.service`, loopback `127.0.0.1:3036` |
| Auth gateway | `omni-hub-gateway.service`, loopback `127.0.0.1:3037` |
| Public connector | `realomni-cloudflared.service` (GCP-side; public reachability does not depend on the operator PC) |
| Live devices | 2 ARM Android 15 Pixel 6: device **28** = `omni-phone-a11` (serial `127.0.0.1:5562`), device **29** = `omni-phone-u4` (serial `127.0.0.1:5563`) |
| ADB path to ARM phones | loopback SSH tunnels on worker-1 → `127.0.0.1:5562` / `:5563`; ADB is never published to the network. Enrolling a new phone requires appending its serial to `OMNI_ADB_ENDPOINTS` in `/etc/systemd/system/omni-hub.service.d/20-arm-phone.conf`. |
| Native TikTok worker | `omni-tiktok-native.service` on worker-1 — `active`, status `configured:true, sending:true` |
| Native Instagram worker | `omni-instagram-native.service` on worker-1 — `active`, status `configured:true, sending:true` |
| Active assignments | **41**: TikTok account 29 (inventory alias `catturd`, profile A11) → ARM device 28 → proxy 15 (`http`, `9.142.30.88:5746`). Assignments 37 and 40 were released. Instagram account 41 is no longer assigned. |
| Accounts (prior snapshot; confirmation totals not re-audited) | TikTok 37 (21 stored credentials, 14 TOTP, 9 then Android-session-confirmed); Instagram 4 (4 credentials). Account 41's stale Instagram confirmation has since been cleared. |
| Account profiles | 18 (16 validated, 1 loaded, 1 error) |
| Proxies | 77 (75 active, 2 dead) |
| Discovery | 2 completed jobs, 25 deduplicated TikTok follower results, 1 lead |
| GCP CPU quota | global `CPUS_ALL_REGIONS` limit 12 vCPU — fully consumed (worker-1 2 + worker-2 2 + arm-lab 4 + `fuck` 4). Adding another ARM phone host requires freeing or raising quota. |

### Gate state

- **TikTok vertical — ARM recovery, not full acceptance.** A11 is loaded on device 28. TikTok's own Profile screen displayed `@catturd_officiall` with Edit control, matching foreground UID `7454145068153963563`; the explicit fresh-capture session confirmation then succeeded. Live video, three successive browser refreshes, and scaled touch are verified. Native sync updated 225 conversations/370 messages; the six IDs in a sampled inbox thread matched its live-device cache, but server-side completeness and media contents remain unproven. The operator authorized the displayed daily-screen-time continuation code without changing the limit and explicitly prohibited a real reply. See `docs/REPLY_LOOP_ACCEPTANCE_TIKTOK_2026-09-24.md` for all fifteen gates.
- **Instagram — recovery required.** The earlier A11 transplant cleared both social apps and released assignment 40. Its checkpoint contains no credential-encrypted Instagram database; it is not a valid full session backup. The surviving private `NewOmni/.tmp/direct.db` identifies user `40973713297` and has zero threads/messages, but cannot restore login by itself. Do not claim that `raya.sage_j55` remains logged in.

Safety evidence expires after five minutes; refresh stale network evidence with section 8 before any launch. Both the proxy check and the Android-egress inspection must be current and bound to the active assignment for the gate to read `READY`.

### Recovery details — 2026-09-24

- Device 28 ADB uses `omni-adb-socket-a11.service` with `omni-adb-bridge.py`: host loopback `5562` → `docker exec` → Android loopback `5555`. The old Unix-socket chain is obsolete. The relay now reads bounded chunks from its unbuffered pipe instead of forwarding one byte per socket write; the corrected relay was applied to A11. No public ADB listener or firewall relaxation is needed. Previous unit and relay source are backed up under `/var/backups/realomni-recovery-20260924/`.
- Device 28's root-owned `/etc/realomni/phones.d/omni-phone-a11.env` now persists proxy 15, matching the running enforcer. Original configuration is backed up in the same recovery directory. Host guard check and Android HTTP egress both passed; IPv6 and QUIC remained blocked. A VM reboot was not exercised.
- Live video consumes scrcpy 4.0 readiness and frame metadata, sending one complete Annex-B encoded packet per binary WebSocket message. Session-specific jars avoid clobbering another client's server; closing the private control channel ends an idle encoder before replacement. Clipboard autosync and automatic power-on are disabled. Three real transport restarts each received frames and exited with code 0; three public-browser Refresh cycles also passed. Browser proof includes a late second viewer and scaled touch. A `101` handshake alone is not video proof.
- The operator-PC desktop `scrcpy.exe` launched by `connect-gcp-worker.ps1` must keep `--no-mouse-hover`. Mouse-hover injection crashes Android 15 `InputDispatcher` (`system_server` SIGABRT `addPointers - overlap`, scrcpy#5477), which kills every capture on the phone and can leave a frozen canvas. Taps and drags still inject normally with hover off. A stale browser canvas is *expected* while the phone screen is completely static: scrcpy emits a new frame only on pixel change, so an idle screen replays just its cached keyframe on attach and sends nothing further until content moves. Confirm liveness by changing the screen (a swipe or tap), not by watching an idle frame.
- Private checkpoint `omni-phone-a11-pre-A11-20260924T114645Z.tar.gz` contains only 15 entries under `user_de` and `misc`; do not use it as a full restore point. Preserve remaining archives and credentials; do not repeat a destructive profile load to diagnose login.
- The deployment script excludes `hub/data` before copying, rather than copying private APK/database material and deleting it afterward. This fixes the observed disk-exhaustion failure during staging.


## 3. Architecture

```text
Operator browser
    |
    | HTTPS + shared Basic authentication
    v
realomni.deadbread.space (Cloudflare)
    |
    | outbound-only Cloudflare Tunnel
    v
127.0.0.1:3037  authenticated gateway
    |
    | credentials stripped before proxying
    v
127.0.0.1:3036  RealOmni Hub + SQLite
    |
    +--> 127.0.0.1:5556 --> docker exec --> omni-device-1 adbd loopback
    |                                         +--> Super Proxy --> proxy 16
    |
    +--> 127.0.0.1:5558 --> docker exec --> omni-device-2 adbd loopback
                                              +--> Super Proxy --> proxy 17
```

No inbound GCP application firewall port is required. The public Cloudflare connector makes an outbound connection from the VM. The Hub, gateway, ADB bridge, and container ADB publication remain loopback-only.

The Windows PC is not the control plane. It contains the source checkout, deployment scripts, owner credentials, and an optional SSH tunnel, but the Hub continues to operate when the PC is disconnected.

## 4. Opening RealOmni

### Normal operator access

1. Open `https://realomni.deadbread.space`.
2. Enter the shared RealOmni username and password when the browser prompts.
3. The owner copy of those credentials is stored at:

   `C:\Users\ogt\RealOmni\.tmp\realomni-domain-credentials.txt`

4. Share the credentials through a secure channel. Do not paste them into tickets, audit notes, CSV files, or Git.

This is a shared login. RealOmni currently records the application actor as `operator`; it cannot distinguish two people using the same gateway credentials. Per-user Cloudflare Access is recommended future work.

### Trusted-admin SSH fallback

If the public domain is unavailable, a trusted GCP administrator can run:

```powershell
cd C:\Users\ogt\RealOmni\omni-device-hub
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\connect-gcp-worker.ps1
```

Then open `http://127.0.0.1:3036`.

This tunnel reaches the Hub directly and bypasses the public gateway login. Give GCP/SSH access only to trusted administrators.

### Confirm the public protection

An unauthenticated request should return `401`:

```powershell
try {
  Invoke-WebRequest -UseBasicParsing https://realomni.deadbread.space/api/ping -TimeoutSec 15
} catch {
  [int]$_.Exception.Response.StatusCode
}
```

Expected output: `401`.

## 5. Understanding the interface

### Overview

Use Overview for the daily health check.

- **Refresh inventory** reads the current database state. It does not discover a missing device.
- **Sync live devices** queries worker-local ADB and updates the ReDroid record.
- **Launch safety** shows the selected active assignment, safety rail, state, and blockers.
- **Needs attention** summarizes stale checks, missing credentials, failed proxies, and blocked assignments.
- **Operations log** shows recent audited mutations and safety actions.

### ReDroid Fleet

This page shows only operational ReDroid devices. Retired DuoPlus/LDPlayer history is separated from live capacity.

Check these fields together:

- Device status is `online`.
- Container is `running`.
- ADB bridge is healthy and uses `127.0.0.1:5556` for device 1.
- Super Proxy is installed.
- Always-on VPN is enabled.
- Lockdown is enabled.
- VPN transport is visible.
- Android egress matches the assigned proxy exit.
- The last inspection is recent.

The **Inspect** or **Inspect safety** button records fresh assignment-bound safety evidence.

The UI **Restart device** button uses Android's generic ADB reboot path. ReDroid previously failed to honor that path reliably. For the pilot, use the container restart procedure in section 12 instead.

The UI **Open device** action tries to start `scrcpy` on the server running the Hub. The GCP worker has no operator desktop/viewing service configured, so this is not currently a usable remote-login workflow.

### Assignments

Assignments bind one account to an Android device and dedicated proxy.

- Conflict protection is on by default.
- A conflict returns `409` and does not modify existing assignments.
- **Override conflicts** releases conflicting active links, creates the new link, and writes audit events. Use it only after reviewing the conflict message.
- Creating, changing, or releasing an assignment invalidates saved device safety evidence.
- **Release** archives the active link and frees its resources; it does not erase history.

### Accounts

Account state labels mean:

| Label | Meaning |
|---|---|
| Credentials missing | No encrypted account password is stored |
| Credentials available | An encrypted password is stored; no Android login is proven |
| Login verification required | Human verification/2FA is still required |
| Authenticated Android session confirmed | A verified Android session was recorded |
| imported connected | Source-file metadata only; **not** proof of Android login |

The API and UI never return plaintext account passwords or TOTP seeds after import.

### Proxies

Proxy records show endpoint, status, secret presence, most recent result, verified exit IP, and assignment use. Passwords never render.

Press **Check** to perform a server-side proxy test and record its exit IP. A proxy check invalidates safety evidence on a device using that proxy, so inspect safety afterward.

### Activity

Activity is the audit trail. Review it after:

- Imports
- Assignment creation, override, or release
- Proxy checks
- Safety inspections
- Device restart requests
- App launch attempts

An earlier deployment incident discarded a set of WAL-resident audit events from the initial GCP cutover window. Database integrity and configuration survived, but those lost audit rows cannot be reconstructed. Later events are authoritative.

### Assistant & integrations

The Assistant desk is the wiring point for the Omni operations agent (Hermes-endpoint runtime, per ADR 001). The former Agnes integration is retired: no vendor key can be entered from the UI, and the agent runtime connection is managed server-side. Suggested actions still require explicit operator approval.

## 6. Daily operating checklist

1. Open the public URL and authenticate.
2. On Overview, select **Refresh inventory**.
3. Confirm two online ARM Pixel 6 devices (28 `omni-phone-a11`, 29 `omni-phone-u4`) and no active legacy devices.
4. Confirm assignment 40 still binds `raya.sage_j55` (account 41), device 28, and proxy 74. Assignment 37 (`catturd`) is bound to the offline x86 device 25 — it is expected to be BLOCKED until a TikTok profile is transplanted to an ARM phone.
5. If the device is missing/offline, select **Sync live devices** once. ARM serials only appear while their loopback SSH tunnels (`omni-adb-tunnel-a11`, `omni-adb-tunnel-u4` on worker-1) are active.
6. Go to Proxies and check the assigned proxy if its evidence is missing, failed, or over 24 hours old.
7. Go to ReDroid Fleet and select **Inspect safety**.
8. Return to Overview and refresh.
9. Confirm assignment 40 is `READY` and its Android exit matches proxy 74's verified exit.
10. Review Activity for unexpected assignment, restart, proxy, or launch events.

If no app launch or login is planned, there is no need to keep refreshing safety evidence every five minutes. Stale evidence blocks launch by design; it does not mean the VPN has been disabled.

## 7. Importing accounts

### UI procedure

1. Open **Accounts**.
2. Select **Import accounts**.
3. Choose a CSV/text file or paste rows.
4. If rows do not contain a platform column, choose the default platform.
5. Select **Preview**.
6. Review new, existing, duplicate, skipped, and invalid rows.
7. The **Import** button remains disabled if any row is invalid.
8. Select **Import** only when the preview is correct.

### Recommended CSV format

```csv
platform,username,display name,status,account password,2fa
instagram,example.account,Example Account,disconnected,replace-with-real-password,replace-with-real-totp-seed
tiktok,example_tiktok,Example TikTok,disconnected,,
```

Accepted platform aliases include `instagram`/`ig`/`insta` and `tiktok`/`tt`.

Identity is normalized as `platform + username`, ignoring username case and a leading `@`. Therefore `@Example.Account` and `example.account` are duplicates for Instagram.

Re-importing the same normalized identity with a supplied password or 2FA seed updates/enriches the encrypted credential fields. Blank secrets do not reveal or erase the existing encrypted value.

Account-import source files contain plaintext secrets. Keep them outside Git, import over HTTPS, then store or destroy them according to the organization's credential policy.

Current inventory: 4 Instagram accounts are imported with credentials stored; `raya.sage_j55` is bound to device 28 (assignment 40).

## 8. Importing and checking proxies

### UI procedure

1. Open **Proxies**.
2. Select **Import proxies**.
3. Choose the default protocol if the pasted rows omit it.
4. Paste rows or choose a CSV/text file.
5. Select **Preview** and correct every invalid row.
6. Select **Import**.
7. Find the intended proxy and select **Check**.
8. Confirm the result is `ok` and record the verified exit IP.
9. Inspect safety on the assigned device **after** this check.

Accepted line formats include:

```text
protocol://user:password@host:port
user:password@host:port
host:port:user:password
host:port:user
host:port
```

Recommended CSV:

```csv
protocol,host,port,username,password,country,status,label
http,203.0.113.10,5309,proxy-user,proxy-password,US,active,pilot-proxy
```

Proxy identity is protocol + host + port + username. Re-import the same identity with the new password to rotate that proxy credential.

## 9. Creating an assignment safely

1. Import the account and proxy first.
2. Check the proxy and confirm its exit IP.
3. Open **Assignments**.
4. Choose the account.
5. Choose an unassigned ReDroid device.
6. Choose an unused dedicated proxy.
7. Leave **Override conflicts** unchecked.
8. Select **Create assignment**.
9. If a `409` conflict appears, stop and identify which account/device/proxy is already in use.
10. Use override only when intentionally reassigning those resources.
11. After creation, inspect device safety because new assignments invalidate old evidence.
12. Confirm the assignment state and blockers on Overview or Assignments.

For the live fleet, do not recreate assignment 40. It already binds `raya.sage_j55` (account 41), device 28, and proxy 74. Assignment 16 was the retired x86 pilot's binding; it is historical.

## 10. Launch safety and blockers

The default freshness limits are:

- Proxy health: 24 hours
- Android safety: 5 minutes

The correct refresh order is:

1. Proxy **Check**
2. Device **Inspect safety**
3. Inventory **Refresh**
4. Confirm `READY`

Common blockers:

| Blocker | Correct response |
|---|---|
| Device offline | Check container, bridge, then sync devices |
| Proxy has not passed | Run the proxy check |
| Proxy health stale | Run the proxy check, then inspect safety |
| No proxy password | Re-import that proxy identity with its password |
| No verified exit IP | Run the proxy check |
| Safety inspection stale | Inspect safety again |
| Evidence invalidated | Resolve the cause, then inspect safety |
| Evidence bound to another assignment/proxy | Verify the assignment, check proxy, inspect again |
| Android boot incomplete | Wait for boot; inspect only after `sys.boot_completed=1` |
| Super Proxy missing | Stop; install/repair the approved Super Proxy build |
| Always-on/lockdown not verified | Stop; repair VPN policy without launching social apps |
| VPN transport missing | Stop; let the guard restore VPN and inspect again |
| Android egress probe failed/mismatched | Stop; do not launch; repair proxy/VPN routing |
| Account has no stored credentials or confirmed session | Import the correct account credentials; never bypass this blocker |
| Assignment is not for the requested platform | Use a matching account assignment; never launch Instagram through a TikTok assignment |

The authoritative launch decision enforces account readiness. It accepts an assigned account only when encrypted credentials are stored or an Android session is confirmed. An imported `connected` label is never sufficient.

## 11. TikTok and Instagram login/launch

### Current availability

Installation, network isolation, and the supervised-login console are operational. As of 2026-09-24 the live devices are the two ARM Pixel 6 phones:

- Device 28 (`omni-phone-a11`) has both `com.zhiliaoapp.musically` and `com.instagram.android` installed. Instagram is logged in as `raya.sage_j55` (assignment 40); TikTok is installed but **not logged in**, so it has no IM database and no live TikTok slot (see §2 gate state).
- Device 29 (`omni-phone-u4`) is free capacity with no social apps and no assignment.
- The retired x86 pilot devices (1, 2, 25, 27) still hold their provenance-verified APK evidence but are offline; do not launch social apps on them.
- Credential/session state now differs from the pilot: TikTok 21 stored credentials + 14 TOTP + 9 Android-session-confirmed; Instagram 4 stored credentials, 2 still need login verification (see §2). Passwords and TOTP seeds remain write-only, encrypted at rest, never prefilled.
- Assignment cards expose explicit Launch TikTok/Launch Instagram controls backed only by the server gate. A launch is rejected unless the gate is `READY` (current device, VPN/proxy, Android egress, and an assigned account with stored credentials or a confirmed session).
- The browser-accessible **Supervised Login** workspace provides live scrcpy frames, click-to-tap, Wake/Back/Home, bounded text input, gated launch controls, and explicit verification/session transitions. The **Confirm Android session** step records the observation from the live frames and fails closed on stream loss (regression fixed `c4e888c`).
- Saved username/password/current-TOTP values can be entered into the focused Android field without returning the secret to the browser. CAPTCHA and interactive verification remain human-only; no solver or bypass is provided.

Installed APK evidence is retained on the worker at:

```text
/var/lib/omni-hub/apks/com.zhiliaoapp.musically/2024606030/
/var/lib/omni-hub/apks/com.instagram.android/384910610/
```

Each directory contains the exact installed APK splits, `SHA256SUMS`, `installed-package.txt`, `provenance.json`, and `apksigner-verify.txt`.

### Supervised login procedure

For each platform separately:

1. Confirm the approved, provenance-recorded app build and all required splits are still installed.
2. Confirm package ID and version:
   - TikTok: approved `com.zhiliaoapp.musically` or approved regional package
   - Instagram: `com.instagram.android`
3. Open **Supervised Login** and select the active TikTok or Instagram assignment.
4. Enter the account password and optional Base32 authenticator seed, then select **Save/rotate credentials**. The fields clear immediately.
5. Refresh the assigned proxy and inspect Android safety from the numbered workflow controls.
6. Select **Gated launch**. The server repeats the package, assignment, credential, VPN-lockdown, proxy-health, and Android-egress checks before starting the app.
7. Click the Android screenshot to focus the username field, then select **Fill username**. Repeat with **Fill password** and **Fill current 2FA** only while the corresponding Android field is visibly focused.
8. Complete CAPTCHA, email/SMS confirmation, consent screens, or other interactive verification manually. No solver or bypass is provided.
9. If the app asks for additional verification, select **Mark verification required** so the account state remains explicit.
10. Confirm the authenticated session only after the live Android screen visibly shows the assigned account fully logged in.
11. Refresh the screen and inventory; verify **Authenticated Android session confirmed** is shown for that account.
12. Restart the app and verify session persistence.
13. Restart ReDroid, refresh proxy health, inspect safety, and recheck the session.
14. Perform the planned VM restart proof and recheck again.

The older import/assignment sequence still applies when onboarding a new identity:

1. Import the account and credentials through the preview-first encrypted account import.
2. Create or verify the account → device → proxy assignment.
3. Never reuse a device or proxy that already belongs to another active assignment without reviewing the conflict and explicitly approving an override.

The server launch endpoint is:

```text
POST /api/inventory/devices/{deviceId}/apps/{packageName}/launch
```

It rejects unapproved packages, platform mismatches, missing assignments, offline devices, and accounts with neither stored credentials nor a confirmed session. Only after those checks pass does it perform a fresh safety inspection and consider launching the app.

## 12. Restart and recovery

### Restart Super Proxy only

The `omni-pilot-vpn-guard.service` checks and restores the VPN while keeping lockdown enabled. For a deliberate recovery test, use the versioned script from the operator PC:

```powershell
cd C:\Users\ogt\RealOmni\omni-device-hub
gcloud compute scp .\scripts\worker\omni-pilot-restart-test.sh `
  omni-android-worker-1:/tmp/omni-pilot-restart-test.sh `
  --zone us-east1-b --project project-23e647c6-9f3e-44dd-bd5
gcloud compute ssh omni-android-worker-1 `
  --zone us-east1-b --project project-23e647c6-9f3e-44dd-bd5 `
  --command "bash /tmp/omni-pilot-restart-test.sh app"
```

Expected result includes:

- `UNATTENDED_RECOVERY=true`
- `LOCKDOWN_AFTER=1`
- `ANDROID_EXIT_MATCHES_ASSIGNED_PROXY=true`
- `ADB_THROUGH_BRIDGE=device`
- `RESTART_TEST_RESULT=ok`

### Restart ReDroid/container

Preferred pilot restart:

```powershell
gcloud compute ssh omni-android-worker-1 `
  --zone us-east1-b --project project-23e647c6-9f3e-44dd-bd5 `
  --command "docker restart --timeout 15 omni-device-1"
```

Or run the recovery acceptance script in `container` mode using the same copy procedure as above.

After recovery:

1. Wait for Android boot completion.
2. Confirm VPN guard and ADB bridge are active.
3. Check the proxy.
4. Inspect safety.
5. Confirm Android exit matches the assigned proxy.

### Restart the GCP VM

Use only for planned recovery testing or maintenance:

```powershell
gcloud compute ssh omni-android-worker-1 `
  --zone us-east1-b --project project-23e647c6-9f3e-44dd-bd5 `
  --command "sudo sync"

gcloud compute instances reset omni-android-worker-1 `
  --zone us-east1-b --project project-23e647c6-9f3e-44dd-bd5
```

Then verify every service in section 13. The Hub, gateway, tunnel, VPN guard, ADB bridge, Docker, binderfs mount, and ReDroid container are enabled for automatic startup. Public-domain recovery after a full VM reset has not yet been recorded as a formal acceptance test, so verify it explicitly.

## 13. Service operation and diagnostics

### Check services

```powershell
gcloud compute ssh omni-android-worker-1 `
  --zone us-east1-b --project project-23e647c6-9f3e-44dd-bd5 `
  --command "systemctl is-active omni-hub omni-hub-gateway realomni-cloudflared omni-pilot-vpn-guard omni-pilot-adb-bridge docker dev-binderfs.mount"
```

Every line should be `active`.

### Start the public stack

Start from the inside out:

```bash
sudo systemctl start omni-hub
sudo systemctl start omni-hub-gateway
sudo systemctl start realomni-cloudflared
```

### Stop the public stack for maintenance

Stop from the outside in:

```bash
sudo systemctl stop realomni-cloudflared
sudo systemctl stop omni-hub-gateway
sudo systemctl stop omni-hub
```

Do not stop `omni-pilot-vpn-guard` or `omni-pilot-adb-bridge` for ordinary Hub maintenance.

### Pause public access only

```bash
sudo systemctl stop realomni-cloudflared
```

The Hub remains available on worker loopback and through the trusted-admin SSH tunnel.

### Read logs

```bash
sudo journalctl -u omni-hub -n 100 --no-pager
sudo journalctl -u omni-hub-gateway -n 100 --no-pager
sudo journalctl -u realomni-cloudflared -n 100 --no-pager
sudo journalctl -u omni-pilot-vpn-guard -n 100 --no-pager
sudo journalctl -u omni-pilot-adb-bridge -n 100 --no-pager
```

### Confirm loopback exposure

```bash
sudo ss -lntp | grep -E '127.0.0.1:(3036|3037|5555|5556)'
```

Do not add a GCP firewall rule for those ports.

## 14. Rotating credentials

### Rotate the public RealOmni login

On the owner PC:

```powershell
cd C:\Users\ogt\RealOmni\omni-device-hub
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\deploy-realomni-domain.ps1
```

This generates a new random password, installs only its scrypt hash on the VM, restarts the gateway/tunnel, and replaces the owner credential note:

`C:\Users\ogt\RealOmni\.tmp\realomni-domain-credentials.txt`

The old public login stops working immediately. Tunnel credentials remain outside Git.

### Rotate an account password or TOTP seed

Re-import the same platform and normalized username with the new `account password` and/or `2fa` value. Preview first, verify it is shown as an existing identity, then commit. The plaintext value is sealed and is never returned by the API.

### Rotate a proxy password

Re-import the same protocol, host, port, and username with the new password. Preview, commit, run **Check**, then inspect device safety again.

### Inventory encryption key

There is no automated inventory-key rotation workflow. Do not replace `inventory-secret.key` manually: existing proxy/account ciphertext would become unreadable. Implement and test an explicit decrypt/re-encrypt migration before rotating it.

## 15. Backup and restore

The database uses SQLite WAL mode. Never copy only the main `.db` while the Hub is running.

### Create a consistent backup

SSH to the worker and run:

```bash
set -euo pipefail
stamp=$(date -u +%Y%m%dT%H%M%SZ)
sudo install -d -o root -g root -m 0700 /var/backups/realomni
sudo systemctl stop omni-hub
sudo tar -C /var/lib/omni-hub -czf "/var/backups/realomni/realomni-data-$stamp.tgz" .
sudo chmod 0600 "/var/backups/realomni/realomni-data-$stamp.tgz"
sudo systemctl start omni-hub
echo "/var/backups/realomni/realomni-data-$stamp.tgz"
```

The archive contains the database, any WAL/SHM sidecars, encryption key, and installer backups. Treat it as a secret.

Verify the Hub and database after backup:

```powershell
cd C:\Users\ogt\RealOmni\omni-device-hub
gcloud compute scp .\scripts\worker\check-hub-db.sh `
  omni-android-worker-1:/tmp/check-hub-db.sh `
  --zone us-east1-b --project project-23e647c6-9f3e-44dd-bd5
gcloud compute ssh omni-android-worker-1 `
  --zone us-east1-b --project project-23e647c6-9f3e-44dd-bd5 `
  --command "bash /tmp/check-hub-db.sh"
```

Expected: `INTEGRITY_CHECK=ok`.

### Restore a backup

Restoration is a maintenance operation. Pause public access first and preserve the current data directory for rollback:

```bash
set -euo pipefail
archive=/var/backups/realomni/realomni-data-YYYYMMDDTHHMMSSZ.tgz
test -f "$archive"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
sudo systemctl stop realomni-cloudflared omni-hub-gateway omni-hub
sudo mv /var/lib/omni-hub "/var/lib/omni-hub.before-restore-$stamp"
sudo install -d -o omni-hub -g omni-hub -m 0750 /var/lib/omni-hub
sudo tar -xzf "$archive" -C /var/lib/omni-hub
sudo chown -R omni-hub:omni-hub /var/lib/omni-hub
sudo chmod 0750 /var/lib/omni-hub
sudo chmod 0600 /var/lib/omni-hub/inventory-secret.key
sudo chmod 0640 /var/lib/omni-hub/omni-inventory.db
sudo systemctl start omni-hub omni-hub-gateway realomni-cloudflared
```

Then:

1. Run `check-hub-db.sh` and require `INTEGRITY_CHECK=ok`.
2. Open RealOmni and inspect counts.
3. Sync devices.
4. Check the assigned proxy.
5. Inspect Android safety.
6. Confirm assignment history and active assignment identity.

If validation fails, stop the services, move the failed restored directory aside, and move `/var/lib/omni-hub.before-restore-<timestamp>` back into place.

## 16. Releasing/archive assignments

In the UI, open Assignments and select **Release**. Confirm only after checking the assignment ID and resource labels.

Release behavior:

- Marks the assignment inactive
- Frees the account/device/proxy for reassignment
- Preserves the assignment row/history
- Writes an audit event
- Invalidates safety evidence on the released device

Do not release assignment 40 (the live Instagram slot) unless intentionally ending or rebuilding device 28. Do not delete assignments 1–15 from SQLite; they are historical records. Assignment 37 (`catturd`) is bound to the offline x86 device 25 and stays BLOCKED until the profile is transplanted to a live ARM phone.

## 17. Adding another ReDroid device

> **Historical (x86 pilot).** The procedure below documents the retired two-device x86 ReDroid pilot (`omni-device-1`/`-2`, image `omni-redroid:12.0.0_64only-vpn1`, worker ADB bridges `5556`/`5558`, assignments 16/17). Those containers are offline. It is kept for the rollback path and because the x86 image is still the recovery anchor in `docs/FREEZE_2026-09-04.md`. **Do not use it to add a live phone.**

### Current path: adding an ARM phone

The live fleet is ARM Android 15 Pixel 6 vessels. A new phone is provisioned on an ARM host and supervised by the fail-closed lifecycle, not by a per-device bridge unit:

1. Install the safety stack on the ARM host with `scripts/worker/install-arm-safety.sh` (runs the egress-safety tests, installs `omni-host-guard`, `omni-phones`, the launcher scripts, and the identity/enforcer images).
2. Add a root-only config `/etc/realomni/phones.d/omni-phone-<name>.env` with `NAME`, `SERIAL`, and the `PROXY_*` fields. The supervisor (`omni-phones.service`) launches exactly the phones listed there via `launch-identity-device.sh` (Pixel 6 identity, `use_memfd=1`, binderfs) + `launch-egress-enforcer.sh`, then polls `omni-ready.sh` until `OMNI_READY=1`. A host with no `phones.d` config exits and stays stopped (`Restart=no`) — this is why device 29 needed its config written before it came under supervision.
3. Bring the phone's ADB to the Hub over a loopback SSH tunnel from the ARM host to worker-1 (e.g. `omni-adb-tunnel-u4`), then append its serial to `OMNI_ADB_ENDPOINTS` in `/etc/systemd/system/omni-hub.service.d/20-arm-phone.conf` and restart the Hub. The Hub silently ignores serials not listed there.
4. Add the per-device ADB bridge unit if the phone uses the docker-exec bridge pattern (`omni-phone-<name>-adb-bridge.service`).
5. Register the phone in the Hub's enforced readiness gate: add `<adb-serial>|omni-gate@<worker-ip>|omni-phone-<name>` to `OMNI_VESSEL_READINESS` in `/etc/systemd/system/omni-hub.service.d/40-vessel-readiness.conf` (on the ARM host: `omni-gate-ssh.sh` installed, hub-gate pubkey in `/home/omni-gate/.ssh/authorized_keys` with `command=...,restrict`, sudoers pinned to `omni-ready.sh`). Without this entry the vessel keeps the weaker ADB-only gate — configure it for every ARM phone. See `docs/ARM_ENFORCEMENT_BOUNDARY_2026-09-28.md`.
6. Verify egress matches the assigned proxy and `OMNI_READY=1`, then create the assignment through the UI (§9). GCP CPU quota is currently exhausted at 12 vCPU — a new ARM host needs quota freed or raised first.

Relevant ARM scripts: `scripts/worker/install-arm-safety.sh`, `omni-phones-up.sh`, `omni-phone-up.sh`, `launch-identity-device.sh`, `launch-egress-enforcer.sh`, `omni-ready.sh`, `omni-gate-ssh.sh`, `omni-host-guard.py`, and `scripts/worker/provision-arm-worker.sh`.

The readiness switch is ENFORCED, not advisory: `launchApp` and every platform-execution path (`requireReadyAssignment`) call it on the vessel host and refuse with the switch's reason when it reports 0; transport failures are no-go. The supervisor treats a flushed/absent policy as re-apply-and-reverify (enforcer repair loop, then one full re-up after ~5 min of sustained failure) instead of tearing the fleet down — the 2026-09-24 outage mode.

## 18. Full rollback

Rollback order matters. Removing the lockdown-safe ADB bridge before turning off lockdown can strand the device; only `docker exec` remains.

### A. Remove public-domain access only

This does not touch the Hub, database, ReDroid, assignment, or VPN:

```bash
sudo systemctl disable --now realomni-cloudflared
sudo systemctl disable --now omni-hub-gateway
```

The Cloudflare DNS route remains until separately removed, but it no longer reaches the origin.

### B. End the active assignment, if intended

Release the active assignment through the UI or:

```text
DELETE /api/inventory/assignments/{id}
```

This archives/releases the relationship and invalidates device safety. It does not erase historical assignments.

### C. Remove the pilot VPN/bridge stack only when abandoning ReDroid

First, while `docker exec` is available:

```bash
docker exec omni-device-1 settings put secure always_on_vpn_lockdown 0
docker exec omni-device-1 settings put secure always_on_vpn_app null
```

Only after lockdown is off:

```bash
sudo systemctl disable --now omni-pilot-vpn-guard omni-pilot-adb-bridge
sudo systemctl daemon-reload
```

Then, only if intentionally reverting the compatibility overlay:

```bash
docker exec omni-device-1 rm -f /vendor/etc/init/omni-vpn-compat.rc
docker restart --timeout 15 omni-device-1
```

### D. Remove the Hub only when abandoning the GCP control plane

Create a consistent backup first, then:

```bash
sudo systemctl disable --now realomni-cloudflared omni-hub-gateway omni-hub
```

Do not delete `/var/lib/omni-hub` until its database and encryption key have been securely backed up and verified together.

Windows `connect-gcp-worker.ps1` must remain tunnel-only. Do not restore the old Windows ADB Control Center `:3035`, DuoPlus `:4700`, or a Windows-local Hub as a production dependency.

## 19. Troubleshooting quick reference

### Domain prompts repeatedly or rejects the password

- Reopen the owner credential note and confirm the latest generated password.
- Browser Basic-auth credentials may be cached; close all windows for the domain or use a private window.
- Check `omni-hub-gateway` and `realomni-cloudflared` logs.
- Rotate the public login if exposure is suspected.

### Domain shows a Cloudflare tunnel error

- Confirm `realomni-cloudflared.service` is active.
- Confirm the VM has outbound DNS/HTTPS/QUIC connectivity.
- Confirm gateway `127.0.0.1:3037` returns `401` without credentials.
- Confirm Hub `127.0.0.1:3036/api/ping` returns `{"ready":true}` on the worker.

### Hub is reachable but inventory will not load

- Check `omni-hub` journal.
- Run `check-hub-db.sh` read-only.
- Verify `/var/lib/omni-hub` ownership and that the key is `0600`.
- Do not replace the key independently.

### Device is offline

- Confirm `omni-device-1` is running.
- Confirm `omni-pilot-adb-bridge` is active.
- Confirm worker ADB sees `127.0.0.1:5556`.
- Use **Sync live devices** after transport is restored.

### VPN is down

- Do not launch a social app.
- Confirm `omni-pilot-vpn-guard` is active.
- Read its journal.
- Confirm lockdown is still `1`.
- Wait for unattended recovery, then check proxy and inspect safety.

### Assignment stays BLOCKED after inspection

- Read every returned blocker.
- If the proxy was checked after inspection, inspect again.
- Confirm Android exit equals the proxy's verified exit.
- Confirm the evidence references the active assignment ID and proxy ID.
- Refresh inventory only after the check/inspect sequence.

## 20. Source and deployment locations

### Canonical checkout rule

Two clones of this repository exist on the operator PC:

- **`C:\Users\ogt\RealOmni\omni-device-hub` is the production checkout.** All edits, commits, and pushes originate here. The mainline branch is `feat/tiktok-follower-discovery`.
- **`C:\Users\ogt\NewOmni\omni-device-hub` is a mirror.** Do not edit or push from it. To resync it after production pushes: `git fetch origin && git reset --hard origin/feat/tiktok-follower-discovery`.

The `feat/platform-expansion-prep` branch is checked out in a separate worktree at `C:\Users\ogt\RealOmni\worktrees\platform-expansion-prep` and is parked until the second platform passes its gate. `wip/nav-rewrite-20260921` holds a broken half-rewrite — do **not** merge it.

| Item | Location |
|---|---|
| Repository (production) | `C:\Users\ogt\RealOmni\omni-device-hub` |
| Repository (mirror) | `C:\Users\ogt\NewOmni\omni-device-hub` |
| Hub source | `hub\` |
| Operator scripts | `scripts\` |
| Worker scripts/units | `scripts\worker\` |
| Hub host (runs the Hub + both native workers) | `omni-android-worker-1`, `us-east1-b` |
| ARM phone host (production) | `omni-android-worker-2` (`n4a-standard-2`, `us-east1-b`) — `omni-phone-a11`, device 28 |
| ARM phone host (capacity) | `fuck` (`c4a-standard-4-lssd`, `us-east4-a`) — `omni-phone-u4`, device 29 |
| ARM lab host (idle) | `omni-arm-lab` (`n4a-standard-4`, `us-east1-b`) |
| GCP Hub code | `/opt/omni-device-hub/hub` |
| GCP database/key | `/var/lib/omni-hub` |
| Gateway code | `/opt/omni-device-hub/gateway` |
| Gateway auth hash | `/var/lib/omni-hub-gateway/auth.json` |
| Cloudflare config/credential | `/etc/cloudflared-realomni` |
| Hub ADB endpoints (override) | `/etc/systemd/system/omni-hub.service.d/20-arm-phone.conf` — `OMNI_ADB_ENDPOINTS`; the Hub silently ignores serials not listed here. The ARM phones reach the Hub over loopback SSH tunnels `127.0.0.1:5562` (a11) and `:5563` (u4). |
| ReDroid data (x86, retired) | `/srv/redroid/device-1` and `/srv/redroid/device-2` on worker-1 |
| ReDroid data (ARM) | `/srv/redroid/omni-phone-a11` on worker-2; `/srv/redroid/omni-phone-u4` on `fuck` (bind-mounted from `/mnt/scratch`) |
| Native TikTok worker (followers, inbox snapshot, reply) | `/usr/local/bin/omni-tiktok-native.py` on **worker-1**, socket `/run/realomni/tiktok-native.sock` |
| Native Instagram worker (direct.db DM read/send) | `/usr/local/bin/omni-instagram-native.py` on **worker-1**, socket `/run/realomni/instagram-native.sock` |
| TikTok APK evidence | `/var/lib/omni-hub/apks/com.zhiliaoapp.musically/2024606030` |
| Instagram APK evidence | `/var/lib/omni-hub/apks/com.instagram.android/384910610` |

Relevant deployment commands:

```powershell
# Hub code only; does not copy the DB/key
.\scripts\deploy-hub-code.ps1

# Public gateway/tunnel and a newly generated shared login
.\scripts\deploy-realomni-domain.ps1
```

Relevant acceptance/diagnostic scripts:

- `scripts/worker/verify-hub-gcp.sh`
- `scripts/worker/check-hub-db.sh`
- `scripts/worker/list-device-apps.sh`
- `scripts/worker/omni-pilot-state.sh`
- `scripts/worker/omni-pilot-restart-test.sh`
- `scripts/worker/verify-two-device-fleet.sh`
- `scripts/worker/verify-social-apps.sh`
- `scripts/worker/archive-installed-package.sh`
- `scripts/verify-apk-archive.ps1`
- `scripts/disconnect-pc.ps1`

## 21. Known unfinished deliverables

Status refreshed 2026-09-24 against the live ARM fleet. Items completed since the August pilot are listed first for traceability; the open list is what actually gates the broader TikTok + Instagram multi-device deliverable (spec authority: `inbox-from-sol/REALOMNI_FINAL_PRODUCT_HANDOFF.md` §29).

### Completed since the August pilot

- Real Instagram inventory imported (4 accounts; `raya.sage_j55` is the live production account on device 28).
- Encrypted credential/TOTP import live: TikTok 21 credentials + 14 TOTP, Instagram 4 credentials. Plaintext is never returned by the API.
- Supervised human-login / device-viewing workflow operational: scrcpy live view in the Device console plus the **Confirm Android session** gate (regression fixed in `c4e888c`; live frames record the observation, fails closed on stream loss).
- API/UI transitions for `verification-required` and `android-session-confirmed` states implemented (`/api/inventory/accounts/{id}/session/...` routes).
- Native Instagram DM vertical built end-to-end: `direct.db` parsing, DB-level send verification (sentinel `native-instagram-direct-db`), `omni-instagram-native` worker + unit on the Hub host (`a13ad9b`, `7497260`).
- Android 15 ARM screen-capture compositor crash fixed by binary patch (`docs/ARM15_TIKTOK_DIAGNOSIS_2026-09-14.md`); the patched `omni-redroid:15-pixel6` image survives repeated real screencaps on ARM.
- **ARM enforcement boundary finished (2026-09-28).** The vessel readiness switch (`omni-ready.sh`) is now an enforced gate in the operational path: `launchApp` and every platform-execution path refuse launch when the switch reports 0, reached over a restricted forced-command SSH gate (no shell, no ports). Supervisor re-applies+re-verifies policy on drift instead of dying. ALLOWED/BLOCKED/RESTART proven live on worker-2 with real output in `docs/ARM_ENFORCEMENT_BOUNDARY_2026-09-28.md`.

### Still open

1. **Instagram gate (active).** Prove Instagram independently through the supervised-login → real inbound DM → approve → execute → `direct.db` verify loop and record `docs/REPLY_LOOP_ACCEPTANCE_INSTAGRAM_<date>.md`. Blocked on a real inbound DM to `raya.sage_j55` (its inbox is currently empty, threads=0).
2. Prove TikTok login/session persistence through app, ReDroid, and VM restarts.
3. Send an operator-approved reply to an **external** recipient (the proven TikTok reply was between two of our own accounts).
4. Replace the shared public Basic-auth login with per-user access and revocation/audit identity (today every actor is recorded only as `operator`).
5. Perform and record a full VM-restart acceptance test for the public-domain services.
6. Resolve multi-account-per-device assignment without a conflict override, and fix the native worker's `locate_im_database` so it keys to explicit account identity instead of "the DB with the most conversations" (`docs/REALOMNI_MODEL.md` §8). Blocking before a second account is ever placed on a device.
7. **Fleet housekeeping.** Worker-2 (`omni-android-worker-2`) still carries an orphaned `omni-instagram-native.service` whose `ExecStart` points at a wiped staging path (`/tmp/arm-safety-final/...`); the script does not exist there, so the unit restart-loops. The real Instagram worker runs on the Hub host (worker-1). Disable and remove the orphan unit on worker-2.
8. The x86 Android 15 canary (device 27) remains parked; ARM is now the production path, so its capture crash is no longer gate-blocking. Keep it parked unless x86 capacity is intentionally reintroduced.

## 22. Follower discovery (TikTok)

Discovery collects platform results through a bound account and stores them once, deduplicated, so they can be qualified into Omni leads. As of 2026-09-04 the only live adapter is **TikTok followers**. Every other target and every Instagram target has no adapter yet and will not run; seed lists run without a device.

What a live follower run does on the phone: returns to the launcher, opens the seed profile, taps its **Followers** stat, reads the list while scrolling within a fixed cap, and returns to the launcher. It never taps Follow, never opens a chat, never posts or comments. The server rejects the run if the seed's follow button state changed during the run.

### Run a bounded follower job

1. Open **Discovery**.
2. Job name, Platform **TikTok**, Target **Followers**.
3. Query: exactly one handle or profile URL (`@catturd_officiall` or `https://www.tiktok.com/@catturd_officiall`).
4. Execution binding: the active TikTok assignment whose profile is loaded on the device.
5. Maximum results: the job total. Each run collects at most 100 followers and 25 scrolls; run the job again to continue, duplicates are counted, not stored twice.
6. **Queue job**, then select **Run now** on the job card and confirm the dialog.
7. The server re-checks the proxy, re-inspects Android safety, and requires `READY` before the app opens. A `BLOCKED` reason is shown on the card and the job is marked failed; fix the blocker (section 10) and select **Retry now**.
8. Findings appear under **Deduplicated results** with their source job; **Convert to lead** is a separate, explicit step.

Typical duration: 70–90 seconds for 25 followers.

### Reading a job card

- **Observed / Stored / Duplicates / Rejected**: rows the adapter returned, new rows stored, rows already known, rows that failed validation.
- **Failure** text is the sanitized server reason. `did not expose a Followers control` or `left the Followers list unexpectedly` mean the TikTok layout did not match; the run stopped without side effects.
- Queued means waiting for an operator; nothing runs on a timer.

### Evidence recorded per run

Job progress stores the seed, device, scroll and screen counts, the follow state before/after, `sideEffects: none`, and the SHA-256 of a final screenshot (the image is not kept). Activity records `scrape.job.created`, `scrape.job.state`, and `scrape.results.ingested` with the actor.

Acceptance record: `docs/DISCOVERY_ACCEPTANCE_2026-09-04.md`.
