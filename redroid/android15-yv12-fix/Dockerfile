ARG BASE_IMAGE=omni-redroid:15.0.0_64only-vpn-nb2
FROM ${BASE_IMAGE}

COPY surfaceflinger.patched /system/bin/surfaceflinger

LABEL com.realomni.android15-yv12-workaround="surfaceflinger-nonfatal-invalid-texture" \
      com.realomni.android15-yv12-build-id="d3155959888e5bc33c29110df92d9cbe"
