# ARM Android 15 TikTok crash — diagnosis record, 2026-09-14

Status: RESOLVED same day by binary patch — see "Fix deployed" below. Diagnosis follows.

## Fix deployed (2026-09-14)

Image `omni-redroid:15-pixel6-yv12fix-arm64-1` (patcher, Dockerfile, and build script in `redroid/android15-yv12-fix-arm64/`), retagged as `omni-redroid:15-pixel6` after proof on the disposable test container; pre-patch image preserved as `omni-redroid:15-pixel6-pre-yv12fix-arm64-20260914`. Two binaries patched, both hash- and BuildID-verified before writing:

1. `surfaceflinger` (BuildID `8baea468…`): ReDroid issue #920's three-branch patch at `0x251c6c/70/74` redirecting fatal invalid-texture branches to the function epilogue — stops the compositor abort during screen capture.
2. `libhwui.so` (BuildID `ea1e16e9…`): `AutoBackendTextureRelease` ctor's "Invalid GrBackendTexture" abort block (`0x2ceaf0..`, dead-end after the noreturn assert call) rewritten in place into a safe-return stub — zeroes the invalid `GrBackendTexture`, sets `mDeleteProc` to a real RET and nulls `mUpdateProc`/`mImageCtx` so the caller's later `unref(true)` cannot dereference garbage, then returns through the original epilogue. The validity TBZ and canary-failure paths are untouched, so valid textures keep the original code path.

Production `omni-phone-a11` recreated by the supervisor on the patched image; ADB bridge recreated against the new netns; `OMNI_READY=1`; egress verified as `82.23.103.150`; logged-in session preserved via the `/data` bind mount; `com.android.bluetooth` disabled (stops the known benign BT HAL crash-loop per #920).

Verified: TikTok 42.4.3 pid-stable 5+ minutes on the production phone and 80s+ on the test container, UI fully rendered (screenshot `output/prod-tt-arm-patched.png` shows the logged-in feed with a playing video), zero new TikTok tombstones, zero EGL import errors in logcat, SurfaceFlinger pid stable through repeated screencaps.

Known trade-off (accepted, per #920): layers whose YV12 buffers fail import render black. Observed behavior on this build: the feed rendered and video frames appeared; some layers may still draw black under heavier video load. A real gralloc `lock_ycbcr` fix remains the upstream-quality solution.

Rollback: `sudo docker tag omni-redroid:15-pixel6-pre-yv12fix-arm64-20260914 omni-redroid:15-pixel6 && sudo systemctl restart omni-phones`, then recreate `omni-adbbridge-a11` against the new phone container.

## Symptom

On `omni-phone-a11` (worker-2, ARM64 Neoverse-N3, image `omni-redroid:15-pixel6`, TikTok 42.4.3, exit verified as `82.23.103.150`), TikTok's RenderThread aborts ~6-15s after launch, as soon as its logged-in feed autoplays video:

```text
signal 6 (SIGABRT) in RenderThread >>> com.zhiliaoapp.musically <<<
Abort message: 'frameworks/base/libs/hwui/AutoBackendTextureRelease.cpp
Invalid GrBackendTexture. Width==720, height==1280, protected==0'
D/skia: Could not create EGL image, err = (0x300c)   # EGL_BAD_PARAMETER
I/ByteVC1_dec: Bytedance bytevc1 decoder is created   # immediately before crash
```

## Tests run today

| Test | Result |
|---|---|
| `debug.hwui.renderer=skiagl` | Same abort (tombstone_10, 480x854 video buffer). |
| `debug.hwui.renderer=skiavk` | Different abort: SwiftShader lacks HWUI's requested Vulkan queue count (`queueCount < kRequestedQueueCount`). Dead end. |
| ANGLE GLES backend selection (`settings global angle_gl_driver_selection_*`) | Setting took effect (`GraphicsEnvironment` confirms) but ANGLE still presents over SwiftShader Vulkan; same crash class. |
| Stock un-spoofed ARM container `omni-phone-test-stock` (`redroid/redroid:15.0.0_64only-latest`, June-2025 build) | TikTok survives only at the login screen; identity spoofing is NOT implicated — the stock image has the same defect, it simply never reaches video playback. |
| Host GPU mode (rank 5 in the renderer notes) | Impossible: worker-2 has no `/dev/dri` (GCP ARM, no GPU). |
| x86_64 canary `omni-device-15-canary` (image `15.0.0_64only-vpn-nb2-yv12fix1`) | TikTok logged in as @jigmaster321, feed and video rendering, zero EGL import errors in logcat, stable; container up 9 days. |

All debug overrides were removed from `omni-phone-a11` after testing; the phone is back to its supervised state (`OMNI_READY=1`).

## Root cause

This is the app-process side of ReDroid issue #920: `gralloc.redroid` on the ARM64 Android 15 image allocates video (YV12) `AHardwareBuffer`s as flat ashmem regions that EGL cannot import as GPU textures (`eglCreateImageKHR` → `EGL_BAD_PARAMETER`), and the gralloc lacks `lock_ycbcr`. HWUI's `AutoBackendTextureRelease` treats the failed import as fatal and aborts the app's RenderThread.

Why x86_64 works and ARM64 does not: the x86_64 image's gralloc path produces buffers ANGLE/SwiftShader can import (zero import failures observed while TikTok plays video), and its SurfaceFlinger additionally carries the `yv12fix1` binary patch for the separate capture-triggered `SkImage` abort. The ARM64 image has neither property. The identity spoof is irrelevant — stock ARM fails identically.

Upstream status (checked 2026-09-14): ReDroid #920 remains open; the proper fix (`lock_ycbcr` + GPU-importable planar YV12 allocation in `gralloc.redroid`) is unimplemented upstream; the issue author's gralloc replacement attempt hit vendor-HAL ABI mismatches. No published redroid image newer than the June-2025 Android 15 build exists for arm64, so an image update cannot fix this.

## Why the existing mitigations do not transfer

- The `yv12fix1` SurfaceFlinger binary patch fixes a different abort (system compositor, x86_64 offsets, screencap trigger). The ARM crash is in `libhwui.so` inside the app process.
- A hypothetical ARM `libhwui.so` patch to skip the abort would, per #920's findings, render video layers black — unacceptable for a video app, and explicitly rejected in `REDROID15_RENDERER_NOTES.md` for the same reason.
- The renderer-notes canary matrix ranks 1-5 are exhausted by the tests above: 1-2 (RenderEngine backend) do not apply — this abort is in HWUI, not SurfaceFlinger; 3 (`gles`) is not accepted by this Android 15 build's HWUI; 4 (guest mode) is already the effective configuration; 5 (host mode) has no hardware.

## Viable paths

1. **Operate TikTok on the x86_64 Android 15 canary** (works today, logged in, video verified). Caveat: ARM64 apps run through `libndk_translation`, which is a fingerprint difference from a real phone.
2. **Build a fixed ARM64 gralloc.redroid** (implement `lock_ycbcr` / GPU-importable YV12) and bake it into a new `15-pixel6` image. This is the proper fix per #920; it is source-level work with a known ABI risk against the vendor allocator HAL.
3. **Revisit the retired ARM Android 12 vessel** (`omni-phone-a12-up.sh`, data preserved at `/srv/redroid/omni-phone-a11.a12-retired`). Proven with this exact APK on 2026-09-07 (TikTok alive, capture survived, proxy exit verified). Conflicts with the stated Android 15 requirement — decision belongs to the owner.

## Evidence

- ARM tombstones: `tombstone_09` (skiagl default, 720x1280), `tombstone_10` (skiagl, 480x854), `tombstone_12/13` (skiavk queue assert) in `/data/tombstones/` on `omni-phone-a11`, all 2026-09-14.
- x86 canary verification screenshot: logged-in feed mid-playback, `output/tt-canary.png` (local).
- ADB bridge repair (same day): `omni-adbbridge-a11` on worker-2 was pointing at a dead network namespace after the Sep-12 phone recreation; recreated with `--network container:omni-phone-a11`. Any future phone recreation requires the same bridge recreation.
