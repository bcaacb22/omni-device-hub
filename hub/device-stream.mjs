// Live device video via scrcpy + ffmpeg, spawned directly by the hub.
//
// The hub runs scrcpy (writes MKV to a FIFO) and ffmpeg (reads the FIFO, writes
// raw H.264 to a file) itself — no sudo, no wrapper script. Both run as the hub
// user, which is proven to work. ffmpeg's raw-h264 muxer only flushes on EOF, so
// the hub records short clips in a loop, appending raw H.264 to an output file,
// and tails that file to every viewer.
//
// Transport to the browser is chunked HTTP (no WebSocket): the Hub has no
// dependencies beyond the Node standard library, and chunked responses pass
// through the Cloudflare tunnel unchanged.

import { spawn, execSync } from 'node:child_process';
import { createReadStream, createWriteStream, statSync, unlinkSync, existsSync } from 'node:fs';

const SCRPCY_BIN = process.env.OMNI_SCRCPY_BIN || 'scrcpy';
const FFMPEG_BIN = process.env.OMNI_FFMPEG_BIN || 'ffmpeg';
const ADB_BIN = process.env.ADB_PATH || 'adb';
const MAX_CONCURRENT = 6;
const CLIP_SECONDS = 2;
const TAIL_INTERVAL_MS = 200;

function mkfifo(path) {
  if (existsSync(path)) { try { unlinkSync(path); } catch {} }
  execSync(`mkfifo ${path}`, { timeout: 5000 });
}

export function createDeviceStream({
  scrcpyBin = SCRPCY_BIN,
  ffmpegBin = FFMPEG_BIN,
  adbBin = ADB_BIN,
  maxConcurrent = MAX_CONCURRENT,
  spawnProcess = spawn
} = {}) {
  const active = new Map(); // serial -> { outFile, viewers:Set, offset, timer, running }

  function recordClip(entry, serial, fifo) {
    // scrcpy records one clip to the FIFO; timeout closes the FIFO at CLIP seconds.
    const scrcpy = spawnProcess(scrcpyBin, [
      '-s', serial, '--no-window', '--no-control', '--no-audio',
      '--record', fifo, '--record-format', 'mkv'
    ], { env: { ...process.env, SDL_VIDEODRIVER: 'dummy', ADB: adbBin }, windowsHide: true });
    scrcpy.stderr.on('data', () => {});
    // Kill scrcpy after CLIP seconds so the FIFO closes and ffmpeg sees EOF.
    const killTimer = setTimeout(() => { try { scrcpy.kill(); } catch {} }, CLIP_SECONDS * 1000);

    // ffmpeg reads the clip and writes raw H.264 to stdout; append it to the
    // output file so the hub can tail a continuously-growing file.
    const ffmpeg = spawnProcess(ffmpegBin, [
      '-y', '-f', 'matroska', '-i', fifo, '-c:v', 'copy', '-f', 'h264', '-'
    ], { env: { ...process.env }, windowsHide: true });
    ffmpeg.stderr.on('data', () => {});
    const append = createWriteStream(entry.outFile, { flags: 'a' });
    ffmpeg.stdout.pipe(append);

    ffmpeg.on('close', () => {
      clearTimeout(killTimer);
      if (entry.running) recordClip(entry, serial, fifo); // next clip
    });
    ffmpeg.on('error', () => { clearTimeout(killTimer); stopStream(entry); });
    scrcpy.on('error', () => { clearTimeout(killTimer); });
  }

  function startStream(entry, serial) {
    const fifo = `/tmp/omni-fifo-${serial.replace(/[^a-zA-Z0-9]/g, '_')}.fifo`;
    entry.fifo = fifo;
    try { mkfifo(fifo); } catch {}
    // Wake the screen.
    try { spawnProcess(adbBin, ['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_WAKEUP'], { env: { ...process.env, ADB: adbBin } }); } catch {}
    try { spawnProcess(adbBin, ['-s', serial, 'shell', 'svc', 'power', 'stayon', 'true'], { env: { ...process.env, ADB: adbBin } }); } catch {}
    entry.running = true;
    entry.offset = 0;
    recordClip(entry, serial, fifo);

    // Tail the output file: send new bytes to every viewer as they appear.
    entry.timer = setInterval(() => {
      let size = 0;
      try { size = statSync(entry.outFile).size; } catch { return; }
      if (size <= entry.offset) return;
      const stream = createReadStream(entry.outFile, { start: entry.offset, end: size - 1 });
      entry.offset = size;
      for (const viewer of entry.viewers) {
        if (!viewer.writableEnded) stream.pipe(viewer, { end: false });
      }
    }, TAIL_INTERVAL_MS);
  }

  function stopStream(entry) {
    entry.running = false;
    clearInterval(entry.timer);
    try { unlinkSync(entry.fifo); } catch {}
    try { unlinkSync(entry.outFile); } catch {}
  }

  function attach(serial, res, options = {}) {
    const target = String(serial || '').trim();
    if (!target) throw new Error('Choose a device first.');

    let entry = active.get(target);
    if (!entry) {
      if (active.size >= maxConcurrent) throw new Error('Too many device streams are already running.');
      const outFile = `/tmp/omni-out-${target.replace(/[^a-zA-Z0-9]/g, '_')}.h264`;
      try { unlinkSync(outFile); } catch {}
      entry = { outFile, fifo: null, viewers: new Set(), offset: 0, timer: null, running: false };
      active.set(target, entry);
      startStream(entry, target);
    }

    entry.viewers.add(res);
    const detach = () => {
      entry.viewers.delete(res);
      if (!entry.viewers.size) {
        stopStream(entry);
        active.delete(target);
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
    for (const [, entry] of active) stopStream(entry);
    active.clear();
  }

  return { attach, status, stopAll };
}
