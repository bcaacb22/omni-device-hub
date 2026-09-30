import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, extname } from 'node:path';
import { isIP } from 'node:net';
import { createConnection } from 'node:net';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { openDatabase } from './storage/db.mjs';
import { createInventoryRouter, isInventoryPath } from './inventory/router.mjs';
import { createAdbControl } from './adb-control.mjs';
import { createDeviceStream } from './device-stream.mjs';
import { OPERATIONAL_PROVIDER } from './redroid-policy.mjs';
import { createVesselReadiness } from './vessel-readiness.mjs';
import { buildProfileWorkerPayload } from './profile-dispatch.mjs';
import { openSecret } from './storage/secrets.mjs';
import { createOwnerRoom } from './owner/service.mjs';
import { createOmniAgentService, AUTO_TOOLS, APPROVAL_TOOLS } from './agent/service.mjs';
import { loadAgentEndpointConfig, createEndpointCompleter, endpointSelfCheck } from './agent/config.mjs';
import { createGovernance, isAgentActor } from './governance/authority.mjs';
import { createC2ShadowService } from './platform/c2-shadow.mjs';
import { createNativeTikTokService } from './platform/native-tiktok.mjs';
import { createNativeInstagramService } from './platform/native-instagram.mjs';
import { createContentLibrary } from './platform/content-library.mjs';
import { createScrapingService } from './platform/scraping.mjs';
import { createDiscoveryRunner } from './platform/discovery-runner.mjs';
import { createTikTokDiscoveryAdapter } from './platform/tiktok-discovery.mjs';
import { createReportingService } from './platform/reporting.mjs';

const port = Number(process.env.PORT || 3036);
const here = fileURLToPath(new URL('.', import.meta.url));
const publicDir = join(here, 'public');
const ownerPublicDir = join(here, 'owner', 'public');
const adbControl = createAdbControl();
const deviceStream = createDeviceStream({ adbPath: process.env.ADB_PATH || 'adb' });
const profileWorkerSocket = process.env.OMNI_PROFILE_WORKER_SOCKET || '/run/realomni/profile-worker.sock';
const tiktokNativeSocket = process.env.OMNI_TIKTOK_NATIVE_SOCKET || '/run/realomni/tiktok-native.sock';
const instagramNativeSocket = process.env.OMNI_INSTAGRAM_NATIVE_SOCKET || '/run/realomni/instagram-native.sock';
// ADR 001 §3: the agent endpoint (base_url/model/key) is resolved at boot from
// Thomas's Hermes config.yaml — never hardcoded, never committed, never
// accepted through an HTTP endpoint. The key is re-read from config/env on
// every start, so restarts need no manual entry (the Agnes failure mode).
const agentEndpointConfig = loadAgentEndpointConfig();

const ALLOWED_DEVICE_ACTIONS = new Set(['wake', 'sleep', 'home', 'back', 'reboot']);
const GENERIC_ADB_LAUNCH_PATTERNS = [
  /\b(?:am|cmd\s+activity)\s+(?:start|start-activity|startservice|start-service|broadcast)\b/i,
  /\bmonkey\b/i,
  /\binput\s+(?:tap|swipe|text|keyevent)\b/i,
  /\buiautomator\b/i,
  /\bapp_process\b/i,
  /\breboot\b/i
];
// The authenticated gateway forwards the operator's identity as x-omni-actor.
// Every audit record must name the actual person or service responsible (§27),
// not a generic label. When the header is absent (direct loopback access, tests)
// the fallback remains 'operator' so nothing breaks.
function actorFromRequest(req) {
  return String(req.headers['x-omni-actor'] || '').trim().slice(0, 120);
}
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
// NOTE: the generic outbound `call()` helper was removed with the Agnes vendor
// path. Per ADR 001 the only LLM egress is the configured Hermes endpoint (see
// hub/agent/config.mjs) and the only action egress is inventory.handle.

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

const ROTATOR_STATE_FILE = process.env.OMNI_ROTATOR_STATE || '/var/lib/omni-hub/rotator-state.json';

// Rotation observability, not control: the rotator daemon owns the vessel and
// writes its state file; this endpoint just surfaces it so the GUI can show who
// is live and who is next without the operator ssh-ing in. A missing/stale file
// is reported as such — never fabricated as a healthy rotation.
async function rotatorStatus() {
  try {
    const raw = await readFile(ROTATOR_STATE_FILE, 'utf8');
    const state = JSON.parse(raw);
    const updatedMs = Date.parse(state.updatedAt || '') || 0;
    const ageSeconds = updatedMs ? Math.round((Date.now() - updatedMs) / 1000) : null;
    // The rotator writes state at least once per dwell (~7min). If the file is
    // much older, the daemon is not running — say so plainly.
    const stale = ageSeconds !== null && ageSeconds > 1200;
    return { running: !stale, stale, ageSeconds, ...state };
  } catch {
    return { running: false, error: 'rotator-state-file-absent', live: null, rotation: [] };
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
  // ARM vessels have no in-Android VPN app: egress is forced by the host-side
  // enforcer instead. Its guarantee cannot be read from a package list, so it is
  // observed by outcome - the paths that bypass a TCP redirect must be shut.
  // These run as uid 2000 (adb shell is not root here), which is why they probe
  // behaviour rather than inspecting iptables.
  const quicProbe = 'echo x | toybox nc -u -w 3 8.8.8.8 443 >/dev/null 2>&1 && echo OPEN || echo BLOCKED';
  const ipv6Probe = 'toybox ping6 -c1 -W2 2001:4860:4860::8888 >/dev/null 2>&1 && echo OPEN || echo BLOCKED';
  const [
    boot, bootId, androidBootToken, packages, alwaysOn, lockdown, connectivity, quic, ipv6
  ] = await Promise.all([
    shell('getprop sys.boot_completed'),
    shell('cat /proc/sys/kernel/random/boot_id'),
    shell('getprop ro.boottime.init'),
    shell('cmd package list packages com.scheler.superproxy'),
    shell('settings get secure always_on_vpn_app'),
    shell('settings get secure always_on_vpn_lockdown'),
    shell('dumpsys connectivity'),
    shell(quicProbe).catch(() => ''),
    shell(ipv6Probe).catch(() => '')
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
    observedExitIp,
    quicBlocked: /BLOCKED/.test(quic),
    ipv6Blocked: /BLOCKED/.test(ipv6)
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

function callProfileWorker(payload) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(profileWorkerSocket);
    const chunks = [];
    const timer = setTimeout(() => socket.destroy(new Error('The profile worker timed out.')), 15 * 60 * 1000);
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.end(`${JSON.stringify(payload)}\n`));
    socket.on('data', chunk => chunks.push(chunk));
    socket.on('error', error => { clearTimeout(timer); reject(error); });
    socket.on('close', () => {
      clearTimeout(timer);
      if (!chunks.length) return reject(new Error('The profile worker returned no result.'));
      try {
        const result = JSON.parse(chunks.join(''));
        if (!result.ok) reject(new Error(result.error || 'The profile worker rejected the request.'));
        else resolve(result);
      } catch (error) { reject(error); }
    });
  });
}

function callInstagramNativeWorker(payload, { timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(instagramNativeSocket);
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(result);
    };
    const timer = setTimeout(() => socket.destroy(new Error('The native Instagram worker timed out.')), timeoutMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.end(`${JSON.stringify(payload)}\n`));
    socket.on('data', chunk => {
      size += Buffer.byteLength(chunk);
      if (size > 32 * 1024 * 1024) return socket.destroy(new Error('The native Instagram snapshot is too large.'));
      chunks.push(chunk);
    });
    socket.on('error', error => finish(error));
    socket.on('close', () => {
      if (settled) return;
      if (!chunks.length) return finish(new Error('The native Instagram worker returned no result.'));
      try {
        const result = JSON.parse(chunks.join(''));
        if (!result.ok) finish(new Error(result.error || 'The native Instagram worker rejected the request.'));
        else finish(null, result.snapshot ?? result.result);
      } catch (error) { finish(error); }
    });
  });
}

function callTikTokNativeWorker(payload, { timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(tiktokNativeSocket);
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(result);
    };
    const timer = setTimeout(() => socket.destroy(new Error('The native TikTok worker timed out.')), timeoutMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.end(`${JSON.stringify(payload)}\n`));
    socket.on('data', chunk => {
      size += Buffer.byteLength(chunk);
      if (size > 32 * 1024 * 1024) return socket.destroy(new Error('The native TikTok snapshot is too large.'));
      chunks.push(chunk);
    });
    socket.on('error', error => finish(error));
    socket.on('close', () => {
      if (settled) return;
      if (!chunks.length) return finish(new Error('The native TikTok worker returned no result.'));
      try {
        const result = JSON.parse(chunks.join(''));
        if (!result.ok) finish(new Error(result.error || 'The native TikTok worker rejected the request.'));
        else finish(null, result.snapshot ?? result.result);
      } catch (error) { finish(error); }
    });
  });
}

async function loadWorkerAccountProfile({ profile, device, proxy }) {
  // Discharge model is decided by vessel identity, not by a device-id allowlist:
  // a serial present in the vessel-readiness map is an ARM host-enforcer vessel
  // and discharges through switch-duoplus-profile-arm.sh; the legacy x86 canary
  // slots keep their in-Android Super Proxy path. See hub/profile-dispatch.mjs.
  const serial = String(device.adbSerial || device.adb_serial || '').trim();
  const vesselEntry = vesselReadiness.map.get(serial) || null;
  let proxySecret = '';
  if (vesselEntry) {
    // The enforcer needs the upstream credentials; open them at the moment of
    // use, exactly like checkProxy does. They travel over the root-owned 0660
    // worker socket and into the switch script via environment, never argv.
    const cipher = inventory.service.repository.findProxySecret(proxy.id);
    try {
      proxySecret = cipher ? (openSecret(cipher) || '') : '';
    } catch {
      throw new Error('The stored password for the assigned proxy could not be opened. Re-import it.');
    }
  }
  const { schema, payload } = buildProfileWorkerPayload({ profile, device, proxy, vesselEntry, proxySecret });
  try {
    return await callProfileWorker({ schema, ...payload });
  } finally {
    proxySecret = '';
  }
}

// Authority envelope + audit trail (ADR 001 §5): created before the router so
// every inventory.handle call is gate-checked and audited dispatcher-side.
const governance = createGovernance({ db: inventoryDb });

// ARM enforcement boundary: the vessel host's readiness switch (omni-ready.sh)
// is an enforced launch input, not a standalone checker. Serials without a
// configured target keep their existing ADB-only gates (x86 pilot path).
const vesselReadiness = createVesselReadiness();

const inventory = createInventoryRouter({
  db: inventoryDb,
  liveDevices,
  inspectDeviceSafety,
  inspectDevicePackage,
  launchDeviceApp,
  captureDeviceScreen: serial => adbControl.screenshot(serial),
  controlDeviceInput: (serial, input) => adbControl.input(serial, input),
  loadAccountProfile: loadWorkerAccountProfile,
  checkVesselReadiness: serial => vesselReadiness.check(serial),
  governance
});
const c2Shadow = createC2ShadowService({ db: inventoryDb });
const scraping = createScrapingService({ db: inventoryDb });

async function requireReadyAssignment(assignmentId, actor, context = 'Platform execution') {
  let assignment = inventory.service.buildInventory().assignments.find(item => item.id === Number(assignmentId));
  if (!assignment) throw new Error(`${context} is blocked: assignment readiness is unavailable.`);
  if (assignment.proxyId) {
    const check = await inventory.service.checkProxy(assignment.proxyId, { actor });
    if (!check.ok) throw new Error(`${context} is blocked: ${check.error}`);
  }
  if (assignment.deviceId) {
    // Same enforced readiness switch the launch gate uses — platform execution
    // never gets a parallel, weaker path.
    const device = inventory.service.repository.findDeviceById(assignment.deviceId);
    if (device?.adb_serial) {
      const vessel = await vesselReadiness.check(device.adb_serial);
      if (vessel.applicable && !vessel.ready) {
        throw new Error(`${context} is blocked: the vessel readiness switch is not GO (reason: ${vessel.reason}).`);
      }
    }
    const inspection = await inventory.service.inspectSafety(assignment.deviceId, { actor });
    if (!inspection.ok) throw new Error(`${context} is blocked: ${inspection.error}`);
  }
  assignment = inventory.service.buildInventory().assignments.find(item => item.id === Number(assignmentId));
  if (!assignment || assignment.launchState !== 'READY') {
    throw new Error(`${context} is blocked: ${(assignment?.blockers || ['assignment readiness is unavailable']).join(' ')}`);
  }
  return assignment;
}

async function authorizeDiscoveryJob(job, actor) {
  const assignment = inventory.service.buildInventory().assignments.find(item =>
    item.active && item.accountId === job.accountId && item.deviceId === job.deviceId && item.proxyId === job.proxyId);
  if (!assignment) throw new Error('Live discovery is blocked: the selected account, device, and proxy are not one active assignment.');
  if (assignment.accountPlatform !== job.platform) throw new Error('Live discovery is blocked: the assignment platform does not match the job.');
  return { authorized: true, assignment: await requireReadyAssignment(assignment.id, actor, 'Live discovery') };
}

const nativeTikTok = createNativeTikTokService({
  db: inventoryDb,
  // The UI/accessibility transport (used when the app encrypts its message store)
  // scrolls the inbox and dumps the window repeatedly; a real device-30 read
  // measured 57-117s, which the old 120s default killed intermittently mid-sync.
  // The db-pull transport finishes in seconds and is unaffected by a longer cap,
  // so give every snapshot the same headroom the discovery adapter already uses.
  snapshotDevice: deviceId => callTikTokNativeWorker({ action: 'snapshot', deviceId }, { timeoutMs: 10 * 60 * 1000 }),
  sendDeviceMessage: payload => callTikTokNativeWorker(payload, { timeoutMs: 10 * 60 * 1000 }),
  assignmentReady: (assignmentId, actor) => requireReadyAssignment(assignmentId, actor, 'TikTok execution')
});
const nativeInstagram = createNativeInstagramService({
  db: inventoryDb,
  snapshotDevice: deviceId => callInstagramNativeWorker({ action: 'snapshot', deviceId }),
  sendDeviceMessage: payload => callInstagramNativeWorker(payload),
  assignmentReady: (assignmentId, actor) => requireReadyAssignment(assignmentId, actor, 'Instagram execution')
});
// Live discovery adapters. Each one drives the real app on the assigned ReDroid
// device through the native worker and is only reachable after
// authorizeDiscoveryJob has proved a READY assignment for that exact binding.
const tiktokDiscovery = createTikTokDiscoveryAdapter({
  callWorker: payload => callTikTokNativeWorker(payload, { timeoutMs: 10 * 60 * 1000 })
});
const discoveryRunner = createDiscoveryRunner({
  scraping,
  authorize: authorizeDiscoveryJob,
  adapters: { tiktok: { followers: tiktokDiscovery.followers } }
});
const nativeTikTokSyncIntervalMs = Math.max(30000, Number(process.env.OMNI_TIKTOK_SYNC_INTERVAL_MS) || 120000);
let nativeTikTokSyncRunning = false;
async function runNativeTikTokBackgroundSync() {
  if (nativeTikTokSyncRunning) return;
  nativeTikTokSyncRunning = true;
  try {
    await nativeTikTok.syncActive({ actor: 'system:native-tiktok-poller' });
  } catch (error) {
    console.error(`Native TikTok background sync failed: ${error.message || error}`);
  } finally {
    nativeTikTokSyncRunning = false;
  }
}
setTimeout(runNativeTikTokBackgroundSync, 15000);
setInterval(runNativeTikTokBackgroundSync, nativeTikTokSyncIntervalMs);
const contentLibrary = createContentLibrary({
  db: inventoryDb,
  rootDir: process.env.OMNI_CONTENT_DIR || join(process.env.OMNI_DB_PATH ? dirname(process.env.OMNI_DB_PATH) : join(here, 'data'), 'content-assets')
});
const reporting = createReportingService({ db: inventoryDb });

async function runDeviceAction(serial, action, actor = 'operator') {
  const normalizedSerial = String(serial || '').trim();
  const normalizedAction = String(action || '').trim();
  if (!normalizedSerial) throw new Error('Choose a device first.');
  if (!ALLOWED_DEVICE_ACTIONS.has(normalizedAction)) throw new Error('Unknown device action.');
  if (normalizedAction === 'reboot') {
    const device = inventory.repository.findDeviceBySerial(normalizedSerial);
    if (device) {
      inventory.repository.inTransaction(() => {
        inventory.repository.invalidateDeviceSafety(device.id, 'Android reboot requested; fresh evidence is required.');
        inventory.repository.recordEvent({
          actor, deviceId: device.id, eventType: 'device.reboot',
          result: 'requested', detail: 'Android reboot requested through the Device Hub.'
        });
      });
    }
  }
  return adbControl.action(normalizedSerial, normalizedAction);
}

const agentEndpointCompleter = agentEndpointConfig.configured
  ? createEndpointCompleter(agentEndpointConfig)
  : async () => { throw new Error('The agent endpoint is not configured.'); };
const omniAgent = createOmniAgentService({
  db: inventoryDb,
  inventory,
  runDeviceAction,
  complete: agentEndpointCompleter,
  // Inbox triage + drafts speak the platform workflow contract: reads through
  // the registered conversation store, drafts as pending approval receipts that
  // only the operator's approve-and-execute can turn into sends.
  messaging: {
    listConversations: () => c2Shadow.listConversations(),
    listMessages: conversationId => c2Shadow.listMessages(conversationId),
    queueReply: (conversationId, body, options) => c2Shadow.queueReply(conversationId, body, options)
  }
});
// Startup endpoint self-check (ADR §3.4): one minimal call. Failure is a
// reported degraded state, never a crash and never silent.
endpointSelfCheck(agentEndpointCompleter).then(result => {
  agentEndpointConfig.selfCheckState = result.ok ? 'ready' : 'degraded';
  if (result.ok) console.log('Omni agent endpoint self-check passed.');
  else console.warn(`Omni agent: degraded (endpoint unreachable: ${result.error})`);
}).catch(() => { agentEndpointConfig.selfCheckState = 'degraded'; });

async function handleApi(req, res, path) {
  try {
    if (req.method === 'GET' && path === '/api/ping') return send(res, 200, { ready: true });
    if (req.method === 'GET' && path === '/api/overview') return send(res, 200, await overview());
    if (req.method === 'GET' && path === '/api/rotator/status') return send(res, 200, rotatorStatus());
    if (req.method === 'GET' && path === '/api/platforms/tiktok/native/status') return send(res, 200, nativeTikTok.status());
    if (req.method === 'GET' && path === '/api/platforms/instagram/native/status') return send(res, 200, nativeInstagram.status());
    if (req.method === 'GET' && path === '/api/reporting/summary') return send(res, 200, reporting.summary());
    if (req.method === 'GET' && path === '/api/platforms/instagram/conversations') return send(res, 200, {
      conversations: c2Shadow.listConversations().filter(item => item.metadata?.source === 'native-redroid' && item.platform === 'instagram')
    });
    if (req.method === 'GET' && path === '/api/platforms/tiktok/conversations') {
      // The inbox is an operator work queue for the live fleet. With one vessel
      // rotating the magazine, only ONE account holds the active assignment at a
      // time — gating the queue on that would hide every other account's inbox
      // while it waits its turn, which is exactly the visibility the operator
      // needs. So work = any account with a registered (non-archived) profile.
      const snapshot = inventory.service.buildInventory();
      const profileAccountIds = new Set(snapshot.profiles
        .filter(item => item.status !== 'archived' && item.accountId)
        .map(item => String(item.accountId)));
      const activeAccountIds = new Set(snapshot.assignments
        .filter(item => item.active && item.accountPlatform === 'tiktok').map(item => String(item.accountId)));
      const visibleAccountIds = new Set([...profileAccountIds, ...activeAccountIds]);
      return send(res, 200, { conversations: c2Shadow.listConversations({ accountIds: visibleAccountIds })
        .filter(item => item.metadata?.source === 'native-redroid') });
    }
    if (req.method === 'GET' && path === '/api/platforms/tiktok/stages') return send(res, 200, { stages: c2Shadow.listStages() });
    if (req.method === 'GET' && path === '/api/platforms/tiktok/message-templates') return send(res, 200, { templates: c2Shadow.listMessageTemplates() });
    if (req.method === 'GET' && path === '/api/discovery/summary') return send(res, 200, scraping.summary());
    if (req.method === 'GET' && path === '/api/discovery/status') return send(res, 200, discoveryRunner.status());
    if (req.method === 'GET' && path === '/api/discovery/jobs') {
      const query = new URL(req.url, `http://${req.headers.host}`).searchParams;
      return send(res, 200, scraping.listJobs({ platform: query.get('platform'), status: query.get('status') }));
    }
    const discoveryJobMatch = path.match(/^\/api\/discovery\/jobs\/([^/]+)$/);
    if (req.method === 'GET' && discoveryJobMatch) return send(res, 200, { job: scraping.getJob(discoveryJobMatch[1]) });
    const discoveryJobStatusMatch = path.match(/^\/api\/discovery\/jobs\/([^/]+)\/status$/);
    if (req.method === 'GET' && discoveryJobStatusMatch) return send(res, 200, discoveryRunner.status(discoveryJobStatusMatch[1]));
    if (req.method === 'GET' && path === '/api/discovery/results') {
      const query = new URL(req.url, `http://${req.headers.host}`).searchParams;
      return send(res, 200, scraping.listResults({
        jobId: query.get('jobId'), platform: query.get('platform'), resultType: query.get('resultType') || query.get('type'),
        query: query.get('q'), lead: query.get('lead'), limit: query.get('limit'), offset: query.get('offset')
      }));
    }
    if (req.method === 'GET' && path === '/api/discovery/leads') {
      const query = new URL(req.url, `http://${req.headers.host}`).searchParams;
      return send(res, 200, { items: scraping.listLeads({ status: query.get('status'), platform: query.get('platform') }) });
    }
    if (req.method === 'GET' && path === '/api/content-library') {
      const query = new URL(req.url, `http://${req.headers.host}`).searchParams;
      return send(res, 200, contentLibrary.list({ query: query.get('q'), kind: query.get('kind'), platform: query.get('platform'), approvalState: query.get('approval') }));
    }
    // Alias used by the Welcome section (sections.js): accepts approvalState.
    if (req.method === 'GET' && path === '/api/content-library/items') {
      const query = new URL(req.url, `http://${req.headers.host}`).searchParams;
      return send(res, 200, contentLibrary.list({ query: query.get('q'), kind: query.get('kind'), platform: query.get('platform'), approvalState: query.get('approvalState') || query.get('approval') }));
    }
    const contentFileMatch = path.match(/^\/api\/content-library\/assets\/([^/]+)\/content$/);
    if (req.method === 'GET' && contentFileMatch) {
      const file = contentLibrary.file(contentFileMatch[1]);
      const dispositionName = String(file.item.originalName || 'asset').replace(/["\r\n]/g, '_');
      res.writeHead(200, {
        'content-type': file.item.mimeType,
        'content-length': String(file.item.byteSize),
        'content-disposition': `inline; filename="${dispositionName}"`,
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff'
      });
      await pipeline(file.stream(), res);
      return;
    }
    if (req.method === 'POST' && path === '/api/content-library/assets') {
      let tags = [];
      try { tags = JSON.parse(String(req.headers['x-omni-tags'] || '[]')); } catch { throw new Error('Asset tags must be a JSON array.'); }
      const item = await contentLibrary.upload(req, {
        title: req.headers['x-omni-title'], kind: req.headers['x-omni-kind'], platform: req.headers['x-omni-platform'],
        tags, approvalState: req.headers['x-omni-approval'], sourceNote: req.headers['x-omni-source-note'],
        originalName: req.headers['x-omni-file-name'], mimeType: req.headers['content-type'], scope: req.headers['x-omni-scope']
      }, { actor: actorFromRequest(req), contentLength: req.headers['content-length'] });
      return send(res, 201, { ok: true, item });
    }
    const platformMessagesMatch = path.match(/^\/api\/platforms\/tiktok\/conversations\/([^/]+)\/messages$/);
    if (req.method === 'GET' && platformMessagesMatch) {
      const conversation = c2Shadow.listConversations().find(item => item.id === platformMessagesMatch[1]);
      if (!conversation || conversation.metadata?.source !== 'native-redroid') throw new Error('That is not a native ReDroid conversation.');
      return send(res, 200, { messages: c2Shadow.listMessages(platformMessagesMatch[1]) });
    }
    const platformWorkflowMatch = path.match(/^\/api\/platforms\/tiktok\/conversations\/([^/]+)\/workflow$/);
    if (req.method === 'GET' && platformWorkflowMatch) {
      return send(res, 200, { workflow: c2Shadow.getWorkflow(platformWorkflowMatch[1]) });
    }
    const platformFollowupMatch = path.match(/^\/api\/platforms\/tiktok\/conversations\/([^/]+)\/followup$/);
    if (req.method === 'GET' && platformFollowupMatch) {
      return send(res, 200, { followup: c2Shadow.getFollowup(platformFollowupMatch[1]) });
    }
    const platformReplyActionMatch = path.match(/^\/api\/platforms\/tiktok\/reply-actions\/([^/]+)$/);
    if (req.method === 'GET' && platformReplyActionMatch) {
      return send(res, 200, { action: c2Shadow.getReplyAction(platformReplyActionMatch[1]) });
    }
    // Agent status (ADR 001): reports the endpoint's configured/degraded state.
    // The legacy /api/agnes/status path is kept as an inert placeholder wired to
    // the new runtime so existing UI code keeps working; /api/agent/status is
    // the canonical route.
    const agentStatusPayload = () => ({
      connected: Boolean(agentEndpointConfig.configured && agentEndpointConfig.selfCheckState !== 'degraded'),
      ...agentEndpointConfig.describe(),
      conversational: true,
      actor: 'omni-agent',
      automaticTools: [...AUTO_TOOLS],
      approvalTools: [...APPROVAL_TOOLS]
    });
    if (req.method === 'GET' && (path === '/api/agent/status' || path === '/api/agnes/status')) return send(res, 200, agentStatusPayload());
    // ---- governance surface (ADR 001 §5): operator approval cards + audit ----
    // Reads are operator-facing; the agent cannot decide its own cards and
    // cannot write to the audit trail — the dispatcher is the only writer.
    if (req.method === 'GET' && path === '/api/governance/audit') {
      return send(res, 200, { ok: true, audit: governance.listAuditRows(500) });
    }
    if (req.method === 'GET' && path === '/api/governance/approvals') {
      return send(res, 200, { ok: true, approvals: governance.listApprovalCards(100) });
    }
    const approvalDecideMatch = path.match(/^\/api\/governance\/approvals\/([^/]+)\/(approve|deny)$/);
    if (req.method === 'POST' && approvalDecideMatch) {
      const decidedBy = actorFromRequest(req) || 'operator';
      if (isAgentActor(decidedBy)) return send(res, 403, { error: 'The agent cannot decide its own approval cards.' });
      const approval = approvalDecideMatch[2] === 'approve'
        ? governance.approve(approvalDecideMatch[1], decidedBy)
        : governance.deny(approvalDecideMatch[1], decidedBy);
      return send(res, 200, { ok: true, approval });
    }
    // Live video is a WebSocket upgrade (see the server 'upgrade' handler at
    // the bottom of this file), not a GET route; the same assignment gate
    // applies there.
    if (isInventoryPath(path)) {
      const payload = req.method === 'GET' ? {} : await safeJson(req);
      const result = await inventory.handle({ method: req.method, path, body: payload, actor: actorFromRequest(req) });
      return send(res, result.status, result.body);
    }
    const body = await safeJson(req);
    if (req.method === 'POST' && path === '/api/discovery/jobs') {
      return send(res, 201, { ok: true, job: discoveryRunner.createJob(body, { actor: actorFromRequest(req) || body.actor }) });
    }
    const discoveryJobStateMatch = path.match(/^\/api\/discovery\/jobs\/([^/]+)\/state$/);
    if (req.method === 'PUT' && discoveryJobStateMatch) {
      if (!['queued', 'paused', 'cancelled'].includes(String(body.status || '').toLowerCase())) {
        throw new Error('Operators may queue, pause, or cancel jobs here. Start and retry use the guarded run action.');
      }
      return send(res, 200, { ok: true, job: scraping.transition(discoveryJobStateMatch[1], body.status, body, { actor: actorFromRequest(req) || body.actor }) });
    }
    const discoveryJobRunMatch = path.match(/^\/api\/discovery\/jobs\/([^/]+)\/run$/);
    if (req.method === 'POST' && discoveryJobRunMatch) {
      return send(res, 200, { ok: true, ...await discoveryRunner.run(discoveryJobRunMatch[1], { actor: actorFromRequest(req) || body.actor }) });
    }
    const discoveryJobResultsMatch = path.match(/^\/api\/discovery\/jobs\/([^/]+)\/results$/);
    if (req.method === 'POST' && discoveryJobResultsMatch) {
      return send(res, 200, { ok: true, ...scraping.ingestResults(discoveryJobResultsMatch[1], body.results, {
        actor: body.actor || 'system:scraper', cursor: body.cursor, complete: body.complete === true, progress: body.progress
      }) });
    }
    const discoveryLeadMatch = path.match(/^\/api\/discovery\/results\/([^/]+)\/leads$/);
    if (req.method === 'POST' && discoveryLeadMatch) {
      return send(res, 201, { ok: true, result: scraping.convertToLead(discoveryLeadMatch[1], body, { actor: actorFromRequest(req) || body.actor }) });
    }
    if (req.method === 'POST' && path === '/api/content-library/items') {
      return send(res, 201, { ok: true, item: contentLibrary.createText(body, { actor: actorFromRequest(req) || body.actor }) });
    }
    const contentItemMatch = path.match(/^\/api\/content-library\/items\/([^/]+)$/);
    if (req.method === 'PUT' && contentItemMatch) {
      return send(res, 200, { ok: true, item: contentLibrary.update(contentItemMatch[1], body, { actor: actorFromRequest(req) || body.actor }) });
    }
    if (req.method === 'DELETE' && contentItemMatch) {
      return send(res, 200, { ok: true, item: contentLibrary.deactivate(contentItemMatch[1], { actor: actorFromRequest(req) || body.actor }) });
    }
    const contentUseMatch = path.match(/^\/api\/content-library\/items\/([^/]+)\/use$/);
    if (req.method === 'POST' && contentUseMatch) {
      return send(res, 200, { ok: true, item: contentLibrary.recordUse(contentUseMatch[1], {
        actor: actorFromRequest(req) || body.actor, conversationId: body.conversationId || null,
        accountId: body.accountId || null, purpose: body.purpose || 'draft_insert'
      }) });
    }
    if (req.method === 'POST' && path === '/api/platforms/tiktok/native/sync') {
      return send(res, 200, { ok: true, summary: await nativeTikTok.syncActive({ actor: actorFromRequest(req) || body.actor }) });
    }
    if (req.method === 'POST' && path === '/api/platforms/instagram/native/sync') {
      return send(res, 200, { ok: true, summary: await nativeInstagram.syncActive({ actor: actorFromRequest(req) || body.actor }) });
    }
    const igConversationSyncMatch = path.match(/^\/api\/platforms\/instagram\/conversations\/([^/]+)\/sync$/);
    if (req.method === 'POST' && igConversationSyncMatch) {
      return send(res, 200, { ok: true, summary: await nativeInstagram.syncConversation(igConversationSyncMatch[1], { actor: actorFromRequest(req) || body.actor }) });
    }
    const igReplyQueueMatch = path.match(/^\/api\/platforms\/instagram\/conversations\/([^/]+)\/replies$/);
    if (req.method === 'POST' && igReplyQueueMatch) {
      return send(res, 200, { ok: true, action: c2Shadow.queueReply(igReplyQueueMatch[1], body.body, { actor: actorFromRequest(req) || body.actor }) });
    }
    const igReplyExecuteMatch = path.match(/^\/api\/platforms\/instagram\/reply-actions\/([^/]+)\/approve-and-execute$/);
    if (req.method === 'POST' && igReplyExecuteMatch) {
      const result = await nativeInstagram.approveAndExecuteReply(igReplyExecuteMatch[1], {
        actor: actorFromRequest(req) || body.actor, approved: body.approved === true
      });
      return send(res, 200, { ok: true, action: c2Shadow.getReplyAction(igReplyExecuteMatch[1]), result });
    }
    if (req.method === 'POST' && path === '/api/platforms/tiktok/message-templates') {
      return send(res, 201, { ok: true, template: c2Shadow.createMessageTemplate(body, { actor: actorFromRequest(req) || body.actor }) });
    }
    const messageTemplateMatch = path.match(/^\/api\/platforms\/tiktok\/message-templates\/([^/]+)$/);
    if (req.method === 'PUT' && messageTemplateMatch) {
      return send(res, 200, { ok: true, template: c2Shadow.updateMessageTemplate(messageTemplateMatch[1], body, { actor: actorFromRequest(req) || body.actor }) });
    }
    if (req.method === 'DELETE' && messageTemplateMatch) {
      return send(res, 200, { ok: true, template: c2Shadow.deactivateMessageTemplate(messageTemplateMatch[1], { actor: actorFromRequest(req) || body.actor }) });
    }
    const messageTemplateUseMatch = path.match(/^\/api\/platforms\/tiktok\/message-templates\/([^/]+)\/use$/);
    if (req.method === 'POST' && messageTemplateUseMatch) {
      return send(res, 200, { ok: true, template: c2Shadow.recordMessageTemplateUse(messageTemplateUseMatch[1], { actor: actorFromRequest(req) || body.actor }) });
    }
    const c2MessageSyncMatch = path.match(/^\/api\/platforms\/tiktok\/conversations\/([^/]+)\/sync$/);
    if (req.method === 'POST' && c2MessageSyncMatch) {
      return send(res, 200, { ok: true, summary: await nativeTikTok.syncConversation(c2MessageSyncMatch[1], { actor: actorFromRequest(req) || body.actor }) });
    }
    const c2ReplyQueueMatch = path.match(/^\/api\/platforms\/tiktok\/conversations\/([^/]+)\/replies$/);
    if (req.method === 'POST' && c2ReplyQueueMatch) {
      return send(res, 200, { ok: true, action: c2Shadow.queueReply(c2ReplyQueueMatch[1], body.body, { actor: actorFromRequest(req) || body.actor }) });
    }
    if (req.method === 'PUT' && platformWorkflowMatch) {
      return send(res, 200, { ok: true, workflow: c2Shadow.updateInternalWorkflow(platformWorkflowMatch[1], body, { actor: actorFromRequest(req) || body.actor }) });
    }
    if (req.method === 'PUT' && platformFollowupMatch) {
      return send(res, 200, { ok: true, followup: c2Shadow.scheduleFollowup(platformFollowupMatch[1], body, { actor: actorFromRequest(req) || body.actor }) });
    }
    if (req.method === 'DELETE' && platformFollowupMatch) {
      return send(res, 200, { ok: true, followup: c2Shadow.cancelFollowup(platformFollowupMatch[1], { actor: actorFromRequest(req) || body.actor }) });
    }
    const c2StageMatch = path.match(/^\/api\/platforms\/tiktok\/conversations\/([^/]+)\/stage$/);
    if (req.method === 'PUT' && c2StageMatch) {
      return send(res, 200, { ok: true, workflow: await c2Shadow.setStage(c2StageMatch[1], body.stageExternalId, { actor: actorFromRequest(req) || body.actor }) });
    }
    const c2LabelsMatch = path.match(/^\/api\/platforms\/tiktok\/conversations\/([^/]+)\/labels$/);
    if (req.method === 'PUT' && c2LabelsMatch) {
      return send(res, 200, { ok: true, workflow: await c2Shadow.setLabels(c2LabelsMatch[1], body.labels, { actor: actorFromRequest(req) || body.actor }) });
    }
    const c2NotesMatch = path.match(/^\/api\/platforms\/tiktok\/conversations\/([^/]+)\/notes$/);
    if (req.method === 'POST' && c2NotesMatch) {
      return send(res, 200, { ok: true, workflow: await c2Shadow.addNote(c2NotesMatch[1], body.body, { actor: actorFromRequest(req) || body.actor }) });
    }
    const c2StateMatch = path.match(/^\/api\/platforms\/tiktok\/conversations\/([^/]+)\/state$/);
    if (req.method === 'PUT' && c2StateMatch) {
      return send(res, 200, { ok: true, workflow: await c2Shadow.setConversationState(c2StateMatch[1], body, { actor: actorFromRequest(req) || body.actor }) });
    }
    const c2ReplyExecuteMatch = path.match(/^\/api\/platforms\/tiktok\/reply-actions\/([^/]+)\/approve-and-execute$/);
    if (req.method === 'POST' && c2ReplyExecuteMatch) {
      const result = await nativeTikTok.approveAndExecuteReply(c2ReplyExecuteMatch[1], {
        actor: actorFromRequest(req) || body.actor, approved: body.approved === true
      });
      return send(res, 200, { ok: true, action: c2Shadow.getReplyAction(c2ReplyExecuteMatch[1]), result });
    }
    // The Agnes key-intake endpoint (/api/agnes/connect) is DELETED per ADR 001
    // §3.3 — the key comes from config/env at boot only, never over HTTP.
    // Chat routes: /api/agent/* is canonical; the legacy /api/agnes/* paths are
    // inert placeholders wired to this same runtime so the existing UI keeps
    // working until the rebrand (t_f9e5011e) lands.
    const isAgentChat = path === '/api/agent/chat' || path === '/api/agent/ask'
      || path === '/api/agnes/chat' || path === '/api/agnes/ask';
    if (req.method === 'POST' && isAgentChat) {
      if (!agentEndpointConfig.configured) return send(res, 503, { error: 'The agent endpoint is not configured on this host.' });
      const result = await omniAgent.chat({
        conversationId: body.conversationId,
        message: body.message ?? body.question,
        serial: body.serial
      });
      if (path.endsWith('/ask')) return send(res, 200, { ...result, answer: result.reply, steps: [] });
      return send(res, 200, result);
    }
    const agentConversationMatch = path.match(/^\/api\/(?:agent|agnes)\/conversations\/([^/]+)$/);
    if (req.method === 'GET' && agentConversationMatch) return send(res, 200, omniAgent.getConversation(agentConversationMatch[1]));
    const agentActionMatch = path.match(/^\/api\/(?:agent|agnes)\/actions\/([^/]+)\/execute$/);
    if (req.method === 'POST' && agentActionMatch) return send(res, 200, await omniAgent.executeAction(agentActionMatch[1]));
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
      return send(res, 200, await runDeviceAction(body.serial, body.action, actorFromRequest(req) || 'operator'));
    }
    return send(res, 404, { error: 'Not found.' });
  } catch (error) { return send(res, 400, { error: error.message || 'Something went wrong.' }); }
}
const httpServer = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`); const path = decodeURIComponent(url.pathname);
  if (path.startsWith('/api/owner/')) {
    if (!ownerRoom) return send(res, 503, { error: 'Owner Room is not initialized.', detail: process.env.NODE_ENV === 'development' ? ownerRoomStartupError?.message : undefined });
    return ownerRoom.handle(req, res, path);
  }
  if (path === '/api/auth-config') {
    // Public by design: the publishable key and Frontend API URL are safe to
    // expose (Clerk documents them as client-side values). When Clerk is not
    // configured the hub keeps its legacy gateway Basic-auth behavior and the
    // frontend stays inert.
    const publishableKey = process.env.OMNI_CLERK_PUBLISHABLE_KEY || '';
    const frontendApi = process.env.OMNI_CLERK_FRONTEND_API || '';
    return send(res, 200, { ok: true, clerk: publishableKey && frontendApi ? { publishableKey, frontendApi } : null });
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
  const requested = path === '/' || path === '/next' ? 'next.html' : path === '/console' ? 'index.html' : path.replace(/^\/+/, '');
  const file = join(publicDir, requested);
  if (!file.startsWith(publicDir) || !existsSync(file)) {
    // SPA fallback: unknown extension-less paths (e.g. /sign-up left over from
    // an earlier build) serve the console shell, where the Clerk gate lives.
    if (!/\.[a-z0-9]+$/i.test(path)) {
      try { const content = await readFile(join(publicDir, 'next.html')); res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); return res.end(content); }
      catch { /* fall through to 404 */ }
    }
    res.writeHead(404); return res.end('Not found');
  }
  try { const content = await readFile(file); res.writeHead(200, { 'content-type': types[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' }); res.end(content); } catch { res.writeHead(500); res.end('Unable to load this page.'); }
});

// Live device video arrives as a WebSocket upgrade to /api/inventory/devices/<id>/stream-ws.
// The auth gateway already validates Basic credentials on upgrade requests and pipes
// the raw socket through, and Cloudflare tunnels carry WebSockets unchanged, so the
// same assignment + online gates that protected the old GET stream protect this one.
httpServer.on('upgrade', (req, socket, head) => {
  let url;
  try { url = new URL(req.url, 'http://hub.local'); }
  catch { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
  const match = url.pathname.match(/^\/api\/inventory\/devices\/(\d+)\/stream-ws$/);
  if (!match) { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
  const deviceId = Number(match[1]);
  const snapshot = inventory.service.buildInventory();
  const device = snapshot.devices.find(item => item.id === deviceId);
  if (!device) { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
  const assigned = snapshot.assignments.some(item => item.active && item.deviceId === deviceId);
  if (!assigned) { socket.end('HTTP/1.1 409 Conflict\r\n\r\n'); return; }
  if (device.status !== 'online') { socket.end('HTTP/1.1 409 Conflict\r\n\r\n'); return; }
  const maxSize = url.searchParams.has('w') ? Number(url.searchParams.get('w')) : 720;
  const bitrate = url.searchParams.has('bitrate') ? Number(url.searchParams.get('bitrate')) : 2000000;
  if (!Number.isInteger(maxSize) || maxSize < 64 || maxSize > 4096
      || !Number.isInteger(bitrate) || bitrate < 64000 || bitrate > 32000000) {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return;
  }
  if (head && head.length) socket.unshift(head);
  deviceStream.attach(req, socket, { serial: device.adbSerial, maxSize, bitrate });
});

httpServer.listen(port, '127.0.0.1', () => console.log(`Omni Device Hub is ready at http://127.0.0.1:${port}`));
