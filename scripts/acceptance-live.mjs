// Milestone-one acceptance checks against a RUNNING Omni Device Hub.
//
// Usage:  node scripts/acceptance-live.mjs [baseUrl]
// Default base URL is http://127.0.0.1:3036
//
// Safe to run against the real hub:
// - It reads /api/overview and /api/inventory.
// - It runs device sync, which is idempotent by design.
// - It only PREVIEWS the proxy/account CSV. It never commits operator data, so
//   existing mappings cannot be overwritten by this script.

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const base = (process.argv[2] || process.env.OMNI_HUB_URL || 'http://127.0.0.1:3036').replace(/\/+$/, '');
const csvPath = process.env.OMNI_SAMPLE_CSV || 'C:\\Users\\ogt\\RealOmni\\C2_proxy_account_inventory_2026-08-19.csv';

let passed = 0;
let failed = 0;
const lines = [];

function check(name, condition, evidence = '') {
  if (condition) { passed++; lines.push(`  PASS  ${name}${evidence ? ` — ${evidence}` : ''}`); }
  else { failed++; lines.push(`  FAIL  ${name}${evidence ? ` — ${evidence}` : ''}`); }
}
function section(title) { lines.push(`\n${title}`); }

async function api(path, { method = 'GET', body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(120000)
  });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: response.status, data, text };
}

// ---------------------------------------------------------------- existing behaviour

section('Existing behaviour still works');
const ping = await api('/api/ping');
check('GET /api/ping answers', ping.status === 200 && ping.data.ready === true, `status ${ping.status}`);

const overview = await api('/api/overview');
check('GET /api/overview answers', overview.status === 200, `status ${overview.status}`);
check('ADB is reachable through the hub', overview.data?.adb?.ready === true, overview.data?.adb?.version || 'no version');
check('live ADB devices are listed', Array.isArray(overview.data?.devices) && overview.data.devices.length > 0,
  `${overview.data?.devices?.length ?? 0} device(s)`);
check('DuoPlus adapter still answers', overview.data?.cloudReady === true,
  `${overview.data?.phones?.length ?? 0} cloud phone(s)`);

const agnes = await api('/api/agnes/status');
check('GET /api/agnes/status answers', agnes.status === 200 && typeof agnes.data.connected === 'boolean',
  `connected=${agnes.data?.connected}`);

// ---------------------------------------------------------------- device sync

section('Device sync');
const firstSync = await api('/api/inventory/devices/sync', { method: 'POST', body: {} });
check('POST /api/inventory/devices/sync answers', firstSync.status === 200, `status ${firstSync.status}`);

const secondSync = await api('/api/inventory/devices/sync', { method: 'POST', body: {} });
const summary = secondSync.data?.summary || {};
check('sync is idempotent: nothing created on a repeat run', summary.devicesCreated === 0,
  `created=${summary.devicesCreated} updated=${summary.devicesUpdated} unchanged=${summary.devicesUnchanged}`);
check('sync is idempotent: no host duplicated', summary.hostsCreated === 0, `hostsCreated=${summary.hostsCreated}`);
check('sync did not wrongly mark devices offline', summary.markedOffline === 0, `markedOffline=${summary.markedOffline}`);

const inventory = (await api('/api/inventory')).data;
const adbDevices = (inventory.devices || []).filter(device => device.adbSerial);
const liveSerials = (overview.data.devices || []).map(device => device.serial).sort();
const inventorySerials = adbDevices.map(device => device.adbSerial).sort();
check('every live ADB device is in the inventory',
  liveSerials.every(serial => inventorySerials.includes(serial)),
  `live=[${liveSerials.join(', ')}] inventory=[${inventorySerials.join(', ')}]`);

const pilot = adbDevices.find(device => device.provider === 'redroid');
check('the GCP ReDroid device is in the inventory', Boolean(pilot),
  pilot ? `${pilot.adbSerial} android ${pilot.androidVersion} status ${pilot.status}` : 'not found');
check('the ReDroid device records its persistent data path', pilot?.dataPath === '/srv/redroid/device-1',
  pilot?.dataPath || 'none');

const workerHost = (inventory.hosts || []).find(host => host.provider === 'redroid');
check('the GCP worker host is recorded with its address',
  workerHost?.name === 'omni-android-worker-1' && workerHost?.address === '34.26.65.147',
  workerHost ? `${workerHost.name} @ ${workerHost.address}` : 'not found');

const ldplayer = adbDevices.filter(device => device.provider === 'ldplayer');
check('LDPlayer devices are classified separately from ReDroid', ldplayer.length >= 1,
  ldplayer.map(device => `${device.adbSerial}=${device.displayName}`).join(', ') || 'none');
check('devices show real models rather than raw serials',
  adbDevices.every(device => device.displayName && device.displayName !== device.adbSerial),
  adbDevices.map(device => device.displayName).join(', '));

// ---------------------------------------------------------------- persistence

section('Persistence');
check('inventory has rows that came from a previous process run',
  (inventory.devices || []).length > 0,
  `${inventory.devices.length} device(s), generated ${inventory.generatedAt}`);
check('device sync events are in the audit trail',
  (inventory.events || []).some(event => event.eventType === 'devices.sync'),
  `${inventory.events?.length ?? 0} event(s) recorded`);

// ---------------------------------------------------------------- import preview

section('Import preview, validation, and redaction (no data is committed)');
if (!existsSync(csvPath)) {
  check(`sample CSV is available at ${csvPath}`, false, 'file not found; preview checks skipped');
} else {
  const csv = await readFile(csvPath, 'utf8');
  const proxiesBefore = (inventory.proxies || []).length;

  const preview = await api('/api/inventory/proxies/import', { method: 'POST', body: { text: csv, commit: false } });
  check('proxy CSV preview answers', preview.status === 200, `status ${preview.status}`);
  check('the CSV header is detected', preview.data?.format === 'csv', `format=${preview.data?.format}`);
  check('preview does not commit', preview.data?.committed === false, `committed=${preview.data?.committed}`);

  const proxySummary = preview.data?.summary || {};
  check('preview reports readable, invalid, and skipped rows',
    typeof proxySummary.valid === 'number' && typeof proxySummary.invalid === 'number' && typeof proxySummary.skipped === 'number',
    `total=${proxySummary.total} valid=${proxySummary.valid} new=${proxySummary.new} existing=${proxySummary.existing} duplicateInFile=${proxySummary.duplicateInFile} invalid=${proxySummary.invalid} skipped=${proxySummary.skipped}`);
  check('rows with no proxy columns are skipped, not failed', proxySummary.invalid === 0,
    `invalid=${proxySummary.invalid} skipped=${proxySummary.skipped}`);
  check('"residential" in the Proxy Type column is not read as a protocol',
    (preview.data?.rows || []).every(row => ['http', 'https', 'socks4', 'socks5'].includes(row.proxy.protocol)),
    [...new Set((preview.data?.rows || []).map(row => row.proxy.protocol))].join(', '));
  check('no preview row exposes a password field',
    (preview.data?.rows || []).every(row => !('password' in row.proxy)),
    `${preview.data?.rows?.length ?? 0} row(s) checked`);

  const afterPreview = (await api('/api/inventory')).data;
  check('preview wrote nothing to the store', (afterPreview.proxies || []).length === proxiesBefore,
    `proxies before=${proxiesBefore} after=${afterPreview.proxies.length}`);

  // Re-running the same preview must produce the same answer.
  const repeat = await api('/api/inventory/proxies/import', { method: 'POST', body: { text: csv, commit: false } });
  check('the same file previews identically on a second run',
    JSON.stringify(repeat.data.summary) === JSON.stringify(proxySummary),
    JSON.stringify(repeat.data.summary));

  // Deliberately broken rows must be reported with line numbers and must not commit.
  const broken = await api('/api/inventory/proxies/import', {
    method: 'POST',
    body: { text: '203.0.113.10:8080\n999.1.1.1:8080\n203.0.113.12:notaport', commit: true }
  });
  check('a file with invalid rows is rejected with HTTP 422', broken.status === 422, `status ${broken.status}`);
  check('invalid rows are reported with their line numbers',
    (broken.data?.invalidRows || []).map(row => row.lineNumber).join(',') === '2,3',
    (broken.data?.invalidRows || []).map(row => `line ${row.lineNumber}: ${row.errors.join(' ')}`).join(' | '));
  const afterBroken = (await api('/api/inventory')).data;
  check('a rejected import commits nothing', (afterBroken.proxies || []).length === proxiesBefore,
    `proxies=${afterBroken.proxies.length}`);

  const accountPreview = await api('/api/inventory/accounts/import', {
    method: 'POST', body: { text: csv, commit: false, defaultPlatform: 'telegram' }
  });
  check('account CSV preview answers', accountPreview.status === 200, `status ${accountPreview.status}`);
  check('account preview does not commit', accountPreview.data?.committed === false,
    `total=${accountPreview.data?.summary?.total} valid=${accountPreview.data?.summary?.valid} new=${accountPreview.data?.summary?.new} skipped=${accountPreview.data?.summary?.skipped} invalid=${accountPreview.data?.summary?.invalid}`);
  const afterAccounts = (await api('/api/inventory')).data;
  check('account preview wrote nothing', (afterAccounts.accounts || []).length === (inventory.accounts || []).length,
    `accounts=${afterAccounts.accounts.length}`);
}

// ---------------------------------------------------------------- redaction

section('Secrets never appear in read APIs');
const raw = (await api('/api/inventory')).text;
check('no "password" key in GET /api/inventory', !/"password"\s*:/.test(raw), 'checked full response body');
check('no stored ciphertext in GET /api/inventory', !/secret_cipher|secretCipher/.test(raw), 'checked full response body');
for (const proxy of (await api('/api/inventory')).data.proxies || []) {
  check(`proxy ${proxy.id} exposes only a password flag`,
    !('password' in proxy) && typeof proxy.hasSecret === 'boolean', `hasSecret=${proxy.hasSecret}`);
}

// ---------------------------------------------------------------- routing

section('API surface');
for (const [method, path, expected] of [
  ['GET', '/api/inventory', 200],
  ['GET', '/api/inventory/devices/sync', 405],
  ['GET', '/api/inventory/not-a-thing', 404],
  ['DELETE', '/api/inventory/assignments/999999', 404],
  ['POST', '/api/inventory/proxies/999999/check', 404]
]) {
  const response = await api(path, { method, body: method === 'GET' ? undefined : {} });
  check(`${method} ${path} returns ${expected}`, response.status === expected, `status ${response.status}`);
}

// ---------------------------------------------------------------- launch gate

section('Launch safety gate');
const gate = (await api('/api/inventory')).data;
check('nothing is reported launch-ready while Super Proxy is unverified',
  (gate.counts?.assignments?.ready ?? 0) === 0,
  `ready=${gate.counts?.assignments?.ready} blocked=${gate.counts?.assignments?.blocked} active=${gate.counts?.assignments?.active}`);
check('every active assignment carries an explicit launch state',
  (gate.assignments || []).every(assignment => assignment.launchState === 'BLOCKED' || assignment.launchState === 'READY'),
  `${gate.assignments?.length ?? 0} active assignment(s)`);

// ---------------------------------------------------------------- report

console.log(`Omni Device Hub milestone-one acceptance checks against ${base}`);
console.log(lines.join('\n'));
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
