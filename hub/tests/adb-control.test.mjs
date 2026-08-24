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
});
