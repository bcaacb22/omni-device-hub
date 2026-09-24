import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseAdbDevices, createAdbControl } from '../adb-control.mjs';
import { classifyAdbDevice, acceptLiveAdbDevice, preferredWorkerDevice } from '../redroid-policy.mjs';

const listing = [
  'List of devices attached',
  '127.0.0.1:5557          device product:redroid_x86_64_only model:redroid12_x86_64_only device:redroid_x86_64_only',
  'emulator-5554          device product:GM1900 model:GM1900 device:unicorn',
  'emulator-5558          device product:2304FPN6DG model:2304FPN6DG device:unicorn'
].join('\n');

describe('in-process ADB control', () => {
  test('parses adb devices -l without treating emulators as ReDroid', () => {
    const devices = parseAdbDevices(listing);
    assert.equal(devices.length, 3);
    assert.equal(classifyAdbDevice(devices[0]), 'redroid');
    assert.equal(classifyAdbDevice(devices[1]), null);
    assert.equal(classifyAdbDevice(devices[2]), null);
    const live = devices.filter(device => acceptLiveAdbDevice(device, ['127.0.0.1:5557']));
    assert.deepEqual(live.map(device => device.serial), ['127.0.0.1:5557']);
  });

  test('rejects offline and unconfigured ReDroid transports', () => {
    const redroid = { details: { product: 'redroid_x86_64_only', model: 'redroid15_x86_64_only' } };
    assert.equal(acceptLiveAdbDevice({ ...redroid, serial: '127.0.0.1:5561', state: 'offline' }), false);
    assert.equal(acceptLiveAdbDevice({ ...redroid, serial: '127.0.0.1:5599', state: 'device' }), false);
    assert.equal(acceptLiveAdbDevice({ ...redroid, serial: '127.0.0.1:5561', state: 'device' }), true);
  });

  test('collapses worker ADB aliases to the lockdown-safe bridge', () => {
    const collapsed = preferredWorkerDevice([
      { serial: '127.0.0.1:5557', state: 'device' },
      { serial: '127.0.0.1:5556', state: 'device' }
    ]);
    assert.equal(collapsed.length, 1);
    assert.equal(collapsed[0].serial, '127.0.0.1:5556');
  });

  test('preserves a second ReDroid endpoint while collapsing only pilot aliases', () => {
    const collapsed = preferredWorkerDevice([
      { serial: '127.0.0.1:5557', state: 'device' },
      { serial: '127.0.0.1:5556', state: 'device' },
      { serial: '127.0.0.1:5558', state: 'device' }
    ]);

    assert.deepEqual(collapsed.map(device => device.serial), [
      '127.0.0.1:5556',
      '127.0.0.1:5558'
    ]);
  });

  test('listDevices uses local ADB and drops emulator serials', async () => {
    const calls = [];
    const control = createAdbControl({
      endpoints: ['127.0.0.1:5556'],
      run: async (args) => {
        calls.push(args);
        if (args[0] === 'connect') return { output: 'connected' };
        if (args[0] === 'devices') return { output: listing };
        throw new Error(`unexpected ${args.join(' ')}`);
      }
    });
    const devices = await control.listDevices({ registeredSerials: [] });
    assert.deepEqual(devices.map(device => device.serial), ['127.0.0.1:5557']);
    assert.ok(calls.some(args => args[0] === 'connect' && args[1] === '127.0.0.1:5556'));
    assert.equal(calls.some(args => String(args).includes('3035')), false);
  });

  test('rejects emulator shell targets', async () => {
    const control = createAdbControl({ run: async () => ({ output: '' }) });
    await assert.rejects(() => control.shell('emulator-5554', 'getprop ro.build.version.release'), /Personal-computer/);
  });

  test('captures a bounded PNG and reports its Android dimensions', async () => {
    const png = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(720, 16);
    png.writeUInt32BE(1280, 20);
    const control = createAdbControl({ run: async args => {
      assert.deepEqual(args, ['-s', '127.0.0.1:5556', 'exec-out', 'screencap', '-p']);
      return png;
    } });
    const screen = await control.screenshot('127.0.0.1:5556');
    assert.equal(screen.mimeType, 'image/png');
    assert.equal(screen.width, 720);
    assert.equal(screen.height, 1280);
    assert.equal(Buffer.from(screen.imageBase64, 'base64').equals(png), true);
  });

  test('launches a package through its resolved activity instead of monkey', async () => {
    const calls = [];
    const control = createAdbControl({ run: async args => {
      calls.push(args);
      if (args.includes('resolve-activity')) {
        return { output: 'com.zhiliaoapp.musically/com.ss.android.ugc.aweme.splash.SplashActivity' };
      }
      return { output: 'Starting: Intent' };
    } });
    const result = await control.launchPackage('127.0.0.1:5556', 'com.zhiliaoapp.musically');
    assert.equal(result.component, 'com.zhiliaoapp.musically/com.ss.android.ugc.aweme.splash.SplashActivity');
    assert.deepEqual(calls[1], [
      '-s', '127.0.0.1:5556', 'shell', 'am', 'start', '-n',
      'com.zhiliaoapp.musically/com.ss.android.ugc.aweme.splash.SplashActivity'
    ]);
    assert.equal(calls.flat().includes('monkey'), false);
    await assert.rejects(() => control.launchPackage('127.0.0.1:5556', 'bad package'), /invalid/);
  });

  test('allows only bounded supervised input actions', async () => {
    const calls = [];
    const control = createAdbControl({ run: async args => { calls.push(args); return { output: '' }; } });
    await control.input('127.0.0.1:5556', { action: 'tap', x: 120, y: 240 });
    await control.input('127.0.0.1:5556', { action: 'text', text: 'hello world' });
    assert.deepEqual(calls[0].slice(-5), ['shell', 'input', 'tap', '120', '240']);
    assert.deepEqual(calls[1].slice(-4), ['shell', 'input', 'text', 'hello%sworld']);
    // Swipe is supported so feeds can be scrolled and things dragged, but it is
    // bounded exactly like tap, and unknown gestures stay rejected.
    await control.input('127.0.0.1:5556', { action: 'swipe', x1: 10, y1: 900, x2: 10, y2: 300, durationMs: 250 });
    assert.deepEqual(calls[2].slice(-8, -1), ['shell', 'input', 'swipe', '10', '900', '10', '300']);
    assert.equal(calls[2].at(-1), '250');
    await control.input('127.0.0.1:5556', { action: 'double_tap', x: 5, y: 6 });
    assert.deepEqual(calls[3].slice(-5), ['shell', 'input', 'tap', '5', '6']);
    assert.deepEqual(calls[4].slice(-5), ['shell', 'input', 'tap', '5', '6']);
    await assert.rejects(() => control.input('127.0.0.1:5556', { action: 'pinch', x: 1, y: 2 }), /not allowed/);
    await assert.rejects(() => control.input('127.0.0.1:5556', { action: 'swipe', x1: -1, y1: 2, x2: 3, y2: 4 }), /outside/);
    await assert.rejects(() => control.input('127.0.0.1:5556', { action: 'tap', x: -1, y: 2 }), /outside/);
  });
  test('scales reduced video gestures to the current rotated Android viewport', async () => {
    const events = [];
    let frame = '1080, 2400';
    const control = createAdbControl({ run: async args => {
      if (args.includes('dumpsys')) return {
        output: `Viewport INTERNAL: displayId=0, logicalFrame=[0, 0, ${frame}], isActive=[1]`
      };
      events.push(args.slice(-3));
      return { output: '' };
    } });
    const motion = (phase, x, y, width = 324, height = 720) =>
      control.input('device', { action: 'motion', phase, x, y, width, height });
    await motion('DOWN', 162, 360);
    await motion('MOVE', 323, 719);
    await motion('UP', 162, 360);
    assert.deepEqual(events, [
      ['DOWN', '540', '1200'], ['MOVE', '1076', '2396'], ['UP', '540', '1200']
    ]);
    await assert.rejects(motion('MOVE', 162, 360), /Start a new gesture/);
    frame = '2400, 1080';
    await motion('DOWN', 360, 162, 720, 324);
    assert.deepEqual(events.at(-1), ['DOWN', '1200', '540']);
    await assert.rejects(motion('MOVE', 162, 360), /viewport changes/);
    await motion('CANCEL', 360, 162, 720, 324);
    await assert.rejects(motion('DOWN', 324, 0), /outside the video viewport/);
  });

  test('refuses scaled input when Android cannot identify the active display', async () => {
    const control = createAdbControl({ run: async () => ({ output: 'No active viewport' }) });
    await assert.rejects(control.input('device', {
      action: 'motion', phase: 'DOWN', x: 5, y: 5, width: 324, height: 720
    }), /display dimensions are unavailable/);
  });
});
