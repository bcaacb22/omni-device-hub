# ARM64 (Google Axion) ReDroid Trial — 2026-09-05

Test-bed only. No production device, profile, assignment, or the Hub was touched. Run on a throwaway sandbox VM in a different zone from production.

## Headline

**Native ARM64 removes both problems that have cost us the most time: the ARM translator and the screen-capture crash.**

| | x86_64 worker (production) | ARM64 sandbox |
|---|---|---|
| Android 12 | works, needs baked translator | boots in **6s**, stock image, no translator |
| Android 15 | needs custom translator image; **compositor dies on screen capture** | boots in **15s**, stock image, **80 captures, 0 crashes** |
| Android 16 | crash-loops at boot | crash-loops at boot (identical) |
| TikTok 42.4.3 | ARM app via translation layer | installs and runs **natively** (`primaryCpuAbi=arm64-v8a`) |

## Sandbox

| Item | Value |
|---|---|
| Instance | `omni-arm-sandbox`, zone `us-central1-f`, project `project-23e647c6-9f3e-44dd-bd5` |
| Machine | `n4a-standard-4` (Google Axion), 4 vCPU, 16 GB RAM, 60 GB disk |
| OS | Ubuntu 24.04.4 LTS ARM64, kernel `6.17.0-1022-gcp` |
| External IP | `34.27.96.9` |

The instance you created (`instance-20260905-091909`) was Debian 13, whose cloud kernel ships with `CONFIG_ANDROID_BINDER_IPC` disabled and no binder module. ReDroid needs binder from the host kernel, so Debian cannot run it without custom kernel work. It was deleted and recreated on Ubuntu, which ships binder in `linux-modules-extra`, exactly as the production worker does.

Setup was three commands: install `linux-modules-extra-$(uname -r)`, `modprobe binder_linux devices="binder,hwbinder,vndbinder"`, mount binderfs. Then Docker.

## Results

### 1. No translator needed

TikTok 42.4.3 (the same archived build production runs) installed on stock `redroid/redroid:15.0.0_64only-latest` and reports `primaryCpuAbi=arm64-v8a`. The app is ARM; the host is ARM; nothing translates. On x86 this requires extracting `libndk_translation` from Google's emulator system image and baking a custom image per Android version, which is the work that blocked Android 16.

### 2. The capture crash does not occur

Two soaks with TikTok in the foreground:

- 20 captures at 5s intervals: 20 good PNGs, 0 compositor restarts.
- 40 captures at 3s intervals with UI churn (swipes, taps, back, relaunch): 40 good PNGs, 0 compositor restarts.

Total 80 captures, zero `output buffer not gpu writeable` aborts, zero gralloc errors, surfaceflinger uptime unbroken at 11 minutes.

The x86 Android 15 canary aborts on **the first capture** with video on screen and restarts Android's userspace roughly every eight minutes under automation.

**Caveat, stated plainly:** the ARM captures ran against TikTok's login screen and its animated shell, not a logged-in feed with sustained video playback. No account was logged in on the sandbox. The x86 failure did reproduce on static profile and chat screens too, so the comparison is meaningful, but a logged-in video soak on ARM has not been run.

### 3. Android 16 is a ReDroid defect, not an x86 one

ARM Android 16 fails exactly as x86 did: surfaceflinger crash-loops with `output buffer not gpu writeable`, `MemoryHeapBase: error creating ashmem region`, six restarts, boot never completes. This closes the Android 16 question: it is not worth revisiting until ReDroid changes its allocator. The API 36 translator we extracted stays banked but is not the blocker.

### 4. Capacity

With two Androids running: 2.3 GB of 16 GB used, load 0.27 on 4 vCPU. Android 15 idles at 1.5 GB, Android 12 at 0.5 GB. Production's `e2-standard-2` (2 vCPU, 8 GB) is at roughly 1.4 GB free with three Androids and is the reason we cap at three. This machine would comfortably hold six to eight.

## What this would mean for production

Moving the fleet to Axion ARM would:

- Delete the custom-image pipeline: no translator extraction, no per-version image builds, stock ReDroid images.
- Unblock the supervised-login live view and capture-based automation on Android 15.
- Roughly double per-VM device capacity at similar cost.
- Let profiles run on the same architecture as the DuoPlus phones they were extracted from, which is ARM.

It is not free. The migration would need: profile data portability checked (the extracted app data came from ARM DuoPlus phones, so this likely helps rather than hurts), Super Proxy verified on ARM, the VPN overlay and guards re-proven, and a full acceptance pass per device. Production is currently stable and proven on x86 Android 12; nothing about this trial forces a move today.

## Recommendation

Treat this as a validated migration target, not an emergency. Finish the revenue items first (external-recipient reply, Instagram). Then plan an ARM migration as a deliberate project with its own acceptance record, starting by loading one real profile onto an ARM container and proving login, inbox read, reply send, and egress lockdown.

## Sandbox state

Left running with containers `arm-test` (Android 12) and `arm-15` (Android 15, TikTok installed, not logged in). Delete with:

```
gcloud compute instances delete omni-arm-sandbox --zone=us-central1-f --project=project-23e647c6-9f3e-44dd-bd5
```

It bills while it runs.
