// Shared classic-script and module client for the device consoles.
(() => {
  // Serialize touch events across replacement views of the same phone. Keep only
  // the newest unsent MOVE, but never skip DOWN or the final UP.
  const motionQueues = new Map();

  // The bridge strips scrcpy frame metadata and preserves each encoded packet as
  // one binary WebSocket message. A packet contains one complete access unit (all
  // slices), or codec configuration. TCP fragmentation is reassembled by the
  // bridge, not guessed from NAL boundaries here. This also renders a static
  // screen's final picture without waiting for the next picture's start code.
  class H264Packets {
    constructor(onAccessUnit) {
      this.onAccessUnit = onAccessUnit;
      this.sps = null;
      this.pps = null;
      this.codec = null;
    }

    push(bytes) {
      if (!bytes.length || bytes.length > 8 * 1024 * 1024) throw new Error('invalid video packet size');
      const starts = [];
      for (let i = 0; i + 2 < bytes.length; i += 1) {
        if (bytes[i] !== 0 || bytes[i + 1] !== 0) continue;
        const size = bytes[i + 2] === 1 ? 3
          : bytes[i + 2] === 0 && bytes[i + 3] === 1 ? 4 : 0;
        if (size) { starts.push({ at: i, size }); i += size - 1; }
      }
      if (!starts.length || bytes.subarray(0, starts[0].at).some(byte => byte !== 0)) {
        throw new Error('invalid Annex-B packet');
      }
      let vcl = false;
      let key = false;
      let hasSps = false;
      let hasPps = false;
      for (let i = 0; i < starts.length; i += 1) {
        const start = starts[i];
        const from = start.at + start.size;
        const end = starts[i + 1]?.at ?? bytes.length;
        if (from >= end || bytes[from] & 0x80) throw new Error('invalid H.264 NAL');
        const type = bytes[from] & 0x1f;
        if (type === 7 || type === 8) {
          if (end - from > 65536) throw new Error('oversized H.264 configuration');
          if (type === 7) {
            if (end - from < 4) throw new Error('invalid H.264 SPS');
            this.codec = `avc1.${Array.from(bytes.subarray(from + 1, from + 4), byte => byte.toString(16).padStart(2, '0')).join('')}`;
            this.sps = bytes.slice(start.at, end);
            hasSps = true;
          } else {
            this.pps = bytes.slice(start.at, end);
            hasPps = true;
          }
        }
        if (type === 1 || type === 5) vcl = true;
        if (type === 5) key = true;
      }
      if (!vcl) return;
      if (key) {
        if (!this.sps || !this.pps) throw new Error('missing H.264 configuration');
        const prefix = [!hasSps && this.sps, !hasPps && this.pps].filter(Boolean);
        if (prefix.length) {
          const unit = new Uint8Array(prefix.reduce((size, part) => size + part.length, bytes.length));
          let offset = 0;
          for (const part of prefix) { unit.set(part, offset); offset += part.length; }
          unit.set(bytes, offset);
          bytes = unit;
        }
      }
      this.onAccessUnit(bytes, key, this.codec);
    }
  }

  class DeviceView {
    constructor({ deviceId, canvas, onStatus }) {
      this.deviceId = deviceId;
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.onStatus = onStatus || (() => {});
      this.session = null;
      this.socket = null;
      this.decoder = null;
      this.running = false;
      this.gotKey = false;
      this.timestamp = 0;
      this.size = { width: 0, height: 0 };
      this.pointerId = null;
      this.lastPoint = null;
      this.lastMove = 0;
      this.pointerListeners = null;
    }

    async start({ width = 720, bitrate = 2000000 } = {}) {
      if (this.running) return;
      const session = { socket: null, decoder: null, codec: null, resolve: null, pending: [], pendingBytes: 0 };
      const ended = new Promise(resolve => { session.resolve = resolve; });
      this.session = session;
      this.running = true;
      this.gotKey = false;
      this.timestamp = 0;
      this.size = { width: 0, height: 0 };
      const current = () => this.session === session;
      const fail = state => { if (current()) this.finish(session, state); };
      this.onStatus('connecting');
      if (!current()) return ended;
      if (!('VideoDecoder' in window)) {
        fail('unsupported');
        return ended;
      }
      try {
        const decoder = new VideoDecoder({
          output: frame => {
            try {
              if (!current()) return;
              if (this.canvas.width !== frame.displayWidth) this.canvas.width = frame.displayWidth;
              if (this.canvas.height !== frame.displayHeight) this.canvas.height = frame.displayHeight;
              this.size = { width: frame.displayWidth, height: frame.displayHeight };
              this.ctx.drawImage(frame, 0, 0);
              // Every decoded frame refreshes inventory's observation deadline.
              this.onStatus('live');
            } catch {
              fail('error:video output failed');
            } finally {
              frame.close();
            }
          },
          error: () => fail('error:video decode failed')
        });
        session.decoder = this.decoder = decoder;
        const drain = () => {
          if (!current()) return;
          try {
            while (current() && session.pending.length && decoder.decodeQueueSize < 4) {
              const { unit, key, codec } = session.pending.shift();
              session.pendingBytes -= unit.byteLength;
              if (session.codec !== codec) this.gotKey = false;
              if (!this.gotKey && !key) continue;
              if (session.codec !== codec) {
                if (decoder.state === 'configured') decoder.reset();
                decoder.configure({ codec, optimizeForLatency: true, hardwareAcceleration: 'no-preference' });
                session.codec = codec;
              }
              this.timestamp += 33333;
              decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: this.timestamp, data: unit }));
              if (current()) this.gotKey = true;
            }
          } catch {
            fail('error:video decode failed');
          }
        };
        decoder.ondequeue = drain;
        const parser = new H264Packets((unit, key, codec) => {
          if (!current()) return;
          // Late joiners receive a cached GOP burst. Feed it on decoder capacity,
          // without dropping dependent pictures or flooding WebCodecs. If a new
          // IDR overtakes a backlog, it is a safe point to catch up immediately.
          if (key && session.pending.length) {
            session.pending = [];
            session.pendingBytes = 0;
            decoder.reset();
            session.codec = null;
            this.gotKey = false;
          }
          if (session.pending.length >= 4096 || session.pendingBytes + unit.byteLength > 8 * 1024 * 1024) {
            throw new Error('video decoder overloaded');
          }
          session.pending.push({ unit, key, codec });
          session.pendingBytes += unit.byteLength;
          drain();
        });
        const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
        let url = `${scheme}//${location.host}/api/inventory/devices/${encodeURIComponent(this.deviceId)}/stream-ws?w=${encodeURIComponent(width)}&bitrate=${encodeURIComponent(bitrate)}`;
        // Clerk session tokens cannot ride on WebSocket headers; the gateway
        // accepts a `token` query parameter on upgrades.
        if (typeof window.omniClerkToken === 'function') {
          const token = await window.omniClerkToken();
          if (token) url += `&token=${encodeURIComponent(token)}`;
        }
        const socket = new WebSocket(url);
        session.socket = this.socket = socket;
        socket.binaryType = 'arraybuffer';
        socket.onmessage = event => {
          if (!current()) return;
          try {
            if (!(event.data instanceof ArrayBuffer)) throw new Error('nonbinary video packet');
            parser.push(new Uint8Array(event.data));
          } catch {
            fail('error:video decode failed');
          }
        };
        socket.onopen = () => { if (current()) this.onStatus('connecting'); };
        socket.onerror = () => fail('error:stream connection failed');
        socket.onclose = event => fail(event.wasClean ? 'ended' : 'error:stream closed');
        this.bindPointer();
      } catch {
        fail('error:video initialization failed');
      }
      return ended;
    }

    finish(session, status) {
      if (this.session !== session) return;
      // Invalidate first: queued socket/decoder callbacks cannot mutate a new
      // session, even when stop/start happens before the old close event arrives.
      this.session = null;
      this.running = false;
      this.gotKey = false;
      this.unbindPointer();
      this.size = { width: 0, height: 0 };
      this.socket = null;
      this.decoder = null;
      if (session.socket) {
        session.socket.onopen = session.socket.onmessage = session.socket.onerror = session.socket.onclose = null;
        try { session.socket.close(1000); } catch {}
      }
      session.pending = [];
      session.pendingBytes = 0;
      if (session.decoder) session.decoder.ondequeue = null;
      try { session.decoder?.close(); } catch {}
      session.resolve();
      this.onStatus(status);
    }

    stop() {
      if (this.session) this.finish(this.session, 'ended');
      else this.unbindPointer();
    }

    bindPointer() {
      if (this.pointerListeners) return;
      const canvas = this.canvas;
      const down = event => {
        if (!this.running || this.pointerId !== null || event.button > 0) return;
        const point = this.viewportPoint(event);
        if (!point) return;
        event.preventDefault();
        this.pointerId = event.pointerId;
        this.lastPoint = point;
        this.lastMove = 0;
        try { canvas.setPointerCapture(event.pointerId); } catch {}
        this.motion('down', point);
      };
      const move = event => {
        if (event.pointerId !== this.pointerId) return;
        const now = performance.now();
        if (now - this.lastMove < 30) return;
        this.lastMove = now;
        const point = this.viewportPoint(event, true);
        if (point) { this.lastPoint = point; this.motion('move', point); }
      };
      const up = event => {
        if (event.pointerId !== this.pointerId) return;
        this.releasePointer(this.viewportPoint(event, true) || this.lastPoint);
      };
      this.pointerListeners = { pointerdown: down, pointermove: move, pointerup: up, pointercancel: up,
        lostpointercapture: () => this.releasePointer(this.lastPoint), dragstart: event => event.preventDefault() };
      for (const [type, handler] of Object.entries(this.pointerListeners)) canvas.addEventListener(type, handler);
    }

    releasePointer(point) {
      if (this.pointerId === null) return;
      const pointerId = this.pointerId;
      this.pointerId = null;
      if (point) this.motion('up', point);
      this.lastPoint = null;
      try { this.canvas.releasePointerCapture(pointerId); } catch {}
    }

    unbindPointer() {
      this.releasePointer(this.lastPoint);
      for (const [type, handler] of Object.entries(this.pointerListeners || {})) this.canvas.removeEventListener(type, handler);
      this.pointerListeners = null;
    }

    viewportPoint(event, clamp = false) {
      const rect = this.canvas.getBoundingClientRect();
      if (!rect.width || !rect.height || !this.size.width || !this.size.height) return null;
      let width = rect.width;
      let height = rect.height;
      if (getComputedStyle(this.canvas).objectFit === 'contain') {
        const scale = Math.min(width / this.size.width, height / this.size.height);
        width = this.size.width * scale;
        height = this.size.height * scale;
      }
      const x = (event.clientX - rect.left - (rect.width - width) / 2) / width;
      const y = (event.clientY - rect.top - (rect.height - height) / 2) / height;
      if (!clamp && (x < 0 || x > 1 || y < 0 || y > 1)) return null;
      return { x: Math.max(0, Math.min(this.size.width - 1, Math.round(x * this.size.width))),
        y: Math.max(0, Math.min(this.size.height - 1, Math.round(y * this.size.height))) };
    }

    motion(phase, point) {
      const payload = { action: 'motion', phase, ...point, width: this.size.width, height: this.size.height };
      let queue = motionQueues.get(this.deviceId);
      if (!queue) {
        queue = { items: [], busy: false };
        motionQueues.set(this.deviceId, queue);
      }
      const last = queue.items[queue.items.length - 1];
      const item = { view: this, payload };
      if (phase === 'move' && last?.payload.phase === 'move') queue.items[queue.items.length - 1] = item;
      else queue.items.push(item);
      if (!queue.busy) void this.drainMotion(queue);
    }

    async drainMotion(queue) {
      queue.busy = true;
      while (queue.items.length) {
        const { view, payload } = queue.items.shift();
        try { await view.input(payload); } catch {}
      }
      motionQueues.delete(this.deviceId);
    }

    async input(payload) {
      const response = await fetch(`/api/inventory/devices/${encodeURIComponent(this.deviceId)}/input`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `Input failed (${response.status}).`);
      return data;
    }

    key(action) { return this.input({ action }); }
    type(text) { return this.input({ action: 'text', text }); }
  }
  window.DeviceView = DeviceView;

  // Pop the device screen out into its own OS window: draggable on desktop,
  // full-screen on phones ("an Android that becomes your iPhone while in use").
  // The popup streams the SAME scrcpy feed (the stream supports multiple
  // viewers per device) and carries its own auth via clerk-auth.js.
  window.openPhoneWindow = (deviceId, title = '') => {
    const url = `/phone.html?deviceId=${encodeURIComponent(deviceId)}${title ? `&t=${encodeURIComponent(title)}` : ''}`;
    const name = `omni-phone-${deviceId}`;
    if (window.matchMedia('(pointer: coarse)').matches) {
      // Phones/tablets: a normal tab is the full screen; features are ignored
      // and a named popup would strand the user in a second tab strip anyway.
      const win = window.open(url, '_blank');
      if (win) win.focus();
      return win;
    }
    // Desktop: a handset-shaped popup (9:19.5 screen at 400px wide ≈ 867px),
    // clamped to the real screen so it never opens off-glass.
    const width = 400;
    const height = Math.min(Math.round(width * 19.5 / 9), (window.screen?.availHeight || 900) - 60);
    const left = Math.max(0, Math.round(((window.screen?.availWidth || 1200) - width) / 2));
    const top = Math.max(0, Math.round(((window.screen?.availHeight || 900) - height) / 2));
    const win = window.open(url, name,
      `popup=yes,width=${width},height=${height},left=${left},top=${top},noopener=no`);
    if (win) win.focus();
    return win;
  };
})();
