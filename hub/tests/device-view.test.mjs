import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/device-view.js', import.meta.url), 'utf8');
const configuration = Uint8Array.from([0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x28, 0x80, 0, 0, 1, 0x68, 0x80]);
// Minimal NAL payloads for exercising packet assembly, not an H.264 decoder.
const multiSliceKey = Uint8Array.from([0, 0, 1, 0x65, 0x80, 0, 0, 0, 1, 0x65, 0x40]);
const delta = Uint8Array.from([0, 0, 1, 0x41, 0x80]);
const tick = () => new Promise(resolve => setImmediate(resolve));

function harness({ deferredInput = false, unsupported = false } = {}) {
  const sockets = [];
  const decoders = [];
  const requests = [];
  let time = 100;
  class Socket {
    constructor() { sockets.push(this); this.closed = false; }
    close() { this.closed = true; }
    packet(bytes) { this.onmessage?.({ data: bytes.slice().buffer }); }
  }
  class Decoder {
    constructor(callbacks) {
      this.callbacks = callbacks;
      this.state = 'unconfigured';
      this.decodeQueueSize = 0;
      this.chunks = [];
      decoders.push(this);
    }
    configure(config) { this.config = config; this.state = 'configured'; }
    reset() { this.state = 'unconfigured'; this.decodeQueueSize = 0; }
    close() { this.state = 'closed'; }
    decode(chunk) {
      if (this.throwDecode) throw new Error('decode failed');
      this.chunks.push(chunk);
      this.decodeQueueSize += 1;
    }
    frame() {
      const frame = { displayWidth: 360, displayHeight: 800, closed: false, close() { this.closed = true; } };
      this.callbacks.output(frame);
      return frame;
    }
  }
  const listeners = new Map();
  const canvas = {
    width: 0, height: 0, draws: 0,
    getContext() { return { drawImage: () => { canvas.draws += 1; } }; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 400, height: 400 }; },
    addEventListener(type, callback) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(callback);
    },
    removeEventListener(type, callback) { listeners.get(type)?.delete(callback); },
    setPointerCapture() {}, releasePointerCapture() {},
    fire(type, x = 200, y = 200, pointerId = 1) {
      time += 40;
      for (const callback of listeners.get(type) || []) callback({ clientX: x, clientY: y, pointerId, button: 0, preventDefault() {} });
    }
  };
  const context = {
    window: {}, location: { protocol: 'https:', host: 'example.invalid' },
    WebSocket: Socket, VideoDecoder: Decoder, ArrayBuffer, Uint8Array,
    EncodedVideoChunk: class { constructor(init) { Object.assign(this, init); } },
    performance: { now: () => time }, getComputedStyle: () => ({ objectFit: 'contain' }),
    fetch: async (url, options) => {
      const request = { payload: JSON.parse(options.body), resolve: null };
      requests.push(request);
      if (deferredInput) await new Promise(resolve => { request.resolve = resolve; });
      return { ok: true, json: async () => ({ ok: true }) };
    }
  };
  if (!unsupported) context.window.VideoDecoder = Decoder;
  vm.runInNewContext(source, context);
  const statuses = [];
  const makeView = () => new context.window.DeviceView({ deviceId: 'phone', canvas, onStatus: state => statuses.push(state) });
  return { sockets, decoders, requests, canvas, statuses, makeView };
}

test('a static multi-slice picture decodes immediately, with saved codec configuration', () => {
  const h = harness();
  const view = h.makeView();
  view.start();
  h.sockets[0].packet(configuration);
  h.sockets[0].packet(delta);
  assert.equal(h.decoders[0].chunks.length, 0, 'deltas before IDR cannot be decoded');
  h.sockets[0].packet(multiSliceKey);
  assert.equal(h.decoders[0].chunks.length, 1, 'all slices form one picture; no next-picture lookahead');
  assert.equal(h.decoders[0].config.codec, 'avc1.42c028');
  assert.deepEqual([...h.decoders[0].chunks[0].data], [...configuration, ...multiSliceKey]);
  h.decoders[0].frame();
  h.decoders[0].frame();
  assert.deepEqual(h.statuses, ['connecting', 'live', 'live'], 'each decoded frame refreshes observation freshness');
  view.stop();
});

test('queued old socket and decoder events cannot end or mark a restarted view live', async () => {
  const h = harness();
  const view = h.makeView();
  const first = view.start();
  h.sockets[0].packet(configuration);
  h.sockets[0].packet(multiSliceKey);
  const oldClose = h.sockets[0].onclose;
  const oldMessage = h.sockets[0].onmessage;
  const oldError = h.decoders[0].callbacks.error;
  view.stop();
  await first;
  view.start();
  const expectedStatuses = [...h.statuses];
  oldClose({ wasClean: false });
  oldError();
  oldMessage({ data: multiSliceKey.buffer });
  const staleFrame = h.decoders[0].frame();
  assert.equal(staleFrame.closed, true);
  assert.equal(h.canvas.draws, 0);
  assert.equal(view.running, true);
  assert.deepEqual(h.statuses, expectedStatuses);
  h.sockets[1].packet(configuration);
  h.sockets[1].packet(delta);
  assert.equal(h.decoders[1].chunks.length, 0, 'restart must require a new IDR');
  h.sockets[1].packet(multiSliceKey);
  assert.equal(h.decoders[1].chunks.length, 1);
  view.stop();
});

for (const failure of ['throw', 'callback', 'backlog', 'malformed', 'close']) {
  test(`${failure} fails closed and releases decoder, socket and pointer handlers`, async () => {
    const h = harness();
    const view = h.makeView();
    const ended = view.start();
    h.sockets[0].packet(configuration);
    h.sockets[0].packet(multiSliceKey);
    h.decoders[0].frame();
    const staleFrame = h.decoders[0].callbacks.output;
    if (failure === 'throw') { h.decoders[0].throwDecode = true; h.sockets[0].packet(delta); }
    if (failure === 'callback') h.decoders[0].callbacks.error();
    if (failure === 'backlog') {
      h.decoders[0].decodeQueueSize = 4;
      for (let i = 0; i <= 4096; i += 1) h.sockets[0].packet(delta);
    }
    if (failure === 'malformed') h.sockets[0].packet(Uint8Array.from([9, 8, 7]));
    if (failure === 'close') h.sockets[0].onclose({ wasClean: false });
    await ended;
    assert.equal(view.running, false);
    assert.equal(view.gotKey, false);
    assert.equal(h.decoders[0].state, 'closed');
    assert.equal(h.sockets[0].closed, true);
    assert.match(h.statuses.at(-1), /^error/);
    let closed = false;
    staleFrame({ close() { closed = true; } });
    assert.equal(closed, true);
    assert.equal(h.canvas.draws, 1);
    h.canvas.fire('pointerdown');
    assert.equal(h.requests.length, 0);
  });
}

test('unsupported video does not leave a view running', async () => {
  const h = harness({ unsupported: true });
  const view = h.makeView();
  await view.start();
  assert.equal(view.running, false);
  assert.deepEqual(h.statuses, ['connecting', 'unsupported']);
});

test('replacement views remove old pointers, serialize gestures and coalesce only moves', async () => {
  const h = harness({ deferredInput: true });
  const first = h.makeView();
  first.start();
  h.decoders[0].frame();
  first.stop();
  const second = h.makeView();
  second.start();
  h.decoders[1].frame();
  h.canvas.fire('pointerdown', 20, 200); // letterbox, not the phone
  assert.equal(h.requests.length, 0);
  h.canvas.fire('pointerdown');
  h.canvas.fire('pointermove', 210, 210);
  h.canvas.fire('pointermove', 220, 220);
  h.canvas.fire('pointerup', 500, 500); // release outside the canvas is clamped
  assert.equal(h.requests.length, 1, 'MOVE and UP must wait for DOWN');
  assert.deepEqual(h.requests[0].payload, { action: 'motion', phase: 'down', x: 180, y: 400, width: 360, height: 800 });
  h.requests[0].resolve();
  await tick();
  assert.equal(h.requests.length, 2);
  assert.deepEqual(h.requests[1].payload, { action: 'motion', phase: 'move', x: 220, y: 440, width: 360, height: 800 });
  h.requests[1].resolve();
  await tick();
  assert.equal(h.requests.length, 3);
  assert.deepEqual(h.requests[2].payload, { action: 'motion', phase: 'up', x: 359, y: 799, width: 360, height: 800 });
  h.requests[2].resolve();
  await tick();
  second.stop();
  h.canvas.fire('pointerdown');
  assert.equal(h.requests.length, 3, 'discarded views cannot send duplicate touches');
});

test('stopping mid-drag releases Android before a replacement view starts another gesture', async () => {
  const h = harness({ deferredInput: true });
  const first = h.makeView();
  first.start();
  h.decoders[0].frame();
  h.canvas.fire('pointerdown');
  first.stop();
  const second = h.makeView();
  second.start();
  h.decoders[1].frame();
  h.canvas.fire('pointerdown', 230, 240);
  assert.deepEqual(h.requests.map(request => request.payload.phase), ['down']);
  h.requests[0].resolve();
  await tick();
  assert.deepEqual(h.requests.map(request => request.payload.phase), ['down', 'up']);
  assert.equal(h.requests[1].payload.width, 360, 'release retains old viewport dimensions');
  h.requests[1].resolve();
  await tick();
  assert.deepEqual(h.requests.map(request => request.payload.phase), ['down', 'up', 'down']);
  second.stop();
  h.requests[2].resolve();
  await tick();
  assert.deepEqual(h.requests.map(request => request.payload.phase), ['down', 'up', 'down', 'up']);
  h.requests[3].resolve();
  await tick();
});

test('cached GOP bursts drain on decoder capacity without losing dependent pictures', () => {
  const h = harness();
  const view = h.makeView();
  view.start();
  const socket = h.sockets[0];
  const decoder = h.decoders[0];
  socket.packet(configuration);
  socket.packet(multiSliceKey);
  for (let i = 0; i < 10; i += 1) socket.packet(delta);
  assert.equal(view.running, true);
  assert.equal(decoder.chunks.length, 4);
  assert.equal(decoder.decodeQueueSize, 4);
  decoder.decodeQueueSize = 0;
  decoder.ondequeue();
  assert.equal(decoder.chunks.length, 8);
  assert.equal(decoder.decodeQueueSize, 4);
  decoder.decodeQueueSize = 0;
  decoder.ondequeue();
  assert.equal(decoder.chunks.length, 11);
  assert.deepEqual(decoder.chunks.map(chunk => chunk.type), ['key', ...Array(10).fill('delta')]);
  view.stop();
});

test('a fresh IDR safely supersedes queued stale pictures', () => {
  const h = harness();
  const view = h.makeView();
  view.start();
  const socket = h.sockets[0];
  const decoder = h.decoders[0];
  socket.packet(configuration);
  socket.packet(multiSliceKey);
  for (let i = 0; i < 10; i += 1) socket.packet(delta);
  socket.packet(multiSliceKey);
  assert.equal(view.running, true);
  assert.equal(decoder.chunks.length, 5);
  assert.equal(decoder.chunks.at(-1).type, 'key');
  decoder.decodeQueueSize = 0;
  decoder.ondequeue();
  assert.equal(decoder.chunks.length, 5, 'old dependent frames must not follow a replacement IDR');
  view.stop();
});
