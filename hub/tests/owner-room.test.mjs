import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes, scryptSync } from 'node:crypto';
import { createOwnerRoom } from '../owner/service.mjs';

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'omni-owner-room-'));
  const salt = randomBytes(16).toString('hex');
  const password = 'correct horse battery staple';
  writeFileSync(join(dir, 'bootstrap.json'), JSON.stringify({
    username: 'tim-owner', displayName: 'Tim', salt,
    hash: scryptSync(password, Buffer.from(salt, 'hex'), 32).toString('hex')
  }));
  const room = createOwnerRoom({ dbPath: join(dir, 'owner.db'), bootstrapPath: join(dir, 'bootstrap.json'), secureCookie: false, sessionMinutes: 30 });
  const server = createServer((req, res) => room.handle(req, res, new URL(req.url, 'http://test').pathname));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = 'GET', body, cookie, csrf, connectorToken } = {}) => {
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (cookie) headers.cookie = cookie;
    if (csrf) headers['x-omni-owner-csrf'] = csrf;
    if (connectorToken) headers['x-omni-connector-token'] = connectorToken;
    const response = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json();
    return { status: response.status, data, cookie: response.headers.get('set-cookie')?.split(';')[0] || null };
  };
  return { call, password, close: async () => { await new Promise(resolve => server.close(resolve)); room.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('Owner Room has a separate session and CSRF boundary', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.call('/api/owner/overview')).status, 401);
    assert.equal((await f.call('/api/owner/login', { method: 'POST', body: { username: 'tim-owner', password: 'wrong' } })).status, 401);
    const login = await f.call('/api/owner/login', { method: 'POST', body: { username: 'tim-owner', password: f.password } });
    assert.equal(login.status, 200);
    assert.equal(login.data.user.role, 'owner');
    assert.ok(login.cookie.startsWith('__Host-omni_owner='));
    assert.ok(login.data.csrf);
    const restored = await f.call('/api/owner/session', { cookie: login.cookie });
    assert.equal(restored.status, 200);
    assert.ok(restored.data.csrf);
    assert.ok(restored.data.expiresAt);
    assert.equal((await f.call('/api/owner/connectors', { method: 'POST', cookie: login.cookie, body: { name: 'Home Lab' } })).status, 403);
    assert.equal((await f.call('/api/owner/connectors', { method: 'POST', cookie: login.cookie, csrf: restored.data.csrf, body: { name: 'Home Lab' } })).status, 201);
  } finally { await f.close(); }
});

test('emergency access is expiring, scoped, shown once, and revocable', async () => {
  const f = await fixture();
  try {
    const owner = await f.call('/api/owner/login', { method: 'POST', body: { username: 'tim-owner', password: f.password } });
    const created = await f.call('/api/owner/emergency-access', {
      method: 'POST', cookie: owner.cookie, csrf: owner.data.csrf,
      body: { username: 'backup-operator', displayName: 'Backup Operator', expiresInHours: 2, scopes: ['view', 'home_lab'] }
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.shownOnce, true);
    assert.ok(created.data.password.length >= 20);
    assert.ok(created.data.scopes.includes('view'));
    const emergency = await f.call('/api/owner/login', { method: 'POST', body: { username: created.data.username, password: created.data.password } });
    assert.equal(emergency.status, 200);
    assert.equal(emergency.data.user.role, 'emergency');
    const denied = await f.call('/api/owner/jobs', { method: 'POST', cookie: emergency.cookie, csrf: emergency.data.csrf, body: { connectorId: 1, action: 'wake' } });
    assert.equal(denied.status, 403);
    const overview = await f.call('/api/owner/overview', { cookie: owner.cookie });
    const emergencyUser = overview.data.users.find(user => user.username === 'backup-operator');
    assert.ok(emergencyUser.expiresAt);
    assert.equal((await f.call(`/api/owner/users/${emergencyUser.id}/revoke`, { method: 'POST', cookie: owner.cookie, csrf: owner.data.csrf })).status, 200);
    assert.equal((await f.call('/api/owner/session', { cookie: emergency.cookie })).status, 401);
  } finally { await f.close(); }
});

test('connector tokens can only poll and complete constrained queued jobs', async () => {
  const f = await fixture();
  try {
    const owner = await f.call('/api/owner/login', { method: 'POST', body: { username: 'tim-owner', password: f.password } });
    const connector = await f.call('/api/owner/connectors', { method: 'POST', cookie: owner.cookie, csrf: owner.data.csrf, body: { name: 'Tim Home PC' } });
    const overview = await f.call('/api/owner/overview', { cookie: owner.cookie });
    const connectorId = overview.data.connectors[0].id;
    assert.equal((await f.call('/api/owner/jobs', { method: 'POST', cookie: owner.cookie, csrf: owner.data.csrf, body: { connectorId, action: 'shell', target: 'emulator-5554' } })).status, 400);
    const queued = await f.call('/api/owner/jobs', { method: 'POST', cookie: owner.cookie, csrf: owner.data.csrf, body: { connectorId, action: 'screenshot', target: 'emulator-5554' } });
    assert.equal(queued.status, 201);
    const poll = await f.call('/api/owner/connector/poll', { method: 'POST', connectorToken: connector.data.token, body: { metadata: { hostname: 'TIM-PC' } } });
    assert.equal(poll.status, 200);
    assert.equal(poll.data.job.action, 'screenshot');
    assert.equal((await f.call(`/api/owner/connector/jobs/${poll.data.job.id}/complete`, { method: 'POST', connectorToken: connector.data.token, body: { ok: true, result: { image: 'redacted-test' } } })).status, 200);
    const after = await f.call('/api/owner/overview', { cookie: owner.cookie });
    assert.equal(after.data.jobs[0].status, 'completed');
    assert.equal(after.data.connectors[0].online, true);

    const discover = await f.call('/api/owner/jobs', { method: 'POST', cookie: owner.cookie, csrf: owner.data.csrf, body: { connectorId, action: 'discover' } });
    const discoverPoll = await f.call('/api/owner/connector/poll', { method: 'POST', connectorToken: connector.data.token, body: { metadata: { hostname: 'TIM-PC' } } });
    assert.equal(discoverPoll.data.job.id, discover.data.id);
    await f.call(`/api/owner/connector/jobs/${discover.data.id}/complete`, { method: 'POST', connectorToken: connector.data.token, body: { ok: true, result: { devices: [{ serial: 'emulator-5554', state: 'device' }] } } });
    const refreshed = await f.call('/api/owner/overview', { cookie: owner.cookie });
    assert.equal(refreshed.data.connectors[0].metadata.devices[0].serial, 'emulator-5554');
  } finally { await f.close(); }
});
