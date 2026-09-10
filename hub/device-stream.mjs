// Live device video.
//
// The old console fetched a full PNG screenshot per frame (~1.3MB, on demand or
// every 30s). That is a slideshow, not a screen, and it is why the phone console
// felt unusable.
//
// This streams real H.264 instead, using Android's built-in screenrecord:
//   adb exec-out screenrecord --output-format=h264 -
// which emits an Annex-B elementary stream the browser decodes with WebCodecs.
// scrcpy was tried first and its capture thread hangs on ReDroid producing no
// frames at all, so the built-in encoder is the one that actually works here.
//
// Transport is chunked HTTP rather than a WebSocket: the Hub has no dependencies
// beyond the Node standard library, and chunked responses pass through the
// Cloudflare tunnel unchanged.

import { spawn } from 'node:child_process';

// screenrecord refuses to run longer than 180s, so a long viewing session is a
// chain of segments. Each new segment starts with its own SPS/PPS + IDR, so the
// decoder recovers without any special handling.
const SEGMENT_SECONDS = 170;
const MAX_CONCURRENT = 6;

export function createDeviceStream({
  adbPath = process.env.ADB_PATH || 'adb',
  spawnProcess = spawn,
  segmentSeconds = SEGMENT_SECONDS,
  maxConcurrent = MAX_CONCURRENT
} = {}) {
  const active = new Map(); // serial -> { child, viewers:Set }

  function buildArgs(serial, { width, height, bitRate }) {
    const size = Number.isInteger(width) && Number.isInteger(height) ? `${width}x${height}` : null;
    return [
      '-s', serial, 'exec-out', 'screenrecord',
      '--output-format=h264',
      ...(size ? [`--size=${size}`] : []),
      `--bit-rate=${Number.isInteger(bitRate) ? bitRate : 2000000}`,
      `--time-limit=${segmentSeconds}`,
      '-'
    ];
  }

  function startSegment(entry, serial, options) {
    const child = spawnProcess(adbPath, buildArgs(serial, options), { windowsHide: true });
    entry.child = child;
    child.stdout.on('data', chunk => {
      for (const viewer of entry.viewers) {
        // Never let one stalled viewer apply backpressure to the device stream or
        // to the other viewers; drop for that viewer instead.
        if (!viewer.writableEnded) viewer.write(chunk);
      }
    });
    child.stderr.on('data', () => {});
    child.on('close', () => {
      if (!entry.viewers.size) { active.delete(serial); return; }
      // Segment hit the time limit. Immediately start the next one so the view
      // keeps running; the fresh SPS/PPS lets the decoder pick straight back up.
      startSegment(entry, serial, options);
    });
    child.on('error', () => {
      for (const viewer of entry.viewers) { try { viewer.end(); } catch {} }
      entry.viewers.clear();
      active.delete(serial);
    });
  }

  // One capture per device no matter how many people are watching it, which is
  // what makes a grid of live tiles affordable.
  function attach(serial, res, options = {}) {
    const target = String(serial || '').trim();
    if (!target) throw new Error('Choose a device first.');
    let entry = active.get(target);
    if (!entry) {
      if (active.size >= maxConcurrent) throw new Error('Too many device streams are already running.');
      entry = { child: null, viewers: new Set() };
      active.set(target, entry);
      startSegment(entry, target, options);
    }
    entry.viewers.add(res);
    const detach = () => {
      entry.viewers.delete(res);
      if (!entry.viewers.size) {
        active.delete(target);
        try { entry.child?.kill(); } catch {}
      }
    };
    res.on('close', detach);
    res.on('error', detach);
    return detach;
  }

  function status() {
    return [...active.entries()].map(([serial, entry]) => ({ serial, viewers: entry.viewers.size }));
  }

  function stopAll() {
    for (const [, entry] of active) { try { entry.child?.kill(); } catch {} }
    active.clear();
  }

  return { attach, status, stopAll };
}
