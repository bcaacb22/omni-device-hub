// Milestone-one acceptance tests for the inventory layer.
// Run with: node --test "hub/tests/*.test.mjs"
//
// Every test gets its own temporary SQLite file, so nothing here touches the real
// hub/data store or any live device.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDatabase } from '../storage/db.mjs';
import { createInventoryRouter } from '../inventory/router.mjs';
import { sealSecret, openSecret, redact, resetSecretKeyCache } from '../storage/secrets.mjs';
import { parseProxyEndpoint, parseProxyInput, parseAccountInput, normalizeUsername } from '../inventory/parse.mjs';
import { archiveLegacyInventory } from '../storage/migrations.mjs';
import { classifyAdbDevice } from '../redroid-policy.mjs';
import { xlsxBase64ToCsv } from '../inventory/xlsx.mjs';

const fixtureDir = join(fileURLToPath(new URL('.', import.meta.url)), 'fixtures');
const fixtureBase64 = name => readFileSync(join(fixtureDir, name)).toString('base64');

let workspace;
const openDatabases = [];

before(() => {
  workspace = mkdtempSync(join(tmpdir(), 'omni-inventory-test-'));
  process.env.OMNI_SECRET_KEY_PATH = join(workspace, 'test.key');
  resetSecretKeyCache();
});

after(() => {
  // Windows will not remove a SQLite file while a handle is open.
  for (const db of openDatabases) { try { db.close(); } catch { /* already closed */ } }
  rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function track(db) { openDatabases.push(db); return db; }

let counter = 0;
function harness(options = {}) {
  const db = track(openDatabase(join(workspace, `inv-${process.pid}-${counter++}.db`)));
  const router = createInventoryRouter({
    db,
    liveDevices: async () => ({ adbDevices: [], sources: { adb: false } }),
    inspectDeviceSafety: options.inspectDeviceSafety,
    inspectDevicePackage: options.inspectDevicePackage,
    launchDeviceApp: options.launchDeviceApp,
    captureDeviceScreen: options.captureDeviceScreen,
    controlDeviceInput: options.controlDeviceInput,
    loadAccountProfile: options.loadAccountProfile,
    checkVesselReadiness: options.checkVesselReadiness,
    // Deterministic proxy checker. The real one opens sockets; tests never should.
    checker: options.checker || (async proxy => ({ ok: true, exitIp: '203.0.113.7', latencyMs: 12, seen: proxy })),
    clock: options.clock
  });
  return { db, router, call: (method, path, body) => router.handle({ method, path, body }) };
}

const LIVE_ADB = [
  { serial: '127.0.0.1:5557', state: 'device', details: { product: 'redroid_x86_64_only', model: 'redroid12_x86_64_only', device: 'redroid_x86_64_only' }, label: 'redroid12_x86_64_only · 127.0.0.1:5557' },
  { serial: '10.0.0.2:5555', state: 'device', details: { product: 'redroid_x86_64_only', model: 'redroid12_x86_64_only', device: 'redroid_x86_64_only' }, label: 'redroid12_x86_64_only · 10.0.0.2:5555' }
];
const REJECTED_ADB = [
  { serial: 'emulator-5554', state: 'device', details: { product: 'GM1900', model: 'GM1900', device: 'unicorn' }, label: 'GM1900 · emulator-5554' },
  { serial: 'emulator-5558', state: 'device', details: { product: '2304FPN6DG', model: '2304FPN6DG', device: 'unicorn' }, label: '2304FPN6DG · emulator-5558' }
];
const LIVE_DUO = [{ id: 'Qg56Y', name: 'A1', powerState: 'expired', os: 'Android 15', area: 'United States of America(US)', size: '7.88G' }];

const PROXY_PASTE = [
  'http://alice:secret1@203.0.113.10:8080',
  '203.0.113.11:8080:bob:secret2',
  'socks5://carol:secret3@203.0.113.12:1080',
  '203.0.113.13:3128'
].join('\n');

// ---------------------------------------------------------------- parsing

describe('proxy parsing', () => {
  test('reads every supported endpoint shape', () => {
    assert.deepEqual(parseProxyEndpoint('http://alice:secret1@203.0.113.10:8080').value,
      { protocol: 'http', host: '203.0.113.10', port: 8080, username: 'alice', password: 'secret1' });
    assert.deepEqual(parseProxyEndpoint('203.0.113.11:8080:bob:secret2').value,
      { protocol: 'http', host: '203.0.113.11', port: 8080, username: 'bob', password: 'secret2' });
    assert.deepEqual(parseProxyEndpoint('socks5://carol:secret3@203.0.113.12:1080').value,
      { protocol: 'socks5', host: '203.0.113.12', port: 1080, username: 'carol', password: 'secret3' });
    assert.deepEqual(parseProxyEndpoint('203.0.113.13:3128').value,
      { protocol: 'http', host: '203.0.113.13', port: 3128, username: '', password: '' });
    assert.equal(parseProxyEndpoint('proxy.example.com:8000').value.host, 'proxy.example.com');
  });

  test('reports the reason and the line number for bad rows', () => {
    const parsed = parseProxyInput('203.0.113.10:8080\n999.1.1.1:8080\n203.0.113.12:notaport\n203.0.113.13:70000');
    assert.equal(parsed.rows[0].status, 'ok');
    assert.equal(parsed.rows[1].status, 'invalid');
    assert.equal(parsed.rows[1].lineNumber, 2);
    assert.match(parsed.rows[1].errors[0], /not a valid IPv4/);
    assert.equal(parsed.rows[2].lineNumber, 3);
    assert.match(parsed.rows[2].errors[0], /not a number/);
    assert.match(parsed.rows[3].errors[0], /outside 1-65535/);
  });

  test('line numbers survive blank and comment lines', () => {
    const parsed = parseProxyInput('# header comment\n\n203.0.113.10:8080\n\nbroken-row');
    assert.equal(parsed.rows[0].lineNumber, 3);
    assert.equal(parsed.rows[1].lineNumber, 5);
    assert.equal(parsed.rows[1].status, 'invalid');
  });

  test('does not mistake the C2 "Proxy Type" column for a protocol', () => {
    const csv = 'Proxy IP,Proxy Port,Proxy Username,Proxy Type,Proxy Country,Proxy Status\n203.0.113.20,8080,dave,residential,USA,active';
    const parsed = parseProxyInput(csv);
    assert.equal(parsed.format, 'csv');
    assert.equal(parsed.rows[0].value.protocol, 'http');
    assert.equal(parsed.rows[0].value.metadata.kind, 'residential');
    assert.equal(parsed.rows[0].value.country, 'USA');
    assert.equal(parsed.rows[0].value.status, 'active');
  });

  test('keeps quoted multiline cells inside their CSV record', () => {
    const csv = [
      'IP,Port,Username,Password,Status,Remarks',
      '203.0.113.20,8080,dave,secret,Good,"Username: dave',
      'Password: account-secret',
      '2FA: example-seed"',
      '203.0.113.21,8081,erin,secret2,Bad,"single line"'
    ].join('\n');
    const parsed = parseProxyInput(csv);
    assert.equal(parsed.rows.length, 2);
    assert.equal(parsed.rows[0].lineNumber, 2);
    assert.equal(parsed.rows[0].status, 'ok');
    assert.equal(parsed.rows[0].value.host, '203.0.113.20');
    assert.equal(parsed.rows[0].value.status, 'active');
    assert.equal(parsed.rows[1].lineNumber, 5);
    assert.equal(parsed.rows[1].value.status, 'dead');
  });

  test('skips rows that carry no proxy columns instead of failing them', () => {
    const csv = 'Proxy IP,Proxy Port,Account Username\n203.0.113.20,8080,someone\n,,lonely_account';
    const parsed = parseProxyInput(csv);
    assert.equal(parsed.rows[0].status, 'ok');
    assert.equal(parsed.rows[1].status, 'skipped');
  });
});

describe('account parsing', () => {
  test('normalizes usernames for identity', () => {
    assert.equal(normalizeUsername('@Alice'), 'alice');
    assert.equal(normalizeUsername('  BOB  '), 'bob');
  });

  test('reads platform,username lines and platform:username lines', () => {
    const parsed = parseAccountInput('instagram,warm_one\ntiktok:warm_two\nsnapchat,warm_three,Warm Three');
    assert.equal(parsed.rows[0].value.platform, 'instagram');
    assert.equal(parsed.rows[0].value.username, 'warm_one');
    assert.equal(parsed.rows[1].value.platform, 'tiktok');
    assert.equal(parsed.rows[2].value.displayName, 'Warm Three');
  });

  test('requires a platform when the file has none', () => {
    const parsed = parseAccountInput('just_a_username');
    assert.equal(parsed.rows[0].status, 'invalid');
    assert.match(parsed.rows[0].errors[0], /Platform is missing/);
    const withDefault = parseAccountInput('just_a_username', { defaultPlatform: 'instagram' });
    assert.equal(withDefault.rows[0].value.platform, 'instagram');
  });
});

// ---------------------------------------------------------------- secrets

describe('secret handling', () => {
  test('encrypts, round-trips, and redacts', () => {
    const sealed = sealSecret('correct horse battery');
    assert.notEqual(sealed.cipher, 'correct horse battery');
    assert.ok(!sealed.cipher.includes('correct'));
    assert.equal(openSecret(sealed.cipher), 'correct horse battery');
    assert.equal(redact('http://u:p4ssw0rd@1.2.3.4:8080').includes('p4ssw0rd'), false);
    assert.equal(redact('1.2.3.4:8080:user:p4ssw0rd').includes('p4ssw0rd'), false);
    assert.equal(redact('password=p4ssw0rd').includes('p4ssw0rd'), false);
  });
});

// ---------------------------------------------------------------- device sync

describe('device sync', () => {
  test('classifies ReDroid and records the GCP worker host', async () => {
    const { call } = harness();
    const response = await call('POST', '/api/inventory/devices/sync', { adbDevices: LIVE_ADB, duoPhones: LIVE_DUO });
    assert.equal(response.status, 200);
    assert.equal(response.body.summary.devicesCreated, 2);

    const devices = response.body.inventory.devices;
    const redroid = devices.find(device => device.adbSerial === '127.0.0.1:5557');
    assert.equal(redroid.provider, 'redroid');
    assert.equal(redroid.status, 'online');
    assert.equal(redroid.dataPath, '/srv/redroid/device-1');
    assert.equal(redroid.displayName, 'redroid12_x86_64_only');
    assert.equal(devices.find(d => d.adbSerial === 'emulator-5554'), undefined);
    assert.equal(devices.find(d => d.providerDeviceId === 'Qg56Y'), undefined);
    assert.equal(response.body.inventory.counts.devices.activeRedroid, 2);
    assert.equal(response.body.inventory.fleet.length, 2);

    const worker = response.body.inventory.hosts.find(host => host.provider === 'redroid');
    assert.equal(worker.name, 'omni-android-worker-1');
    assert.equal(worker.address, '34.26.65.147');
  });

  test('refuses emulator and DuoPlus live discovery', async () => {
    assert.equal(classifyAdbDevice(REJECTED_ADB[0]), null);
    assert.equal(classifyAdbDevice(REJECTED_ADB[1]), null);
    const { call } = harness();
    const response = await call('POST', '/api/inventory/devices/sync', {
      adbDevices: [...REJECTED_ADB, LIVE_ADB[0]], duoPhones: LIVE_DUO
    });
    assert.equal(response.body.summary.devicesCreated, 1);
    assert.ok(response.body.summary.ignored >= 2);
    assert.equal(response.body.inventory.devices.length, 1);
    assert.equal(response.body.inventory.devices[0].adbSerial, '127.0.0.1:5557');
  });

  test('maps worker ADB aliases onto the registered ReDroid device', async () => {
    const { call } = harness();
    await call('POST', '/api/inventory/devices/sync', { adbDevices: [LIVE_ADB[0]] });
    const bridged = {
      serial: '127.0.0.1:5556',
      state: 'device',
      details: { product: 'redroid_x86_64_only', model: 'redroid12_x86_64_only', device: 'redroid_x86_64_only' }
    };
    const response = await call('POST', '/api/inventory/devices/sync', { adbDevices: [bridged] });
    assert.equal(response.body.summary.devicesCreated, 0);
    assert.equal(response.body.inventory.devices.length, 1);
    assert.equal(response.body.inventory.devices[0].providerDeviceId, '127.0.0.1:5557');
    assert.equal(response.body.inventory.devices[0].adbSerial, '127.0.0.1:5556');
  });

  test('enrolls device 2 as a distinct ReDroid runtime', async () => {
    const { call } = harness();
    await call('POST', '/api/inventory/devices/sync', { adbDevices: [LIVE_ADB[0]] });
    const second = {
      serial: '127.0.0.1:5558',
      state: 'device',
      details: { product: 'redroid_x86_64_only', model: 'redroid12_x86_64_only', device: 'redroid_x86_64_only' }
    };
    const response = await call('POST', '/api/inventory/devices/sync', { adbDevices: [LIVE_ADB[0], second] });
    assert.equal(response.body.summary.devicesCreated, 1);
    assert.equal(response.body.inventory.devices.length, 2);
    const enrolled = response.body.inventory.devices.find(device => device.adbSerial === '127.0.0.1:5558');
    assert.equal(enrolled.providerDeviceId, '127.0.0.1:5558');
    assert.equal(enrolled.dataPath, '/srv/redroid/device-2');
    assert.equal(enrolled.metadata.container, 'omni-device-2');
  });

  test('is idempotent across repeated runs', async () => {
    const { call } = harness();
    const first = await call('POST', '/api/inventory/devices/sync', { adbDevices: LIVE_ADB });
    const second = await call('POST', '/api/inventory/devices/sync', { adbDevices: LIVE_ADB });
    const third = await call('POST', '/api/inventory/devices/sync', { adbDevices: LIVE_ADB });

    assert.equal(first.body.summary.devicesCreated, 2);
    assert.equal(second.body.summary.devicesCreated, 0);
    assert.equal(second.body.summary.devicesUpdated, 0);
    assert.equal(second.body.summary.devicesUnchanged, 2);
    assert.equal(third.body.inventory.devices.length, 2);
    assert.equal(third.body.inventory.counts.devices.total, 2);
  });

  test('marks a device offline when it disappears but keeps the row', async () => {
    const { call } = harness();
    await call('POST', '/api/inventory/devices/sync', { adbDevices: LIVE_ADB });
    const response = await call('POST', '/api/inventory/devices/sync', { adbDevices: [LIVE_ADB[0]] });
    assert.equal(response.body.summary.markedOffline, 1);
    const devices = response.body.inventory.devices;
    assert.equal(devices.length, 2);
    assert.equal(devices.find(d => d.adbSerial === '10.0.0.2:5555').status, 'offline');
    assert.equal(devices.find(d => d.adbSerial === '127.0.0.1:5557').status, 'online');
  });

  test('survives a restart of the hub process', async () => {
    const path = join(workspace, `persist-${process.pid}.db`);
    const firstDb = track(openDatabase(path));
    const first = createInventoryRouter({ db: firstDb });
    await first.handle({ method: 'POST', path: '/api/inventory/devices/sync', body: { adbDevices: LIVE_ADB } });
    firstDb.close();

    const second = createInventoryRouter({ db: track(openDatabase(path)) });
    const response = await second.handle({ method: 'GET', path: '/api/inventory' });
    assert.equal(response.body.devices.length, 2);
    assert.equal(response.body.counts.devices.online, 2);
  });
});

// ---------------------------------------------------------------- proxy import

describe('proxy import', () => {
  test('previews the downloadable XLSX shape without returning its password', async () => {
    const { call } = harness();
    const fileBase64 = fixtureBase64('proxy-import.xlsx');
    const converted = xlsxBase64ToCsv(fileBase64, 'Proxies');
    assert.match(converted, /^Protocol,Address,Port,/);
    const preview = await call('POST', '/api/inventory/proxies/import', { fileName: 'proxies.xlsx', fileBase64 });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.summary.valid, 1);
    assert.equal(preview.body.rows[0].proxy.display, 'http://fixture-user@203.0.113.44:8080');
    assert.equal(preview.body.rows[0].proxy.hasSecret, true);
    assert.equal(JSON.stringify(preview.body).includes('fixture-proxy-secret'), false);
  });

  test('preview writes nothing', async () => {
    const { call } = harness();
    const preview = await call('POST', '/api/inventory/proxies/import', { text: PROXY_PASTE });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.committed, false);
    assert.equal(preview.body.summary.valid, 4);
    assert.equal(preview.body.summary.new, 4);

    const inventory = await call('GET', '/api/inventory');
    assert.equal(inventory.body.proxies.length, 0);
  });

  test('commit stores proxies and never returns the password', async () => {
    const { call } = harness();
    const committed = await call('POST', '/api/inventory/proxies/import', { text: PROXY_PASTE, commit: true });
    assert.equal(committed.body.committed, true);
    assert.equal(committed.body.written.created, 4);

    const inventory = await call('GET', '/api/inventory');
    const serialized = JSON.stringify(inventory.body);
    for (const password of ['secret1', 'secret2', 'secret3']) {
      assert.equal(serialized.includes(password), false, `${password} leaked into GET /api/inventory`);
    }
    for (const proxy of inventory.body.proxies) {
      assert.equal('password' in proxy, false);
      assert.equal('secret_cipher' in proxy, false);
      assert.equal('secretCipher' in proxy, false);
    }
    assert.equal(inventory.body.proxies.filter(proxy => proxy.hasSecret).length, 3);
    assert.equal(inventory.body.proxies.find(proxy => proxy.port === 3128).hasSecret, false);
    assert.equal(inventory.body.counts.proxies.total, 4);
  });

  test('re-importing the same list creates zero duplicates', async () => {
    const { call } = harness();
    await call('POST', '/api/inventory/proxies/import', { text: PROXY_PASTE, commit: true });
    const again = await call('POST', '/api/inventory/proxies/import', { text: PROXY_PASTE, commit: true });
    assert.equal(again.body.written.created, 0);
    assert.equal(again.body.summary.existing, 4);
    const inventory = await call('GET', '/api/inventory');
    assert.equal(inventory.body.proxies.length, 4);
  });

  test('flags duplicates inside one submission and writes each identity once', async () => {
    const { call } = harness();
    const text = '203.0.113.10:8080:alice:secret1\n203.0.113.10:8080:alice:secret1\nhttp://alice:secret1@203.0.113.10:8080';
    const preview = await call('POST', '/api/inventory/proxies/import', { text });
    assert.equal(preview.body.summary.duplicateGroups, 1);
    assert.equal(preview.body.duplicateGroups[0].lineNumbers.length, 3);
    assert.equal(preview.body.rows.filter(row => row.action === 'duplicate-in-file').length, 2);

    const committed = await call('POST', '/api/inventory/proxies/import', { text, commit: true });
    assert.equal(committed.body.written.created, 1);
  });

  test('an invalid row blocks the whole commit', async () => {
    const { call } = harness();
    const text = '203.0.113.10:8080\n999.1.1.1:8080\n203.0.113.12:1080';
    const response = await call('POST', '/api/inventory/proxies/import', { text, commit: true });
    assert.equal(response.status, 422);
    assert.equal(response.body.invalidRows[0].lineNumber, 2);
    const inventory = await call('GET', '/api/inventory');
    assert.equal(inventory.body.proxies.length, 0, 'a failed commit must not leave partial rows');
  });

  test('username is part of proxy identity', async () => {
    const { call } = harness();
    await call('POST', '/api/inventory/proxies/import', { text: '203.0.113.10:8080:alice:s1', commit: true });
    await call('POST', '/api/inventory/proxies/import', { text: '203.0.113.10:8080:bob:s2', commit: true });
    const inventory = await call('GET', '/api/inventory');
    assert.equal(inventory.body.proxies.length, 2);
  });

  test('preview rows redact the password but report that one exists', async () => {
    const { call } = harness();
    const preview = await call('POST', '/api/inventory/proxies/import', { text: PROXY_PASTE });
    const serialized = JSON.stringify(preview.body);
    assert.equal(serialized.includes('secret1'), false);
    assert.equal(preview.body.rows[0].proxy.hasSecret, true);
    assert.equal(preview.body.rows[3].proxy.hasSecret, false);
  });
});

// ---------------------------------------------------------------- account import

describe('account import', () => {
  test('previews XLSX credentials as presence flags without echoing secret values', async () => {
    const { call } = harness();
    const fileBase64 = fixtureBase64('account-import.xlsx');
    const converted = xlsxBase64ToCsv(fileBase64, 'Accounts');
    assert.match(converted, /^Platform,Username,Display Name,/);
    const preview = await call('POST', '/api/inventory/accounts/import', { fileName: 'accounts.xlsx', fileBase64 });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.summary.valid, 1);
    assert.equal(preview.body.rows[0].account.username, 'xlsx_preview_account');
    const serialized = JSON.stringify(preview.body);
    assert.equal(serialized.includes('fixture-password-never-return'), false);
    assert.equal(serialized.includes('JBSWY3DPEHPK3PXP'), false);
  });

  test('rejects a binary upload with the wrong workbook shape', async () => {
    const { call } = harness();
    const response = await call('POST', '/api/inventory/accounts/import', {
      fileName: 'accounts.xlsx', fileBase64: fixtureBase64('proxy-import.xlsx')
    });
    assert.equal(response.status, 400);
    assert.match(response.body.error, /sheet named "Accounts"/);
  });

  test('previews, commits, and dedupes case and @ variants', async () => {
    const { call } = harness();
    const text = 'instagram,Warm_One\ninstagram,@warm_one\ntiktok,warm_two';
    const preview = await call('POST', '/api/inventory/accounts/import', { text });
    assert.equal(preview.body.summary.duplicateGroups, 1);

    const committed = await call('POST', '/api/inventory/accounts/import', { text, commit: true });
    assert.equal(committed.body.written.created, 2);

    const again = await call('POST', '/api/inventory/accounts/import', { text, commit: true });
    assert.equal(again.body.written.created, 0);

    const inventory = await call('GET', '/api/inventory');
    assert.equal(inventory.body.accounts.length, 2);
    assert.equal(inventory.body.counts.accounts.total, 2);
  });

  test('rejects an unsupported platform with its line number', async () => {
    const { call } = harness();
    const response = await call('POST', '/api/inventory/accounts/import', { text: 'instagram,ok_one\nmyspace,bad_one', commit: true });
    assert.equal(response.status, 422);
    assert.equal(response.body.invalidRows[0].lineNumber, 2);
    const inventory = await call('GET', '/api/inventory');
    assert.equal(inventory.body.accounts.length, 0);
  });

  test('supports the six required platforms', async () => {
    const { call } = harness();
    const text = ['instagram,a', 'facebook,b', 'tiktok,c', 'snapchat,d', 'telegram,e', 'discord,f'].join('\n');
    const response = await call('POST', '/api/inventory/accounts/import', { text, commit: true });
    assert.equal(response.body.written.created, 6);
  });
});

// ---------------------------------------------------------------- assignments

async function seeded(options = {}) {
  const context = harness(options);
  await context.call('POST', '/api/inventory/devices/sync', { adbDevices: LIVE_ADB });
  await context.call('POST', '/api/inventory/proxies/import', { text: PROXY_PASTE, commit: true });
  await context.call('POST', '/api/inventory/accounts/import', { text: 'instagram,warm_one\ninstagram,warm_two', commit: true });
  const inventory = (await context.call('GET', '/api/inventory')).body;
  return {
    ...context,
    devices: inventory.devices,
    proxies: inventory.proxies,
    accounts: inventory.accounts
  };
}

describe('assignments', () => {
  test('creates the account -> device -> proxy link', async () => {
    const { call, devices, proxies, accounts } = await seeded();
    const response = await call('POST', '/api/inventory/assignments', {
      accountId: accounts[0].id, deviceId: devices[0].id, proxyId: proxies[0].id
    });
    assert.equal(response.status, 201);
    assert.equal(response.body.assignment.active, true);
    assert.equal(response.body.assignment.accountId, accounts[0].id);

    const inventory = (await call('GET', '/api/inventory')).body;
    assert.equal(inventory.counts.assignments.active, 1);
  });

  test('a conflicting device returns 409 and changes nothing', async () => {
    const { call, devices, proxies, accounts } = await seeded();
    await call('POST', '/api/inventory/assignments', { accountId: accounts[0].id, deviceId: devices[0].id, proxyId: proxies[0].id });
    const clash = await call('POST', '/api/inventory/assignments', { accountId: accounts[1].id, deviceId: devices[0].id, proxyId: proxies[1].id });

    assert.equal(clash.status, 409);
    assert.ok(Array.isArray(clash.body.conflicts));
    assert.match(clash.body.conflicts[0].reasons.join(' '), /device is already assigned/);

    const inventory = (await call('GET', '/api/inventory')).body;
    assert.equal(inventory.counts.assignments.active, 1);
  });

  test('a conflicting proxy returns 409', async () => {
    const { call, devices, proxies, accounts } = await seeded();
    await call('POST', '/api/inventory/assignments', { accountId: accounts[0].id, deviceId: devices[0].id, proxyId: proxies[0].id });
    const clash = await call('POST', '/api/inventory/assignments', { accountId: accounts[1].id, deviceId: devices[1].id, proxyId: proxies[0].id });
    assert.equal(clash.status, 409);
    assert.match(clash.body.conflicts[0].reasons.join(' '), /proxy is already assigned/);
  });

  test('override reassigns, releases the old link, and audits both', async () => {
    const { call, devices, proxies, accounts } = await seeded();
    const first = await call('POST', '/api/inventory/assignments', { accountId: accounts[0].id, deviceId: devices[0].id, proxyId: proxies[0].id });
    const second = await call('POST', '/api/inventory/assignments', {
      accountId: accounts[1].id, deviceId: devices[0].id, proxyId: proxies[1].id, override: true
    });

    assert.equal(second.status, 201);
    assert.deepEqual(second.body.overrode, [first.body.assignment.id]);

    const inventory = (await call('GET', '/api/inventory')).body;
    assert.equal(inventory.counts.assignments.active, 1);
    assert.equal(inventory.assignments[0].accountId, accounts[1].id);

    const audited = inventory.events.filter(event =>
      event.eventType === 'assignment.released' && event.result === 'override');
    assert.equal(audited.length, 1);
    assert.ok(inventory.events.some(event => event.eventType === 'assignment.blocked') === false);
  });

  test('release deactivates and frees the device and proxy', async () => {
    const { call, devices, proxies, accounts } = await seeded();
    const created = await call('POST', '/api/inventory/assignments', { accountId: accounts[0].id, deviceId: devices[0].id, proxyId: proxies[0].id });
    const released = await call('DELETE', `/api/inventory/assignments/${created.body.assignment.id}`);
    assert.equal(released.status, 200);
    assert.equal(released.body.released, true);

    const reused = await call('POST', '/api/inventory/assignments', { accountId: accounts[1].id, deviceId: devices[0].id, proxyId: proxies[0].id });
    assert.equal(reused.status, 201);
  });

  test('release of a missing assignment is a 404', async () => {
    const { call } = harness();
    const response = await call('DELETE', '/api/inventory/assignments/4242');
    assert.equal(response.status, 404);
  });

  test('rejects an assignment with no device and no proxy', async () => {
    const { call, accounts } = await seeded();
    const response = await call('POST', '/api/inventory/assignments', { accountId: accounts[0].id });
    assert.equal(response.status, 400);
  });

  test('allows a proxy-only assignment for non-Android accounts', async () => {
    const { call, proxies, accounts } = await seeded();
    const response = await call('POST', '/api/inventory/assignments', { accountId: accounts[0].id, proxyId: proxies[0].id });
    assert.equal(response.status, 201);
    assert.equal(response.body.assignment.deviceId, null);
  });
});

describe('durable account profiles', () => {
  test('registers a recovered profile without exposing archive internals or secrets', async () => {
    const { call, accounts, proxies } = await seeded();
    const hash = 'a'.repeat(64);
    const response = await call('POST', '/api/inventory/profiles/register', {
      accountId: accounts[0].id,
      sourceLabel: 'A10',
      sourceDeviceId: 'source-phone-10',
      extractDir: '/srv/redroid/duoplus-extracts/A10-source-phone-10/20260829T120000Z',
      appArchiveSha256: hash,
      identityArchiveSha256: 'b'.repeat(64),
      preferredProxyId: proxies[0].id,
      preferredAndroid: '15',
      validated: true,
      metadata: { tiktokVersionCode: 123456 }
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.profile.sourceLabel, 'A10');
    assert.equal(response.body.profile.status, 'validated');

    const inventory = (await call('GET', '/api/inventory')).body;
    assert.equal(inventory.profiles.length, 1);
    assert.equal(inventory.counts.profiles.validated, 1);
    const serialized = JSON.stringify(inventory.profiles[0]);
    assert.equal(serialized.includes(hash), false);
    assert.equal(serialized.includes('/srv/redroid/duoplus-extracts/'), false);
  });

  test('rejects a profile archive outside the approved extraction root', async () => {
    const { call, accounts, proxies } = await seeded();
    const response = await call('POST', '/api/inventory/profiles/register', {
      accountId: accounts[0].id,
      sourceLabel: 'A10',
      extractDir: '/tmp/untrusted',
      appArchiveSha256: 'a'.repeat(64),
      identityArchiveSha256: 'b'.repeat(64),
      preferredProxyId: proxies[0].id
    });
    assert.equal(response.status, 400);
    assert.match(response.body.error, /approved extraction root/);
  });
});

// ---------------------------------------------------------------- supervised login

describe('supervised login', () => {
  test('stores write-only credentials, requires verification, and never echoes secrets', async () => {
    const { call, db, devices, proxies, accounts } = await seeded();
    await call('POST', '/api/inventory/assignments', {
      accountId: accounts[0].id, deviceId: devices[0].id, proxyId: proxies[0].id
    });
    const response = await call('PUT', `/api/inventory/accounts/${accounts[0].id}/credentials`, {
      password: 'not-returned-password', totp: 'NOTRETURNED2FA'
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.account.hasCredentials, true);
    assert.equal(response.body.account.hasTotp, true);
    assert.equal(response.body.account.loginVerificationRequired, true);
    assert.equal(response.body.account.androidSessionConfirmed, false);
    const serialized = JSON.stringify(response.body);
    assert.equal(serialized.includes('not-returned-password'), false);
    assert.equal(serialized.includes('NOTRETURNED2FA'), false);
    const stored = db.prepare('SELECT credential_cipher, totp_cipher FROM platform_accounts WHERE id = ?').get(accounts[0].id);
    assert.notEqual(stored.credential_cipher, 'not-returned-password');
    assert.notEqual(stored.totp_cipher, 'NOTRETURNED2FA');
  });

  test('confirms and clears a session only through an assigned, safe, installed app context', async () => {
    const safeObservation = {
      bootId: '01234567-89ab-cdef-0123-456789abcdef', androidBootToken: '1234567890',
      bootCompleted: true, superProxyInstalled: true,
      alwaysOnVpnPackage: 'com.scheler.superproxy', lockdownEnabled: true,
      vpnTransportVisible: true, egressProbeSource: 'android-shell-http',
      egressProbeTarget: 'api.ipify.org', egressProbeSucceeded: true,
      observedExitIp: '203.0.113.7'
    };
    const { call, devices, proxies, accounts } = await seeded({
      inspectDeviceSafety: async () => safeObservation,
      inspectDevicePackage: async () => true,
      captureDeviceScreen: async () => ({ mimeType: 'image/png', imageBase64: 'aW1hZ2U=', width: 720, height: 1280 })
    });
    await call('POST', '/api/inventory/assignments', {
      accountId: accounts[0].id, deviceId: devices[0].id, proxyId: proxies[0].id
    });
    await call('PUT', `/api/inventory/accounts/${accounts[0].id}/credentials`, { password: 'secret' });
    await call('POST', `/api/inventory/proxies/${proxies[0].id}/check`);
    await call('POST', `/api/inventory/devices/${devices[0].id}/safety/inspect`);

    const beforeScreen = await call('POST', `/api/inventory/accounts/${accounts[0].id}/session/confirm`);
    assert.equal(beforeScreen.status, 409);
    assert.match(beforeScreen.body.error, /fresh live Android screen/);
    await call('GET', `/api/inventory/devices/${devices[0].id}/screen`);

    const confirmed = await call('POST', `/api/inventory/accounts/${accounts[0].id}/session/confirm`);
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.account.androidSessionConfirmed, true);
    assert.equal(confirmed.body.account.loginVerificationRequired, false);

    const cleared = await call('DELETE', `/api/inventory/accounts/${accounts[0].id}/session`);
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.account.androidSessionConfirmed, false);
    assert.equal(cleared.body.account.loginVerificationRequired, true);
  });

  test('exposes only assignment-bound screenshot and bounded input controls', async () => {
    const seen = [];
    const { call, devices, proxies, accounts } = await seeded({
      captureDeviceScreen: async serial => ({
        mimeType: 'image/png', imageBase64: 'aW1hZ2U=', width: 720, height: 1280, serial
      }),
      controlDeviceInput: async (serial, input) => { seen.push({ serial, input }); return { action: input.action }; }
    });
    const before = await call('GET', `/api/inventory/devices/${devices[0].id}/screen`);
    assert.equal(before.status, 409);

    await call('POST', '/api/inventory/assignments', {
      accountId: accounts[0].id, deviceId: devices[0].id, proxyId: proxies[0].id
    });
    const screen = await call('GET', `/api/inventory/devices/${devices[0].id}/screen`);
    assert.equal(screen.status, 200);
    assert.equal(screen.body.width, 720);
    assert.equal(screen.body.imageBase64, 'aW1hZ2U=');

    const input = await call('POST', `/api/inventory/devices/${devices[0].id}/input`, { action: 'tap', x: 120, y: 240 });
    assert.equal(input.status, 200);
    assert.deepEqual(seen[0].input, { action: 'tap', x: 120, y: 240 });
  });

  test('retries two transient Android screen-capture failures with bounded backoff', async () => {
    let attempts = 0;
    const { call, devices, proxies, accounts } = await seeded({
      captureDeviceScreen: async () => {
        attempts++;
        if (attempts < 3) throw new Error('temporary ADB bridge failure');
        return { mimeType: 'image/png', imageBase64: 'aW1hZ2U=', width: 720, height: 1280 };
      }
    });
    await call('POST', '/api/inventory/assignments', {
      accountId: accounts[0].id, deviceId: devices[0].id, proxyId: proxies[0].id
    });
    const response = await call('GET', `/api/inventory/devices/${devices[0].id}/screen`);
    assert.equal(response.status, 200);
    assert.equal(response.body.attempts, 3);
    assert.equal(attempts, 3);
  });

  test('types stored credentials into Android without returning or auditing their values', async () => {
    const seen = [];
    const { call, devices, proxies, accounts } = await seeded({
      controlDeviceInput: async (_serial, input) => { seen.push(input); return { action: input.action }; }
    });
    await call('POST', '/api/inventory/assignments', {
      accountId: accounts[0].id, deviceId: devices[0].id, proxyId: proxies[0].id
    });
    await call('PUT', `/api/inventory/accounts/${accounts[0].id}/credentials`, {
      password: 'never-return-this', totp: 'JBSWY3DPEHPK3PXP'
    });
    const username = await call('POST', `/api/inventory/accounts/${accounts[0].id}/credentials/type`, { field: 'username' });
    const password = await call('POST', `/api/inventory/accounts/${accounts[0].id}/credentials/type`, { field: 'password' });
    const totp = await call('POST', `/api/inventory/accounts/${accounts[0].id}/credentials/type`, { field: 'totp' });
    assert.equal(username.status, 200);
    assert.equal(password.status, 200);
    assert.equal(totp.status, 200);
    assert.equal(seen[0].text, accounts[0].username);
    assert.equal(seen[1].text, 'never-return-this');
    assert.match(seen[2].text, /^\d{6}$/);
    const serialized = JSON.stringify([username.body, password.body, totp.body]);
    assert.equal(serialized.includes('never-return-this'), false);
    assert.equal(serialized.includes('JBSWY3DPEHPK3PXP'), false);
  });
});

// ---------------------------------------------------------------- launch gate

describe('launch safety gate', () => {
  test('a fresh assignment is BLOCKED and explains why', async () => {
    const { call, devices, proxies, accounts } = await seeded();
    await call('POST', '/api/inventory/assignments', { accountId: accounts[0].id, deviceId: devices[0].id, proxyId: proxies[0].id });
    const inventory = (await call('GET', '/api/inventory')).body;
    const assignment = inventory.assignments[0];
    assert.equal(assignment.launchState, 'BLOCKED');
    assert.match(assignment.blockers.join(' '), /health check/);
    assert.match(assignment.blockers.join(' '), /Super Proxy lockdown/);
    assert.match(assignment.blockers.join(' '), /no stored credentials/);
    assert.equal(inventory.counts.assignments.ready, 0);
  });

  test('blocks a social app before inspection when account credentials and session proof are missing', async () => {
    let inspections = 0;
    let launches = 0;
    const { call, devices, proxies, accounts } = await seeded({
      inspectDeviceSafety: async () => { inspections++; return {}; },
      launchDeviceApp: async () => { launches++; return {}; }
    });
    await call('POST', '/api/inventory/assignments', {
      accountId: accounts[0].id, deviceId: devices[0].id, proxyId: proxies[0].id
    });
    const response = await call('POST', `/api/inventory/devices/${devices[0].id}/apps/com.instagram.android/launch`);
    assert.equal(response.status, 409);
    assert.match(response.body.blockers.join(' '), /no stored credentials/);
    assert.equal(inspections, 0);
    assert.equal(launches, 0);
  });

  test('blocks before safety inspection when the approved package is not installed', async () => {
    let packageChecks = 0;
    let inspections = 0;
    let launches = 0;
    const context = await seeded({
      inspectDevicePackage: async () => { packageChecks++; return false; },
      inspectDeviceSafety: async () => { inspections++; return {}; },
      launchDeviceApp: async () => { launches++; return {}; }
    });
    const { call, db, devices, proxies, accounts } = context;
    db.prepare('UPDATE platform_accounts SET has_credentials = 1 WHERE id = ?').run(accounts[0].id);
    await call('POST', '/api/inventory/assignments', {
      accountId: accounts[0].id, deviceId: devices[0].id, proxyId: proxies[0].id
    });
    const response = await call('POST', `/api/inventory/devices/${devices[0].id}/apps/com.instagram.android/launch`);
    assert.equal(response.status, 409);
    assert.match(response.body.blockers.join(' '), /not installed/);
    assert.equal(packageChecks, 1);
    assert.equal(inspections, 0);
    assert.equal(launches, 0);
  });

  test('stays BLOCKED on Super Proxy even after a passing proxy check', async () => {
    const { call, devices, proxies, accounts } = await seeded();
    await call('POST', '/api/inventory/assignments', { accountId: accounts[0].id, deviceId: devices[0].id, proxyId: proxies[0].id });
    await call('POST', `/api/inventory/proxies/${proxies[0].id}/check`);
    const inventory = (await call('GET', '/api/inventory')).body;
    assert.equal(inventory.assignments[0].launchState, 'BLOCKED');
    assert.match(inventory.assignments[0].blockers.join(' '), /Super Proxy lockdown/);
    assert.equal(inventory.counts.assignments.ready, 0);
  });

  test('gated launch refreshes stale proxy evidence, inspects safety, and launches in one request', async () => {
    let proxyChecks = 0;
    let inspections = 0;
    let launches = 0;
    const safeObservation = {
      bootId: '01234567-89ab-cdef-0123-456789abcdef', androidBootToken: '1234567890',
      bootCompleted: true, superProxyInstalled: true,
      alwaysOnVpnPackage: 'com.scheler.superproxy', lockdownEnabled: true,
      vpnTransportVisible: true, egressProbeSource: 'android-shell-http',
      egressProbeTarget: 'api.ipify.org', egressProbeSucceeded: true,
      observedExitIp: '203.0.113.7'
    };
    const { call, devices, proxies, accounts } = await seeded({
      checker: async () => { proxyChecks++; return { ok: true, exitIp: '203.0.113.7', latencyMs: 12 }; },
      inspectDevicePackage: async () => true,
      inspectDeviceSafety: async () => { inspections++; return safeObservation; },
      launchDeviceApp: async () => { launches++; return { component: 'com.instagram.android/.Main' }; }
    });
    await call('POST', '/api/inventory/assignments', {
      accountId: accounts[0].id, deviceId: devices[0].id, proxyId: proxies[0].id
    });
    await call('PUT', `/api/inventory/accounts/${accounts[0].id}/credentials`, { password: 'secret' });

    const response = await call('POST', `/api/inventory/devices/${devices[0].id}/apps/com.instagram.android/launch`);
    assert.equal(response.status, 200);
    assert.equal(response.body.launchState, 'READY');
    assert.equal(proxyChecks, 1);
    assert.equal(inspections, 1);
    assert.equal(launches, 1);
  });

  test('a failed vessel readiness switch REFUSES the gated launch before any ADB evidence is used', async () => {
    let inspections = 0;
    let launches = 0;
    const safeObservation = {
      bootId: '01234567-89ab-cdef-0123-456789abcdef', androidBootToken: '1234567890',
      bootCompleted: true, superProxyInstalled: true,
      alwaysOnVpnPackage: 'com.scheler.superproxy', lockdownEnabled: true,
      vpnTransportVisible: true, egressProbeSource: 'android-shell-http',
      egressProbeTarget: 'api.ipify.org', egressProbeSucceeded: true,
      observedExitIp: '203.0.113.7'
    };
    const { call, db, devices, proxies, accounts } = await seeded({
      inspectDevicePackage: async () => true,
      inspectDeviceSafety: async () => { inspections++; return safeObservation; },
      launchDeviceApp: async () => { launches++; return {}; },
      checkVesselReadiness: async () => ({ applicable: true, ready: false, reason: 'assigned_exit_not_verified' })
    });
    db.prepare('UPDATE platform_accounts SET has_credentials = 1 WHERE id = ?').run(accounts[0].id);
    await call('POST', '/api/inventory/assignments', { accountId: accounts[0].id, deviceId: devices[0].id, proxyId: proxies[0].id });

    const response = await call('POST', `/api/inventory/devices/${devices[0].id}/apps/com.instagram.android/launch`);
    assert.equal(response.status, 409);
    assert.match(response.body.blockers.join(' '), /vessel readiness switch is not GO/);
    assert.match(response.body.blockers.join(' '), /assigned_exit_not_verified/);
    assert.equal(inspections, 0);
    assert.equal(launches, 0);

    const inventory = (await call('GET', '/api/inventory')).body;
    const event = inventory.events.filter(e => e.eventType === 'app.launch' && e.result === 'blocked').at(-1);
    assert.match(event.detail, /vessel readiness assigned_exit_not_verified/);
  });

  test('a readiness transport failure blocks launch (fail-closed), and GO lets it through', async () => {
    const safeObservation = {
      bootId: '01234567-89ab-cdef-0123-456789abcdef', androidBootToken: '1234567890',
      bootCompleted: true, superProxyInstalled: true,
      alwaysOnVpnPackage: 'com.scheler.superproxy', lockdownEnabled: true,
      vpnTransportVisible: true, egressProbeSource: 'android-shell-http',
      egressProbeTarget: 'api.ipify.org', egressProbeSucceeded: true,
      observedExitIp: '203.0.113.7'
    };
    let readiness = { applicable: true, ready: false, reason: 'readiness_transport_failed' };
    let launches = 0;
    const { call, db, devices, proxies, accounts } = await seeded({
      inspectDevicePackage: async () => true,
      inspectDeviceSafety: async () => safeObservation,
      launchDeviceApp: async () => { launches++; return {}; },
      checkVesselReadiness: async () => readiness
    });
    db.prepare('UPDATE platform_accounts SET has_credentials = 1 WHERE id = ?').run(accounts[0].id);
    await call('POST', '/api/inventory/assignments', { accountId: accounts[0].id, deviceId: devices[0].id, proxyId: proxies[0].id });

    const blocked = await call('POST', `/api/inventory/devices/${devices[0].id}/apps/com.instagram.android/launch`);
    assert.equal(blocked.status, 409);
    assert.match(blocked.body.blockers.join(' '), /readiness_transport_failed/);
    assert.equal(launches, 0);

    readiness = { applicable: true, ready: true, reason: null };
    const allowed = await call('POST', `/api/inventory/devices/${devices[0].id}/apps/com.instagram.android/launch`);
    assert.equal(allowed.status, 200);
    assert.equal(launches, 1);
  });

  test('a vessel without a configured readiness switch keeps the ADB-only gate', async () => {
    const safeObservation = {
      bootId: '01234567-89ab-cdef-0123-456789abcdef', androidBootToken: '1234567890',
      bootCompleted: true, superProxyInstalled: true,
      alwaysOnVpnPackage: 'com.scheler.superproxy', lockdownEnabled: true,
      vpnTransportVisible: true, egressProbeSource: 'android-shell-http',
      egressProbeTarget: 'api.ipify.org', egressProbeSucceeded: true,
      observedExitIp: '203.0.113.7'
    };
    let launches = 0;
    const { call, db, devices, proxies, accounts } = await seeded({
      inspectDevicePackage: async () => true,
      inspectDeviceSafety: async () => safeObservation,
      launchDeviceApp: async () => { launches++; return {}; },
      checkVesselReadiness: async () => ({ applicable: false, ready: false, reason: null })
    });
    db.prepare('UPDATE platform_accounts SET has_credentials = 1 WHERE id = ?').run(accounts[0].id);
    await call('POST', '/api/inventory/assignments', { accountId: accounts[0].id, deviceId: devices[0].id, proxyId: proxies[0].id });

    const response = await call('POST', `/api/inventory/devices/${devices[0].id}/apps/com.instagram.android/launch`);
    assert.equal(response.status, 200);
    assert.equal(launches, 1);
  });
});

// ---------------------------------------------------------------- proxy check

describe('proxy check', () => {
  test('records a pass with the exit IP and no credentials in the audit trail', async () => {
    const seen = [];
    const { call } = harness({
      checker: async proxy => { seen.push(proxy); return { ok: true, exitIp: '203.0.113.7', latencyMs: 42 }; }
    });
    await call('POST', '/api/inventory/proxies/import', { text: 'http://alice:secret1@203.0.113.10:8080', commit: true });
    const proxyId = (await call('GET', '/api/inventory')).body.proxies[0].id;

    const response = await call('POST', `/api/inventory/proxies/${proxyId}/check`);
    assert.equal(response.status, 200);
    assert.equal(response.body.check.passed, true);
    assert.equal(response.body.check.exitIp, '203.0.113.7');
    assert.equal(response.body.proxy.status, 'active');
    assert.equal(response.body.proxy.verifiedExitIp, '203.0.113.7');

    // The checker is the one place that legitimately sees the password.
    assert.equal(seen[0].password, 'secret1');

    const inventory = (await call('GET', '/api/inventory')).body;
    assert.equal(JSON.stringify(inventory).includes('secret1'), false);
    const event = inventory.events.find(e => e.eventType === 'proxy.check');
    assert.equal(event.result, 'ok');
    assert.equal(event.detail.includes('secret1'), false);
  });

  test('records a failure as dead without leaking the error contents', async () => {
    const { call } = harness({
      checker: async () => ({ ok: false, latencyMs: 5, error: 'Proxy rejected the credentials for user:hunter2@203.0.113.10 (407).' })
    });
    await call('POST', '/api/inventory/proxies/import', { text: 'http://alice:hunter2@203.0.113.10:8080', commit: true });
    const proxyId = (await call('GET', '/api/inventory')).body.proxies[0].id;

    const response = await call('POST', `/api/inventory/proxies/${proxyId}/check`);
    assert.equal(response.body.check.passed, false);
    assert.equal(response.body.proxy.status, 'dead');
    assert.equal(response.body.proxy.verifiedExitIp, null);

    const inventory = (await call('GET', '/api/inventory')).body;
    assert.equal(JSON.stringify(inventory).includes('hunter2'), false);
  });

  test('a missing proxy is a 404', async () => {
    const { call } = harness();
    assert.equal((await call('POST', '/api/inventory/proxies/999/check')).status, 404);
  });
});

// ---------------------------------------------------------------- read model

describe('inventory read model', () => {
  test('reports matched and unmatched counts and filters', async () => {
    const { call, devices, proxies, accounts } = await seeded();
    await call('POST', '/api/inventory/assignments', { accountId: accounts[0].id, deviceId: devices[0].id, proxyId: proxies[0].id });
    const inventory = (await call('GET', '/api/inventory')).body;

    assert.equal(inventory.counts.devices.total, 2);
    assert.equal(inventory.counts.devices.assigned, 1);
    assert.equal(inventory.counts.devices.unassigned, 1);
    assert.equal(inventory.counts.devices.activeRedroid, 2);
    assert.equal(inventory.counts.assignments.activeRedroid, 1);
    assert.equal(inventory.counts.assignments.instagram, 1);
    assert.equal(inventory.counts.assignments.tiktok, 0);
    assert.equal(inventory.counts.proxies.total, 4);
    assert.equal(inventory.counts.proxies.assigned, 1);
    assert.equal(inventory.counts.proxies.unassigned, 3);
    assert.equal(inventory.counts.proxies.unchecked, 4);
    assert.equal(inventory.counts.accounts.total, 2);
    assert.equal(inventory.counts.accounts.assigned, 1);
    assert.equal(inventory.counts.accounts.unassigned, 1);

    assert.deepEqual(inventory.filters.unmatchedAccounts, [accounts[1].id]);
    assert.equal(inventory.filters.unusedProxies.length, 3);
    assert.equal(inventory.filters.devicesWithoutAccounts.length, 1);
    assert.equal(inventory.filters.blockedAssignments.length, 1);
  });

  test('unknown endpoints and wrong verbs are distinguishable', async () => {
    const { call } = harness();
    assert.equal((await call('GET', '/api/inventory/nope')).status, 404);
    assert.equal((await call('GET', '/api/inventory/devices/sync')).status, 405);
  });
});

describe('legacy retirement', () => {
  test('marks DuoPlus devices retired and assignments archived without deleting them', async () => {
    const { db, call } = harness();
    const now = '2026-08-24T20:00:00.000Z';
    db.prepare(`INSERT INTO device_hosts (provider, name, address, status, metadata, created_at, updated_at)
                VALUES ('duoplus', 'duoplus-cloud', '127.0.0.1:4700', 'online', '{}', ?, ?)`).run(now, now);
    const hostId = Number(db.prepare('SELECT id FROM device_hosts WHERE provider = ?').get('duoplus').id);
    db.prepare(`INSERT INTO devices (host_id, provider, provider_device_id, display_name, status, metadata, created_at, updated_at)
                VALUES (?, 'duoplus', 'Qg56Y', 'A1', 'online', '{}', ?, ?)`).run(hostId, now, now);
    db.prepare(`INSERT INTO platform_accounts (platform, username, username_normalized, status, metadata, created_at, updated_at)
                VALUES ('instagram', 'legacy_one', 'legacy_one', 'unknown', '{}', ?, ?)`).run(now, now);
    const deviceId = Number(db.prepare('SELECT id FROM devices WHERE provider_device_id = ?').get('Qg56Y').id);
    const accountId = Number(db.prepare('SELECT id FROM platform_accounts WHERE username = ?').get('legacy_one').id);
    db.prepare(`INSERT INTO device_assignments (account_id, device_id, proxy_id, active, created_at, updated_at)
                VALUES (?, ?, NULL, 1, ?, ?)`).run(accountId, deviceId, now, now);

    archiveLegacyInventory(db, now);

    const inventory = (await call('GET', '/api/inventory')).body;
    const legacy = inventory.devices.find(device => device.providerDeviceId === 'Qg56Y');
    assert.ok(legacy, 'DuoPlus row must be retained');
    assert.equal(legacy.status, 'retired');
    assert.equal(inventory.counts.devices.retiredLegacy, 1);
    assert.equal(inventory.counts.devices.activeRedroid, 0);
    assert.equal(inventory.counts.assignments.activeRedroid, 0);
    assert.equal(inventory.counts.assignments.historicalDuoplus, 1);
    assert.equal(inventory.assignments.length, 0);
    assert.equal(inventory.historicalAssignments.length, 1);
    assert.equal(inventory.historicalAssignments[0].archived, true);
    assert.equal(inventory.historicalAssignments[0].active, false);
  });
});
