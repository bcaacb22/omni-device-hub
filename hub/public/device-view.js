// Live device video view. Shared by the Device console (index.html) and the
// standalone phone console (console.html).
//
// Video arrives as an H.264 Annex-B elementary stream over a chunked HTTP
// response and is decoded with WebCodecs straight to a canvas. Input is sent as
// real DOWN/MOVE/UP motion events, so a drag on the canvas is a drag on the
// phone rather than a canned swipe.

// Annex-B start codes split the byte stream into NAL units. A picture may span
// several NALs, so they are grouped into access units before being handed to the
// decoder; feeding partial pictures produces stutter and decode errors.
function nalType(nal) { return nal[0] & 0x1f; }

class H264Stream {
  constructor(onAccessUnit) {
    this.onAccessUnit = onAccessUnit;
    this.buffer = new Uint8Array(0);
    this.pending = [];
    this.sawVcl = false;
  }

  push(chunk) {
    const merged = new Uint8Array(this.buffer.length + chunk.length);
    merged.set(this.buffer, 0);
    merged.set(chunk, this.buffer.length);
    this.buffer = merged;
    this.drain();
  }

  drain() {
    const starts = [];
    const b = this.buffer;
    for (let i = 0; i + 3 < b.length; i += 1) {
      if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1) starts.push({ at: i, size: 3 });
      else if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 0 && b[i + 3] === 1) { starts.push({ at: i, size: 4 }); i += 1; }
    }
    if (starts.length < 2) return;
    for (let n = 0; n < starts.length - 1; n += 1) {
      const from = starts[n].at + starts[n].size;
      const to = starts[n + 1].at;
      if (to <= from) continue;
      this.consume(b.subarray(from, to), b.subarray(starts[n].at, to));
    }
    // Keep the final, possibly incomplete NAL for the next chunk.
    this.buffer = b.subarray(starts[starts.length - 1].at);
  }

  consume(nal, withStartCode) {
    const type = nalType(nal);
    const isVcl = type === 1 || type === 5;
    // A new picture starts when a VCL NAL follows a completed picture, or when
    // parameter sets arrive after one.
    if (this.sawVcl && (isVcl || type === 7 || type === 8)) this.flush();
    this.pending.push(withStartCode.slice());
    if (isVcl) this.sawVcl = true;
  }

  flush() {
    if (!this.pending.length) return;
    let size = 0;
    for (const part of this.pending) size += part.length;
    const unit = new Uint8Array(size);
    let at = 0;
    let key = false;
    for (const part of this.pending) {
      unit.set(part, at);
      at += part.length;
      const offset = part[2] === 1 ? 3 : 4;
      if ((part[offset] & 0x1f) === 5) key = true;
    }
    this.pending = [];
    this.sawVcl = false;
    this.onAccessUnit(unit, key);
  }
}

class DeviceView {
  constructor({ deviceId, canvas, onStatus }) {
    this.deviceId = deviceId;
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onStatus = onStatus || (() => {});
    this.decoder = null;
    this.abort = null;
    this.timestamp = 0;
    this.size = { width: 0, height: 0 };
    this.running = false;
    this.pointerDown = false;
    this.lastMove = 0;
    this.bindPointer();
  }

  async start({ width = 720, height = 1600, bitrate = 2000000 } = {}) {
    if (this.running) return;
    this.running = true;
    this.onStatus('connecting');
    if (!('VideoDecoder' in window)) {
      this.onStatus('unsupported');
      return;
    }
    this.decoder = new VideoDecoder({
      output: frame => {
        if (this.canvas.width !== frame.displayWidth || this.canvas.height !== frame.displayHeight) {
          this.canvas.width = frame.displayWidth;
          this.canvas.height = frame.displayHeight;
          this.size = { width: frame.displayWidth, height: frame.displayHeight };
        }
        this.ctx.drawImage(frame, 0, 0);
        frame.close();
        this.onStatus('live');
      },
      error: () => this.onStatus('error')
    });
    // Annex-B: no `description`, and latency mode matters because this is a
    // remote control surface, not a video player.
    this.decoder.configure({ codec: 'avc1.42E01E', optimizeForLatency: true, hardwareAcceleration: 'no-preference' });

    const parser = new H264Stream((unit, key) => {
      if (!this.decoder || this.decoder.state !== 'configured') return;
      if (!this.gotKey && !key) return; // wait for the first IDR
      this.gotKey = true;
      this.timestamp += 33333;
      try {
        this.decoder.decode(new EncodedVideoChunk({
          type: key ? 'key' : 'delta', timestamp: this.timestamp, data: unit
        }));
      } catch { /* a dropped picture is better than tearing down the view */ }
    });

    this.abort = new AbortController();
    const url = `/api/inventory/devices/${this.deviceId}/stream?w=${width}&h=${height}&bitrate=${bitrate}`;
    try {
      const response = await fetch(url, { signal: this.abort.signal });
      if (!response.ok) {
        const detail = await response.json().catch(() => ({}));
        throw new Error(detail.error || `Stream failed (${response.status}).`);
      }
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.push(value);
      }
      this.onStatus('ended');
    } catch (error) {
      if (error.name !== 'AbortError') this.onStatus(`error:${error.message}`);
    }
    this.running = false;
  }

  stop() {
    this.running = false;
    try { this.abort?.abort(); } catch {}
    try { this.decoder?.close(); } catch {}
    this.decoder = null;
  }

  // ------------------------------------------------------------- pointer input

  bindPointer() {
    const canvas = this.canvas;
    canvas.addEventListener('pointerdown', event => {
      this.pointerDown = true;
      canvas.setPointerCapture(event.pointerId);
      this.sendMotion('down', event);
    });
    canvas.addEventListener('pointermove', event => {
      if (!this.pointerDown) return;
      const now = performance.now();
      if (now - this.lastMove < 30) return; // throttle to ~30Hz
      this.lastMove = now;
      this.sendMotion('move', event);
    });
    const up = event => {
      if (!this.pointerDown) return;
      this.pointerDown = false;
      this.sendMotion('up', event);
    };
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('pointercancel', up);
  }

  viewportPoint(event) {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height || !this.size.width || !this.size.height) return null;
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;
    return { x: Math.round(x * this.size.width), y: Math.round(y * this.size.height) };
  }

  sendMotion(phase, event) {
    const point = this.viewportPoint(event);
    if (!point) return;
    this.input({ action: 'motion', phase, x: point.x, y: point.y });
  }

  input(payload) {
    return fetch(`/api/inventory/devices/${this.deviceId}/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    }).catch(() => {});
  }

  key(action) { return this.input({ action }); }
  type(text) { return this.input({ action: 'text', text }); }
}
window.DeviceView = DeviceView;
