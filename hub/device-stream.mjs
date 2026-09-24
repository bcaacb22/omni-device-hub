// scrcpy frame headers are consumed here, leaving one raw Annex-B encoded
// packet per binary WebSocket message. Retaining access-unit boundaries lets
// browsers display the final frame even when the Android screen becomes idle.
// The readiness byte proves Android accepted adb's forwarded connection.

import { spawn } from 'node:child_process';
import { createConnection, createServer as createNetServer } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { isUtf8 } from 'node:buffer';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const SCRCPY_JAR = process.env.OMNI_SCRCPY_JAR || '/usr/local/share/scrcpy/scrcpy-server.jar';
const SCRCPY_VERSION = process.env.OMNI_SCRCPY_VERSION || '4.0';
const MAX_CONCURRENT = 6;
const KEEPALIVE_MS = 20000;
// A viewer that cannot keep up gets dropped instead of growing memory or
// falling further behind live: this is a control surface, not a video player.
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const GOP_CACHE_MAX_BYTES = MAX_BUFFERED_BYTES - 10;
const GOP_CACHE_MAX_CHUNKS = 4096;
const CONNECT_RETRIES = 20;
const CONNECT_RETRY_DELAY_MS = 250;
const CONNECT_TIMEOUT_MS = 1000;
const MAX_DIAGNOSTIC_BYTES = 8192;

function wsAccept(key) {
  return createHash('sha1').update(key + WS_GUID).digest('base64');
}

function binaryFrame(payload) {
  const header = Buffer.alloc(payload.length < 126 ? 2 : payload.length < 65536 ? 4 : 10);
  header[0] = 0x82; // FIN | binary
  if (payload.length < 126) header[1] = payload.length;
  else if (payload.length < 65536) { header[1] = 126; header.writeUInt16BE(payload.length, 2); }
  else { header[1] = 127; header.writeBigUInt64BE(BigInt(payload.length), 2); }
  return Buffer.concat([header, payload]);
}

function pingFrame() {
  return Buffer.from([0x89, 0x00]);
}

function closeFrame(code) {
  const frame = Buffer.alloc(4);
  frame[0] = 0x88; frame[1] = 2; frame.writeUInt16BE(code, 2);
  return frame;
}

function defaultAllocatePort() {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

export function createDeviceStream({
  adbPath = process.env.ADB_PATH || 'adb',
  jarPath = SCRCPY_JAR,
  maxConcurrent = MAX_CONCURRENT,
  spawnProcess = spawn,
  connectTcp = createConnection,
  allocatePort = defaultAllocatePort
} = {}) {
  const active = new Map(); // serial -> entry
  const retiring = new Map(); // serial -> completed device-side teardown

  const reservedPorts = new Set();

  function adb(serial, args, signal, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new Error('Stream stopped.')); return; }
      const child = spawnProcess(adbPath, ['-s', serial, ...args], { windowsHide: true });
      let stderr = '';
      let timedOut = false;
      const kill = () => { try { child.kill('SIGKILL'); } catch {} };
      const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
      signal?.addEventListener('abort', kill, { once: true });
      child.stderr?.on('data', d => { stderr = (stderr + d).slice(-MAX_DIAGNOSTIC_BYTES); });
      const finish = (error) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', kill);
        if (error) reject(error); else resolve();
      };
      child.once('close', code => {
        if (signal?.aborted) finish(new Error('Stream stopped.'));
        else if (timedOut) finish(new Error(`adb ${args[0]} timed out.`));
        else if (code === 0) finish();
        else finish(new Error(stderr.trim() || `adb ${args[0]} failed (exit ${code}).`));
      });
      child.once('error', finish);
    });
  }

  function ensureActive(entry) {
    if (entry.stopping) throw new Error('Stream stopped.');
  }

  function retryDelay(entry) {
    return new Promise((resolve, reject) => {
      const signal = entry.abort.signal;
      const cancel = () => {
        clearTimeout(timer);
        reject(new Error('Stream stopped.'));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', cancel);
        resolve();
      }, CONNECT_RETRY_DELAY_MS);
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
    });
  }

  function connectVideo(entry) {
    return new Promise((resolve, reject) => {
      const socket = connectTcp({ host: '127.0.0.1', port: entry.port });
      entry.upstream = socket;
      let ready = false;
      let finished = false;
      const header = Buffer.alloc(12);
      let headerBytes = 0;
      let packet = null;
      let packetBytes = 0;
      let flags = 0;
      const signal = entry.abort.signal;
      const timer = setTimeout(() => fail(new Error('Timed out waiting for scrcpy readiness byte.')), CONNECT_TIMEOUT_MS);
      const cancel = () => fail(new Error('Stream stopped.'));
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
      };
      const fail = error => {
        if (finished) return;
        finished = true;
        cleanup();
        socket.destroy();
        if (ready) teardown(entry, error.message);
        else reject(error);
      };
      socket.on('error', fail);
      socket.on('end', () => fail(new Error('Device video connection ended.')));
      socket.on('close', () => fail(new Error('Device video connection closed.')));
      socket.on('data', chunk => {
        if (finished || entry.stopping || !chunk.length) return;
        if (!ready) {
          if (chunk[0] !== 0) { fail(new Error('Invalid scrcpy readiness byte.')); return; }
          ready = true;
          entry.ready = true;
          // A control socket gives scrcpy an EOF reader even on a static
          // screen, so closing the viewer reliably stops Android's encoder.
          entry.control = connectTcp({ host: '127.0.0.1', port: entry.port });
          entry.control.on('error', error => teardown(entry, error.message));
          entry.control.on('close', () => { if (!entry.stopping) teardown(entry, 'Device control connection closed.'); });
          entry.control.resume?.();
          cleanup();
          resolve();
          chunk = chunk.subarray(1);
        }
        // scrcpy 4.0: 64-bit PTS/flags, then unsigned 32-bit payload length.
        // raw_stream disables codec/session metadata, not this explicit override.
        let offset = 0;
        while (offset < chunk.length && !entry.stopping) {
          if (!packet) {
            const count = Math.min(12 - headerBytes, chunk.length - offset);
            chunk.copy(header, headerBytes, offset, offset + count);
            headerBytes += count;
            offset += count;
            if (headerBytes !== 12) break;
            const length = header.readUInt32BE(8);
            flags = header[0];
            if (!length || length > GOP_CACHE_MAX_BYTES || (flags & 0x80)) {
              fail(new Error(`Invalid scrcpy video packet (length ${length}, flags ${flags}).`));
              return;
            }
            packet = Buffer.allocUnsafe(length);
            packetBytes = 0;
            headerBytes = 0;
          }
          const count = Math.min(packet.length - packetBytes, chunk.length - offset);
          chunk.copy(packet, packetBytes, offset, offset + count);
          packetBytes += count;
          offset += count;
          if (packetBytes === packet.length) {
            broadcast(entry, packet, Boolean(flags & 0x40), Boolean(flags & 0x20));
            packet = null;
          }
        }
      });
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
    });
  }

  async function startStream(entry, options) {
    const { serial } = entry;
    try {
      const previous = retiring.get(serial);
      if (previous) await previous;
      ensureActive(entry);
      // Isolate pushes/cleanup from other scrcpy clients on this phone.
      const scid = (randomBytes(4).readUInt32BE() & 0x7fffffff).toString(16).padStart(8, '0');
      entry.jar = `/data/local/tmp/omni-scrcpy-${scid}.jar`;
      await adb(serial, ['push', jarPath, entry.jar], entry.abort.signal);
      ensureActive(entry);
      let port;
      do {
        port = await allocatePort();
        ensureActive(entry);
      } while (reservedPorts.has(port));
      reservedPorts.add(port);
      entry.port = port;
      await adb(serial, ['forward', `tcp:${port}`, `localabstract:scrcpy_${scid}`], entry.abort.signal);
      ensureActive(entry);
      const serverArgs = [
        `scid=${scid}`, 'log_level=info', 'tunnel_forward=true', 'raw_stream=true',
        'send_dummy_byte=true', 'send_frame_meta=true',
        'video=true', 'audio=false', 'control=true', 'clipboard_autosync=false', 'power_on=false', 'cleanup=true',
        `max_size=${options.maxSize}`, `video_bit_rate=${options.bitrate}`, 'max_fps=30'
      ];
      entry.child = spawnProcess(adbPath, ['-s', serial, 'shell',
        `CLASSPATH=${entry.jar} app_process / com.genymobile.scrcpy.Server ${SCRCPY_VERSION} ${serverArgs.join(' ')}`],
        { windowsHide: true });
      const diagnostic = data => { entry.diagnostic = (entry.diagnostic + data).slice(-MAX_DIAGNOSTIC_BYTES); };
      entry.child.stdout?.on('data', diagnostic);
      entry.child.stderr?.on('data', diagnostic);
      entry.child.once('close', (code, signal) => {
        entry.child = null;
        teardown(entry, `scrcpy exited (code ${code}, signal ${signal || 'none'}).`);
      });
      entry.child.once('error', error => teardown(entry, error.message));

      let failure;
      for (let attempt = 0; attempt < CONNECT_RETRIES; attempt += 1) {
        ensureActive(entry);
        try { await connectVideo(entry); return; }
        catch (error) { failure = error; }
        ensureActive(entry);
        if (attempt + 1 < CONNECT_RETRIES) await retryDelay(entry);
      }
      throw failure;
    } catch (error) {
      teardown(entry, error.message);
    }
  }

  function sendGopCache(entry, viewer) {
    if (!entry.gopBytes) return;
    for (const packet of entry.gopCache) writeBinary(viewer, packet);
    entry.waitingSockets.delete(viewer);
  }

  function writeFrame(viewer, frame) {
    if (viewer.destroyed || viewer.writableEnded) return;
    if (viewer.writableLength + frame.length > MAX_BUFFERED_BYTES) {
      viewer.destroy();
      return;
    }
    try { viewer.write(frame); } catch { viewer.destroy(); }
  }

  function writeBinary(viewer, buffer) {
    writeFrame(viewer, binaryFrame(buffer));
  }

  function broadcast(entry, packet, config, keyFrame) {
    if (config) {
      if (!entry.lastWasConfig) { entry.config = []; entry.configBytes = 0; }
      entry.config.push(packet);
      entry.configBytes += packet.length;
      entry.gopCache = [];
      entry.gopBytes = 0;
      if (entry.configBytes > GOP_CACHE_MAX_BYTES || entry.config.length > GOP_CACHE_MAX_CHUNKS) {
        teardown(entry, 'scrcpy codec configuration exceeded the stream buffer limit.');
        return;
      }
    } else if (keyFrame && entry.config.length) {
      entry.gopCache = [...entry.config, packet];
      entry.gopBytes = entry.configBytes + packet.length;
    } else if (entry.gopBytes) {
      entry.gopCache.push(packet);
      entry.gopBytes += packet.length;
    }
    entry.lastWasConfig = config;
    if (entry.gopBytes > GOP_CACHE_MAX_BYTES || entry.gopCache.length > GOP_CACHE_MAX_CHUNKS) {
      entry.gopCache = [];
      entry.gopBytes = 0;
    }
    for (const viewer of entry.viewers) {
      if (entry.waitingSockets.has(viewer)) sendGopCache(entry, viewer);
      else writeBinary(viewer, packet);
    }
  }

  function receiveControl(socket, detach) {
    // Only control frames are accepted, so even a malicious length field never
    // allocates an unbounded inbound buffer. TCP may split anywhere in a frame.
    const buffer = Buffer.alloc(131);
    let received = 0;
    let expected = 2;
    let closing = false;
    const close = frame => {
      closing = true;
      detach();
      writeFrame(socket, frame);
      socket.end();
      const timer = setTimeout(() => socket.destroy(), 1000);
      timer.unref();
      socket.once('close', () => clearTimeout(timer));
    };
    socket.on('data', chunk => {
      let offset = 0;
      while (offset < chunk.length && !closing && !socket.destroyed) {
        const count = Math.min(expected - received, chunk.length - offset);
        chunk.copy(buffer, received, offset, offset + count);
        received += count;
        offset += count;
        if (received < expected) continue;
        if (expected === 2) {
          const opcode = buffer[0] & 15;
          const length = buffer[1] & 127;
          if ((buffer[0] & 0xf0) !== 0x80 || !(buffer[1] & 0x80)
              || ![8, 9, 10].includes(opcode) || length > 125) {
            close(closeFrame(1002));
            return;
          }
          expected = 6 + length;
          continue;
        }
        const opcode = buffer[0] & 15;
        const payload = Buffer.from(buffer.subarray(6, expected));
        for (let i = 0; i < payload.length; i++) payload[i] ^= buffer[2 + (i % 4)];
        if (opcode === 8) {
          const code = payload.length >= 2 ? payload.readUInt16BE() : 0;
          const validCode = !payload.length || (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code))
            || (code >= 3000 && code <= 4999);
          if (payload.length === 1 || !validCode) close(closeFrame(1002));
          else if (!isUtf8(payload.subarray(2))) close(closeFrame(1007));
          else close(Buffer.concat([Buffer.from([0x88, payload.length]), payload]));
          return;
        }
        if (opcode === 9) writeFrame(socket, Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
        received = 0;
        expected = 2;
      }
    });
  }

  function teardown(entry, reason) {
    if (entry.stopping) return;
    entry.stopping = true;
    if (active.get(entry.serial) === entry) active.delete(entry.serial);
    clearInterval(entry.keepalive);
    entry.abort.abort();
    const child = entry.child;
    const stopped = child ? new Promise(resolve => {
      // Let the closed video socket end scrcpy and release its encoder/display
      // before replacing it. Killing adb first can overlap Android sessions.
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 2000);
      child.once('close', () => { clearTimeout(timer); resolve(); });
    }) : Promise.resolve();
    entry.control?.destroy();
    entry.upstream?.destroy();
    for (const viewer of entry.viewers) {
      writeFrame(viewer, closeFrame(1011));
      viewer.destroy();
    }
    entry.viewers.clear();
    entry.waitingSockets.clear();
    entry.gopCache = [];
    entry.gopBytes = 0;
    if (reason) console.warn(`[device-stream] ${reason}${entry.diagnostic ? `\n${entry.diagnostic.trim()}` : ''}`);
    // Also wait for interrupted adb startup commands: a forward can become
    // installed just before its process exits. A replacement shares neither
    // the jar nor Android's capture resources until this retirement completes.
    const retirement = Promise.resolve(entry.startup).then(async () => {
      await stopped;
      if (entry.jar) {
        try { await adb(entry.serial, ['shell', 'rm', '-f', entry.jar]); }
        catch (error) { console.warn(`[device-stream] Jar cleanup failed: ${error.message}`); }
      }
      if (entry.port == null) return;
      try { await adb(entry.serial, ['forward', '--remove', `tcp:${entry.port}`]); }
      catch (error) { console.warn(`[device-stream] Forward cleanup failed: ${error.message}`); }
      finally { reservedPorts.delete(entry.port); }
    });
    retiring.set(entry.serial, retirement);
    retirement.finally(() => {
      if (retiring.get(entry.serial) === retirement) retiring.delete(entry.serial);
    });
  }

  function handshake(req, socket) {
    const key = req.headers['sec-websocket-key'];
    if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return false;
    }
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${wsAccept(key)}`,
      '\r\n'
    ].join('\r\n'));
    return true;
  }

  // Called from the hub's http server 'upgrade' event after the caller has
  // validated the device, its active assignment, and its online state.
  function attach(req, socket, { serial, maxSize = 720, bitrate = 2000000 } = {}) {
    const target = String(serial || '').trim();
    if (!target) { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
    if (!handshake(req, socket)) return;
    socket.on('error', () => {});

    let entry = active.get(target);
    if (!entry) {
      if (active.size >= maxConcurrent) {
        socket.write(closeFrame(1013));
        socket.destroy();
        return;
      }
      entry = {
        serial: target, child: null, upstream: null, port: null, viewers: new Set(),
        waitingSockets: new Set(), gopCache: [], gopBytes: 0,
        config: [], configBytes: 0, lastWasConfig: false,
        ready: false, stopping: false, keepalive: null, abort: new AbortController(),
        diagnostic: '', startup: null
      };
      active.set(target, entry);
      entry.keepalive = setInterval(() => {
        for (const viewer of entry.viewers) writeFrame(viewer, pingFrame());
      }, KEEPALIVE_MS);
    }
    entry.viewers.add(socket);
    entry.waitingSockets.add(socket);
    const detach = () => {
      entry.viewers.delete(socket);
      entry.waitingSockets.delete(socket);
      if (!entry.viewers.size) teardown(entry);
    };
    socket.on('close', detach);
    socket.on('end', () => { detach(); socket.destroy(); });
    receiveControl(socket, detach);
    if (entry.ready) sendGopCache(entry, socket);
    if (!entry.startup) entry.startup = startStream(entry, { maxSize, bitrate });
  }

  function status() {
    return [...active.entries()].map(([serial, entry]) => ({ serial, viewers: entry.viewers.size, ready: entry.ready }));
  }

  function stopAll() {
    for (const entry of active.values()) teardown(entry);
  }

  return { attach, status, stopAll };
}

export const internal = { wsAccept, binaryFrame };
