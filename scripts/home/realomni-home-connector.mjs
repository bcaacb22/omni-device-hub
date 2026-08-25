import { spawn } from 'node:child_process';
import { hostname, platform, release } from 'node:os';
import { readFileSync } from 'node:fs';

const VERSION = '1.0.0';
const configPath = process.env.OMNI_HOME_CONNECTOR_CONFIG || process.argv[2];
if (!configPath) throw new Error('Pass the connector config file path.');
const config = JSON.parse(readFileSync(configPath, 'utf8'));
const server = String(config.server || '').replace(/\/+$/, '');
const connectorToken = String(config.token || '');
const adb = String(config.adbPath || 'adb');
if (!/^https:\/\//i.test(server)) throw new Error('The connector server must use HTTPS.');
if (connectorToken.length < 32) throw new Error('The connector token is missing or incomplete.');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function run(args, { binary = false, timeout = 45_000, maxBytes = 12 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(adb, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    let size = 0;
    const timer = setTimeout(() => { child.kill(); reject(new Error('ADB command timed out.')); }, timeout);
    child.stdout.on('data', chunk => { size += chunk.length; if (size > maxBytes) child.kill(); else stdout.push(chunk); });
    child.stderr.on('data', chunk => { size += chunk.length; if (size > maxBytes) child.kill(); else stderr.push(chunk); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (size > maxBytes) return reject(new Error('ADB output exceeded the connector limit.'));
      const out = Buffer.concat(stdout);
      const err = Buffer.concat(stderr).toString('utf8').trim();
      if (code !== 0) return reject(new Error(err || `ADB exited with code ${code}.`));
      resolve(binary ? out : out.toString('utf8').trim());
    });
  });
}

async function devices() {
  const output = await run(['devices', '-l']);
  return output.split(/\r?\n/).slice(1).map(line => line.trim()).filter(Boolean).map(line => {
    const [serial, state, ...details] = line.split(/\s+/);
    return { serial, state, details: details.join(' ') };
  });
}

async function requireDevice(serial) {
  const known = await devices();
  const device = known.find(item => item.serial === serial && item.state === 'device');
  if (!device) throw new Error('The requested LDPlayer/ADB device is not currently connected.');
  return device;
}

async function execute(job) {
  if (job.action === 'discover') return { devices: await devices() };
  await requireDevice(job.target);
  if (job.action === 'screenshot') {
    const image = await run(['-s', job.target, 'exec-out', 'screencap', '-p'], { binary: true });
    return { mimeType: 'image/png', imageBase64: image.toString('base64'), capturedAt: new Date().toISOString() };
  }
  const keycodes = { wake: 'KEYCODE_WAKEUP', home: 'KEYCODE_HOME', back: 'KEYCODE_BACK' };
  if (keycodes[job.action]) {
    await run(['-s', job.target, 'shell', 'input', 'keyevent', keycodes[job.action]]);
    return { ok: true };
  }
  if (job.action === 'reboot') {
    await run(['-s', job.target, 'reboot'], { timeout: 15_000 });
    return { requested: true };
  }
  throw new Error('The server requested an unsupported connector action.');
}

async function api(path, body) {
  const response = await fetch(`${server}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-omni-connector-token': connectorToken },
    body: JSON.stringify(body), signal: AbortSignal.timeout(60_000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Owner Room returned ${response.status}.`);
  return data;
}

console.log(`RealOmni Home Connector ${VERSION} starting for ${hostname()}.`);
let failureDelay = 3_000;
while (true) {
  try {
    const inventory = await devices().catch(() => []);
    const response = await api('/api/owner/connector/poll', {
      metadata: { hostname: hostname(), platform: platform(), release: release(), version: VERSION, devices: inventory }
    });
    failureDelay = 3_000;
    if (!response.job) { await wait(Math.max(1_000, Number(response.pollAfterMs || 3_000))); continue; }
    try {
      const result = await execute(response.job);
      await api(`/api/owner/connector/jobs/${response.job.id}/complete`, { ok: true, result });
    } catch (error) {
      await api(`/api/owner/connector/jobs/${response.job.id}/complete`, { ok: false, result: { error: error.message || 'Connector action failed.' } });
    }
  } catch (error) {
    console.error(`${new Date().toISOString()} connector_error=${error.message || error}`);
    await wait(failureDelay);
    failureDelay = Math.min(60_000, failureDelay * 2);
  }
}

