ARG BASE_IMAGE=omni-redroid:15-pixel6
FROM ${BASE_IMAGE}

COPY surfaceflinger.patched /system/bin/surfaceflinger
COPY libhwui.patched /system/lib64/libhwui.so

LABEL com.realomni.android15-yv12-workaround-arm64="nonfatal-invalid-texture-sf-and-hwui" \
      com.realomni.sf-build-id="8baea468e0e28cc452a0dd28edea7b19" \
      com.realomni.hwui-build-id="ea1e16e9ac3b3496d084b1cf16e570f7"
