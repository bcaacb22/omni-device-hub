// Vessel readiness transport tests: parsing, fail-closed verdict handling, and
// the SSH command contract. No network access; runSsh is injected.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  createVesselReadiness, parseReadinessMap, parseReadinessOutput
} from '../vessel-readiness.mjs';

describe('parseReadinessMap', () => {
  test('reads serial|target|phone entries and rejects malformed ones', () => {
    const map = parseReadinessMap(
      '127.0.0.1:5562|ogt@10.142.0.4|omni-phone-a11;bad-entry;1.2.3.4:5563|h@h|evil;phone-name'
    );
    assert.equal(map.size, 1);
    assert.deepEqual(map.get('127.0.0.1:5562'), { target: 'ogt@10.142.0.4', phone: 'omni-phone-a11' });
    assert.equal(map.has('1.2.3.4:5563'), false);
  });

  test('rejects phone names that do not match the switch pattern', () => {
    const map = parseReadinessMap('s|ogt@host|../../etc/passwd');
    assert.equal(map.size, 0);
  });
});

describe('parseReadinessOutput', () => {
  test('binary GO only on the exact verdict', () => {
    assert.deepEqual(parseReadinessOutput('OMNI_READY=1\n'), { ready: true, reason: null });
    assert.deepEqual(parseReadinessOutput('noise\nOMNI_READY=1\n'), { ready: true, reason: null });
  });

  test('every failure shape is no-go with a bounded reason', () => {
    assert.deepEqual(parseReadinessOutput('OMNI_READY=0 reason=config'), { ready: false, reason: 'config' });
    assert.deepEqual(parseReadinessOutput('OMNI_READY=0 reason=assigned_exit_not_verified'),
      { ready: false, reason: 'assigned_exit_not_verified' });
    assert.deepEqual(parseReadinessOutput(''), { ready: false, reason: 'readiness_unparsable' });
    assert.deepEqual(parseReadinessOutput('OMNI_READY=1 AND ALSO=0'), { ready: false, reason: 'readiness_unparsable' });
    // A reason with unexpected characters never survives as-is.
    assert.deepEqual(parseReadinessOutput('OMNI_READY=0 reason=../../etc'), { ready: false, reason: 'readiness_unparsable' });
  });
});

describe('createVesselReadiness', () => {
  const baseSpec = '127.0.0.1:5562|ogt@10.142.0.4|omni-phone-a11';

  test('unconfigured serials are not applicable (x86 path unchanged)', async () => {
    const readiness = createVesselReadiness({ spec: baseSpec, keyPath: '/k' });
    const result = await readiness.check('127.0.0.1:5556');
    assert.deepEqual(result, { applicable: false, ready: false, reason: null });
  });

  test('missing key on a configured serial is fail-closed', async () => {
    const readiness = createVesselReadiness({ spec: baseSpec, keyPath: null });
    const result = await readiness.check('127.0.0.1:5562');
    assert.deepEqual(result, { applicable: true, ready: false, reason: 'readiness_key_missing' });
  });

  test('runs the forced-command verb with the whitelisted phone name', async () => {
    const calls = [];
    const readiness = createVesselReadiness({
      spec: baseSpec, keyPath: '/k',
      runSsh: async args => { calls.push(args); return { code: 0, stdout: 'OMNI_READY=1\n' }; }
    });
    const result = await readiness.check('127.0.0.1:5562');
    assert.deepEqual(result, { applicable: true, ready: true, reason: null });
    assert.equal(calls[0].command, 'omni-ready omni-phone-a11');
    assert.equal(calls[0].target, 'ogt@10.142.0.4');
  });

  test('OMNI_READY=0 through a working transport reports the switch reason', async () => {
    const readiness = createVesselReadiness({
      spec: baseSpec, keyPath: '/k',
      runSsh: async () => ({ code: 1, stdout: 'OMNI_READY=0 reason=assigned_exit_not_verified\n' })
    });
    const result = await readiness.check('127.0.0.1:5562');
    assert.deepEqual(result, { applicable: true, ready: false, reason: 'assigned_exit_not_verified' });
  });

  test('GO output with a nonzero exit is not trusted', async () => {
    const readiness = createVesselReadiness({
      spec: baseSpec, keyPath: '/k',
      runSsh: async () => ({ code: 1, stdout: 'OMNI_READY=1\n' })
    });
    const result = await readiness.check('127.0.0.1:5562');
    assert.equal(result.ready, false);
    assert.equal(result.reason, 'readiness_exit_1');
  });

  test('a transport exception is fail-closed, never a pass', async () => {
    const readiness = createVesselReadiness({
      spec: baseSpec, keyPath: '/k',
      runSsh: async () => { throw new Error('ssh exploded'); }
    });
    const result = await readiness.check('127.0.0.1:5562');
    assert.deepEqual(result, { applicable: true, ready: false, reason: 'readiness_transport_failed' });
  });
});
