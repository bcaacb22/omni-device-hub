# DuoPlus One-Phone Extraction Runbook

This is the exact recovery procedure used for A2, A4, A5, and A6. Only one DuoPlus phone may be powered on at a time.

## 1. Open the required consoles

1. On the Windows computer, run `C:\Users\ogt\duoapi\start.bat`.
2. Open PowerShell.
3. Run:

```powershell
Set-Location 'C:\Users\ogt\RealOmni'
$Duo = 'http://127.0.0.1:4700'
$Project = 'project-23e647c6-9f3e-44dd-bd5'
$Zone = 'us-east1-b'
$Worker = 'omni-android-worker-1'
$Phone = 'A7' # CHANGE THIS FOR EACH PHONE
```

## 2. Power on exactly one phone

Power on `$Phone` in the DuoPlus console. Wait until it reports `on`. Do not power on another phone.

Run this to obtain its ID without printing its secret remarks:

```powershell
$items = (Invoke-RestMethod "$Duo/api/phones?page=1&pageSize=100").items
$p = @($items | Where-Object { $_.name -eq $Phone })[0]
if (-not $p) { throw "Phone $Phone was not found" }
$Id = $p.id
"PHONE=$Phone ID=$Id POWER=$($p.powerState) OS=$($p.os)"
```

## 3. Enable root and ADB

```powershell
$headers = @{'content-type'='application/json'}
$idBody = @{image_ids=@($Id)} | ConvertTo-Json -Compress
Invoke-RestMethod "$Duo/api/phones/adb/enable" -Method Post -Headers $headers -Body $idBody | Out-Null
Invoke-RestMethod "$Duo/api/phones/root" -Method Post -Headers $headers -Body (@{image_ids=@($Id);status=1} | ConvertTo-Json -Compress) | Out-Null
Start-Sleep -Seconds 5
$p = @((Invoke-RestMethod "$Duo/api/phones?page=1&pageSize=100").items | Where-Object { $_.id -eq $Id })[0]
$Serial = $p.adb
if (-not $Serial) { throw 'DuoPlus did not provide an ADB endpoint' }
"ADB=$Serial"
```

## 4. Ensure the worker has the two scripts

This is safe to repeat:

```powershell
gcloud compute scp 'omni-device-hub\scripts\worker\extract-duoplus-profile-fast.sh' "${Worker}:/tmp/extract-duoplus-profile-fast.sh" --zone $Zone --project $Project
gcloud compute scp 'omni-device-hub\scripts\worker\inspect-duoplus-session.sh' "${Worker}:/tmp/inspect-duoplus-session.sh" --zone $Zone --project $Project
```

## 5. Connect and extract

```powershell
gcloud compute ssh $Worker --zone $Zone --project $Project --command "adb disconnect $Serial >/dev/null 2>&1; adb connect $Serial; adb -s $Serial get-state; adb -s $Serial shell id"
```

The output must contain `device` and `uid=0(root)`. Then run the extraction in the foreground:

```powershell
gcloud compute ssh $Worker --zone $Zone --project $Project --command "env DUO_ADB_SERIAL=$Serial DUO_PHONE_NAME=$Phone DUO_PHONE_ID=$Id bash /tmp/extract-duoplus-profile-fast.sh" | Tee-Object ".tmp\$Phone-extract.log"
```

Do not continue unless the final output contains all three lines:

```text
ARCHIVE_TEST=ok
CHECKSUM_TEST=ok
DUOPLUS_PROFILE_EXTRACT=ok
```

The permanent archive is stored on the GCP worker under:

```text
/srv/redroid/duoplus-extracts/<PHONE>-<DUO-ID>/<UTC-TIMESTAMP>/
```

## 6. Verify TikTok

```powershell
$label = $Phone.ToLower()
gcloud compute ssh $Worker --zone $Zone --project $Project --command "bash /tmp/inspect-duoplus-session.sh $Serial com.zhiliaoapp.musically $label-tiktok; adb -s $Serial shell input tap 975 1845; sleep 7; adb -s $Serial exec-out screencap -p > /tmp/omni-duo-inspect/$label-tiktok-profile.png"
gcloud compute scp "${Worker}:/tmp/omni-duo-inspect/$label-tiktok-profile.png" ".tmp\$label-tiktok-profile.png" --zone $Zone --project $Project
Start-Process ".tmp\$label-tiktok-profile.png"
```

Record the username shown inside TikTok. The app screen is authoritative if it conflicts with the spreadsheet or Duo remark. If TikTok reports that the account is banned, record `banned`; do not attempt a login.

## 7. Verify Instagram

```powershell
gcloud compute ssh $Worker --zone $Zone --project $Project --command "bash /tmp/inspect-duoplus-session.sh $Serial com.instagram.android $label-instagram"
gcloud compute scp "${Worker}:/tmp/omni-duo-inspect/$label-instagram.png" ".tmp\$label-instagram.png" --zone $Zone --project $Project
Start-Process ".tmp\$label-instagram.png"
```

If Instagram opens its home feed, capture the exact profile username:

```powershell
gcloud compute ssh $Worker --zone $Zone --project $Project --command "adb -s $Serial shell input tap 1000 1810; sleep 6; adb -s $Serial exec-out screencap -p > /tmp/omni-duo-inspect/$label-instagram-profile.png"
gcloud compute scp "${Worker}:/tmp/omni-duo-inspect/$label-instagram-profile.png" ".tmp\$label-instagram-profile.png" --zone $Zone --project $Project
Start-Process ".tmp\$label-instagram-profile.png"
```

If it opens `Join Instagram` or a login screen, record `logged out`.

## 8. Disable ADB and power off

Only do this after the three extraction success markers and session screenshots are saved:

```powershell
Invoke-RestMethod "$Duo/api/phones/adb/disable" -Method Post -Headers $headers -Body $idBody | Out-Null
Invoke-RestMethod "$Duo/api/phones/power" -Method Post -Headers $headers -Body (@{ids=@($Id);action='off'} | ConvertTo-Json -Compress) | Out-Null
Start-Sleep -Seconds 3
$p = @((Invoke-RestMethod "$Duo/api/phones?page=1&pageSize=100").items | Where-Object { $_.id -eq $Id })[0]
"POWER=$($p.powerState) ADB=$($p.adb)"
```

Required final result:

```text
POWER=off ADB=
```

## 9. Record these results before moving on

- Phone name and Duo ID
- Archive directory
- App-profile byte count and file count
- `ARCHIVE_TEST=ok`
- `CHECKSUM_TEST=ok`
- Actual TikTok username and state
- Actual Instagram username or `logged out`
- Any mismatch against the spreadsheet
- Confirmation that ADB is blank and power is off

Then change `$Phone` to the next phone and repeat from step 2.

## Hard stop conditions

Stop and do not power off the phone if:

- ADB does not say `device`.
- `shell id` does not say `uid=0(root)`.
- Any archive/checksum success marker is missing.
- The archive directory is empty.
- The screenshots were not copied locally.

Never restore these archives into the live ReDroid pilot during extraction. This runbook only captures and verifies source profiles.
