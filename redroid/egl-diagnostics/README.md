# Native-buffer import diagnostics

Status: source patch prepared; not compiled or deployed. This is diagnostic instrumentation, not a crash fix.

Apply `native-buffer-import.patch` within the matching Android 15 `external/skia` checkout after checking its context with `git apply --check`. It targets `src/gpu/ganesh/gl/AHardwareBufferGL.cpp`. The reference source is https://skia.googlesource.com/skia/+/668e700e849f/src/gpu/ganesh/gl/AHardwareBufferGL.cpp. The deployed image's exact source revision must be established before building; this reference revision is not asserted to match the image.

The failure branch captures the EGL error once, then describes the AHardwareBuffer. It logs dimensions, layers, format, usage, stride, sampled/protected flags, client/display presence and import options. It does not modify the descriptor, log pixels or handles, suppress the failure, or introduce a fallback.

Compile the matching Android 15 framework target with its existing product configuration. Determine whether the changed Skia object is linked into libhwui or a shared dependency from the build outputs, and package the corresponding artifacts into a separate diagnostic image. Do not install libraries from an unrelated Android release. Retain the original image and safety supervisor. After a guarded launch, collect `OMNI_EGL_IMPORT_FAILURE` records and the adjacent driver errors.

Allocation support and EGL import support are distinct. Descriptor usage bits describe the allocation contract; appending GPU usage after allocation cannot retrofit compatible storage. Do not strip vendor bits without identifying their semantics. A CPU upload path requires CPU-readable memory, acquire/release synchronization, plane/row stride handling, YUV-to-RGB conversion where applicable, and explicit color-space handling. Protected buffers must never enter such a fallback. A CPU upload is a copy and needs performance validation.

Next decision depends on the captured format and driver rejection. A missing GPU usage bit is only a hypothesis until observed. Test a proposed fix against repeated launch, real video playback, capture, touch, original egress checks and restart before claiming operational readiness.
