// Live device video via scrcpy + ffmpeg, written to a file and tailed.
//
// The hub spawns the stream-device.sh wrapper via sudo. The wrapper records
// short scrcpy clips in a loop and appends raw H.264 to an output file (ffmpeg's
// raw-h264 muxer only flushes on EOF, so clips are the reliable unit). The hub
// tails that file and streams new bytes to every viewer over chunked HTTP.
//
// Transport to the browser is chunked HTTP (no WebSocket): the Hub has no
// dependencies beyond the Node standard library, and chunked responses pass
// through the Cloudflare tunnel unchanged.

import { spawn } from 'node:child_process';
import { createReadStream, statSync, unlinkSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const STREAM_SCRIPT = process.env.OMNI_STREAM_SCRIPT || join(here, 'stream-device.sh');
const SUDO_BIN = process.env.OMNI_SUDO_BIN || '/usr/bin/sudo';
const MAX_CONCURRENT = 6;
const TAIL_INTERVAL_MS = 200;

export function createDeviceStream({
  streamScript = STREAM_SCRIPT,
  maxConcurrent = MAX_CONCURRENT,
  spawnProcess = spawn
} = {}) {
  const active = new Map(); // serial -> { child, outFile, viewers:Set, offset, timer }

  function startStream(entry, serial) {
    const outFile = entry.outFile;
    try { unlinkSync(outFile); } catch {}
    // Spawn the wrapper directly as the hub user. scrcpy, ffmpeg, and adb all
    // work as the hub user (no root needed), so no sudo hop is required.
    const child = spawnProcess('bash', [streamScript, serial, '720', '2000000', outFile, '2'], {
      windowsHide: true,
      env: { ...process.env, ADB: process.env.ADB_PATH || 'adb' }
    });
    entry.child = child;
    child.stderr.on('data', () => {});
    child.on('close', () => {
      clearInterval(entry.timer);
      for (const viewer of entry.viewers) { try { viewer.end(); } catch {} }
      entry.viewers.clear();
      active.delete(serial);
      try { unlinkSync(outFile); } catch {}
    });
    child.on('error', () => {
      clearInterval(entry.timer);
      for (const viewer of entry.viewers) { try { viewer.end(); } catch {} }
      entry.viewers.clear();
      active.delete(serial);
      try { unlinkSync(outFile); } catch {}
    });

    // Tail the output file: send new bytes to every viewer as they appear.
    entry.offset = 0;
    entry.timer = setInterval(() => {
      let size = 0;
      try { size = statSync(outFile).size; } catch { return; }
      if (size <= entry.offset) return;
      const stream = createReadStream(outFile, { start: entry.offset, end: size - 1 });
      entry.offset = size;
      for (const viewer of entry.viewers) {
        if (!viewer.writableEnded) stream.pipe(viewer, { end: false });
      }
    }, TAIL_INTERVAL_MS);
  }

  function attach(serial, res, options = {}) {
    const target = String(serial || '').trim();
    if (!target) throw new Error('Choose a device first.');

    let entry = active.get(target);
    if (!entry) {
      if (active.size >= maxConcurrent) throw new Error('Too many device streams are already running.');
      const outFile = `/tmp/omni-out-${target.replace(/[^a-zA-Z0-9]/g, '_')}.h264`;
      entry = { child: null, outFile, viewers: new Set(), offset: 0, timer: null };
      active.set(target, entry);
      startStream(entry, target);
    }

    entry.viewers.add(res);
    const detach = () => {
      entry.viewers.delete(res);
      if (!entry.viewers.size) {
        clearInterval(entry.timer);
        active.delete(target);
        try { entry.child?.kill(); } catch {}
        try { unlinkSync(entry.outFile); } catch {}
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
    for (const [, entry] of active) {
      clearInterval(entry.timer);
      try { entry.child?.kill(); } catch {}
      try { unlinkSync(entry.outFile); } catch {}
    }
    active.clear();
  }

  return { attach, status, stopAll };
}
