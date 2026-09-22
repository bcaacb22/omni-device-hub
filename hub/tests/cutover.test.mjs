import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const hubDir = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const read = rel => readFileSync(join(hubDir, rel), 'utf8');

describe('GCP cutover source surface', () => {
  test('Hub no longer uses Windows ADB Control Center or DuoPlus as live services', () => {
    const server = read('server.mjs');
    const launcher = read('launcher.mjs');
    const app = read('public/app.js');
    const html = read('public/index.html');
    const combined = [server, launcher, app, html].join('\n');
    for (const banned of ['127.0.0.1:3035', '127.0.0.1:4700', '/api/cloud/start', '/api/cloud/power']) {
      assert.equal(combined.includes(banned), false, `live reference remains: ${banned}`);
    }
    assert.equal(server.includes('createAdbControl'), true);
    assert.match(html, /REDROID FLEET/i);
    assert.equal(/Cloud phones/i.test(html), false);
  });

  test('emulator serials are not live-discovery targets in Hub runtime', () => {
    const server = read('server.mjs');
    const service = read('inventory/service.mjs');
    const adb = read('adb-control.mjs');
    const policy = read('redroid-policy.mjs');
    const runtime = [server, service, adb, policy].join('\n');
    assert.match(policy, /emulator-\\d\+/);
    assert.equal(server.includes('emulator-5554'), false);
    assert.equal(server.includes('emulator-5558'), false);
    assert.equal(service.includes('emulator-5554'), false);
    assert.equal(adb.includes('emulator-5554'), false);
  });
});
