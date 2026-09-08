# ARM TikTok Android 12 recovery — 2026-09-07

## Outcome

`omni-phone-a11` runs TikTok 42.4.3 on native ARM64 Android 12 through its fail-closed residential proxy network. TikTok remained alive after launch and screen capture; Android's compositor remained running.

## Why Android 12 is used

On the Android 15 identity image, TikTok consistently aborted its RenderThread 13 seconds after launch. The Android tombstone reported `Invalid GrBackendTexture` in `libhwui.so`. The failure reproduced without screen capture and with `skiagl` and `skiavk`, so the phone was moved to the ARM Android 12 image previously validated for this APK.

The previous Android 15 data directory was preserved on worker-2 as `/srv/redroid/omni-phone-a11.a15-backup-<UTC timestamp>`.

## Verified evidence

- APK version: 42.4.3 (`2024204030`), ARM64
- APK SHA-256: `3b46273417fd2473cfe84d98ba46bdca075f4ceb2fd806f9113ec6ca072e6023`
- TikTok foreground activity: `I18nSignUpActivity`
- TikTok UI location text: Canada
- Android exit: assigned residential proxy `82.23.103.150`
- Enforcer policy: `ENFORCER_POLICY=ok`
- TikTok survived a live `screencap`; SurfaceFlinger stayed `running`
- No TikTok fatal signal occurred during the Android 12 validation run

## Persistence

`scripts/worker/omni-phone-a12-up.sh` recreates the Android 12 vessel with its persistent `/data`, attaches the egress enforcer, verifies the host guard and observed exit IP, launches TikTok, and supervises both the network policy and TikTok process. It fails closed by stopping the phone and enforcer after any failed check.

On worker-2 the script is installed at `/usr/local/bin/omni-phone-a12-up.sh`. The systemd drop-in `/etc/systemd/system/omni-phones.service.d/a12-tiktok.conf` makes it the enabled `omni-phones.service` startup path. The service reached `OMNI_READY=1` after a clean supervised recreation, and TikTok remained alive afterward.

## Current boundary

The phone is at TikTok's sign-in screen; no account credentials were entered or copied. Android 12 currently uses the stock ReDroid product identity. The network and application are operational, while persona/profile restoration remains separate work.
