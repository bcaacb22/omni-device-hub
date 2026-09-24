import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createDeviceStream } from '../device-stream.mjs';

const request = { headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', upgrade: 'websocket' } };
const config = Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0, 0x1f, 0, 0, 1, 0x68, 0xce]);
const idr = Buffer.from([0, 0, 1, 0x65, 0x88, 0, 0, 0, 1, 0x65, 0x34]);
const delta = Buffer.from([0, 0, 0, 1, 0x41, 0xab]);
const turn = () => new Promise(resolve => setImmediate(resolve));

function socket() {
  const value = new EventEmitter();
  Object.assign(value, { destroyed: false, writableEnded: false, writableLength: 0, frames: [] });
  value.write = data => { value.frames.push(Buffer.from(data)); return true; };
  value.destroy = () => {
    if (value.destroyed) return;
    value.destroyed = true;
    value.emit('close');
  };
  value.end = data => { if (data) value.write(data); value.writableEnded = true; };
  return value;
}

function child() {
  const value = new EventEmitter();
  // No synthetic OS pid: cleanup must only use the injected child's kill API.
  Object.assign(value, { stdout: new EventEmitter(), stderr: new EventEmitter(), kills: [], ended: false });
  value.finish = (code = 0) => {
    if (value.ended) return;
    value.ended = true;
    value.emit('close', code);
  };
  value.kill = signal => { value.kills.push(signal); queueMicrotask(() => value.finish(null)); };
  return value;
}

function packet(payload, flags = 0) {
  const header = Buffer.alloc(12);
  header[0] = flags;
  header.writeUInt32BE(payload.length, 8);
  return Buffer.concat([header, payload]);
}

function payloads(viewer) {
  return viewer.frames.filter(frame => frame[0] === 0x82).map(frame => {
    const length = frame[1] & 127;
    return frame.subarray(length < 126 ? 2 : length === 126 ? 4 : 10);
  });
}

function masked(opcode, payload = Buffer.alloc(0)) {
  const mask = Buffer.from([1, 9, 7, 3]);
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i++) body[i] ^= mask[i % 4];
  return Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | body.length]), mask, body]);
}

function harness(t, options = {}) {
  const events = new EventEmitter();
  const commands = [];
  const sockets = [];
  let port = 18000;
  const stream = createDeviceStream({
    adbPath: 'injected-adb',
    maxConcurrent: 2,
    allocatePort: options.allocatePort || (() => Promise.resolve(++port)),
    spawnProcess: (_file, args) => {
      const process = child();
      const command = { args, process, kind: args[2] };
      commands.push(command);
      events.emit('change');
      if (args.includes('--remove') || args.includes('rm')) queueMicrotask(() => process.finish());
      return process;
    },
    connectTcp: () => {
      const upstream = socket();
      sockets.push(upstream);
      events.emit('change');
      return upstream;
    }
  });
  const waitFor = predicate => {
    const result = predicate();
    if (result) return Promise.resolve(result);
    return new Promise(resolve => {
      const check = () => {
        const next = predicate();
        if (next) { events.off('change', check); resolve(next); }
      };
      events.on('change', check);
    });
  };
  const attach = (serial = 'device-1') => {
    const viewer = socket();
    stream.attach(request, viewer, { serial });
    return viewer;
  };
  const connect = async () => {
    const viewer = attach();
    commands.find(command => command.kind === 'push').process.finish();
    const forward = await waitFor(() => commands.find(command => command.kind === 'forward' && !command.args.includes('--remove')));
    forward.process.finish();
    const upstream = await waitFor(() => sockets[0]);
    return { viewer, upstream };
  };
  const ready = async () => {
    const result = await connect();
    result.upstream.emit('data', Buffer.from([0]));
    return result;
  };
  t.after(async () => {
    stream.stopAll();
    for (const command of commands) command.process.finish();
    await turn();
  });
  return { stream, commands, sockets, attach, waitFor, connect, ready };
}

test('readiness requires the Android dummy byte, not a successful local TCP connection', async t => {
  const h = harness(t);
  const { viewer, upstream } = await h.connect();
  upstream.emit('connect');
  assert.deepEqual(h.stream.status(), [{ serial: 'device-1', viewers: 1, ready: false }]);
  assert.deepEqual(payloads(viewer), []);
  upstream.emit('data', Buffer.concat([Buffer.from([0]), packet(config, 0x40), packet(idr, 0x20)]));
  assert.deepEqual(h.stream.status(), [{ serial: 'device-1', viewers: 1, ready: true }]);
  assert.deepEqual(payloads(viewer), [config, idr]);
});

test('an adb forward that closes before the dummy byte is retried and never declared ready', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(t);
  const { upstream, viewer } = await h.connect();
  upstream.emit('end');
  await Promise.resolve();
  t.mock.timers.tick(250);
  const next = await h.waitFor(() => h.sockets[1]);
  assert.equal(upstream.destroyed, true);
  assert.equal(h.stream.status()[0].ready, false);
  next.emit('data', Buffer.concat([Buffer.from([0]), packet(config, 0x40), packet(idr, 0x20)]));
  assert.deepEqual(payloads(viewer), [config, idr]);
});

test('every split in scrcpy headers and Annex-B start codes preserves complete WS packets', async t => {
  const h = harness(t);
  const { upstream, viewer } = await h.ready();
  const bytes = Buffer.concat([packet(config, 0x40), packet(idr, 0x20), packet(delta)]);
  for (const byte of bytes) upstream.emit('data', Buffer.from([byte]));
  // No subsequent frame is necessary to flush the final/static-screen packet.
  assert.deepEqual(payloads(viewer), [config, idr, delta]);
  const late = h.attach();
  assert.deepEqual(payloads(late), [config, idr, delta]);
  upstream.emit('data', packet(delta));
  assert.deepEqual(payloads(late), [config, idr, delta, delta]);
  assert.deepEqual(payloads(viewer), [config, idr, delta, delta]);
});

test('late joins start at the newest IDR with its configuration, without replaying old frames', async t => {
  const h = harness(t);
  const { upstream } = await h.ready();
  upstream.emit('data', Buffer.concat([packet(config, 0x40), packet(idr, 0x20), packet(delta)]));
  const newerIdr = Buffer.concat([idr, Buffer.from([0xaa])]);
  upstream.emit('data', packet(newerIdr, 0x20));
  const late = h.attach();
  assert.deepEqual(payloads(late), [config, newerIdr]);
  const newConfig = Buffer.concat([config, Buffer.from([0xbb])]);
  upstream.emit('data', packet(newConfig, 0x40));
  const waiting = h.attach();
  upstream.emit('data', packet(delta));
  assert.deepEqual(payloads(waiting), []);
  upstream.emit('data', packet(idr, 0x20));
  assert.deepEqual(payloads(waiting), [newConfig, idr]);
});

test('an oversized GOP is not replayed; waiting viewers resume on the next keyframe', async t => {
  const h = harness(t);
  const { upstream, viewer } = await h.ready();
  upstream.emit('data', Buffer.concat([packet(config, 0x40), packet(idr, 0x20)]));
  const largeDelta = Buffer.alloc(3 * 1024 * 1024, 0x41);
  upstream.emit('data', packet(largeDelta));
  upstream.emit('data', packet(largeDelta));
  const late = h.attach();
  assert.deepEqual(payloads(late), []);
  upstream.emit('data', packet(delta));
  assert.deepEqual(payloads(late), []);
  upstream.emit('data', packet(idr, 0x20));
  assert.deepEqual(payloads(late), [config, idr]);
  assert.equal(viewer.destroyed, false);
});

test('slow consumers are dropped before a write crosses the queue limit; others stay live', async t => {
  const h = harness(t);
  const { upstream, viewer } = await h.ready();
  upstream.emit('data', Buffer.concat([packet(config, 0x40), packet(idr, 0x20)]));
  const healthy = h.attach();
  viewer.writableLength = 4 * 1024 * 1024 - delta.length;
  upstream.emit('data', packet(delta));
  assert.equal(viewer.destroyed, true);
  assert.deepEqual(payloads(viewer), [config, idr]);
  assert.deepEqual(payloads(healthy), [config, idr, delta]);
  assert.deepEqual(h.stream.status(), [{ serial: 'device-1', viewers: 1, ready: true }]);
});

test('masked fragmented ping gets an identical pong and close tears down only that viewer', async t => {
  const h = harness(t);
  const { viewer, upstream } = await h.ready();
  const other = h.attach();
  const ping = masked(9, Buffer.from('probe'));
  for (const byte of ping) viewer.emit('data', Buffer.from([byte]));
  assert.deepEqual(viewer.frames.at(-1), Buffer.from([0x8a, 5, ...Buffer.from('probe')]));
  const closePayload = Buffer.from([3, 232]);
  viewer.emit('data', Buffer.concat([masked(10), masked(8, closePayload)]));
  assert.deepEqual(viewer.frames.at(-1), Buffer.from([0x88, 2, 3, 232]));
  assert.equal(viewer.writableEnded, true);
  assert.deepEqual(h.stream.status(), [{ serial: 'device-1', viewers: 1, ready: true }]);
  assert.equal(upstream.destroyed, false);
  other.destroy();
  assert.equal(upstream.destroyed, true);
  viewer.destroy();
});

test('unmasked or oversized inbound control frames close with a protocol error', async t => {
  const h = harness(t);
  const first = h.attach();
  first.emit('data', Buffer.from([0x89, 0]));
  assert.deepEqual(first.frames.at(-1), Buffer.from([0x88, 2, 3, 234]));
  assert.deepEqual(h.stream.status(), []);
  first.destroy();
  const second = h.attach();
  second.emit('data', Buffer.from([0x89, 0xfe]));
  assert.deepEqual(second.frames.at(-1), Buffer.from([0x88, 2, 3, 234]));
  second.destroy();
});

test('disconnect during push cannot start a server or tear down a replacement entry', async t => {
  const h = harness(t);
  const first = h.attach();
  const oldPush = h.commands[0].process;
  first.destroy();
  const replacement = h.attach();
  await turn();
  assert.deepEqual(oldPush.kills, ['SIGKILL']);
  assert.deepEqual(h.stream.status(), [{ serial: 'device-1', viewers: 1, ready: false }]);
  assert.equal(replacement.destroyed, false);
});

test('disconnect while allocating a port leaves no forward or server behind', async t => {
  let allocate;
  const allocated = new Promise(resolve => { allocate = resolve; });
  const h = harness(t, { allocatePort: () => allocated });
  const viewer = h.attach();
  h.commands[0].process.finish();
  await turn();
  viewer.destroy();
  allocate(18001);
  await turn();
  assert.equal(h.commands.some(command => command.kind === 'forward' || command.args.some(arg => arg.includes('app_process'))), false);
  assert.deepEqual(h.stream.status(), []);
});

test('disconnect during forward installation waits for child completion then removes that forward', async t => {
  const h = harness(t);
  const viewer = h.attach();
  h.commands[0].process.finish();
  const forward = await h.waitFor(() => h.commands.find(command => command.kind === 'forward'));
  // A delayed close models an adb command whose side effect precedes its exit.
  forward.process.kill = signal => forward.process.kills.push(signal);
  viewer.destroy();
  await turn();
  assert.equal(h.commands.some(command => command.args.includes('--remove')), false);
  forward.process.finish();
  const removal = await h.waitFor(() => h.commands.find(command => command.args.includes('--remove')));
  assert.equal(removal.args.at(-1), forward.args[3]);
  assert.equal(h.commands.some(command => command.args.some(arg => arg.includes('app_process'))), false);
});

test('cancelling an unready TCP connection destroys it and old process exits cannot kill a replacement', async t => {
  const h = harness(t);
  const { viewer, upstream } = await h.connect();
  const oldServer = h.commands.find(command => command.kind === 'shell').process;
  viewer.destroy();
  const replacement = h.attach();
  await turn();
  assert.equal(upstream.destroyed, true);
  assert.equal(h.commands.filter(command => command.kind === 'push').length, 1);
  oldServer.finish();
  await turn();
  assert.equal(replacement.destroyed, false);
  assert.deepEqual(h.stream.status(), [{ serial: 'device-1', viewers: 1, ready: false }]);
  assert.equal(h.commands.filter(command => command.args.includes('--remove')).length, 1);
});

test('refresh waits for the previous Android capture session to exit before starting another', async t => {
  const h = harness(t);
  const { viewer, upstream } = await h.ready();
  upstream.emit('data', Buffer.concat([packet(config, 0x40), packet(idr, 0x20)]));
  const oldServer = h.commands.find(command => command.kind === 'shell').process;
  viewer.destroy();
  assert.equal(h.sockets[1].destroyed, true, 'control EOF stops the Android controller even when video is idle');
  const replacement = h.attach();
  await turn();
  assert.equal(h.commands.filter(command => command.kind === 'push').length, 1);
  assert.equal(replacement.destroyed, false);
  oldServer.finish();
  await turn();
  const push = h.commands.filter(command => command.kind === 'push')[1];
  assert.ok(push, 'replacement starts only after old capture and forward retire');
  assert.notEqual(push.args.at(-1), h.commands[0].args.at(-1), 'replacement never overwrites another session jar');
  push.process.finish();
  const forward = await h.waitFor(() => h.commands.find(command =>
    command.kind === 'forward' && command.args[3] !== 'tcp:18001' && !command.args.includes('--remove')));
  forward.process.finish();
  const next = await h.waitFor(() => h.sockets[2]);
  next.emit('data', Buffer.concat([Buffer.from([0]), packet(config, 0x40), packet(idr, 0x20)]));
  assert.deepEqual(payloads(replacement), [config, idr]);
});

test('server failure retains bounded diagnostics and closes viewers rather than a silent black stream', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const h = harness(t);
  const { viewer, upstream } = await h.connect();
  const server = h.commands.find(command => command.kind === 'shell').process;
  server.stderr.emit('data', Buffer.from('MediaCodec encoder unavailable'));
  server.finish(1);
  assert.equal(viewer.destroyed, true);
  assert.equal(upstream.destroyed, true);
  assert.deepEqual(h.stream.status(), []);
  assert.match(warn.mock.calls[0].arguments[0], /MediaCodec encoder unavailable/);
});

test('invalid packet lengths terminate the stream before payload allocation', async t => {
  t.mock.method(console, 'warn', () => {});
  const h = harness(t);
  const { upstream, viewer } = await h.ready();
  const header = Buffer.alloc(12);
  header.writeUInt32BE(0xffffffff, 8);
  upstream.emit('data', header);
  assert.equal(viewer.destroyed, true);
  assert.equal(upstream.destroyed, true);
  assert.deepEqual(h.stream.status(), []);
});
