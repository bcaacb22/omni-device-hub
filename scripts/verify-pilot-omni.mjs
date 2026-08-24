// RealOmni pilot verification against the live Device Hub.
// Read/inspect only: performs one safety inspection, then checks scope isolation.
// Prints non-secret evidence lines.

import { createHash } from 'node:crypto';

const HUB = 'http://127.0.0.1:3036';
const DEVICE_ID = 1;
const ASSIGNMENT_ID = 16;
const EXPECTED_EXIT_IP = '168.235.150.25';

// Baseline captured earlier in this session, before any pilot change.
const BASELINE = [
  [1, 1, 8, 1, '2026-08-24T16:11:47.294Z'],
  [2, 2, 9, 2, '2026-08-24T16:11:47.296Z'],
  [3, 3, 22, 3, '2026-08-24T16:11:47.298Z'],
  [4, 4, 11, 4, '2026-08-24T16:11:47.299Z'],
  [5, 5, 13, 5, '2026-08-24T16:11:47.301Z'],
  [6, 6, 12, 6, '2026-08-24T16:11:47.304Z'],
  [7, 7, 24, 7, '2026-08-24T16:11:47.306Z'],
  [8, 8, 23, 8, '2026-08-24T16:11:47.309Z'],
  [9, 9, 10, 9, '2026-08-24T16:11:47.310Z'],
  [10, 10, 17, 10, '2026-08-24T16:11:47.312Z'],
  [11, 11, 16, 11, '2026-08-24T16:11:47.314Z'],
  [12, 12, 20, 12, '2026-08-24T16:11:47.316Z'],
  [13, 13, 5, 13, '2026-08-24T16:11:47.317Z'],
  [14, 14, 4, 14, '2026-08-24T16:11:47.319Z'],
  [15, 15, 14, 15, '2026-08-24T16:11:47.321Z']
].map(([id, accountId, deviceId, proxyId, timestamp]) => ({
  id, accountId, deviceId, proxyId,
  active: true, notes: null, createdBy: 'operator', releasedAt: null,
  createdAt: timestamp, updatedAt: timestamp
}));

const FIELDS = ['id', 'accountId', 'deviceId', 'proxyId', 'active', 'notes', 'createdBy', 'releasedAt', 'createdAt', 'updatedAt'];
const canonical = rows => JSON.stringify(rows
  .toSorted((a, b) => a.id - b.id)
  .map(row => Object.fromEntries(FIELDS.map(field => [field, row[field] ?? null]))));
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');

async function call(path, options) {
  const response = await fetch(`${HUB}${path}`, options);
  const body = await response.json();
  return { status: response.status, body };
}

const line = (key, value) => console.log(`${key}=${value}`);

const inspection = await call(`/api/inventory/devices/${DEVICE_ID}/safety/inspect`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
});
line('INSPECT_HTTP_STATUS', inspection.status);
if (inspection.status !== 200) {
  line('INSPECT_ERROR', inspection.body?.error ?? 'unknown');
  process.exit(1);
}

const safety = inspection.body.safety;
for (const field of [
  'observedAt', 'bootId', 'androidBootToken', 'bootCompleted', 'superProxyInstalled', 'alwaysOnVpnPackage',
  'lockdownEnabled', 'vpnTransportVisible', 'assignmentId', 'proxyId', 'egressProbeSource',
  'egressProbeSucceeded', 'observedExitIp', 'assignedProxyExitIp', 'evidenceBoundToAssignment',
  'egressMatchesAssignedProxy', 'invalidatedReason', 'launchVerified'
]) {
  line(`SAFETY_${field}`, safety[field] ?? 'null');
}
line('SAFETY_EXIT_IP_MATCHES_PROXY16', safety.observedExitIp === EXPECTED_EXIT_IP);

const inventory = (await call('/api/inventory', { method: 'GET' })).body;
const pilot = inventory.assignments.find(row => row.id === ASSIGNMENT_ID);
line('PILOT_ASSIGNMENT_PRESENT', Boolean(pilot));
line('PILOT_ACCOUNT_ID', pilot?.accountId ?? 'null');
line('PILOT_DEVICE_ID', pilot?.deviceId ?? 'null');
line('PILOT_PROXY_ID', pilot?.proxyId ?? 'null');
line('PILOT_LAUNCH_STATE', pilot?.launchState ?? 'null');
line('PILOT_BLOCKER_COUNT', (pilot?.blockers ?? []).length);
for (const blocker of pilot?.blockers ?? []) line('PILOT_BLOCKER', blocker);

const live = inventory.assignments.filter(row => row.id >= 1 && row.id <= 15);
line('BASELINE_ROW_COUNT', live.length);
const differences = [];
for (const expected of BASELINE) {
  const actual = live.find(row => row.id === expected.id);
  if (!actual) { differences.push(`${expected.id}:missing`); continue; }
  for (const field of FIELDS) {
    const a = expected[field] ?? null;
    const b = actual[field] ?? null;
    if (a !== b) differences.push(`${expected.id}.${field}:${a}->${b}`);
  }
}
line('BASELINE_1_TO_15_UNCHANGED', differences.length === 0);
for (const difference of differences) line('BASELINE_DIFFERENCE', difference);
line('BASELINE_1_TO_15_SHA256', sha256(canonical(live)));
line('BASELINE_EXPECTED_SHA256', sha256(canonical(BASELINE)));

const activeAssignments = inventory.assignments.filter(row => row.active);
line('ACTIVE_ASSIGNMENT_COUNT', activeAssignments.length);
line('PROXY16_ACTIVE_USES', activeAssignments.filter(row => row.proxyId === 16).map(row => row.id).join(',') || 'none');
line('ACCOUNT16_ACTIVE_USES', activeAssignments.filter(row => row.accountId === 16).map(row => row.id).join(',') || 'none');
line('DEVICE1_ACTIVE_USES', activeAssignments.filter(row => row.deviceId === 1).map(row => row.id).join(',') || 'none');

const ready = pilot?.launchState === 'READY' && (pilot?.blockers ?? []).length === 0;
line('VERIFICATION_RESULT', ready && differences.length === 0 ? 'ok' : 'attention-required');
process.exitCode = ready && differences.length === 0 ? 0 : 1;
