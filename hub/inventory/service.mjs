// Inventory business rules: device sync, imports, assignments, proxy checks, and the
// read model the UI renders.
//
// Two rules run through everything here:
// 1. Imports never partially commit. Validation happens first, the whole batch is
//    written inside one transaction, and preview mode writes nothing at all.
// 2. Proxy passwords enter through import and leave only through the proxy checker.

import { isIP } from 'node:net';
import { createHmac } from 'node:crypto';
import {
  parseProxyInput, parseAccountInput, findBatchDuplicates,
  proxyIdentity, accountIdentity, proxyDisplay
} from './parse.mjs';
import {
  toPublicProxy, toPublicAccount, toPublicDevice, toPublicAssignment, toPublicAccountProfile
} from './repository.mjs';
import { openSecret } from '../storage/secrets.mjs';
import { checkProxyReachability } from './proxy-check.mjs';
import {
  WORKER, OPERATIONAL_PROVIDER, PILOT_ADB_ENDPOINTS,
  isRetiredDevice, isPilotSerial, classifyAdbDevice, runtimeForSerial
} from '../redroid-policy.mjs';

const HEALTH_CHECK_MAX_AGE_MS = Number(process.env.OMNI_PROXY_CHECK_MAX_AGE_MS || 24 * 60 * 60 * 1000);
const SAFETY_CHECK_MAX_AGE_MS = Number(process.env.OMNI_SAFETY_CHECK_MAX_AGE_MS || 5 * 60 * 1000);
const SOCIAL_PACKAGE_PLATFORMS = new Map([
  ['com.instagram.android', 'instagram'],
  ['com.facebook.katana', 'facebook'],
  ['com.zhiliaoapp.musically', 'tiktok'],
  ['com.ss.android.ugc.trill', 'tiktok'],
  ['com.snapchat.android', 'snapchat']
]);
const LOGIN_PACKAGES = new Map([
  ['instagram', 'com.instagram.android'],
  ['tiktok', 'com.zhiliaoapp.musically']
]);
const normalizeIp = value => {
  const candidate = String(value || '').trim().toLowerCase();
  return isIP(candidate) ? candidate : null;
};
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function currentTotp(seed, at = Date.now()) {
  const normalized = String(seed || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  if (normalized.length < 16) throw new Error('The stored 2FA seed is not a valid Base32 authenticator secret.');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const char of normalized) {
    const value = alphabet.indexOf(char);
    if (value < 0) throw new Error('The stored 2FA seed is not valid Base32.');
    bits += value.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let index = 0; index + 8 <= bits.length; index += 8) bytes.push(parseInt(bits.slice(index, index + 8), 2));
  const counter = Math.floor(at / 30000);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', Buffer.from(bytes)).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code = ((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).toString().padStart(6, '0');
  return code;
}

export { classifyAdbDevice };

const ADB_STATE_TO_STATUS = {
  device: 'online', offline: 'offline', unauthorized: 'unauthorized',
  bootloader: 'offline', recovery: 'offline', authorizing: 'unknown'
};

function hostForRedroid() {
  return { provider: OPERATIONAL_PROVIDER, name: WORKER.name, address: WORKER.address };
}

function existingRedroidIdentity(repository, serial) {
  const direct = repository.findDeviceBySerial(serial);
  if (direct?.provider === OPERATIONAL_PROVIDER && direct.status !== 'retired') {
    return direct.provider_device_id;
  }
  if (!isPilotSerial(serial)) return serial;
  for (const alias of PILOT_ADB_ENDPOINTS) {
    const row = repository.findDeviceBySerial(alias) || repository.findDevice(OPERATIONAL_PROVIDER, alias);
    if (row?.provider === OPERATIONAL_PROVIDER && row.status !== 'retired') {
      return row.provider_device_id;
    }
  }
  return serial;
}

export function createInventoryService({
  repository,
  checker = checkProxyReachability,
  clock = () => new Date(),
  inspectDeviceSafety = null,
  inspectDevicePackage = null,
  launchDeviceApp = null,
  captureDeviceScreen = null,
  controlDeviceInput = null,
  loadAccountProfile = null,
  checkVesselReadiness = null
}) {
  const nowIso = () => clock().toISOString();
  const recentScreenCaptures = new Map();

  // ------------------------------------------------------------ device sync

  /**
   * Idempotent. Re-running with the same live device list changes nothing except
   * last_seen_at, and never creates a duplicate row.
   */
  function syncDevices({ adbDevices = [], sources = null, actor = 'operator' } = {}) {
    // Only reconcile ReDroid when ADB was actually readable. Unreachable ADB must
    // not mark the fleet offline, and personal-computer serials are never enrolled.
    const readable = sources || { adb: Array.isArray(adbDevices) };
    return repository.inTransaction(() => {
      const summary = {
        hostsCreated: 0, devicesCreated: 0, devicesUpdated: 0, devicesUnchanged: 0,
        markedOffline: 0, ignored: 0, devices: []
      };
      const seen = [];

      for (const device of adbDevices) {
        const serial = String(device.serial || '').trim();
        if (!serial) continue;
        const provider = classifyAdbDevice(device);
        if (provider !== OPERATIONAL_PROVIDER) {
          summary.ignored++;
          continue;
        }
        const status = ADB_STATE_TO_STATUS[String(device.state || '').trim()] || 'unknown';
        const host = repository.upsertHost({
          ...hostForRedroid(),
          status: status === 'online' ? 'online' : 'unknown',
          heartbeat: status === 'online' ? nowIso() : null,
          metadata: {
            transport: 'local-adb',
            note: 'ADB is reached in-process on the Hub host (worker loopback or SSH tunnel).'
          }
        });
        if (host.created) summary.hostsCreated++;

        const runtime = runtimeForSerial(serial);
        const providerDeviceId = existingRedroidIdentity(repository, serial);
        const result = repository.upsertDevice({
          hostId: host.id,
          provider: OPERATIONAL_PROVIDER,
          providerDeviceId,
          adbSerial: serial,
          displayName: device.details?.model || device.label || serial,
          androidVersion: device.androidVersion ?? null,
          status,
          dataPath: runtime.dataPath,
          seen: true,
          metadata: {
            adbState: device.state || null,
            product: device.details?.product || null,
            model: device.details?.model || null,
            container: runtime.container || device.container || null,
            source: 'adb'
          }
        });
        if (result.created) summary.devicesCreated++;
        else if (result.changed) summary.devicesUpdated++;
        else summary.devicesUnchanged++;
        summary.devices.push({
          id: result.id, provider: OPERATIONAL_PROVIDER, providerDeviceId, status, created: result.created
        });
        seen.push(providerDeviceId);
      }

      if (readable.adb) {
        summary.markedOffline += repository.markDevicesMissing(OPERATIONAL_PROVIDER, seen).length;
      }

      repository.recordEvent({
        actor, eventType: 'devices.sync', result: 'ok',
        detail: `created=${summary.devicesCreated} updated=${summary.devicesUpdated} unchanged=${summary.devicesUnchanged} offline=${summary.markedOffline} ignored=${summary.ignored}`
      });
      return summary;
    });
  }

  function assignmentContextForDevice(deviceId) {
    const matches = repository.findActiveAssignmentsFor({ deviceId })
      .filter(assignment => assignment.device_id === deviceId);
    if (matches.length !== 1) {
      return { assignment: null, proxy: null, assignedProxyExitIp: null, proxyCheckedAt: null };
    }
    const assignment = matches[0];
    const proxy = assignment.proxy_id ? repository.findProxyById(assignment.proxy_id) : null;
    return {
      assignment,
      proxy,
      assignedProxyExitIp: normalizeIp(proxy?.verified_exit_ip),
      proxyCheckedAt: proxy?.last_checked_at || null
    };
  }

  async function inspectSafety(id, { actor = 'operator' } = {}) {
    const row = repository.findDeviceById(Number(id));
    if (!row) return { ok: false, status: 404, error: `Device ${id} does not exist.` };
    if (row.provider !== OPERATIONAL_PROVIDER || row.status === 'retired') {
      return { ok: false, status: 409, error: 'Only active ReDroid devices can be inspected.' };
    }
    if (!row.adb_serial) {
      return { ok: false, status: 400, error: 'Live safety inspection requires an ADB-backed device.' };
    }
    if (row.status !== 'online') {
      return { ok: false, status: 409, error: 'The device must be online before its safety state can be inspected.' };
    }
    if (typeof inspectDeviceSafety !== 'function') {
      return { ok: false, status: 503, error: 'Live device safety inspection is not configured.' };
    }

    const context = assignmentContextForDevice(row.id);
    let observed;
    try {
      observed = await inspectDeviceSafety(row.adb_serial, {
        assignmentId: context.assignment?.id ?? null,
        proxyId: context.proxy?.id ?? null,
        assignedProxyExitIp: context.assignedProxyExitIp,
        proxyCheckedAt: context.proxyCheckedAt
      });
    } catch {
      repository.inTransaction(() => {
        repository.invalidateDeviceSafety(row.id, 'Live safety inspection failed.');
        repository.recordEvent({
          actor, deviceId: row.id, accountId: context.assignment?.account_id ?? null,
          proxyId: context.proxy?.id ?? null, eventType: 'device.safety.inspected',
          result: 'failed', detail: 'ADB could not complete the live device safety inspection.'
        });
      });
      return { ok: false, status: 502, error: 'ADB could not complete the live device safety inspection.' };
    }

    const packageValue = String(observed?.alwaysOnVpnPackage || '').trim();
    const alwaysOnVpnPackage = /^[a-zA-Z0-9._]+$/.test(packageValue) ? packageValue : null;
    const bootIdValue = String(observed?.bootId || '').trim().toLowerCase();
    // Host-kernel scoped. A container restart reuses it, so it cannot stand alone.
    const bootId = /^[0-9a-f-]{16,64}$/.test(bootIdValue) ? bootIdValue : null;
    const androidBootTokenValue = String(observed?.androidBootToken || '').trim();
    // Android-restart scoped: init's boot timestamp changes on every Android start.
    const androidBootToken = /^[0-9]{6,25}$/.test(androidBootTokenValue) ? androidBootTokenValue : null;
    const observedExitIp = normalizeIp(observed?.observedExitIp);
    const egressProbeSource = observed?.egressProbeSource === 'android-shell-http' ? observed.egressProbeSource : null;
    const egressProbeTarget = observed?.egressProbeTarget === 'api.ipify.org' ? observed.egressProbeTarget : null;
    const evidenceBoundToAssignment = Boolean(
      context.assignment
      && context.proxy
      && context.assignedProxyExitIp
      && context.proxyCheckedAt
      && observedExitIp
      && egressProbeSource
      && egressProbeTarget
    );
    const egressMatchesAssignedProxy = Boolean(
      evidenceBoundToAssignment && observedExitIp === context.assignedProxyExitIp
    );
    const safety = {
      observedAt: nowIso(),
      bootId,
      androidBootToken,
      bootCompleted: observed?.bootCompleted === true,
      superProxyInstalled: observed?.superProxyInstalled === true,
      alwaysOnVpnPackage,
      lockdownEnabled: observed?.lockdownEnabled === true,
      vpnTransportVisible: observed?.vpnTransportVisible === true,
      // Two enforcement mechanisms exist. x86 vessels run Super Proxy as an
      // always-on VPN inside Android. ARM vessels have no VPN app at all (real
      // phones do not have one either); egress is forced by the host-side
      // enforcer, so its guarantee is recorded as observed outcomes.
      egressEnforcement: observed?.superProxyInstalled === true ? 'android-vpn' : 'host-enforcer',
      quicBlocked: observed?.quicBlocked === true,
      ipv6Blocked: observed?.ipv6Blocked === true,
      assignmentId: context.assignment?.id ?? null,
      proxyId: context.proxy?.id ?? null,
      proxyCheckedAt: context.proxyCheckedAt,
      egressProbeSource,
      egressProbeTarget,
      egressProbeSucceeded: observed?.egressProbeSucceeded === true && Boolean(observedExitIp),
      observedExitIp,
      assignedProxyExitIp: context.assignedProxyExitIp,
      evidenceBoundToAssignment,
      egressMatchesAssignedProxy
    };

    const updated = repository.inTransaction(() => {
      const device = repository.recordDeviceSafety(row.id, safety);
      repository.recordEvent({
        actor, deviceId: row.id, accountId: context.assignment?.account_id ?? null,
        proxyId: context.proxy?.id ?? null, eventType: 'device.safety.inspected', result: 'ok',
        detail: `boot=${safety.bootCompleted} superProxy=${safety.superProxyInstalled} alwaysOn=${Boolean(safety.alwaysOnVpnPackage)} lockdown=${safety.lockdownEnabled} vpn=${safety.vpnTransportVisible} assignment=${safety.assignmentId ?? 'none'} proxy=${safety.proxyId ?? 'none'} probe=${safety.egressProbeSucceeded} egressMatch=${safety.egressMatchesAssignedProxy}`
      });
      return device;
    });
    const device = toPublicDevice(updated);
    return { ok: true, status: 200, safety: device.metadata.safety, device };
  }

  // ------------------------------------------------------------ imports

  function summarizeRows(rows) {
    return {
      total: rows.length,
      valid: rows.filter(row => row.status === 'ok').length,
      invalid: rows.filter(row => row.status === 'invalid').length,
      skipped: rows.filter(row => row.status === 'skipped').length
    };
  }

  function importProxies({ text, commit = false, defaultProtocol = 'http', defaultCountry = null, defaultStatus = 'unknown', actor = 'operator' }) {
    const parsed = parseProxyInput(text, { defaultProtocol, defaultCountry, defaultStatus });
    if (parsed.fatal) return { ok: false, status: 400, error: parsed.fatal };

    const rows = parsed.rows;
    const valid = rows.filter(row => row.status === 'ok');
    const duplicateGroups = findBatchDuplicates(rows, proxyIdentity);

    // Keep the first occurrence of each identity; later ones are reported, not written.
    const firstByIdentity = new Map();
    for (const row of valid) {
      const key = proxyIdentity(row.value);
      if (!firstByIdentity.has(key)) firstByIdentity.set(key, row);
    }

    const preview = [];
    let newCount = 0;
    let existingCount = 0;
    let duplicateInBatch = 0;

    for (const row of valid) {
      const key = proxyIdentity(row.value);
      const isFirst = firstByIdentity.get(key) === row;
      const existing = repository.findProxy(row.value);
      const action = !isFirst ? 'duplicate-in-file' : (existing ? 'existing' : 'new');
      if (action === 'duplicate-in-file') duplicateInBatch++;
      else if (action === 'existing') existingCount++;
      else newCount++;
      preview.push({
        lineNumber: row.lineNumber,
        action,
        // Redacted view: password presence only, never the value.
        proxy: {
          protocol: row.value.protocol, host: row.value.host, port: row.value.port,
          username: row.value.username || '', hasSecret: Boolean(row.value.password),
          country: row.value.country, status: row.value.status,
          display: proxyDisplay(row.value)
        },
        existingId: existing?.id ?? null
      });
    }

    const invalidRows = rows
      .filter(row => row.status === 'invalid')
      .map(row => ({ lineNumber: row.lineNumber, errors: row.errors }));
    const skippedRows = rows
      .filter(row => row.status === 'skipped')
      .map(row => ({ lineNumber: row.lineNumber, reason: row.reason }));

    const result = {
      ok: true,
      committed: false,
      format: parsed.format,
      header: parsed.header || null,
      summary: {
        ...summarizeRows(rows),
        new: newCount,
        existing: existingCount,
        duplicateInFile: duplicateInBatch,
        duplicateGroups: duplicateGroups.length
      },
      duplicateGroups: duplicateGroups.map(group => ({ lineNumbers: group.lineNumbers, count: group.count })),
      invalidRows,
      skippedRows,
      rows: preview
    };

    if (!commit) return result;

    // A single bad row blocks the whole commit so the operator fixes the file, not the DB.
    if (invalidRows.length) {
      return {
        ...result,
        ok: false,
        status: 422,
        error: `${invalidRows.length} row${invalidRows.length === 1 ? '' : 's'} could not be read. Nothing was imported.`
      };
    }

    const written = repository.inTransaction(() => {
      const tally = { created: 0, updated: 0, unchanged: 0, secretsUpdated: 0 };
      for (const [, row] of firstByIdentity) {
        const existing = repository.findProxy(row.value);
        if (!existing) {
          repository.insertProxy(row.value);
          tally.created++;
          continue;
        }
        const outcome = repository.updateProxyFromImport(existing, row.value);
        if (outcome.secretChanged) tally.secretsUpdated++;
        if (outcome.changed) tally.updated++; else tally.unchanged++;
      }
      repository.recordEvent({
        actor, eventType: 'proxies.import', result: 'ok',
        detail: `created=${tally.created} updated=${tally.updated} unchanged=${tally.unchanged} duplicatesInFile=${duplicateInBatch}`
      });
      return tally;
    });

    return { ...result, committed: true, written };
  }

  function importAccounts({ text, commit = false, defaultPlatform = null, defaultStatus = 'unknown', actor = 'operator' }) {
    const parsed = parseAccountInput(text, { defaultPlatform, defaultStatus });
    if (parsed.fatal) return { ok: false, status: 400, error: parsed.fatal };

    const rows = parsed.rows;
    const valid = rows.filter(row => row.status === 'ok');
    const duplicateGroups = findBatchDuplicates(rows, accountIdentity);

    const firstByIdentity = new Map();
    for (const row of valid) {
      const key = accountIdentity(row.value);
      if (!firstByIdentity.has(key)) firstByIdentity.set(key, row);
    }

    const preview = [];
    let newCount = 0;
    let existingCount = 0;
    let duplicateInBatch = 0;

    for (const row of valid) {
      const key = accountIdentity(row.value);
      const isFirst = firstByIdentity.get(key) === row;
      const existing = repository.findAccount(row.value.platform, row.value.usernameNormalized);
      const action = !isFirst ? 'duplicate-in-file' : (existing ? 'existing' : 'new');
      if (action === 'duplicate-in-file') duplicateInBatch++;
      else if (action === 'existing') existingCount++;
      else newCount++;

      const hint = row.value.proxyHint;
      const hintedProxy = hint
        ? repository.db.prepare('SELECT id FROM proxies WHERE host = ? AND port = ?').get(hint.host, hint.port)
        : null;

      preview.push({
        lineNumber: row.lineNumber,
        action,
        account: {
          platform: row.value.platform, username: row.value.username,
          displayName: row.value.displayName, status: row.value.status, transport: row.value.transport
        },
        existingId: existing?.id ?? null,
        proxyHint: hint ? { host: hint.host, port: hint.port, matchedProxyId: hintedProxy?.id ?? null } : null
      });
    }

    const invalidRows = rows
      .filter(row => row.status === 'invalid')
      .map(row => ({ lineNumber: row.lineNumber, errors: row.errors }));
    const skippedRows = rows
      .filter(row => row.status === 'skipped')
      .map(row => ({ lineNumber: row.lineNumber, reason: row.reason }));

    const result = {
      ok: true,
      committed: false,
      format: parsed.format,
      header: parsed.header || null,
      summary: {
        ...summarizeRows(rows),
        new: newCount,
        existing: existingCount,
        duplicateInFile: duplicateInBatch,
        duplicateGroups: duplicateGroups.length
      },
      duplicateGroups: duplicateGroups.map(group => ({ lineNumbers: group.lineNumbers, count: group.count })),
      invalidRows,
      skippedRows,
      rows: preview
    };

    if (!commit) return result;
    if (invalidRows.length) {
      return {
        ...result,
        ok: false,
        status: 422,
        error: `${invalidRows.length} row${invalidRows.length === 1 ? '' : 's'} could not be read. Nothing was imported.`
      };
    }

    const written = repository.inTransaction(() => {
      const tally = { created: 0, updated: 0, unchanged: 0 };
      for (const [, row] of firstByIdentity) {
        const existing = repository.findAccount(row.value.platform, row.value.usernameNormalized);
        if (!existing) { repository.insertAccount(row.value); tally.created++; continue; }
        const outcome = repository.updateAccountFromImport(existing, row.value);
        if (outcome.changed) tally.updated++; else tally.unchanged++;
      }
      repository.recordEvent({
        actor, eventType: 'accounts.import', result: 'ok',
        detail: `created=${tally.created} updated=${tally.updated} unchanged=${tally.unchanged} duplicatesInFile=${duplicateInBatch}`
      });
      return tally;
    });

    return { ...result, committed: true, written };
  }

  // ------------------------------------------------------------ assignments

  function describeConflict(row, { accountId, deviceId, proxyId }) {
    const reasons = [];
    if (row.account_id === accountId) reasons.push('this account already has an active assignment');
    if (deviceId !== null && row.device_id === deviceId) reasons.push('this device is already assigned to another account');
    if (proxyId !== null && row.proxy_id === proxyId) reasons.push('this proxy is already assigned to another account');
    const account = repository.findAccountById(row.account_id);
    return {
      assignmentId: row.id,
      accountId: row.account_id,
      accountLabel: account ? `${account.platform}/${account.username}` : `account ${row.account_id}`,
      deviceId: row.device_id,
      proxyId: row.proxy_id,
      reasons
    };
  }

  function createAssignment({ accountId, deviceId = null, proxyId = null, notes = null, override = false, actor = 'operator' }) {
    const account = accountId ? repository.findAccountById(Number(accountId)) : null;
    if (!account) return { ok: false, status: 400, error: 'Choose an existing account for this assignment.' };

    const device = deviceId ? repository.findDeviceById(Number(deviceId)) : null;
    if (deviceId && !device) return { ok: false, status: 400, error: `Device ${deviceId} is not in the inventory.` };
    if (device && (device.provider !== OPERATIONAL_PROVIDER || device.status === 'retired')) {
      return { ok: false, status: 400, error: 'Only active ReDroid devices can be assigned.' };
    }

    const proxy = proxyId ? repository.findProxyById(Number(proxyId)) : null;
    if (proxyId && !proxy) return { ok: false, status: 400, error: `Proxy ${proxyId} is not in the inventory.` };

    if (!device && !proxy) {
      return { ok: false, status: 400, error: 'An assignment needs at least a device or a proxy.' };
    }

    const target = { accountId: account.id, deviceId: device?.id ?? null, proxyId: proxy?.id ?? null };
    const clashes = repository.findActiveAssignmentsFor(target).map(row => describeConflict(row, target));

    if (clashes.length && !override) {
      repository.recordEvent({
        actor, accountId: account.id, deviceId: target.deviceId, proxyId: target.proxyId,
        eventType: 'assignment.blocked', result: 'conflict',
        detail: `blocked by assignment ids ${clashes.map(clash => clash.assignmentId).join(', ')}`
      });
      return {
        ok: false,
        status: 409,
        error: 'That account, device, or proxy is already assigned. Re-send with override to reassign it.',
        conflicts: clashes
      };
    }

    const created = repository.inTransaction(() => {
      // Override means "reassign", not "bypass": the previous assignment is released
      // and both the release and the override are written to the audit trail.
      for (const clash of clashes) {
        repository.releaseAssignment(clash.assignmentId);
        if (clash.deviceId) {
          repository.invalidateDeviceSafety(clash.deviceId, 'The active assignment changed.');
        }
        repository.recordEvent({
          actor, accountId: clash.accountId, deviceId: clash.deviceId, proxyId: clash.proxyId,
          eventType: 'assignment.released', result: 'override',
          detail: `released assignment ${clash.assignmentId} because the operator overrode: ${clash.reasons.join('; ')}`
        });
      }
      const id = repository.insertAssignment({ ...target, notes, createdBy: actor });
      if (target.deviceId) {
        repository.invalidateDeviceSafety(target.deviceId, 'A new assignment requires fresh safety evidence.');
      }
      repository.recordEvent({
        actor, accountId: target.accountId, deviceId: target.deviceId, proxyId: target.proxyId,
        eventType: 'assignment.created', result: clashes.length ? 'override' : 'ok',
        detail: `assignment ${id} account=${account.platform}/${account.username} device=${target.deviceId ?? 'none'} proxy=${target.proxyId ?? 'none'}`
      });
      return id;
    });

    return {
      ok: true,
      status: 201,
      assignment: toPublicAssignment(repository.findAssignmentById(created)),
      overrode: clashes.map(clash => clash.assignmentId)
    };
  }

  function releaseAssignmentById(id, { actor = 'operator' } = {}) {
    const row = repository.findAssignmentById(Number(id));
    if (!row) return { ok: false, status: 404, error: `Assignment ${id} does not exist.` };
    if (!row.active) {
      return { ok: true, status: 200, released: false, assignment: toPublicAssignment(row), message: 'That assignment was already released.' };
    }
    repository.inTransaction(() => {
      repository.releaseAssignment(row.id);
      if (row.device_id) {
        repository.invalidateDeviceSafety(row.device_id, 'The active assignment was released.');
      }
      repository.recordEvent({
        actor, accountId: row.account_id, deviceId: row.device_id, proxyId: row.proxy_id,
        eventType: 'assignment.released', result: 'ok', detail: `released assignment ${row.id}`
      });
    });
    return { ok: true, status: 200, released: true, assignment: toPublicAssignment(repository.findAssignmentById(row.id)) };
  }

  // ------------------------------------------------------------ proxy check

  async function checkProxy(id, { actor = 'operator' } = {}) {
    const row = repository.findProxyById(Number(id));
    if (!row) return { ok: false, status: 404, error: `Proxy ${id} does not exist.` };

    let password = '';
    try {
      password = row.secret_cipher ? openSecret(row.secret_cipher) : '';
    } catch {
      return { ok: false, status: 500, error: 'The stored password for this proxy could not be opened. Re-import it.' };
    }

    const outcome = await checker({
      protocol: row.protocol, host: row.host, port: row.port,
      username: row.username || '', password
    });
    password = '';

    const updated = repository.inTransaction(() => {
      const checked = repository.recordProxyCheck(row.id, {
        ok: outcome.ok, exitIp: outcome.exitIp, error: outcome.error, checkedAt: nowIso()
      });
      const boundAssignments = repository.findActiveAssignmentsFor({ proxyId: row.id })
        .filter(assignment => assignment.proxy_id === row.id && assignment.device_id);
      for (const assignment of boundAssignments) {
        repository.invalidateDeviceSafety(assignment.device_id, 'The assigned proxy health evidence changed.');
      }
      repository.recordEvent({
        actor, proxyId: row.id, eventType: 'proxy.check', result: outcome.ok ? 'ok' : 'failed',
        // Endpoint only. No credentials in the audit trail.
        detail: outcome.ok
          ? `${row.host}:${row.port} exit ip ${outcome.exitIp} in ${outcome.latencyMs}ms`
          : `${row.host}:${row.port} failed: ${outcome.error}`
      });
      return checked;
    });

    return {
      ok: true,
      status: 200,
      check: {
        proxyId: row.id,
        passed: outcome.ok,
        exitIp: outcome.ok ? outcome.exitIp : null,
        latencyMs: outcome.latencyMs ?? null,
        error: outcome.ok ? null : outcome.error
      },
      proxy: toPublicProxy(updated)
    };
  }

  async function launchApp(deviceId, packageName, { actor = 'operator' } = {}) {
    const normalizedPackage = String(packageName || '').trim().toLowerCase();
    const platform = SOCIAL_PACKAGE_PLATFORMS.get(normalizedPackage);
    if (!platform) {
      return { ok: false, status: 400, error: 'That package is not an approved social application.' };
    }
    const device = repository.findDeviceById(Number(deviceId));
    if (!device) return { ok: false, status: 404, error: `Device ${deviceId} does not exist.` };
    if (!device.adb_serial || device.status !== 'online') {
      return { ok: false, status: 409, error: 'The Android device must be online before an app can launch.' };
    }
    const context = assignmentContextForDevice(device.id);
    if (!context.assignment) {
      return { ok: false, status: 409, error: 'The device needs exactly one active assignment before an app can launch.' };
    }
    const account = repository.findAccountById(context.assignment.account_id);
    if (!account || account.platform !== platform) {
      return { ok: false, status: 409, error: `The active assignment is not for ${platform}.` };
    }
    if (!account.has_credentials && !account.android_session_confirmed) {
      const blockers = ['The assigned account has no stored credentials and no confirmed Android session.'];
      repository.recordEvent({
        actor, deviceId: device.id, accountId: context.assignment.account_id,
        proxyId: context.assignment.proxy_id, eventType: 'app.launch', result: 'blocked',
        detail: `${normalizedPackage} blocked: ${blockers[0]}`
      });
      return { ok: false, status: 409, error: 'The server-side launch gate is BLOCKED.', blockers };
    }
    if (typeof inspectDevicePackage !== 'function') {
      return { ok: false, status: 503, error: 'The Android package inspector is not configured.' };
    }
    let packageInstalled = false;
    try {
      packageInstalled = await inspectDevicePackage(device.adb_serial, normalizedPackage);
    } catch {
      return { ok: false, status: 502, error: 'Android could not verify the requested application package.' };
    }
    if (!packageInstalled) {
      const blockers = [`${normalizedPackage} is not installed on the assigned Android device.`];
      repository.recordEvent({
        actor, deviceId: device.id, accountId: context.assignment.account_id,
        proxyId: context.assignment.proxy_id, eventType: 'app.launch', result: 'blocked',
        detail: `${normalizedPackage} blocked: package is not installed`
      });
      return { ok: false, status: 409, error: 'The server-side launch gate is BLOCKED.', blockers };
    }

    // A launch is an operator request to make the whole assignment current. Do
    // not force a separate proxy button click when the saved check is missing or
    // stale: refresh it here, fail closed on a bad result, then bind the Android
    // safety inspection to that exact check below.
    const proxy = context.proxy;
    const proxyCheckedAt = proxy?.last_checked_at ? new Date(proxy.last_checked_at).getTime() : NaN;
    const proxyFresh = proxy?.last_check_result === 'ok'
      && normalizeIp(proxy.verified_exit_ip)
      && Number.isFinite(proxyCheckedAt)
      && (clock().getTime() - proxyCheckedAt) < HEALTH_CHECK_MAX_AGE_MS;
    if (!proxyFresh) {
      if (!proxy) {
        return { ok: false, status: 409, error: 'The server-side launch gate is BLOCKED.', blockers: ['No proxy is assigned.'] };
      }
      const refreshed = await checkProxy(proxy.id, { actor });
      if (!refreshed.ok || refreshed.check?.passed !== true) {
        const blocker = refreshed.check?.error || refreshed.error || 'The assigned proxy did not pass its health check.';
        return { ok: false, status: 409, error: 'The server-side launch gate is BLOCKED.', blockers: [blocker] };
      }
    }

    // The vessel host's readiness switch (omni-ready.sh) is authoritative for
    // everything ADB cannot see: the nft host guard, the enforcer container
    // attachment, the in-phone gost policy chains, and the observed exit IP
    // through the assigned proxy. It runs on the vessel host; a transport
    // failure is a blocker, never a pass. Fail closed.
    if (typeof checkVesselReadiness === 'function') {
      const vessel = await checkVesselReadiness(device.adb_serial);
      if (vessel.applicable && !vessel.ready) {
        const blockers = [`The vessel readiness switch is not GO (reason: ${vessel.reason}).`];
        repository.recordEvent({
          actor, deviceId: device.id, accountId: context.assignment.account_id,
          proxyId: context.assignment.proxy_id, eventType: 'app.launch', result: 'blocked',
          detail: `${normalizedPackage} blocked: vessel readiness ${vessel.reason}`
        });
        return { ok: false, status: 409, error: 'The server-side launch gate is BLOCKED.', blockers };
      }
    }

    const inspection = await inspectSafety(device.id, { actor });
    if (!inspection.ok) return inspection;
    const detailed = buildInventory().assignments.find(assignment => assignment.id === context.assignment.id);
    if (!detailed || detailed.launchState !== 'READY' || inspection.safety.launchVerified !== true) {
      const blockers = detailed?.blockers || ['Fresh launch safety evidence is unavailable.'];
      repository.recordEvent({
        actor, deviceId: device.id, accountId: context.assignment.account_id,
        proxyId: context.assignment.proxy_id, eventType: 'app.launch', result: 'blocked',
        detail: `${normalizedPackage} blocked: ${blockers.join('; ')}`
      });
      return { ok: false, status: 409, error: 'The server-side launch gate is BLOCKED.', blockers };
    }
    if (typeof launchDeviceApp !== 'function') {
      return { ok: false, status: 503, error: 'The gated Android app launcher is not configured.' };
    }

    try {
      const launch = await launchDeviceApp(device.adb_serial, normalizedPackage);
      repository.recordEvent({
        actor, deviceId: device.id, accountId: context.assignment.account_id,
        proxyId: context.assignment.proxy_id, eventType: 'app.launch', result: 'ok',
        detail: `${normalizedPackage} launched through assignment ${context.assignment.id}`
      });
      return {
        ok: true, status: 200, packageName: normalizedPackage,
        assignmentId: context.assignment.id, launchState: 'READY', launch
      };
    } catch {
      repository.recordEvent({
        actor, deviceId: device.id, accountId: context.assignment.account_id,
        proxyId: context.assignment.proxy_id, eventType: 'app.launch', result: 'failed',
        detail: `${normalizedPackage} failed after launch authorization`
      });
      return { ok: false, status: 502, error: 'Android could not launch the authorized application.' };
    }
  }

  function activeAccountContext(accountId) {
    const account = repository.findAccountById(Number(accountId));
    if (!account) return { error: { ok: false, status: 404, error: `Account ${accountId} does not exist.` } };
    const assignments = repository.findActiveAssignmentsFor({ accountId: account.id })
      .filter(assignment => assignment.account_id === account.id && assignment.active);
    if (assignments.length !== 1) {
      return { error: { ok: false, status: 409, error: 'The account needs exactly one active assignment for supervised login.' } };
    }
    const assignment = assignments[0];
    const device = assignment.device_id ? repository.findDeviceById(assignment.device_id) : null;
    if (!device || device.status !== 'online' || !device.adb_serial) {
      return { error: { ok: false, status: 409, error: 'The assigned ReDroid device must be online for supervised login.' } };
    }
    return { account, assignment, device };
  }

  function setAccountCredentials(accountId, { password, totp = '', actor = 'operator' } = {}) {
    const account = repository.findAccountById(Number(accountId));
    if (!account) return { ok: false, status: 404, error: `Account ${accountId} does not exist.` };
    if (!LOGIN_PACKAGES.has(account.platform)) {
      return { ok: false, status: 409, error: 'Supervised login credentials are currently supported for TikTok and Instagram only.' };
    }
    const secret = String(password || '');
    const secondFactor = String(totp || '');
    if (!secret || secret.length > 1024) {
      return { ok: false, status: 400, error: 'Enter a complete account password (maximum 1024 characters).' };
    }
    if (secondFactor.length > 512) {
      return { ok: false, status: 400, error: 'The 2FA seed is too long.' };
    }
    const updated = repository.inTransaction(() => {
      const row = repository.setAccountCredentials(account.id, { password: secret, totp: secondFactor });
      repository.recordEvent({
        actor, accountId: account.id, eventType: 'account.credentials.updated', result: 'ok',
        detail: `${account.platform}/${account.username} credentials rotated; password=yes totp=${secondFactor ? 'yes' : 'no'}`
      });
      return row;
    });
    return { ok: true, status: 200, account: toPublicAccount(updated) };
  }

  function markAccountVerificationRequired(accountId, { actor = 'operator' } = {}) {
    const context = activeAccountContext(accountId);
    if (context.error) return context.error;
    const updated = repository.inTransaction(() => {
      const row = repository.markLoginVerificationRequired(context.account.id);
      repository.recordEvent({
        actor, deviceId: context.device.id, accountId: context.account.id,
        proxyId: context.assignment.proxy_id, eventType: 'account.session.verification-required',
        result: 'requested', detail: `${context.account.platform}/${context.account.username} requires human verification`
      });
      return row;
    });
    return { ok: true, status: 200, account: toPublicAccount(updated) };
  }

  async function typeAccountCredential(accountId, field, { actor = 'operator' } = {}) {
    const context = activeAccountContext(accountId);
    if (context.error) return context.error;
    if (typeof controlDeviceInput !== 'function') {
      return { ok: false, status: 503, error: 'The supervised device controls are not configured.' };
    }
    const normalizedField = String(field || '').trim().toLowerCase();
    if (!['username', 'password', 'totp'].includes(normalizedField)) {
      return { ok: false, status: 400, error: 'Choose username, password, or current 2FA code.' };
    }
    let value = '';
    try {
      if (normalizedField === 'username') {
        value = context.account.username;
      } else {
        const secrets = repository.findAccountSecret(context.account.id);
        const cipher = normalizedField === 'password' ? secrets?.credentialCipher : secrets?.totpCipher;
        if (!cipher) {
          return { ok: false, status: 409, error: normalizedField === 'password' ? 'No password is stored for this account.' : 'No 2FA seed is stored for this account.' };
        }
        value = openSecret(cipher);
        if (normalizedField === 'totp') value = currentTotp(value, clock().getTime());
      }
      await controlDeviceInput(context.device.adb_serial, { action: 'text', text: value });
      repository.recordEvent({
        actor, deviceId: context.device.id, accountId: context.account.id,
        proxyId: context.assignment.proxy_id, eventType: 'account.credential.typed', result: 'ok',
        detail: `${context.account.platform}/${context.account.username} ${normalizedField} entered into the focused Android field`
      });
      return { ok: true, status: 200, field: normalizedField, typed: true };
    } catch (error) {
      return { ok: false, status: 400, error: error.message || 'Android could not enter that credential.' };
    } finally {
      value = '';
    }
  }

  async function confirmAccountSession(accountId, { actor = 'operator' } = {}) {
    const context = activeAccountContext(accountId);
    if (context.error) return context.error;
    const packageName = LOGIN_PACKAGES.get(context.account.platform);
    if (!packageName) return { ok: false, status: 409, error: 'That account platform is not supported by supervised login.' };
    if (!context.account.has_credentials) {
      return { ok: false, status: 409, error: 'Store the account credentials before confirming an Android session.' };
    }
    const screenObservedAt = recentScreenCaptures.get(context.device.id);
    if (!screenObservedAt || clock().getTime() - screenObservedAt > 2 * 60 * 1000) {
      return { ok: false, status: 409, error: 'Capture a fresh live Android screen before confirming the authenticated session.' };
    }
    const assignment = buildInventory().assignments.find(row => row.id === context.assignment.id);
    if (!assignment || assignment.launchState !== 'READY') {
      return {
        ok: false, status: 409, error: 'The assignment must pass the current launch gate before its Android session can be confirmed.',
        blockers: assignment?.blockers || ['The assignment is not available.']
      };
    }
    if (typeof inspectDevicePackage !== 'function' || !await inspectDevicePackage(context.device.adb_serial, packageName)) {
      return { ok: false, status: 409, error: `${packageName} is not installed on the assigned device.` };
    }
    const updated = repository.inTransaction(() => {
      const row = repository.confirmAndroidSession(context.account.id);
      repository.recordEvent({
        actor, deviceId: context.device.id, accountId: context.account.id,
        proxyId: context.assignment.proxy_id, eventType: 'account.session.confirmed', result: 'ok',
        detail: `${context.account.platform}/${context.account.username} Android session confirmed by operator`
      });
      return row;
    });
    return { ok: true, status: 200, account: toPublicAccount(updated) };
  }

  function clearAccountSession(accountId, { actor = 'operator' } = {}) {
    const account = repository.findAccountById(Number(accountId));
    if (!account) return { ok: false, status: 404, error: `Account ${accountId} does not exist.` };
    const assignment = repository.findActiveAssignmentsFor({ accountId: account.id })
      .find(row => row.account_id === account.id && row.active);
    const updated = repository.inTransaction(() => {
      const row = repository.clearAndroidSession(account.id);
      repository.recordEvent({
        actor, deviceId: assignment?.device_id || null, accountId: account.id,
        proxyId: assignment?.proxy_id || null, eventType: 'account.session.cleared', result: 'ok',
        detail: `${account.platform}/${account.username} Android session confirmation cleared`
      });
      return row;
    });
    return { ok: true, status: 200, account: toPublicAccount(updated) };
  }

  async function captureScreen(deviceId) {
    const device = repository.findDeviceById(Number(deviceId));
    if (!device) return { ok: false, status: 404, error: `Device ${deviceId} does not exist.` };
    if (device.status !== 'online' || !device.adb_serial) {
      return { ok: false, status: 409, error: 'The ReDroid device must be online to capture its screen.' };
    }
    if (!repository.findActiveAssignmentsFor({ deviceId: device.id }).some(row => row.device_id === device.id && row.active)) {
      return { ok: false, status: 409, error: 'The device needs an active assignment before supervised control is available.' };
    }
    if (typeof captureDeviceScreen !== 'function') {
      return { ok: false, status: 503, error: 'The supervised device screen is not configured.' };
    }
    let lastError;
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const screen = await captureDeviceScreen(device.adb_serial);
        recentScreenCaptures.set(device.id, clock().getTime());
        return { ok: true, status: 200, ...screen, observedAt: nowIso(), attempts: attempt };
      } catch (error) {
        lastError = error;
        if (attempt < maxAttempts) await delay(attempt * 500);
      }
    }
    return { ok: false, status: 502, error: `Android could not capture the device screen after ${maxAttempts} attempts.`, detail: lastError?.message || null };
  }

  async function controlScreen(deviceId, input) {
    const device = repository.findDeviceById(Number(deviceId));
    if (!device) return { ok: false, status: 404, error: `Device ${deviceId} does not exist.` };
    if (device.status !== 'online' || !device.adb_serial) {
      return { ok: false, status: 409, error: 'The ReDroid device must be online for supervised control.' };
    }
    if (!repository.findActiveAssignmentsFor({ deviceId: device.id }).some(row => row.device_id === device.id && row.active)) {
      return { ok: false, status: 409, error: 'The device needs an active assignment before supervised control is available.' };
    }
    if (typeof controlDeviceInput !== 'function') {
      return { ok: false, status: 503, error: 'The supervised device controls are not configured.' };
    }
    try {
      const result = await controlDeviceInput(device.adb_serial, input || {});
      return { ok: true, status: 200, input: result };
    } catch (error) {
      return { ok: false, status: 400, error: error.message || 'Android rejected that supervised input.' };
    }
  }

  // ------------------------------------------------------------ account profiles

  function registerAccountProfile(input = {}, { actor = 'operator' } = {}) {
    const accountId = Number(input.accountId);
    const proxyId = Number(input.preferredProxyId);
    const sourceLabel = String(input.sourceLabel || '').trim().toUpperCase();
    const sourceDeviceId = String(input.sourceDeviceId || '').trim() || null;
    const extractDir = String(input.extractDir || '').trim();
    const appHash = String(input.appArchiveSha256 || '').trim().toLowerCase();
    const identityHash = String(input.identityArchiveSha256 || '').trim().toLowerCase();
    const preferredAndroid = String(input.preferredAndroid || '').trim() || null;
    const account = repository.findAccountById(accountId);
    const proxy = repository.findProxyById(proxyId);
    if (!account) return { ok: false, status: 400, error: 'Choose an existing account for this profile.' };
    if (!/^A(?:[1-9]|[1-9][0-9]{1,2})$/.test(sourceLabel)) {
      return { ok: false, status: 400, error: 'The profile source label must look like A1 or A21.' };
    }
    if (!proxy) return { ok: false, status: 400, error: 'Choose an existing preferred proxy for this profile.' };
    if (!/^\/srv\/redroid\/duoplus-extracts\/[A-Za-z0-9._-]+\/20[0-9]{6}T[0-9]{6}Z$/.test(extractDir)) {
      return { ok: false, status: 400, error: 'The profile archive path is outside the approved extraction root.' };
    }
    if (!/^[a-f0-9]{64}$/.test(appHash) || !/^[a-f0-9]{64}$/.test(identityHash)) {
      return { ok: false, status: 400, error: 'Both profile archive SHA-256 values are required.' };
    }
    try {
      const saved = repository.inTransaction(() => {
        const result = repository.upsertAccountProfile({
          accountId, sourceLabel, sourceProvider: 'duoplus', sourceDeviceId,
          extractDir, appArchiveSha256: appHash, identityArchiveSha256: identityHash,
          preferredProxyId: proxyId, preferredAndroid, status: input.validated ? 'validated' : 'archived',
          lastValidatedAt: input.validated ? nowIso() : null,
          metadata: input.metadata || {}
        });
        repository.recordEvent({
          actor, accountId, proxyId, eventType: result.created ? 'account.profile.registered' : 'account.profile.updated',
          result: 'ok', detail: `${sourceLabel} profile registry updated; archive checksums recorded.`
        });
        return result;
      });
      return {
        ok: true, status: 200, created: saved.created,
        profile: toPublicAccountProfile(repository.findAccountProfileById(saved.id))
      };
    } catch (error) {
      return { ok: false, status: 409, error: error.message || 'That account profile could not be registered.' };
    }
  }

  async function loadProfile(profileId, deviceId, { override = false, actor = 'operator' } = {}) {
    const row = repository.findAccountProfileById(Number(profileId));
    if (!row) return { ok: false, status: 404, error: `Profile ${profileId} does not exist.` };
    const profile = toPublicAccountProfile(row);
    const account = repository.findAccountById(profile.accountId);
    let proxy = repository.findProxyById(profile.preferredProxyId);
    const device = repository.findDeviceById(Number(deviceId));
    if (!account || !proxy) return { ok: false, status: 409, error: 'The profile account or preferred proxy is missing.' };
    if (!device || device.provider !== OPERATIONAL_PROVIDER || device.status !== 'online') {
      return { ok: false, status: 409, error: 'Choose an online ReDroid execution slot.' };
    }
    const conflicts = repository.findActiveAssignmentsFor({ accountId: account.id, deviceId: device.id, proxyId: proxy.id });
    if (conflicts.length && !override) {
      return { ok: false, status: 409, error: 'That account, device, or proxy is already active. Confirm the profile switch.', conflicts: conflicts.map(toPublicAssignment) };
    }
    if (typeof loadAccountProfile !== 'function') {
      return { ok: false, status: 503, error: 'The worker profile loader is not configured.' };
    }
    const proxyCheck = await checkProxy(proxy.id, { actor });
    if (!proxyCheck.ok) return proxyCheck;
    proxy = repository.findProxyById(proxy.id);
    repository.clearLoadedProfilesForDevice(device.id, profile.id);
    repository.markAccountProfileState(profile.id, { status: 'loading', loadedDeviceId: device.id });
    repository.recordEvent({ actor, accountId: account.id, deviceId: device.id, proxyId: proxy.id, eventType: 'account.profile.load', result: 'requested', detail: `${profile.sourceLabel} requested on ReDroid device ${device.id}.` });
    try {
      const loadResult = await loadAccountProfile({
        profile: {
          ...profile,
          extractDir: row.extract_dir,
          appArchiveSha256: row.app_archive_sha256,
          identityArchiveSha256: row.identity_archive_sha256
        },
        account: toPublicAccount(account), device: toPublicDevice(device), proxy: toPublicProxy(proxy)
      });
      const assignment = createAssignment({ accountId: account.id, deviceId: device.id, proxyId: proxy.id, override: true, notes: `${profile.sourceLabel} durable account profile loaded by Omni.`, actor });
      if (!assignment.ok) throw new Error(assignment.error || 'The loaded profile could not be assigned.');
      const safety = await inspectSafety(device.id, { actor });
      if (!safety.ok || !safety.safety?.launchVerified) throw new Error(safety.error || 'The loaded profile did not pass the Android safety gate.');
      const updated = repository.markAccountProfileState(profile.id, { status: 'loaded', loadedDeviceId: device.id, validated: true, loaded: true });
      repository.recordEvent({ actor, accountId: account.id, deviceId: device.id, proxyId: proxy.id, eventType: 'account.profile.loaded', result: 'ok', detail: `${profile.sourceLabel} loaded and passed proxy/VPN safety verification.` });
      return { ok: true, status: 200, profile: toPublicAccountProfile(updated), assignment: assignment.assignment, safety: safety.safety, loader: loadResult };
    } catch (error) {
      repository.markAccountProfileState(profile.id, { status: 'error', loadedDeviceId: null, error: error.message });
      repository.recordEvent({ actor, accountId: account.id, deviceId: device.id, proxyId: proxy.id, eventType: 'account.profile.load', result: 'failed', detail: error.message || 'Profile load failed.' });
      return { ok: false, status: 502, error: error.message || 'The account profile could not be loaded.' };
    }
  }

  // ------------------------------------------------------------ read model

  function buildInventory() {
    const hosts = repository.listHosts();
    const devices = repository.listDevices();
    const proxies = repository.listProxies();
    const accounts = repository.listAccounts();
    const assignments = repository.listAssignments();
    const profiles = repository.listAccountProfiles();
    const active = assignments.filter(assignment => assignment.active && !assignment.archived);
    const archivedAssignments = assignments.filter(assignment => assignment.archived);
    const redroidDevices = devices.filter(device => device.provider === OPERATIONAL_PROVIDER && device.status !== 'retired');
    const retiredDevices = devices.filter(device => isRetiredDevice(device));
    const operationalDeviceIds = new Set(redroidDevices.map(device => device.id));

    const deviceById = new Map(devices.map(device => [device.id, device]));
    const proxyById = new Map(proxies.map(proxy => [proxy.id, proxy]));
    const accountById = new Map(accounts.map(account => [account.id, account]));
    const hostById = new Map(hosts.map(host => [host.id, host]));

    const assignedDeviceIds = new Set(active.map(a => a.deviceId).filter(id => operationalDeviceIds.has(id)));
    const assignedProxyIds = new Set(active.map(a => a.proxyId).filter(Boolean));
    const assignedAccountIds = new Set(active.map(a => a.accountId));

    const now = clock().getTime();
    const checkIsFresh = proxy => Boolean(proxy.lastCheckedAt)
      && (now - new Date(proxy.lastCheckedAt).getTime()) < HEALTH_CHECK_MAX_AGE_MS;
    const safetyIsFresh = safety => Boolean(safety?.observedAt)
      && (now - new Date(safety.observedAt).getTime()) < SAFETY_CHECK_MAX_AGE_MS;

    // Launch readiness is a server-side authorization input. The dedicated launch
    // endpoint performs a fresh inspection immediately before it evaluates this gate.
    const detailed = active.map(assignment => {
      const device = assignment.deviceId ? deviceById.get(assignment.deviceId) : null;
      const proxy = assignment.proxyId ? proxyById.get(assignment.proxyId) : null;
      const account = accountById.get(assignment.accountId);
      const blockers = [];
      if (!device) blockers.push('No Android device is assigned.');
      else if (device.status !== 'online') blockers.push(`Device ${device.displayName || device.providerDeviceId} is ${device.status}.`);
      if (!account) blockers.push('The assigned account no longer exists.');
      else if (!account.hasCredentials && !account.androidSessionConfirmed) {
        blockers.push('The assigned account has no stored credentials and no confirmed Android session.');
      }
      if (!proxy) blockers.push('No proxy is assigned.');
      else {
        if (proxy.status !== 'active') blockers.push(`Proxy ${proxy.display} is marked ${proxy.status}.`);
        if (proxy.lastCheckResult !== 'ok') blockers.push('The proxy has not passed a health check.');
        else if (!checkIsFresh(proxy)) blockers.push('The proxy health check is stale.');
        if (!proxy.hasSecret) blockers.push('No proxy password is stored, so the device cannot authenticate.');
        if (!proxy.verifiedExitIp) blockers.push('The proxy exit IP has not been verified.');
      }
      if (device) {
        const safety = device.metadata?.safety;
        if (!safety) {
          blockers.push('Super Proxy lockdown and always-on VPN are not verified on this device yet.');
        } else {
          if (safety.invalidatedReason) blockers.push('The saved Android safety evidence was invalidated.');
          if (!safetyIsFresh(safety)) blockers.push('The Android safety inspection is stale.');
          if (safety.assignmentId !== assignment.id || safety.proxyId !== proxy?.id) {
            blockers.push('Android safety evidence is not bound to this assignment and proxy.');
          }
          if (proxy && safety.assignedProxyExitIp !== proxy.verifiedExitIp) {
            blockers.push('Android safety evidence targets a different proxy exit IP.');
          }
          if (proxy && safety.proxyCheckedAt !== proxy.lastCheckedAt) {
            blockers.push('The assigned proxy was checked after the Android safety evidence was recorded.');
          }
          if (!safety.bootId) blockers.push('The host boot identity was not recorded.');
          if (!safety.androidBootToken) blockers.push('The Android boot identity was not recorded.');
          if (!safety.bootCompleted) blockers.push('Android has not completed boot.');
          if (safety.egressEnforcement === 'host-enforcer') {
            // No VPN app to inspect, so the guarantee is proven by outcome: the
            // two paths that bypass a TCP redirect must both be shut, or the
            // phone could leak the host IP around the proxy.
            if (!safety.quicBlocked) blockers.push('QUIC (UDP/443) is not blocked, so app traffic can bypass the proxy.');
            if (!safety.ipv6Blocked) blockers.push('IPv6 is not blocked, so app traffic can bypass the proxy.');
          } else {
            if (!safety.superProxyInstalled) blockers.push('Super Proxy is not installed.');
            if (safety.alwaysOnVpnPackage !== 'com.scheler.superproxy') {
              blockers.push('Super Proxy is not configured as the always-on VPN.');
            }
            if (!safety.lockdownEnabled) blockers.push('Android block-without-VPN lockdown is not enabled.');
            if (!safety.vpnTransportVisible) blockers.push('Android does not report an active VPN transport.');
          }
          if (!safety.egressProbeSucceeded || safety.egressProbeSource !== 'android-shell-http') {
            blockers.push('The Android-side egress probe did not complete successfully.');
          }
          if (!safety.evidenceBoundToAssignment) {
            blockers.push('Android egress evidence is not bound to the active assignment.');
          }
          if (!safety.egressMatchesAssignedProxy) {
            blockers.push('Android egress has not been verified against the assigned proxy.');
          }
          if (!safety.launchVerified) blockers.push('Derived launch verification has not passed.');
        }
      }
      return {
        ...assignment,
        accountPlatform: account?.platform || null,
        accountLabel: account ? `${account.platform}/${account.username}` : `account ${assignment.accountId}`,
        deviceLabel: device ? (device.displayName || device.providerDeviceId) : null,
        proxyLabel: proxy ? proxy.display : null,
        launchState: blockers.length ? 'BLOCKED' : 'READY',
        blockers
      };
    });

    const redroidAssignments = detailed.filter(assignment => {
      const device = assignment.deviceId ? deviceById.get(assignment.deviceId) : null;
      return device?.provider === OPERATIONAL_PROVIDER && device.status !== 'retired';
    });
    const historicalDuoplus = archivedAssignments.filter(assignment => {
      const device = assignment.deviceId ? deviceById.get(assignment.deviceId) : null;
      return !device || device.provider === 'duoplus' || assignment.id <= 15;
    });

    const unhealthyProxies = proxies.filter(proxy =>
      proxy.status === 'dead' || proxy.status === 'disabled' || proxy.lastCheckResult === 'failed');
    const uncheckedProxies = proxies.filter(proxy => !proxy.lastCheckedAt);
    const staleProxies = proxies.filter(proxy => proxy.lastCheckedAt && !checkIsFresh(proxy));
    const loggedOutAccounts = accounts.filter(account =>
      account.status === 'disconnected' || account.status === 'error' || account.status === 'banned');
    const unhealthyDevices = redroidDevices.filter(device =>
      device.status !== 'online' && device.status !== 'unknown');

    const fleet = redroidDevices.map(device => {
      const host = device.hostId ? hostById.get(device.hostId) : null;
      const assignment = redroidAssignments.find(item => item.deviceId === device.id) || null;
      const account = assignment ? accountById.get(assignment.accountId) : null;
      const proxy = assignment ? proxyById.get(assignment.proxyId) : null;
      const safety = device.metadata?.safety || {};
      const platform = account?.platform;
      const social = platform === 'tiktok' || platform === 'instagram'
        ? { platform, username: account.username }
        : (account ? { platform: account.platform, username: account.username } : null);
      return {
        id: device.id,
        displayName: device.displayName || device.providerDeviceId,
        model: device.metadata?.model || device.displayName || null,
        providerDeviceId: device.providerDeviceId,
        worker: host ? { name: host.name, address: host.address, status: host.status } : { name: WORKER.name, address: WORKER.address, status: 'unknown' },
        androidVersion: device.androidVersion,
        bootCompleted: safety.bootCompleted ?? null,
        container: {
          name: device.metadata?.container || runtimeForSerial(device.adbSerial).container,
          status: device.metadata?.containerStatus || (device.status === 'online' ? 'running' : 'unknown')
        },
        adbSerial: device.adbSerial,
        adbState: device.metadata?.adbState || null,
        adbBridgeHealthy: device.status === 'online',
        account: social,
        proxy: proxy ? { id: proxy.id, display: proxy.display } : null,
        superProxyInstalled: safety.superProxyInstalled ?? null,
        alwaysOnVpn: safety.alwaysOnVpnPackage === 'com.scheler.superproxy',
        lockdown: safety.lockdownEnabled ?? null,
        vpnTransport: safety.vpnTransportVisible ?? null,
        observedExitIp: safety.observedExitIp || null,
        launchState: assignment?.launchState || 'UNASSIGNED',
        lastInspection: safety.observedAt || null,
        status: device.status
      };
    });

    return {
      generatedAt: nowIso(),
      hosts,
      devices,
      fleet,
      proxies,
      accounts,
      profiles,
      assignments: redroidAssignments,
      assignmentHistory: assignments.filter(assignment => !assignment.active).slice(0, 50),
      historicalAssignments: archivedAssignments.slice(0, 50),
      events: repository.listEvents(40),
      counts: {
        hosts: {
          total: hosts.filter(host => host.provider === OPERATIONAL_PROVIDER).length,
          online: hosts.filter(host => host.provider === OPERATIONAL_PROVIDER && host.status === 'online').length
        },
        devices: {
          total: redroidDevices.length,
          online: redroidDevices.filter(device => device.status === 'online').length,
          assigned: assignedDeviceIds.size,
          unassigned: redroidDevices.filter(device => !assignedDeviceIds.has(device.id)).length,
          unhealthy: unhealthyDevices.length,
          activeRedroid: redroidDevices.length,
          retiredLegacy: retiredDevices.length
        },
        proxies: {
          total: proxies.length,
          active: proxies.filter(proxy => proxy.status === 'active').length,
          assigned: assignedProxyIds.size,
          unassigned: proxies.filter(proxy => !assignedProxyIds.has(proxy.id)).length,
          unhealthy: unhealthyProxies.length,
          unchecked: uncheckedProxies.length,
          stale: staleProxies.length,
          withSecret: proxies.filter(proxy => proxy.hasSecret).length
        },
        accounts: {
          total: accounts.length,
          assigned: assignedAccountIds.size,
          unassigned: accounts.filter(account => !assignedAccountIds.has(account.id)).length,
          loggedOut: loggedOutAccounts.length,
          tiktok: accounts.filter(account => account.platform === 'tiktok').length,
          instagram: accounts.filter(account => account.platform === 'instagram').length,
          // Credential readiness is independent of the imported status value.
          credentialsAvailable: accounts.filter(account => account.hasCredentials).length,
          credentialsMissing: accounts.filter(account => !account.hasCredentials).length,
          withTotp: accounts.filter(account => account.hasTotp).length,
          loginVerificationRequired: accounts.filter(account => account.loginVerificationRequired).length,
          androidSessionConfirmed: accounts.filter(account => account.androidSessionConfirmed).length
        },
        profiles: {
          total: profiles.length,
          archived: profiles.filter(profile => profile.status === 'archived').length,
          validated: profiles.filter(profile => profile.status === 'validated').length,
          loaded: profiles.filter(profile => profile.status === 'loaded').length,
          blocked: profiles.filter(profile => ['blocked', 'error'].includes(profile.status)).length
        },
        assignments: {
          active: redroidAssignments.length,
          activeRedroid: redroidAssignments.length,
          historicalDuoplus: historicalDuoplus.length,
          tiktok: redroidAssignments.filter(assignment => assignment.accountPlatform === 'tiktok').length,
          instagram: redroidAssignments.filter(assignment => assignment.accountPlatform === 'instagram').length,
          ready: redroidAssignments.filter(assignment => assignment.launchState === 'READY').length,
          blocked: redroidAssignments.filter(assignment => assignment.launchState === 'BLOCKED').length,
          released: assignments.filter(assignment => !assignment.active && !assignment.archived).length
        }
      },
      filters: {
        unmatchedAccounts: accounts.filter(account => !assignedAccountIds.has(account.id)).map(account => account.id),
        unusedProxies: proxies.filter(proxy => !assignedProxyIds.has(proxy.id)).map(proxy => proxy.id),
        devicesWithoutAccounts: redroidDevices.filter(device => !assignedDeviceIds.has(device.id)).map(device => device.id),
        proxyFailures: unhealthyProxies.map(proxy => proxy.id),
        loggedOutAccounts: loggedOutAccounts.map(account => account.id),
        blockedAssignments: redroidAssignments.filter(assignment => assignment.launchState === 'BLOCKED').map(assignment => assignment.id)
      }
    };
  }

  return {
    syncDevices,
    inspectSafety,
    importProxies,
    importAccounts,
    createAssignment,
    releaseAssignment: releaseAssignmentById,
    checkProxy,
    launchApp,
    setAccountCredentials,
    typeAccountCredential,
    markAccountVerificationRequired,
    confirmAccountSession,
    clearAccountSession,
    captureScreen,
    controlScreen,
    registerAccountProfile,
    loadProfile,
    buildInventory,
    // Exposed for the router and tests.
    repository
  };
}

export { toPublicProxy, toPublicAccount, toPublicDevice, toPublicAssignment, toPublicAccountProfile };
