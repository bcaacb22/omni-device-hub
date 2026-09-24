// In-process ADB control for the GCP ReDroid worker.
//
// Hub talks to ADB on this host: worker loopback bridge, container adbd, or an
// operator SSH tunnel. Live discovery never includes personal-computer emulator serials.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  DEFAULT_ADB_ENDPOINTS, PILOT_CONTAINER, classifyAdbDevice,
  acceptLiveAdbDevice, isEmulatorSerial, preferredWorkerDevice
} from './redroid-policy.mjs';

const ACTIONS = {
  wake: ['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP'],
  sleep: ['shell', 'input', 'keyevent', 'KEYCODE_SLEEP'],
  home: ['shell', 'input', 'keyevent', 'KEYCODE_HOME'],
  back: ['shell', 'input', 'keyevent', 'KEYCODE_BACK'],
  reboot: ['reboot']
};

export function parseAdbDevices(output) {
  return String(output || '').split(/\r?\n/).slice(1).filter(Boolean).map(line => {
    const [serial, state, ...rest] = line.trim().split(/\s+/);
    const details = Object.fromEntries(rest.map(part => {
      const match = part.match(/^([^:=]+)[:=](.*)$/s);
      return match ? [match[1], match[2]] : [part, true];
    }));
    return { serial, state, details, label: details.model ? `${details.model} · ${serial}` : serial };
  }).filter(device => device.serial);
}

function spawnProgram(program, args, { timeout = 30000, binary = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { windowsHide: true });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${program} did not finish in time.`));
    }, timeout);
    child.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', code => {
      clearTimeout(timer);
      const out = Buffer.concat(stdout);
      const err = Buffer.concat(stderr).toString().trim();
      if (code !== 0) return reject(new Error(err || `${program} exited with code ${code}.`));
      resolve(binary ? out : { output: out.toString().trim(), warning: err });
    });
  });
}

function resolveScrcpy(adbPath) {
  const dir = dirname(adbPath);
  for (const name of ['scrcpy.exe', 'scrcpy']) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return 'scrcpy';
}

export function createAdbControl({
  adbPath = process.env.ADB_PATH || 'adb',
  endpoints = DEFAULT_ADB_ENDPOINTS,
  run = null,
  containerName = PILOT_CONTAINER
} = {}) {
  const execute = (args, options) => (run ? run(args, options) : spawnProgram(adbPath, args, options));
  const motionViewports = new Map();

  async function status() {
    try {
      const { output } = await execute(['version'], { timeout: 8000 });
      return { ready: true, version: String(output || '').split(/\r?\n/)[0], transport: 'local-adb' };
    } catch (error) {
      return { ready: false, error: `ADB is not available: ${error.message}`, transport: 'local-adb' };
    }
  }

  async function connectKnownEndpoints() {
    const connected = [];
    for (const endpoint of endpoints) {
      try {
        await execute(['connect', endpoint], { timeout: 4000 });
        connected.push(endpoint);
      } catch {
        // Endpoint is absent on this host (Windows vs worker). That is expected.
      }
    }
    return connected;
  }

  async function listDevices({ registeredSerials = [], connect = true } = {}) {
    if (connect) await connectKnownEndpoints();
    let listed = [];
    try {
      const { output } = await execute(['devices', '-l'], { timeout: 12000 });
      listed = parseAdbDevices(output);
    } catch (error) {
      throw new Error(`ADB device list failed: ${error.message}`);
    }
    const accepted = listed.filter(device => acceptLiveAdbDevice(device, registeredSerials));
    return preferredWorkerDevice(accepted);
  }

  async function shell(serial, command, { timeout = 45000 } = {}) {
    const target = String(serial || '').trim();
    const text = String(command || '').trim();
    if (!target) throw new Error('Choose a device first.');
    if (isEmulatorSerial(target)) throw new Error('Personal-computer emulators are not part of the ReDroid fleet.');
    if (!text) throw new Error('Enter a command.');
    return execute(['-s', target, 'shell', text], { timeout });
  }

  async function command(serial, args, { timeout = 45000 } = {}) {
    const target = String(serial || '').trim();
    const argv = Array.isArray(args) ? args.map(value => String(value).trim()).filter(Boolean) : [];
    if (!argv.length) throw new Error('Choose an ADB command first.');
    if (argv.some(arg => arg.length > 4096) || argv.length > 32) throw new Error('That command is too large.');
    if (target && isEmulatorSerial(target)) throw new Error('Personal-computer emulators are not part of the ReDroid fleet.');
    return execute(target ? ['-s', target, ...argv] : argv, { timeout });
  }

  async function action(serial, name) {
    const argv = ACTIONS[String(name || '').trim()];
    if (!argv) throw new Error('Unknown device action.');
    return command(serial, argv, { timeout: name === 'reboot' ? 20000 : 15000 });
  }

  async function screenshot(serial) {
    const target = String(serial || '').trim();
    if (!target) throw new Error('Choose a device first.');
    if (isEmulatorSerial(target)) throw new Error('Personal-computer emulators are not part of the ReDroid fleet.');
    // ReDroid's software-rendered frame can take tens of seconds to flush when
    // a translated ARM social app is actively rendering. Keep this bounded,
    // but allow one full frame instead of killing a healthy capture at 20s.
    const output = await execute(['-s', target, 'exec-out', 'screencap', '-p'], { timeout: 60000, binary: true });
    const png = Buffer.isBuffer(output) ? output : Buffer.from(output?.output || '', 'binary');
    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    if (png.length < 24 || png.length > 8 * 1024 * 1024 || !png.subarray(0, 8).equals(signature)) {
      throw new Error('Android returned an invalid or oversized screen capture.');
    }
    return {
      mimeType: 'image/png',
      imageBase64: png.toString('base64'),
      width: png.readUInt32BE(16),
      height: png.readUInt32BE(20)
    };
  }

  async function launchPackage(serial, packageName) {
    const packageId = String(packageName || '').trim().toLowerCase();
    if (!/^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+$/.test(packageId)) {
      throw new Error('That Android package name is invalid.');
    }
    const resolved = await command(serial, [
      'shell', 'cmd', 'package', 'resolve-activity', '--brief',
      '-a', 'android.intent.action.MAIN',
      '-c', 'android.intent.category.LAUNCHER',
      packageId
    ], { timeout: 15000 });
    const component = String(resolved?.output || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1);
    if (!component || !component.startsWith(`${packageId}/`) || !/^[A-Za-z0-9_.$]+\/[A-Za-z0-9_.$]+$/.test(component)) {
      throw new Error('Android could not resolve the application launcher activity.');
    }
    const launched = await command(serial, ['shell', 'am', 'start', '-n', component], { timeout: 20000 });
    const output = String(launched?.output || '').trim();
    if (/^(?:Error|Exception):/im.test(output)) {
      throw new Error('Android rejected the application launch request.');
    }
    return { component, output: output.slice(0, 500) || 'Launch requested.' };
  }

  async function input(serial, request = {}) {
    const actionName = String(request.action || '').trim().toLowerCase();
    if (['wake', 'home', 'back'].includes(actionName)) {
      await action(serial, actionName);
      return { action: actionName };
    }
    if (actionName === 'tap') {
      const x = Number(request.x);
      const y = Number(request.y);
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x > 8192 || y > 8192) {
        throw new Error('Tap coordinates are outside the supported Android screen bounds.');
      }
      await command(serial, ['shell', 'input', 'tap', String(x), String(y)], { timeout: 15000 });
      return { action: 'tap', x, y };
    }
    if (actionName === 'motion') {
      // Real finger events. `input swipe` is a single canned gesture with a fixed
      // path, so flings, slow drags and inertial scrolling all feel identical and
      // wrong. DOWN / MOVE / UP lets the console track an actual pointer, which is
      // what makes the phone feel live.
      const phase = String(request.phase || '').trim().toUpperCase();
      if (!['DOWN', 'MOVE', 'UP', 'CANCEL'].includes(phase)) {
        throw new Error('Motion phase must be DOWN, MOVE, UP, or CANCEL.');
      }
      let x = Number(request.x);
      let y = Number(request.y);
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x > 8192 || y > 8192) {
        throw new Error('Motion coordinates are outside the supported Android screen bounds.');
      }
      if (request.width !== undefined || request.height !== undefined) {
        const width = Number(request.width);
        const height = Number(request.height);
        if (![width, height].every(value => Number.isInteger(value) && value > 0 && value <= 8192)
            || x >= width || y >= height) {
          throw new Error('Motion coordinates are outside the video viewport.');
        }
        if (phase === 'DOWN') {
          motionViewports.delete(serial);
          const result = await command(serial, ['shell', 'dumpsys', 'input'], { timeout: 10000 });
          const viewport = String(result.output || '').split(/\r?\n/).find(line =>
            /\bViewport\b/.test(line) && /\bdisplayId=0\b/.test(line) && /isActive=\[1\]/.test(line));
          const frame = viewport?.match(/logicalFrame=\[\s*(\d+),\s*(\d+),\s*(\d+),\s*(\d+)\]/);
          if (!frame) throw new Error('Android display dimensions are unavailable.');
          const [left, top, right, bottom] = frame.slice(1).map(Number);
          if (right <= left || bottom <= top || right > 8192 || bottom > 8192) {
            throw new Error('Android display dimensions are outside supported bounds.');
          }
          motionViewports.set(serial, { width, height, left, top, right, bottom });
        }
        const viewport = motionViewports.get(serial);
        if (!viewport || viewport.width !== width || viewport.height !== height) {
          throw new Error('Start a new gesture after the video viewport changes.');
        }
        x = Math.min(viewport.right - 1, viewport.left + Math.floor(x * (viewport.right - viewport.left) / width));
        y = Math.min(viewport.bottom - 1, viewport.top + Math.floor(y * (viewport.bottom - viewport.top) / height));
      }
      if (phase === 'UP' || phase === 'CANCEL') motionViewports.delete(serial);
      await command(serial, ['shell', 'input', 'motionevent', phase, String(x), String(y)], { timeout: 10000 });
      return { action: 'motion', phase, x, y };
    }
    if (actionName === 'swipe') {
      // Scrolling a feed is a swipe. Coordinates and duration are bounded so a
      // malformed model argument cannot turn into an arbitrary gesture.
      const coords = ['x1', 'y1', 'x2', 'y2'].map(key => Number(request[key]));
      if (coords.some(value => !Number.isInteger(value) || value < 0 || value > 8192)) {
        throw new Error('Swipe coordinates are outside the supported Android screen bounds.');
      }
      const duration = Number.isInteger(Number(request.durationMs))
        ? Math.min(Math.max(Number(request.durationMs), 50), 3000)
        : 300;
      const [x1, y1, x2, y2] = coords;
      await command(serial, ['shell', 'input', 'swipe', String(x1), String(y1), String(x2), String(y2), String(duration)], { timeout: 15000 });
      return { action: 'swipe', x1, y1, x2, y2, durationMs: duration };
    }
    if (actionName === 'double_tap') {
      // TikTok's like gesture. Sent as two taps because Android has no double-tap
      // input verb; the gap must stay under the platform double-tap timeout.
      const x = Number(request.x);
      const y = Number(request.y);
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x > 8192 || y > 8192) {
        throw new Error('Tap coordinates are outside the supported Android screen bounds.');
      }
      await command(serial, ['shell', 'input', 'tap', String(x), String(y)], { timeout: 15000 });
      await command(serial, ['shell', 'input', 'tap', String(x), String(y)], { timeout: 15000 });
      return { action: 'double_tap', x, y };
    }
    if (actionName === 'text') {
      const value = String(request.text || '');
      if (!value || value.length > 256 || /[\r\n\0]/.test(value)) {
        throw new Error('Enter one line of text (maximum 256 characters).');
      }
      // Android's input command uses %s for spaces. Shell metacharacters are escaped
      // because adb joins shell arguments before the remote shell evaluates them.
      const encoded = value.replace(/ /g, '%s').replace(/([\\&|;<>()$`"'])/g, '\\$1');
      await command(serial, ['shell', 'input', 'text', encoded], { timeout: 15000 });
      return { action: 'text', characters: value.length };
    }
    throw new Error('That supervised input action is not allowed.');
  }

  async function containerStatus(name = containerName) {
    try {
      const result = await spawnProgram('docker', ['inspect', '-f', '{{.State.Status}}|{{.State.Running}}|{{.Name}}', name], { timeout: 4000 });
      const [state, running, dockerName] = String(result.output || '').split('|');
      return {
        name,
        status: state || 'unknown',
        running: running === 'true',
        dockerName: dockerName || name
      };
    } catch {
      return { name, status: 'unknown', running: null, note: 'Container inspect is only available on the GCP worker.' };
    }
  }

  async function openDevice(serial) {
    const target = String(serial || '').trim();
    if (!target) throw new Error('Choose a device first.');
    if (isEmulatorSerial(target)) throw new Error('Personal-computer emulators are not part of the ReDroid fleet.');
    const viewer = resolveScrcpy(adbPath);
    try {
      const child = spawn(viewer, ['-s', target, '--window-title', `RealOmni ${target}`], {
        detached: true, stdio: 'ignore', windowsHide: false
      });
      child.unref();
      return { opened: true, message: `Opening device ${target}.` };
    } catch {
      return { opened: false, message: 'A device viewer is not installed on this host. The device is still selected for ADB controls.' };
    }
  }

  return {
    status,
    listDevices,
    shell,
    command,
    action,
    launchPackage,
    screenshot,
    input,
    containerStatus,
    openDevice,
    connectKnownEndpoints,
    classifyAdbDevice
  };
}
