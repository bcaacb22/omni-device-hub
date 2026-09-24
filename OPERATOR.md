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
| Active assignments | **40**: Instagram `raya.sage_j55` (account 41) → device 28 → proxy 74. **37**: TikTok `catturd` (account 29) → device 25 → proxy 15, but device 25 is the offline x86 pilot device — treat 37 as stale and re-bind to an ARM phone before any TikTok run. |
| Accounts | TikTok 37 (21 stored credentials, 14 TOTP, 9 Android-session-confirmed); Instagram 4 (4 credentials, 2 still need login verification) |
| Account profiles | 18 (16 validated, 1 loaded, 1 error) |
| Proxies | 77 (75 active, 2 dead) |
| Discovery | 2 completed jobs, 25 deduplicated TikTok follower results, 1 lead |
| GCP CPU quota | global `CPUS_ALL_REGIONS` limit 12 vCPU — fully consumed (worker-1 2 + worker-2 2 + arm-lab 4 + `fuck` 4). Adding another ARM phone host requires freeing or raising quota. |

### Gate state

- **TikTok vertical — proven historically, no live execution slot today.** The reply loop was accepted on production 2026-09-05 (`docs/REPLY_LOOP_ACCEPTANCE_2026-09-05.md`) and bounded follower discovery on 2026-09-04 (`docs/DISCOVERY_ACCEPTANCE_2026-09-04.md`), both on the x86 pilot device (25) that is now offline. The native worker was rewritten 2026-09-24 to pull the IM database off the device over ADB instead of reading host bind-mounts (see `docs/STALE_TIKTOK_SNAPSHOT_FIX_2026-09-24.md`), so it now reaches remote ARM phones and fails closed on an unreachable or not-logged-in device. To restore a live TikTok slot, transplant a logged-in profile (e.g. `catturd`) onto a live ARM phone and create an assignment binding it there — no ARM device currently has a logged-in TikTok, so every TikTok sync correctly reports `device offline` (device 25) or "profile has never materialized its message store" (device 28).
- **Instagram vertical — second gate, code complete, acceptance pending.** The DM read/send path is built and the worker is healthy, but the approve→send→`direct.db`-verify acceptance run still needs a **real inbound DM** to `raya.sage_j55` (its inbox is currently empty, threads=0). See `docs/PLAN_REALOMNI_OPERATIONAL.md` Phase 1.

Safety evidence expires after five minutes; refresh stale network evidence with section 8 before any launch. Both the proxy check and the Android-egress inspection must be current and bound to the active assignment for the gate to read `READY`.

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

Agnes is optional and separate from core operations. Its key stays only in the running Hub's memory and is lost when the Hub restarts. Suggested actions still require explicit operator execution.

## 6. Daily operating checklist

1. Open the public URL and authenticate.
2. On Overview, select **Refresh inventory**.
3. Confirm two active/online ReDroids and no active legacy devices.
4. Confirm assignment 16 still binds the intended account, device 1, and proxy 16.
5. If the device is missing/offline, select **Sync live devices** once.
6. Go to Proxies and check the assigned proxy if its evidence is missing, failed, or over 24 hours old.
7. Go to ReDroid Fleet and select **Inspect safety**.
8. Return to Overview and refresh.
9. Confirm the assignment is `READY` and Android exit is `168.235.150.25`.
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

Current limitation: no real Instagram source file has been provided, so the live inventory still contains zero Instagram accounts.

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

For the existing pilot, do not recreate assignment 16. It already binds account 16, device 1, and proxy 16.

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

Installation, network isolation, and the supervised-login console are operational:

- TikTok 46.6.3 (`com.zhiliaoapp.musically`, code 2024606030) is installed on device 1 and stopped.
- Instagram 443.0.0.48.82 (`com.instagram.android`, code 384910610) is installed on devices 1 and 2 and stopped. Device 2 is ready for an Instagram assignment once a real Instagram identity is imported.
- Every installed split passed `apksigner` verification. TikTok has one app signer and one Play source-stamp signer. Instagram has two valid signer certificates for its SDK ranges and one Play source-stamp signer.
- No account password or TOTP seed is stored.
- No Android account session is confirmed.
- No Instagram account or assignment exists.
- Assignment cards expose explicit Launch TikTok/Launch Instagram controls backed only by the server gate; they currently return the credential or platform blocker.
- The browser-accessible **Supervised Login** workspace provides live screenshots, click-to-tap, Wake/Back/Home, bounded text input, gated launch controls, and explicit verification/session transitions.
- Saved username/password/current-TOTP values can be entered into the focused Android field without returning the secret to the browser. CAPTCHA and interactive verification remain human-only.
- Passwords and TOTP seeds are write-only, encrypted at rest, never prefilled, and cleared from the browser form immediately after saving.

The server currently rejects TikTok before inspection because account 16 has no credentials, and rejects Instagram because device 1's active assignment is for TikTok. Both apps remain stopped after these rejection tests.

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

Do not release assignment 16 or 17 unless intentionally ending or rebuilding that device. Do not delete assignments 1–15 from SQLite.

## 17. Adding another ReDroid device

Device 2 is live. It was created from `omni-redroid:12.0.0_64only-vpn1`, which bakes `/dev/tun` compatibility and `rp_filter=0` into a reproducible image. Its persistent data, ADB bridge, VPN guard, account, and proxy are separate from device 1.

Current device-2 resources:

| Item | Value |
|---|---|
| Container | `omni-device-2` |
| Data | `/srv/redroid/device-2` |
| Docker network/IP | `omni-redroid` / `172.28.0.2` |
| Worker ADB bridge | `127.0.0.1:5558` |
| Bridge service | `omni-device-2-adb-bridge.service` |
| VPN guard | `omni-device-2-vpn-guard.service` |
| Assignment | 17: account 17 → inventory device 25 → proxy 17 |
| Expected exit | `199.187.190.17` |

Relevant engineering/operator scripts:

```text
redroid/build-redroid-image.sh
redroid/probe-redroid-image.sh
redroid/provision-device-2.sh
scripts/worker/enable-device-2-guard.sh
scripts/worker/verify-two-device-fleet.sh
```

Run the final two-device acceptance report on the worker with:

```bash
bash /tmp/verify-two-device-fleet.sh
```

Expected: both containers running, both bridges and guards active, lockdown `1`, exits `168.235.150.25` and `199.187.190.17`, assignments 16 and 17 `BLOCKED` for missing credentials, unique resources, social APKs present only on device 1 and stopped, and `DOCKER_USER_RULE_COUNT=0`.

Do not scale beyond two devices until the app/login deliverables in section 21 are complete and the next device receives the same independent recovery and egress proof.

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

Release assignment 16 through the UI or:

```text
DELETE /api/inventory/assignments/16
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
