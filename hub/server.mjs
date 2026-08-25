import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, extname } from 'node:path';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { openDatabase } from './storage/db.mjs';
import { createInventoryRouter, isInventoryPath } from './inventory/router.mjs';
import { createAdbControl } from './adb-control.mjs';
import { OPERATIONAL_PROVIDER } from './redroid-policy.mjs';
import { createOwnerRoom } from './owner/service.mjs';

const port = Number(process.env.PORT || 3036);
const here = fileURLToPath(new URL('.', import.meta.url));
const publicDir = join(here, 'public');
const ownerPublicDir = join(here, 'owner', 'public');
const adbControl = createAdbControl();
let agnesKey = process.env.AGNES_API_KEY || '';
delete process.env.AGNES_API_KEY;

const ALLOWED_DEVICE_ACTIONS = new Set(['wake', 'sleep', 'home', 'back', 'reboot']);
const GENERIC_ADB_LAUNCH_PATTERNS = [
  /\b(?:am|cmd\s+activity)\s+(?:start|start-activity|startservice|start-service|broadcast)\b/i,
  /\bmonkey\b/i,
  /\binput\s+(?:tap|swipe|text|keyevent)\b/i,
  /\buiautomator\b/i,
  /\bapp_process\b/i,
  /\breboot\b/i
];
function assertGenericAdbCommandIsNotLaunchCapable(args) {
  if (!Array.isArray(args) || !args.length) throw new Error('Choose an ADB command first.');
  const command = args.map(value => String(value).trim()).filter(Boolean).join(' ');
  if (GENERIC_ADB_LAUNCH_PATTERNS.some(pattern => pattern.test(command))) {
    throw new Error('Launch-capable ADB commands are blocked here. Social apps must use the server-side gated launch endpoint.');
  }
}

const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
const safeJson = async req => {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) { chunks.push(chunk); size += chunk.length; if (size > 8 * 1024 * 1024) throw new Error('Request is too large.'); }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
};
async function call(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(45000) });
  const body = await response.text();
  let data; try { data = JSON.parse(body); } catch { data = { output: body }; }
  if (!response.ok) throw new Error(data?.error?.message || data?.error || data?.message || `Request failed (${response.status}).`);
  return data;
}

function parsePlan(content) {
  const raw = String(content || '');
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const cleaned = fenced ? fenced[1] : raw.trim();
  try {
    const plan = JSON.parse(cleaned);
    const steps = Array.isArray(plan.steps) ? plan.steps.slice(0, 8).map(step => {
      let args = Array.isArray(step.args) ? step.args.map(value => String(value).trim()).filter(Boolean) : [];
      if (args[0]?.toLowerCase() === 'adb') args.shift();
      if (args[0] === '-s') args = args.slice(2);
      return { title: String(step.title || 'Suggested step'), effect: String(step.effect || 'Review before running.'), needsApproval: true, args };
    }) : [];
    return { answer: String(plan.answer || 'Here is the suggested plan.'), steps };
  } catch { return { answer: String(content || 'Agnes did not return a usable answer.'), steps: [] }; }
}

function registeredRedroidSerials() {
  try {
    return inventoryDb.prepare(
      `SELECT adb_serial FROM devices
        WHERE provider = ? AND status != 'retired' AND adb_serial IS NOT NULL`
    ).all(OPERATIONAL_PROVIDER).map(row => row.adb_serial);
  } catch {
    return [];
  }
}

async function overview() {
  const registered = registeredRedroidSerials();
  const [adb, devices, container] = await Promise.allSettled([
    adbControl.status(),
    adbControl.listDevices({ registeredSerials: registered }),
    adbControl.containerStatus()
  ]);
  return {
    adb: adb.status === 'fulfilled' ? adb.value : { ready: false, error: 'Device controls are not running.', transport: 'local-adb' },
    devices: devices.status === 'fulfilled' ? devices.value : [],
    container: container.status === 'fulfilled' ? container.value : { status: 'unknown' }
  };
}

const inventoryDb = openDatabase();
let ownerRoom = null;
let ownerRoomStartupError = null;
try { ownerRoom = createOwnerRoom(); }
catch (error) {
  ownerRoomStartupError = error;
  console.warn(`Owner Room unavailable: ${error.message || error}`);
}

async function androidVersion(serial) {
  try {
    const result = await adbControl.shell(serial, 'getprop ro.build.version.release', { timeout: 12000 });
    const value = String(result?.output ?? '').trim().split('\n')[0].trim();
    return /^\d+(\.\d+)*$/.test(value) ? value : null;
  } catch { return null; }
}

async function liveDevices() {
  const registered = registeredRedroidSerials();
  let adbDevices = [];
  let adbReadable = false;
  try {
    adbDevices = await adbControl.listDevices({ registeredSerials: registered });
    adbReadable = true;
  } catch {
    adbDevices = [];
  }
  const enriched = await Promise.all(adbDevices.map(async device => ({
    ...device,
    androidVersion: device.state === 'device' ? await androidVersion(device.serial) : null
  })));
  return { adbDevices: enriched, sources: { adb: adbReadable } };
}

const EGRESS_PROBE_HOST = 'api.ipify.org';
function parseAndroidEgressProbe(response) {
  const text = String(response || '').replace(/\r+\n/g, '\n').replace(/\r/g, '\n');
  if (!/^HTTP\/\d(?:\.\d)?\s+200\b/m.test(text)) return null;
  const body = text.split(/\n{2,}/).at(-1).trim();
  const candidate = body.split(/\s+/)[0]?.trim().toLowerCase() || '';
  return isIP(candidate) ? candidate : null;
}

async function inspectDeviceSafety(serial, context = {}) {
  const shell = async command => {
    const result = await adbControl.shell(serial, command);
    return String(result?.output ?? '').trim();
  };
  const [boot, bootId, androidBootToken, packages, alwaysOn, lockdown, connectivity] = await Promise.all([
    shell('getprop sys.boot_completed'),
    shell('cat /proc/sys/kernel/random/boot_id'),
    shell('getprop ro.boottime.init'),
    shell('cmd package list packages com.scheler.superproxy'),
    shell('settings get secure always_on_vpn_app'),
    shell('settings get secure always_on_vpn_lockdown'),
    shell('dumpsys connectivity')
  ]);

  let observedExitIp = null;
  let egressProbeSucceeded = false;
  if (context.assignmentId && context.proxyId && context.assignedProxyExitIp) {
    try {
      const command = `(printf 'GET / HTTP/1.0\\r\\nHost: ${EGRESS_PROBE_HOST}\\r\\nConnection: close\\r\\n\\r\\n'; sleep 2) | toybox nc -4 -w 10 -W 10 ${EGRESS_PROBE_HOST} 80`;
      observedExitIp = parseAndroidEgressProbe(await shell(command));
      egressProbeSucceeded = Boolean(observedExitIp);
    } catch {
      // Structural VPN observations remain useful, but failed egress must block launch.
    }
  }

  const packageSetting = alwaysOn && !['null', 'none'].includes(alwaysOn.toLowerCase()) ? alwaysOn : null;
  return {
    bootId,
    androidBootToken,
    bootCompleted: boot === '1',
    superProxyInstalled: /(?:^|\n)package:com\.scheler\.superproxy(?:\s|$)/.test(packages),
    alwaysOnVpnPackage: packageSetting,
    lockdownEnabled: lockdown === '1',
    vpnTransportVisible: /TRANSPORT_VPN|type:\s*VPN|VPN[^\n]*CONNECTED/i.test(connectivity),
    egressProbeSource: 'android-shell-http',
    egressProbeTarget: EGRESS_PROBE_HOST,
    egressProbeSucceeded,
    observedExitIp
  };
}

async function launchDeviceApp(serial, packageName) {
  return adbControl.launchPackage(serial, packageName);
}

async function inspectDevicePackage(serial, packageName) {
  const result = await adbControl.command(serial, [
    'shell', 'cmd', 'package', 'list', 'packages', packageName
  ], { timeout: 15000 });
  return String(result?.output || '').split(/\r?\n/).some(line => line.trim() === `package:${packageName}`);
}

const inventory = createInventoryRouter({
  db: inventoryDb,
  liveDevices,
  inspectDeviceSafety,
  inspectDevicePackage,
  launchDeviceApp,
  captureDeviceScreen: serial => adbControl.screenshot(serial),
  controlDeviceInput: (serial, input) => adbControl.input(serial, input)
});

async function handleApi(req, res, path) {
  try {
    if (req.method === 'GET' && path === '/api/ping') return send(res, 200, { ready: true });
    if (req.method === 'GET' && path === '/api/overview') return send(res, 200, await overview());
    if (req.method === 'GET' && path === '/api/agnes/status') return send(res, 200, { connected: Boolean(agnesKey) });
    if (isInventoryPath(path)) {
      const payload = req.method === 'GET' ? {} : await safeJson(req);
      const result = await inventory.handle({ method: req.method, path, body: payload });
      return send(res, result.status, result.body);
    }
    const body = await safeJson(req);
    if (req.method === 'POST' && path === '/api/agnes/connect') {
      const key = String(body.key || '').trim();
      if (!key.startsWith('sk-')) throw new Error('That Agnes key does not look complete.');
      agnesKey = key;
      return send(res, 200, { connected: true });
    }
    if (req.method === 'POST' && path === '/api/agnes/ask') {
      if (!agnesKey) return send(res, 400, { error: 'Connect Agnes first.' });
      const question = String(body.question || '').trim();
      const serial = String(body.serial || '').trim();
      if (!question) return send(res, 400, { error: 'Write what you want to do first.' });
      const result = await call('https://apihub.agnes-ai.com/v1/chat/completions', {
        method: 'POST', headers: { authorization: `Bearer ${agnesKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'agnes-2.0-flash', temperature: 0.2, messages: [
          { role: 'system', content: 'You are the Android Device Hub assistant. Help with only the device the user selected. Give concise, safe, plain-English guidance. Never claim to have run commands. Return ONLY JSON: {"answer":"short explanation","steps":[{"title":"plain action name","args":["adb","arguments","without","adb","itself"],"effect":"what it does","needsApproval":true}]}. Only include ADB steps when appropriate. Avoid destructive steps unless explicitly requested. Do not include secrets.' },
          { role: 'user', content: `Selected Android device: ${serial || 'none selected'}. Request: ${question}` }
        ] })
      });
      return send(res, 200, parsePlan(result?.choices?.[0]?.message?.content));
    }
    if (req.method === 'POST' && path === '/api/adb/run') {
      assertGenericAdbCommandIsNotLaunchCapable(body.args);
      return send(res, 200, await adbControl.command(body.serial, body.args, { timeout: body.timeout || 45000 }));
    }
    if (req.method === 'POST' && path === '/api/adb/open') {
      const serial = String(body.serial || '').trim();
      if (!serial) throw new Error('Choose a device first.');
      return send(res, 200, await adbControl.openDevice(serial));
    }
    if (req.method === 'POST' && path === '/api/adb/action') {
      const serial = String(body.serial || '').trim();
      const action = String(body.action || '').trim();
      if (!ALLOWED_DEVICE_ACTIONS.has(action)) throw new Error('Unknown device action.');
      if (action === 'reboot') {
        const device = inventory.repository.findDeviceBySerial(serial);
        if (device) {
          inventory.repository.inTransaction(() => {
            inventory.repository.invalidateDeviceSafety(device.id, 'Android reboot requested; fresh evidence is required.');
            inventory.repository.recordEvent({
              actor: 'operator', deviceId: device.id, eventType: 'device.reboot',
              result: 'requested', detail: 'Android reboot requested through the Device Hub.'
            });
          });
        }
      }
      return send(res, 200, await adbControl.action(serial, action));
    }
    return send(res, 404, { error: 'Not found.' });
  } catch (error) { return send(res, 400, { error: error.message || 'Something went wrong.' }); }
}
createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`); const path = decodeURIComponent(url.pathname);
  if (path.startsWith('/api/owner/')) {
    if (!ownerRoom) return send(res, 503, { error: 'Owner Room is not initialized.', detail: process.env.NODE_ENV === 'development' ? ownerRoomStartupError?.message : undefined });
    return ownerRoom.handle(req, res, path);
  }
  if (path.startsWith('/api/')) return handleApi(req, res, path);
  if (path === '/owner' || path.startsWith('/owner/')) {
    const requested = path === '/owner' || path === '/owner/' ? 'index.html' : path.slice('/owner/'.length);
    const file = join(ownerPublicDir, requested);
    if (!file.startsWith(ownerPublicDir) || !existsSync(file)) { res.writeHead(404); return res.end('Not found'); }
    try {
      const content = await readFile(file);
      res.writeHead(200, {
        'content-type': types[extname(file)] || 'application/octet-stream',
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY'
      });
      return res.end(content);
    } catch { res.writeHead(500); return res.end('Unable to load the Owner Room.'); }
  }
  const requested = path === '/' ? 'index.html' : path.replace(/^\/+/, '');
  const file = join(publicDir, requested);
  if (!file.startsWith(publicDir) || !existsSync(file)) { res.writeHead(404); return res.end('Not found'); }
  try { const content = await readFile(file); res.writeHead(200, { 'content-type': types[extname(file)] || 'application/octet-stream' }); res.end(content); } catch { res.writeHead(500); res.end('Unable to load this page.'); }
}).listen(port, '127.0.0.1', () => console.log(`Omni Device Hub is ready at http://127.0.0.1:${port}`));
