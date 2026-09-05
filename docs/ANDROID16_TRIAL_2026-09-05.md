# ReDroid Android 16 Trial — 2026-09-05

Bounded test-bed trial on `omni-android-worker-1`. No production device, profile, assignment, or the Hub was touched; the parked Android 15 canary container was stopped for the duration and restarted afterwards.

## Result: not viable on this host

Android 16 (`redroid/redroid:16.0.0_64only-latest` plus our VPN overlay and an API 36 ARM translator) reaches zygote but never completes boot. Its display server crash-loops from the first frame:

```
surfaceflinger  F  Abort message: 'output buffer not gpu writeable'
                   SkiaRenderEngine::drawLayersInternal <- RenderEngine::drawLayers <- skia::drawHolePunchLayer
gralloc         E  couldn't create ashmem (Unknown error -2)
gralloc         E  gralloc failed err=No such file or directory
```

ReDroid 16's software graphics allocator (`gralloc.redroid`) still allocates through ashmem, which the VM's Ubuntu 24.04 kernel does not provide. Every buffer allocation fails, the compositor cannot get a GPU-writeable output buffer, aborts, restarts, and `sys.boot_completed` never becomes 1. `androidboot.use_memfd=1` was set and does not change this. There is no host GPU render node on this GCP machine type, so host GPU mode is not an alternative.

This is the same allocator family as the Android 15 canary's screen-capture crash (`renderScreenImpl` Skia texture import), now fatal at boot rather than on capture.

## What worked and is banked

| Step | Outcome |
|---|---|
| Google API 36 x86_64 Google-APIs system image (`x86_64-36_r07.zip`, 1.9 GB) | downloaded from Google's SDK repository |
| Image layout | GPT disk with a `super` partition; carved by sector, unpacked with the same `lpunpack` used for API 35; system partition is ext4 |
| ARM translator extraction | 89 files: `libndk_translation.so`, `ndk_translation.rc`, `bin/arm64/linker64`, arm64 runtime libraries, binfmt_misc entries, ARM ld/cpuinfo configs |
| Artifact kept on the VM | `/srv/redroid/native-bridge/api36-r07/libndk_translation-api36-r07.tar` with `.sha256` and `.manifest`, plus this trial's log |
| Image build | `omni-redroid:16.0.0_64only-vpn-nb1` built and kept (stock 16 + VPN overlay + translator) |
| VPN overlay on 16 | applied: `/dev/tun` symlink present, `rp_filter` 0 |
| Boot | zygote and adbd up; surfaceflinger restarting; boot never completes |
| Translator under Android 16 | untested (boot never completed) |
| Screen-capture crash test | not reached |

The 1.9 GB image, unpacked partitions, and extracted tree were deleted after the tar was produced. The trial container and its data directory were removed.

## What would change the answer

- A ReDroid 16 release whose `gralloc.redroid` allocates through memfd or dma-buf instead of ashmem, or a host kernel that provides `ashmem_linux` (not available on the stock GCP Ubuntu kernel).
- A host with a real DRM render node, allowing ReDroid's host GPU mode; not offered on this VM family.
- An ARM64 VM running the native ARM ReDroid image, which removes the translator entirely; the allocator behavior on ARM64 Android 15 is reported with the same crash class, so it would still need verification.

## Decision

Production TikTok and Instagram work stays on Android 12, where all flows are proven. The Android 15 canary remains a parked test bed. Revisit 16 only when a ReDroid release note or the upstream tracker shows the allocator change above.
