import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join, extname } from 'node:path';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { openDatabase } from './storage/db.mjs';
import { createInventoryRouter, isInventoryPath } from './inventory/router.mjs';
import { createAdbControl } from './adb-control.mjs';
import { OPERATIONAL_PROVIDER } from './redroid-policy.mjs';
import { createOwnerRoom } from './owner/service.mjs';
import { createAgnesService } from './agnes/service.mjs';
import { createC2ShadowService } from './platform/c2-shadow.mjs';

const port = Number(process.env.PORT || 3036);
const here = fileURLToPath(new URL('.', import.meta.url));
const publicDir = join(here, 'public');
const ownerPublicDir = join(here, 'owner', 'public');
const adbControl = createAdbControl();
const agnesKeyPath = process.env.AGNES_API_KEY_PATH || '';
let agnesKey = process.env.AGNES_API_KEY || '';
delete process.env.AGNES_API_KEY;
if (!agnesKey && agnesKeyPath && existsSync(agnesKeyPath)) {
  try { agnesKey = readFileSync(agnesKeyPath, 'utf8').trim(); } catch { agnesKey = ''; }
}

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
const c2Shadow = createC2ShadowService({ db: inventoryDb });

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

const agnes = createAgnesService({
  db: inventoryDb,
  inventory,
  runDeviceAction,
  complete: async messages => {
    if (!agnesKey) throw new Error('Connect Agnes first.');
    const result = await call('https://apihub.agnes-ai.com/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${agnesKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'agnes-2.0-flash', temperature: 0.15, messages })
    });
    return result?.choices?.[0]?.message?.content || '';
  }
});

async function handleApi(req, res, path) {
  try {
    if (req.method === 'GET' && path === '/api/ping') return send(res, 200, { ready: true });
    if (req.method === 'GET' && path === '/api/overview') return send(res, 200, await overview());
    if (req.method === 'GET' && path === '/api/platforms/tiktok/c2-shadow/status') return send(res, 200, c2Shadow.status());
    if (req.method === 'GET' && path === '/api/platforms/tiktok/conversations') return send(res, 200, { conversations: c2Shadow.listConversations() });
    if (req.method === 'GET' && path === '/api/platforms/tiktok/stages') return send(res, 200, { stages: c2Shadow.listStages() });
    if (req.method === 'GET' && path === '/api/platforms/tiktok/message-templates') return send(res, 200, { templates: c2Shadow.listMessageTemplates() });
    const platformMessagesMatch = path.match(/^\/api\/platforms\/tiktok\/conversations\/([^/]+)\/messages$/);
    if (req.method === 'GET' && platformMessagesMatch) {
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
    if (req.method === 'GET' && path === '/api/agnes/status') return send(res, 200, {
      connected: Boolean(agnesKey), conversational: true,
      automaticTools: ['fleet_status', 'device_status', 'sync_fleet', 'inspect_safety', 'check_proxy'],
      approvalTools: ['device_action', 'launch_app', 'create_assignment', 'release_assignment']
    });
    if (isInventoryPath(path)) {
      const payload = req.method === 'GET' ? {} : await safeJson(req);
      const result = await inventory.handle({ method: req.method, path, body: payload });
      return send(res, result.status, result.body);
    }
    const body = await safeJson(req);
    if (req.method === 'POST' && path === '/api/platforms/tiktok/c2-shadow/sync') {
      return send(res, 200, { ok: true, summary: await c2Shadow.syncConversations({ actor: 'operator' }) });
    }
    if (req.method === 'POST' && path === '/api/platforms/tiktok/c2-shadow/sync-stages') {
      return send(res, 200, { ok: true, summary: await c2Shadow.syncStages({ actor: 'operator' }) });
    }
    if (req.method === 'POST' && path === '/api/platforms/tiktok/message-templates') {
      return send(res, 201, { ok: true, template: c2Shadow.createMessageTemplate(body, { actor: body.actor || 'operator' }) });
    }
    const messageTemplateMatch = path.match(/^\/api\/platforms\/tiktok\/message-templates\/([^/]+)$/);
    if (req.method === 'PUT' && messageTemplateMatch) {
      return send(res, 200, { ok: true, template: c2Shadow.updateMessageTemplate(messageTemplateMatch[1], body, { actor: body.actor || 'operator' }) });
    }
    if (req.method === 'DELETE' && messageTemplateMatch) {
      return send(res, 200, { ok: true, template: c2Shadow.deactivateMessageTemplate(messageTemplateMatch[1], { actor: body.actor || 'operator' }) });
    }
    const messageTemplateUseMatch = path.match(/^\/api\/platforms\/tiktok\/message-templates\/([^/]+)\/use$/);
    if (req.method === 'POST' && messageTemplateUseMatch) {
      return send(res, 200, { ok: true, template: c2Shadow.recordMessageTemplateUse(messageTemplateUseMatch[1], { actor: body.actor || 'operator' }) });
    }
    const c2MessageSyncMatch = path.match(/^\/api\/platforms\/tiktok\/conversations\/([^/]+)\/sync$/);
    if (req.method === 'POST' && c2MessageSyncMatch) {
      return send(res, 200, { ok: true, summary: await c2Shadow.syncMessages(c2MessageSyncMatch[1], { actor: 'operator' }) });
    }
    const c2ReplyQueueMatch = path.match(/^\/api\/platforms\/tiktok\/conversations\/([^/]+)\/replies$/);
    if (req.method === 'POST' && c2ReplyQueueMatch) {
      return send(res, 200, { ok: true, action: c2Shadow.queueReply(c2ReplyQueueMatch[1], body.body, { actor: body.actor || 'operator' }) });
    }
    if (req.method === 'PUT' && platformWorkflowMatch) {
      return send(res, 200, { ok: true, workflow: c2Shadow.updateInternalWorkflow(platformWorkflowMatch[1], body, { actor: body.actor || 'operator' }) });
    }
    if (req.method === 'PUT' && platformFollowupMatch) {
      return send(res, 200, { ok: true, followup: c2Shadow.scheduleFollowup(platformFollowupMatch[1], body, { actor: body.actor || 'operator' }) });
    }
    if (req.method === 'DELETE' && platformFollowupMatch) {
      return send(res, 200, { ok: true, followup: c2Shadow.cancelFollowup(platformFollowupMatch[1], { actor: body.actor || 'operator' }) });
    }
    const c2StageMatch = path.match(/^\/api\/platforms\/tiktok\/conversations\/([^/]+)\/stage$/);
    if (req.method === 'PUT' && c2StageMatch) {
      return send(res, 200, { ok: true, workflow: await c2Shadow.setStage(c2StageMatch[1], body.stageExternalId, { actor: body.actor || 'operator' }) });
    }
    const c2LabelsMatch = path.match(/^\/api\/platforms\/tiktok\/conversations\/([^/]+)\/labels$/);
    if (req.method === 'PUT' && c2LabelsMatch) {
      return send(res, 200, { ok: true, workflow: await c2Shadow.setLabels(c2LabelsMatch[1], body.labels, { actor: body.actor || 'operator' }) });
    }
    const c2NotesMatch = path.match(/^\/api\/platforms\/tiktok\/conversations\/([^/]+)\/notes$/);
    if (req.method === 'POST' && c2NotesMatch) {
      return send(res, 200, { ok: true, workflow: await c2Shadow.addNote(c2NotesMatch[1], body.body, { actor: body.actor || 'operator' }) });
    }
    const c2StateMatch = path.match(/^\/api\/platforms\/tiktok\/conversations\/([^/]+)\/state$/);
    if (req.method === 'PUT' && c2StateMatch) {
      return send(res, 200, { ok: true, workflow: await c2Shadow.setConversationState(c2StateMatch[1], body, { actor: body.actor || 'operator' }) });
    }
    const c2ReplyExecuteMatch = path.match(/^\/api\/platforms\/tiktok\/reply-actions\/([^/]+)\/approve-and-execute$/);
    if (req.method === 'POST' && c2ReplyExecuteMatch) {
      return send(res, 200, { ok: true, action: await c2Shadow.approveAndExecuteReply(c2ReplyExecuteMatch[1], {
        actor: body.actor || 'operator', approved: body.approved === true
      }) });
    }
    if (req.method === 'POST' && path === '/api/agnes/connect') {
      const key = String(body.key || '').trim();
      if (!key.startsWith('sk-')) throw new Error('That Agnes key does not look complete.');
      agnesKey = key;
      if (agnesKeyPath) {
        writeFileSync(agnesKeyPath, `${key}\n`, { encoding: 'utf8', mode: 0o600 });
        chmodSync(agnesKeyPath, 0o600);
      }
      return send(res, 200, { connected: true, persistsAcrossRestarts: Boolean(agnesKeyPath) });
    }
    if (req.method === 'POST' && (path === '/api/agnes/chat' || path === '/api/agnes/ask')) {
      if (!agnesKey) return send(res, 400, { error: 'Connect Agnes first.' });
      const result = await agnes.chat({
        conversationId: body.conversationId,
        message: body.message ?? body.question,
        serial: body.serial
      });
      if (path === '/api/agnes/ask') return send(res, 200, { ...result, answer: result.reply, steps: [] });
      return send(res, 200, result);
    }
    const agnesConversationMatch = path.match(/^\/api\/agnes\/conversations\/([^/]+)$/);
    if (req.method === 'GET' && agnesConversationMatch) return send(res, 200, agnes.getConversation(agnesConversationMatch[1]));
    const agnesActionMatch = path.match(/^\/api\/agnes\/actions\/([^/]+)\/execute$/);
    if (req.method === 'POST' && agnesActionMatch) return send(res, 200, await agnes.executeAction(agnesActionMatch[1]));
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
      return send(res, 200, await runDeviceAction(body.serial, body.action, 'operator'));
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
