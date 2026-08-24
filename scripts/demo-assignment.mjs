// End-to-end demonstration of the inventory lifecycle over real HTTP.
//
// Usage:  node scripts/demo-assignment.mjs
//
// Boots its own Device Hub on a spare port against a throwaway SQLite file, so the
// operator's real inventory is never written to. Uses documentation-range addresses
// (203.0.113.x) and obviously fake credentials. Also stands up a local HTTP proxy so
// the proxy health check runs for real without leaving the machine.

import { spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer, connect } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const hubDir = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'hub');
const workspace = mkdtempSync(join(tmpdir(), 'omni-demo-'));
const port = 3098;
const base = `http://127.0.0.1:${port}`;

const steps = [];
const note = (title, detail) => { steps.push(`${title}\n    ${detail}`); };

async function api(path, { method = 'GET', body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60000)
  });
  return { status: response.status, data: await response.json().catch(() => ({})) };
}

// ---------------------------------------------------------------- local fakes

// Stands in for the IP echo service.
const echo = createHttpServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/plain' });
  response.end('203.0.113.99');
});
await new Promise(resolve => echo.listen(0, '127.0.0.1', resolve));
const echoPort = echo.address().port;

// A real HTTP CONNECT proxy requiring Basic auth, so the health check does actual work.
const proxy = createTcpServer(socket => {
  let buffer = '';
  const onData = chunk => {
    buffer += chunk.toString('latin1');
    if (!buffer.includes('\r\n\r\n')) return;
    socket.off('data', onData);
    const head = buffer.slice(0, buffer.indexOf('\r\n\r\n'));
    const target = head.match(/^CONNECT ([^\s:]+):(\d+)/);
    const auth = head.match(/proxy-authorization: basic (\S+)/i)?.[1] || null;
    if (auth !== Buffer.from('demo-user:demo-pass').toString('base64')) {
      return socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
    }
    const tunnelled = buffer.slice(buffer.indexOf('\r\n\r\n') + 4);
    const upstream = connect({ host: target[1], port: Number(target[2]) }, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (tunnelled) upstream.write(Buffer.from(tunnelled, 'latin1'));
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
  };
  socket.on('data', onData);
  socket.on('error', () => {});
});
await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
const proxyPort = proxy.address().port;

// ---------------------------------------------------------------- boot the hub

const hub = spawn(process.execPath, ['server.mjs'], {
  cwd: hubDir,
  stdio: 'ignore',
  env: {
    ...process.env,
    PORT: String(port),
    OMNI_DB_PATH: join(workspace, 'demo.db'),
    OMNI_SECRET_KEY_PATH: join(workspace, 'demo.key'),
    OMNI_PROXY_CHECK_URL: `http://127.0.0.1:${echoPort}/`,
    OMNI_PROXY_CHECK_TIMEOUT: '8000'
  }
});

async function waitForHub() {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const response = await fetch(`${base}/api/ping`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return true;
    } catch { /* not up yet */ }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return false;
}

let failures = 0;
const expect = (label, condition, detail) => {
  if (!condition) { failures++; note(`FAIL  ${label}`, detail); }
  else note(`ok    ${label}`, detail);
};

try {
  if (!await waitForHub()) throw new Error(`The demo hub did not start on port ${port}.`);
  note('Demo hub started', `${base} using a throwaway database in ${workspace}`);

  // 1. Devices from the live ADB list.
  const sync = await api('/api/inventory/devices/sync', { method: 'POST', body: {} });
  const devices = sync.data.inventory.devices;
  expect('live devices synced into a fresh store',
    sync.status === 200 && devices.length > 0,
    `${sync.data.summary.devicesCreated} created across ${sync.data.inventory.hosts.length} host(s)`);

  const androidDevice = devices.find(device => device.provider === 'redroid')
    || devices.find(device => device.adbSerial) || devices[0];

  // 2. Proxy import: preview, then commit.
  const proxyText = [
    `http://demo-user:demo-pass@127.0.0.1:${proxyPort}`,
    '203.0.113.50:8080:spare-user:spare-pass',
    '203.0.113.50:8080:spare-user:spare-pass'
  ].join('\n');

  const proxyPreview = await api('/api/inventory/proxies/import', { method: 'POST', body: { text: proxyText } });
  expect('proxy preview reports the repeat without saving',
    proxyPreview.data.committed === false && proxyPreview.data.summary.duplicateInFile === 1,
    `valid=${proxyPreview.data.summary.valid} new=${proxyPreview.data.summary.new} duplicateInFile=${proxyPreview.data.summary.duplicateInFile}`);

  const proxyCommit = await api('/api/inventory/proxies/import', { method: 'POST', body: { text: proxyText, commit: true } });
  expect('proxy commit writes each identity once',
    proxyCommit.data.written.created === 2,
    `created=${proxyCommit.data.written.created} unchanged=${proxyCommit.data.written.unchanged}`);

  const reimport = await api('/api/inventory/proxies/import', { method: 'POST', body: { text: proxyText, commit: true } });
  expect('re-importing the same list adds nothing',
    reimport.data.written.created === 0,
    `created=${reimport.data.written.created} existing=${reimport.data.summary.existing}`);

  // 3. Account import.
  const accountCommit = await api('/api/inventory/accounts/import', {
    method: 'POST',
    body: { text: 'instagram,Demo_Warm_One\ninstagram,@demo_warm_one\ninstagram,demo_warm_two', commit: true }
  });
  expect('account import folds case and @ into one identity',
    accountCommit.data.written.created === 2,
    `created=${accountCommit.data.written.created} duplicateInFile=${accountCommit.data.summary.duplicateInFile}`);

  const inventory = (await api('/api/inventory')).data;
  const workingProxy = inventory.proxies.find(item => item.host === '127.0.0.1');
  const spareProxy = inventory.proxies.find(item => item.host === '203.0.113.50');
  const [firstAccount, secondAccount] = inventory.accounts;

  expect('no password is readable after import',
    inventory.proxies.every(item => !('password' in item)) && workingProxy.hasSecret === true,
    `proxy ${workingProxy.display} reports hasSecret=${workingProxy.hasSecret}, secretRef=${workingProxy.secretRef}`);

  // 4. Proxy health check through the real tunnel.
  const check = await api(`/api/inventory/proxies/${workingProxy.id}/check`, { method: 'POST' });
  expect('proxy health check tunnels and records the exit IP',
    check.data.check.passed === true && check.data.proxy.verifiedExitIp === '203.0.113.99',
    `exit ip ${check.data.check.exitIp} in ${check.data.check.latencyMs}ms, status now ${check.data.proxy.status}`);

  // 5. Assignment: account -> device -> proxy.
  const assignment = await api('/api/inventory/assignments', {
    method: 'POST',
    body: { accountId: firstAccount.id, deviceId: androidDevice.id, proxyId: workingProxy.id }
  });
  expect('assignment links account, device, and proxy',
    assignment.status === 201,
    `assignment ${assignment.data.assignment?.id}: ${firstAccount.platform}/${firstAccount.username} -> ${androidDevice.displayName} -> ${workingProxy.display}`);

  // 6. Conflict.
  const conflict = await api('/api/inventory/assignments', {
    method: 'POST',
    body: { accountId: secondAccount.id, deviceId: androidDevice.id, proxyId: spareProxy.id }
  });
  expect('a second account on the same device is refused with 409',
    conflict.status === 409,
    `status ${conflict.status}: ${conflict.data.conflicts?.[0]?.reasons?.join('; ')}`);

  // 7. Override.
  const override = await api('/api/inventory/assignments', {
    method: 'POST',
    body: { accountId: secondAccount.id, deviceId: androidDevice.id, proxyId: spareProxy.id, override: true }
  });
  expect('an explicit override reassigns and releases the old link',
    override.status === 201 && override.data.overrode.length === 1,
    `released assignment ${override.data.overrode?.join(', ')}, new assignment ${override.data.assignment?.id}`);

  const afterOverride = (await api('/api/inventory')).data;
  expect('the override is in the audit trail',
    afterOverride.events.some(event => event.eventType === 'assignment.released' && event.result === 'override'),
    afterOverride.events.filter(event => event.eventType.startsWith('assignment')).map(event => `${event.eventType}/${event.result}`).join(', '));
  expect('only one assignment is active',
    afterOverride.counts.assignments.active === 1,
    `active=${afterOverride.counts.assignments.active} released=${afterOverride.counts.assignments.released}`);

  // 8. The launch gate must still refuse.
  const gate = afterOverride.assignments[0];
  expect('the launch gate reports BLOCKED, not READY',
    gate.launchState === 'BLOCKED' && afterOverride.counts.assignments.ready === 0,
    `${gate.launchState}: ${gate.blockers.join(' | ')}`);

  // 9. Release frees the device and proxy.
  const release = await api(`/api/inventory/assignments/${gate.id}`, { method: 'DELETE' });
  const afterRelease = (await api('/api/inventory')).data;
  expect('release frees the device and proxy',
    release.status === 200 && afterRelease.counts.assignments.active === 0,
    `active=${afterRelease.counts.assignments.active}, device unassigned=${afterRelease.counts.devices.unassigned}, proxies unused=${afterRelease.counts.proxies.unassigned}`);

  // 10. Counts the UI renders.
  expect('counts distinguish matched from unmatched',
    typeof afterRelease.counts.accounts.unassigned === 'number',
    `devices ${afterRelease.counts.devices.total} (${afterRelease.counts.devices.online} online, ${afterRelease.counts.devices.unassigned} unassigned) · `
    + `accounts ${afterRelease.counts.accounts.total} (${afterRelease.counts.accounts.unassigned} unmatched) · `
    + `proxies ${afterRelease.counts.proxies.total} (${afterRelease.counts.proxies.active} active, ${afterRelease.counts.proxies.unassigned} unused, ${afterRelease.counts.proxies.unchecked} unchecked)`);

  // 11. No secret anywhere in the read model.
  const raw = JSON.stringify(afterRelease);
  expect('no demo password appears anywhere in GET /api/inventory',
    !raw.includes('demo-pass') && !raw.includes('spare-pass'),
    'searched the whole response body');
} finally {
  hub.kill();
  echo.close();
  proxy.close();
  // Give the hub a moment to release the SQLite file before removing it.
  await new Promise(resolve => setTimeout(resolve, 400));
  try { rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* temp dir */ }
}

console.log('Omni Device Hub inventory lifecycle demo (throwaway database, nothing written to the real store)\n');
console.log(steps.map(step => `  ${step}`).join('\n\n'));
console.log(`\n${failures === 0 ? 'All demo steps behaved as documented.' : `${failures} step(s) did not behave as documented.`}`);
process.exit(failures === 0 ? 0 : 1);
