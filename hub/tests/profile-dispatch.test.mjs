import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProfileWorkerPayload, CANARY_DEVICE_IDS, CANARY_FIELDS, ARM_FIELDS } from '../profile-dispatch.mjs';

const extractDir = '/srv/redroid/duoplus-extracts/A13-u7pUO/20260829T155122Z';
const profile = {
  sourceLabel: 'A13',
  extractDir,
  metadata: { tiktokVersionCode: 2024204030 }
};
const armDevice = { id: 28, adbSerial: '127.0.0.1:5562' };
const canaryDevice = { id: 27, adbSerial: '127.0.0.1:5561' };
const proxy = {
  id: 15, protocol: 'http', host: '9.142.30.88', port: 5746,
  username: 'upstream-user', verifiedExitIp: '9.142.30.88'
};
const vesselEntry = { target: 'omni-gate@10.142.0.4', phone: 'omni-phone-a11' };

test('ARM vessel dispatches the arm schema with credentials and vessel identity', () => {
  const { schema, payload } = buildProfileWorkerPayload({
    profile, device: armDevice, proxy, vesselEntry, proxySecret: 's3cret'
  });
  assert.equal(schema, 'arm');
  assert.equal(payload.vessel, 'omni-phone-a11');
  assert.equal(payload.adbSerial, '127.0.0.1:5562');
  assert.equal(payload.proxyUser, 'upstream-user');
  assert.equal(payload.proxyPass, 's3cret');
  assert.equal(payload.tiktokVersionCode, 2024204030);
  assert.equal(payload.expectedExitIp, '9.142.30.88');
  assert.equal(payload.deviceId, 28);
  assert.deepEqual(Object.keys(payload).sort(), [...ARM_FIELDS].sort());
});

test('canary slots keep the legacy payload without vessel fields or secrets', () => {
  const { schema, payload } = buildProfileWorkerPayload({
    profile, device: canaryDevice, proxy, vesselEntry: null
  });
  assert.equal(schema, 'canary');
  assert.equal(payload.vessel, undefined);
  assert.equal(payload.proxyPass, undefined);
  assert.deepEqual(Object.keys(payload).sort(), [...CANARY_FIELDS].sort());
});

test('unknown devices without a vessel entry are rejected, not silently dispatched', () => {
  assert.throws(
    () => buildProfileWorkerPayload({ profile, device: { id: 99, adbSerial: '127.0.0.1:5599' }, proxy }),
    /ARM vessel|slots 25 and 27/
  );
});

test('missing TikTok version is refused before any payload exists', () => {
  assert.throws(
    () => buildProfileWorkerPayload({
      profile: { sourceLabel: 'A13', extractDir, metadata: {} },
      device: armDevice, proxy, vesselEntry
    }),
    /verified TikTok package version/
  );
});

test('proxy without a verified exit IP cannot be chambered on either path', () => {
  const noExit = { ...proxy, verifiedExitIp: null };
  assert.throws(
    () => buildProfileWorkerPayload({ profile, device: armDevice, proxy: noExit, vesselEntry, proxySecret: 'x' }),
    /verified exit IP/
  );
  assert.throws(
    () => buildProfileWorkerPayload({ profile, device: canaryDevice, proxy: noExit }),
    /verified exit IP/
  );
});

test('invalid vessel identity from the readiness map is refused', () => {
  assert.throws(
    () => buildProfileWorkerPayload({
      profile, device: armDevice, proxy,
      vesselEntry: { target: 'x@y', phone: 'rm -rf /' }, proxySecret: 'x'
    }),
    /not a valid ARM phone identity/
  );
});

test('ARM device without an ADB serial cannot discharge', () => {
  assert.throws(
    () => buildProfileWorkerPayload({
      profile, device: { id: 28 }, proxy, vesselEntry, proxySecret: 'x'
    }),
    /no usable ADB serial/
  );
});

test('socks5 protocol passes through, other protocols normalize to http', () => {
  const socks = { ...proxy, protocol: 'socks5' };
  assert.equal(buildProfileWorkerPayload({ profile, device: armDevice, proxy: socks, vesselEntry, proxySecret: '' }).payload.proxyProtocol, 'socks5');
  assert.equal(buildProfileWorkerPayload({ profile, device: armDevice, proxy: { ...proxy, protocol: 'http' }, vesselEntry, proxySecret: '' }).payload.proxyProtocol, 'http');
});

test('empty proxy secret is allowed (unauthenticated upstreams exist)', () => {
  const { payload } = buildProfileWorkerPayload({ profile, device: armDevice, proxy, vesselEntry, proxySecret: '' });
  assert.equal(payload.proxyPass, '');
});

test('canary allowlist is exactly the documented x86 slots', () => {
  assert.deepEqual(CANARY_DEVICE_IDS, [25, 27]);
});
