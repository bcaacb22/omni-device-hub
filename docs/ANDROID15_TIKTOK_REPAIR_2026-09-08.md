# Android 15 TikTok repair — 2026-09-08

Status: unresolved application crash; original Android 15 image restored.

## Current deployed state

- Worker: `35.237.99.252`; phone: `omni-phone-a11`.
- Image: `omni-redroid:15-pixel6`; Android release: 15.
- Original lifecycle supervisor and `omni-ready.sh` retained.
- After rollback, original readiness probe returned `OMNI_READY=1`.
- TikTok 42.4.3 still crashes; infrastructure readiness must not be described as application readiness.

## Experiments and outcomes

1. Original Android 15 renderer: repeatable RenderThread abort.
2. Older ANGLE libraries on Android 15: same abort.
3. Older ANGLE plus matching SwiftShader Vulkan library on Android 15: same abort, independently reproduced on 2026-09-08 at 07:05 UTC with a 10-second process lifetime.
4. Experimental systemd image override retired to `/root/renderer-trial.failed-20260908.conf`. Service restarted with the original image and verified ready.

No experimental graphics libraries remain selected in the active image. Trial images remain available for inspection. The Android 12 workaround remains retired; its data is preserved separately.

## Narrowed failure

A fresh launch on the restored image produced:

```text
D/skia: Could not create EGL image, err = (0x300c)
F/HWUI: Invalid GrBackendTexture. Width==720, height==1280, protected==0
```

`0x300c` is `EGL_BAD_PARAMETER`. The failing operation is EGL native-buffer image import, before Skia's texture binding. Changing renderer library versions did not resolve it. The rejected parameter or native buffer descriptor has not yet been established; no source-level fix is validated.

Relevant source: https://skia.googlesource.com/skia/+/668e700e849f/src/gpu/ganesh/gl/AHardwareBufferGL.cpp (native-buffer import and EGL error path). Android's subsequent fatal check: https://android.googlesource.com/platform/frameworks/base/+/android-15.0.0_r3/libs/hwui/AutoBackendTextureRelease.cpp.

## Remaining acceptance

Identify the rejected native-buffer parameter and implement a compatible import path. Then verify repeated launches, sustained video, capture and touch, followed by the original egress checks. No account login or message synchronization has been validated on this vessel.
