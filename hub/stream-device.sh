#!/usr/bin/env bash
# Stream a device screen as raw H.264 Annex-B, appended continuously to a file.
# Usage: stream-device.sh <adb-serial> [max-size] [bit-rate] [out-file] [clip-seconds]
#
# ffmpeg's raw-h264 muxer only flushes on EOF, so this records short clips in a
# loop: scrcpy writes MKV to a FIFO for CLIP seconds, ffmpeg reads it and appends
# the raw H.264 to the output file, then the next clip starts. The hub tails the
# growing file and streams new bytes to viewers. Runs as root (via sudo).

SERIAL="${1:?serial required}"
OUT_FILE="${4:?output file required}"
CLIP="${5:-2}"

ADB=/usr/bin/adb
SCRCPY=/usr/local/bin/scrcpy
FFMPEG=/usr/bin/ffmpeg

"$ADB" -s "$SERIAL" shell input keyevent KEYCODE_WAKEUP 2>/dev/null
"$ADB" -s "$SERIAL" shell svc power stayon true 2>/dev/null

: > "$OUT_FILE"

while true; do
  FIFO=/tmp/omni-fifo-$$.fifo
  rm -f "$FIFO"
  mkfifo "$FIFO"
  chmod 666 "$FIFO"

  # scrcpy records one clip to the FIFO; timeout closes the FIFO at CLIP seconds.
  SDL_VIDEODRIVER=dummy ADB="$ADB" timeout "$CLIP" "$SCRCPY" \
    -s "$SERIAL" --no-window --no-control --no-audio \
    --record "$FIFO" --record-format mkv >/dev/null 2>&1 &
  SCRCPY_PID=$!

  sleep 1

  # ffmpeg reads the clip and APPENDS raw H.264 to the output file.
  "$FFMPEG" -y -f matroska -i "$FIFO" -c:v copy -f h264 - >> "$OUT_FILE" 2>/dev/null

  rm -f "$FIFO"
done
