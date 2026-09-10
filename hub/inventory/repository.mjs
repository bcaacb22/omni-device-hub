// Data access for the inventory. This is the only layer that writes SQL.
//
// Redaction rule: proxy rows leave this module through toPublicProxy(), which drops
// secret_cipher entirely. Account rows leave through toPublicAccount(), which exposes
// hasCredentials / refs / timestamps only - never password, seed, or ciphertext.
// openSecret() is called at the moment of use via findProxySecret() or
// findAccountSecret(), never by a read path.

import { transaction } from '../storage/db.mjs';
import { sealSecret, redact } from '../storage/secrets.mjs';

const nowIso = () => new Date().toISOString();
const toJson = value => JSON.stringify(value && typeof value === 'object' ? value : {});
const fromJson = value => { try { return JSON.parse(value || '{}'); } catch { return {}; } };

// ---------------------------------------------------------------- shaping

export function toPublicProxy(row) {
  if (!row) return null;
  return {
    id: row.id,
    protocol: row.protocol,
    host: row.host,
    port: row.port,
    username: row.username || '',
    // Deliberately no password/secret_cipher. `hasSecret` + `secretRef` tell the
    // operator whether a password is stored without revealing it.
    hasSecret: Boolean(row.has_secret),
    secretRef: row.secret_ref || null,
    label: row.label,
    status: row.status,
    verifiedExitIp: row.verified_exit_ip,
    country: row.country,
    lastCheckedAt: row.last_checked_at,
    lastCheckResult: row.last_check_result,
    lastCheckError: row.last_check_error ? redact(row.last_check_error) : null,
    metadata: fromJson(row.metadata),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    display: `${row.protocol}://${row.username ? `${row.username}@` : ''}${row.host}:${row.port}`
  };
}

export const CREDENTIAL_STATES = Object.freeze({
  MISSING: 'credentials_missing',
  AVAILABLE: 'credentials_available',
  VERIFICATION_REQUIRED: 'login_verification_required',
  SESSION_CONFIRMED: 'android_session_confirmed'
});

export const CREDENTIAL_STATE_LABELS = Object.freeze({
  credentials_missing: 'Credentials missing',
  credentials_available: 'Credentials available',
  login_verification_required: 'Login verification required',
  android_session_confirmed: 'Authenticated Android session confirmed'
});

export function deriveCredentialState(row) {
  if (!row) return CREDENTIAL_STATES.MISSING;
  if (row.android_session_confirmed) return CREDENTIAL_STATES.SESSION_CONFIRMED;
  if (row.login_verification_required) return CREDENTIAL_STATES.VERIFICATION_REQUIRED;
  if (row.has_credentials) return CREDENTIAL_STATES.AVAILABLE;
  return CREDENTIAL_STATES.MISSING;
}

export function toPublicAccount(row) {
  if (!row) return null;
  const credentialState = deriveCredentialState(row);
  return {
    id: row.id,
    platform: row.platform,
    username: row.username,
    usernameNormalized: row.username_normalized,
    displayName: row.display_name,
    externalId: row.external_id,
    status: row.status,
    transport: row.transport,
    lastLoginAt: row.last_login_at,
    hasCredentials: Boolean(row.has_credentials),
    hasTotp: Boolean(row.has_totp),
    credentialRef: row.credential_ref || null,
    totpRef: row.totp_ref || null,
    credentialsUpdatedAt: row.credentials_updated_at || null,
    androidSessionConfirmed: Boolean(row.android_session_confirmed),
    androidSessionConfirmedAt: row.android_session_confirmed_at || null,
    loginVerificationRequired: Boolean(row.login_verification_required),
    credentialState,
    credentialStateLabel: CREDENTIAL_STATE_LABELS[credentialState],
    importedConnectionLabel: row.status === 'connected',
    metadata: fromJson(row.metadata),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function toPublicDevice(row) {
  if (!row) return null;
  return {
    id: row.id,
    hostId: row.host_id,
    provider: row.provider,
    providerDeviceId: row.provider_device_id,
    adbSerial: row.adb_serial,
    displayName: row.display_name,
    androidVersion: row.android_version,
    status: row.status,
    dataPath: row.data_path,
    metadata: fromJson(row.metadata),
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function toPublicHost(row) {
  if (!row) return null;
  return {
    id: row.id,
    provider: row.provider,
    name: row.name,
    address: row.address,
    status: row.status,
    lastHeartbeatAt: row.last_heartbeat_at,
    metadata: fromJson(row.metadata),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function toPublicAssignment(row) {
  if (!row) return null;
  return {
    id: row.id,
    accountId: row.account_id,
    deviceId: row.device_id,
    proxyId: row.proxy_id,
    active: Boolean(row.active),
    notes: row.notes,
    createdBy: row.created_by,
    archived: Boolean(row.archived),
    releasedAt: row.released_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function toPublicAccountProfile(row) {
  if (!row) return null;
  return {
    id: row.id,
    accountId: row.account_id,
    sourceLabel: row.source_label,
    sourceProvider: row.source_provider,
    sourceDeviceId: row.source_device_id || null,
    archiveRegistered: Boolean(row.extract_dir && row.app_archive_sha256 && row.identity_archive_sha256),
    preferredProxyId: row.preferred_proxy_id,
    preferredAndroid: row.preferred_android || null,
    status: row.status,
    loadedDeviceId: row.loaded_device_id,
    lastValidatedAt: row.last_validated_at || null,
    lastLoadedAt: row.last_loaded_at || null,
    lastError: row.last_error ? redact(row.last_error) : null,
    metadata: fromJson(row.metadata),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function toPublicEvent(row) {
  if (!row) return null;
  return {
    id: row.id,
    actor: row.actor,
    deviceId: row.device_id,
    accountId: row.account_id,
    proxyId: row.proxy_id,
    eventType: row.event_type,
    result: row.result,
    detail: row.detail ? redact(row.detail) : null,
    createdAt: row.created_at
  };
}

// ---------------------------------------------------------------- repository

export function createRepository(db) {
  const one = (sql, ...params) => db.prepare(sql).get(...params);
  const many = (sql, ...params) => db.prepare(sql).all(...params);
  const run = (sql, ...params) => db.prepare(sql).run(...params);

  const repository = {
    db,

    inTransaction(work) { return transaction(db, work); },

    // ---- events (audit trail). Detail is redacted on the way in and on the way out.
    recordEvent({ actor = 'operator', deviceId = null, accountId = null, proxyId = null, eventType, result = 'ok', detail = null }) {
      const info = run(
        `INSERT INTO device_events (actor, device_id, account_id, proxy_id, event_type, result, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        actor, deviceId, accountId, proxyId, eventType, result, detail === null ? null : redact(String(detail)), nowIso()
      );
      return Number(info.lastInsertRowid);
    },
    listEvents(limit = 50) {
      return many('SELECT * FROM device_events ORDER BY created_at DESC, id DESC LIMIT ?', limit).map(toPublicEvent);
    },

    // ---- hosts
    findHost(provider, name) { return one('SELECT * FROM device_hosts WHERE provider = ? AND name = ?', provider, name); },
    listHosts() { return many('SELECT * FROM device_hosts ORDER BY provider, name').map(toPublicHost); },
    upsertHost({ provider, name, address = null, status = 'unknown', heartbeat = null, metadata = {} }) {
      const existing = repository.findHost(provider, name);
      const timestamp = nowIso();
      if (!existing) {
        const info = run(
          `INSERT INTO device_hosts (provider, name, address, status, last_heartbeat_at, metadata, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          provider, name, address, status, heartbeat, toJson(metadata), timestamp, timestamp
        );
        return { id: Number(info.lastInsertRowid), created: true };
      }
      run(
        `UPDATE device_hosts
            SET address = ?, status = ?, last_heartbeat_at = ?, metadata = ?, updated_at = ?
          WHERE id = ?`,
        address ?? existing.address,
        status,
        heartbeat ?? existing.last_heartbeat_at,
        toJson({ ...fromJson(existing.metadata), ...metadata }),
        timestamp,
        existing.id
      );
      return { id: existing.id, created: false };
    },

    // ---- devices
    findDevice(provider, providerDeviceId) {
      return one('SELECT * FROM devices WHERE provider = ? AND provider_device_id = ?', provider, providerDeviceId);
    },
    findDeviceById(id) { return one('SELECT * FROM devices WHERE id = ?', id); },
    findDeviceBySerial(serial) { return one('SELECT * FROM devices WHERE adb_serial = ?', serial); },
    listDevices() { return many('SELECT * FROM devices ORDER BY provider, provider_device_id').map(toPublicDevice); },

    // Idempotent by (provider, provider_device_id): re-running a sync updates, never duplicates.
    upsertDevice(device) {
      const existing = repository.findDevice(device.provider, device.providerDeviceId);
      const timestamp = nowIso();
      const seenAt = device.seen ? timestamp : null;
      if (!existing) {
        const info = run(
          `INSERT INTO devices (host_id, provider, provider_device_id, adb_serial, display_name,
                                android_version, status, data_path, metadata, first_seen_at, last_seen_at,
                                created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          device.hostId ?? null, device.provider, device.providerDeviceId, device.adbSerial ?? null,
          device.displayName ?? null, device.androidVersion ?? null, device.status ?? 'unknown',
          device.dataPath ?? null, toJson(device.metadata), seenAt, seenAt, timestamp, timestamp
        );
        return { id: Number(info.lastInsertRowid), created: true, changed: true };
      }
      const merged = {
        host_id: device.hostId ?? existing.host_id,
        adb_serial: device.adbSerial ?? existing.adb_serial,
        display_name: device.displayName ?? existing.display_name,
        android_version: device.androidVersion ?? existing.android_version,
        status: device.status ?? existing.status,
        data_path: device.dataPath ?? existing.data_path,
        metadata: toJson({ ...fromJson(existing.metadata), ...(device.metadata || {}) }),
        first_seen_at: existing.first_seen_at ?? seenAt,
        last_seen_at: seenAt ?? existing.last_seen_at
      };
      const changed = Object.entries(merged).some(([column, value]) => {
        if (column === 'last_seen_at') return false; // a fresh timestamp is not a real change
        return String(existing[column] ?? '') !== String(value ?? '');
      });
      run(
        `UPDATE devices
            SET host_id = ?, adb_serial = ?, display_name = ?, android_version = ?, status = ?,
                data_path = ?, metadata = ?, first_seen_at = ?, last_seen_at = ?, updated_at = ?
          WHERE id = ?`,
        merged.host_id, merged.adb_serial, merged.display_name, merged.android_version, merged.status,
        merged.data_path, merged.metadata, merged.first_seen_at, merged.last_seen_at, timestamp, existing.id
      );
      return { id: existing.id, created: false, changed };
    },

    markDevicesMissing(provider, presentIds) {
      if (provider !== 'redroid') return [];
      const rows = many('SELECT id, provider_device_id, status FROM devices WHERE provider = ?', provider);
      const present = new Set(presentIds);
      const changed = [];
      for (const row of rows) {
        if (present.has(row.provider_device_id) || row.status === 'offline' || row.status === 'retired') continue;
        run('UPDATE devices SET status = ?, updated_at = ? WHERE id = ?', 'offline', nowIso(), row.id);
        changed.push(row.id);
      }
      return changed;
    },

    recordDeviceSafety(id, safety) {
      const existing = repository.findDeviceById(id);
      if (!existing) return null;
      const metadata = fromJson(existing.metadata);
      // This value is derived from server-bound observations. A caller cannot mark a
      // device launch-safe merely by writing a flag or an unbound exit IP.
      const launchVerified = Boolean(
        safety.bootCompleted
        && safety.bootId
        // Android-restart scoped identity. Without it, evidence recorded before a
        // ReDroid restart would look current, because the host boot id is reused.
        && safety.androidBootToken
        // Two enforcement mechanisms, held to the same standard. An x86 vessel
        // proves it with Super Proxy's always-on VPN lockdown. An ARM vessel has
        // no VPN app by design, so it must instead prove that the two paths which
        // bypass a TCP redirect - QUIC and IPv6 - are shut. Neither branch is
        // optional: a device that satisfies neither is not launch-safe.
        && (
          safety.egressEnforcement === 'host-enforcer'
            ? (safety.quicBlocked === true && safety.ipv6Blocked === true)
            : (
              safety.superProxyInstalled
              && safety.alwaysOnVpnPackage === 'com.scheler.superproxy'
              && safety.lockdownEnabled
              && safety.vpnTransportVisible
            )
        )
        && Number.isInteger(safety.assignmentId)
        && Number.isInteger(safety.proxyId)
        && safety.proxyCheckedAt
        && safety.evidenceBoundToAssignment
        && safety.egressProbeSource === 'android-shell-http'
        && safety.egressProbeSucceeded
        && safety.observedExitIp
        && safety.observedExitIp === safety.assignedProxyExitIp
        && safety.egressMatchesAssignedProxy
      );
      metadata.safety = { ...safety, invalidatedReason: null, launchVerified };
      metadata.superProxyVerified = launchVerified;
      run(
        'UPDATE devices SET metadata = ?, updated_at = ? WHERE id = ?',
        toJson(metadata), nowIso(), id
      );
      return repository.findDeviceById(id);
    },

    invalidateDeviceSafety(id, reason = 'Safety evidence changed.') {
      const existing = repository.findDeviceById(id);
      if (!existing) return null;
      const metadata = fromJson(existing.metadata);
      if (!metadata.safety) return existing;
      const timestamp = nowIso();
      metadata.safety = {
        ...(metadata.safety || {}),
        observedAt: timestamp,
        observedExitIp: null,
        egressMatchesAssignedProxy: false,
        evidenceBoundToAssignment: false,
        invalidatedReason: String(reason).slice(0, 200),
        launchVerified: false
      };
      metadata.superProxyVerified = false;
      run(
        'UPDATE devices SET metadata = ?, updated_at = ? WHERE id = ?',
        toJson(metadata), timestamp, id
      );
      return repository.findDeviceById(id);
    },

    // ---- proxies
    findProxy({ protocol, host, port, username = '' }) {
      return one(
        'SELECT * FROM proxies WHERE protocol = ? AND host = ? AND port = ? AND username = ?',
        protocol, host, port, username || ''
      );
    },
    findProxyById(id) { return one('SELECT * FROM proxies WHERE id = ?', id); },
    listProxies() { return many('SELECT * FROM proxies ORDER BY host, port').map(toPublicProxy); },

    // The only place a stored proxy secret is read back out.
    findProxySecret(id) {
      const row = one('SELECT secret_cipher FROM proxies WHERE id = ?', id);
      return row?.secret_cipher || null;
    },

    insertProxy(proxy) {
      const sealed = sealSecret(proxy.password);
      const timestamp = nowIso();
      const info = run(
        `INSERT INTO proxies (protocol, host, port, username, secret_ref, secret_cipher, has_secret,
                              label, status, verified_exit_ip, country, last_checked_at, last_check_result,
                              last_check_error, metadata, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        proxy.protocol, proxy.host, proxy.port, proxy.username || '', sealed.ref, sealed.cipher, sealed.hasSecret,
        proxy.label ?? null, proxy.status ?? 'unknown', null, proxy.country ?? null,
        proxy.lastCheckedAt ?? null, null, null, toJson(proxy.metadata), timestamp, timestamp
      );
      return Number(info.lastInsertRowid);
    },

    // Enrichment only: fills gaps and refreshes the password when a new one is supplied.
    updateProxyFromImport(existing, proxy) {
      const sealed = proxy.password ? sealSecret(proxy.password) : null;
      const next = {
        label: proxy.label ?? existing.label,
        status: proxy.status && proxy.status !== 'unknown' ? proxy.status : existing.status,
        country: proxy.country ?? existing.country,
        last_checked_at: proxy.lastCheckedAt ?? existing.last_checked_at,
        metadata: toJson({ ...fromJson(existing.metadata), ...(proxy.metadata || {}) }),
        secret_ref: sealed ? sealed.ref : existing.secret_ref,
        secret_cipher: sealed ? sealed.cipher : existing.secret_cipher,
        has_secret: sealed ? sealed.hasSecret : existing.has_secret
      };
      const secretChanged = Boolean(sealed) && sealed.ref !== existing.secret_ref;
      const fieldsChanged = ['label', 'status', 'country', 'last_checked_at', 'metadata']
        .some(column => String(existing[column] ?? '') !== String(next[column] ?? ''));
      run(
        `UPDATE proxies
            SET label = ?, status = ?, country = ?, last_checked_at = ?, metadata = ?,
                secret_ref = ?, secret_cipher = ?, has_secret = ?, updated_at = ?
          WHERE id = ?`,
        next.label, next.status, next.country, next.last_checked_at, next.metadata,
        next.secret_ref, next.secret_cipher, next.has_secret, nowIso(), existing.id
      );
      return { changed: fieldsChanged || secretChanged, secretChanged };
    },

    recordProxyCheck(id, { ok, exitIp = null, error = null, checkedAt = null }) {
      run(
        `UPDATE proxies
            SET status = ?, verified_exit_ip = ?, last_checked_at = ?, last_check_result = ?,
                last_check_error = ?, updated_at = ?
          WHERE id = ?`,
        ok ? 'active' : 'dead',
        ok ? exitIp : null,
        checkedAt || nowIso(),
        ok ? 'ok' : 'failed',
        ok ? null : redact(String(error || 'Proxy check failed.')).slice(0, 500),
        nowIso(),
        id
      );
      return repository.findProxyById(id);
    },

    // ---- accounts
    findAccount(platform, usernameNormalized) {
      return one(
        'SELECT * FROM platform_accounts WHERE platform = ? AND username_normalized = ?',
        platform, usernameNormalized
      );
    },
    findAccountById(id) { return one('SELECT * FROM platform_accounts WHERE id = ?', id); },
    listAccounts() { return many('SELECT * FROM platform_accounts ORDER BY platform, username_normalized').map(toPublicAccount); },

    insertAccount(account) {
      const timestamp = nowIso();
      const creds = sealSecret(account.password);
      const totp = sealSecret(account.totp);
      const credentialsUpdatedAt = (creds.hasSecret || totp.hasSecret) ? timestamp : null;
      const info = run(
        `INSERT INTO platform_accounts (platform, username, username_normalized, display_name, external_id,
                                        status, transport, last_login_at, metadata,
                                        has_credentials, credential_ref, credential_cipher,
                                        has_totp, totp_ref, totp_cipher, credentials_updated_at,
                                        android_session_confirmed, android_session_confirmed_at,
                                        login_verification_required,
                                        created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 0, ?, ?)`,
        account.platform, account.username, account.usernameNormalized, account.displayName ?? null,
        account.externalId ?? null, account.status ?? 'unknown', account.transport ?? null,
        account.lastLoginAt ?? null, toJson(account.metadata),
        creds.hasSecret, creds.ref, creds.cipher,
        totp.hasSecret, totp.ref, totp.cipher, credentialsUpdatedAt,
        timestamp, timestamp
      );
      return Number(info.lastInsertRowid);
    },

    updateAccountFromImport(existing, account) {
      const creds = account.password ? sealSecret(account.password) : null;
      const totp = account.totp ? sealSecret(account.totp) : null;
      const timestamp = nowIso();
      const next = {
        username: account.username || existing.username,
        display_name: account.displayName ?? existing.display_name,
        external_id: account.externalId ?? existing.external_id,
        status: account.status && account.status !== 'unknown' ? account.status : existing.status,
        transport: account.transport ?? existing.transport,
        last_login_at: account.lastLoginAt ?? existing.last_login_at,
        metadata: toJson({ ...fromJson(existing.metadata), ...(account.metadata || {}) }),
        has_credentials: creds ? creds.hasSecret : existing.has_credentials,
        credential_ref: creds ? creds.ref : existing.credential_ref,
        credential_cipher: creds ? creds.cipher : existing.credential_cipher,
        has_totp: totp ? totp.hasSecret : existing.has_totp,
        totp_ref: totp ? totp.ref : existing.totp_ref,
        totp_cipher: totp ? totp.cipher : existing.totp_cipher,
        credentials_updated_at: (creds || totp) ? timestamp : existing.credentials_updated_at
      };
      const secretChanged = Boolean(creds && creds.ref !== existing.credential_ref)
        || Boolean(totp && totp.ref !== existing.totp_ref);
      const changed = secretChanged || Object.entries(next)
        .some(([column, value]) => String(existing[column] ?? '') !== String(value ?? ''));
      run(
        `UPDATE platform_accounts
            SET username = ?, display_name = ?, external_id = ?, status = ?, transport = ?,
                last_login_at = ?, metadata = ?,
                has_credentials = ?, credential_ref = ?, credential_cipher = ?,
                has_totp = ?, totp_ref = ?, totp_cipher = ?, credentials_updated_at = ?,
                updated_at = ?
          WHERE id = ?`,
        next.username, next.display_name, next.external_id, next.status, next.transport,
        next.last_login_at, next.metadata,
        next.has_credentials, next.credential_ref, next.credential_cipher,
        next.has_totp, next.totp_ref, next.totp_cipher, next.credentials_updated_at,
        timestamp, existing.id
      );
      return { changed, secretChanged };
    },

    findAccountSecret(id) {
      const row = one('SELECT credential_cipher, totp_cipher FROM platform_accounts WHERE id = ?', id);
      if (!row) return null;
      return { credentialCipher: row.credential_cipher || null, totpCipher: row.totp_cipher || null };
    },

    setAccountCredentials(id, { password, totp = '' }) {
      const credentials = sealSecret(password);
      const secondFactor = sealSecret(totp);
      const timestamp = nowIso();
      run(
        `UPDATE platform_accounts
            SET has_credentials = ?, credential_ref = ?, credential_cipher = ?,
                has_totp = ?, totp_ref = ?, totp_cipher = ?,
                credentials_updated_at = ?,
                android_session_confirmed = 0,
                android_session_confirmed_at = NULL,
                login_verification_required = 1,
                updated_at = ?
          WHERE id = ?`,
        credentials.hasSecret, credentials.ref, credentials.cipher,
        secondFactor.hasSecret, secondFactor.ref, secondFactor.cipher,
        timestamp, timestamp, id
      );
      return repository.findAccountById(id);
    },

    markLoginVerificationRequired(id) {
      run(
        'UPDATE platform_accounts SET login_verification_required = 1, updated_at = ? WHERE id = ?',
        nowIso(), id
      );
      return repository.findAccountById(id);
    },

    confirmAndroidSession(id) {
      const timestamp = nowIso();
      run(
        `UPDATE platform_accounts
            SET android_session_confirmed = 1,
                android_session_confirmed_at = ?,
                login_verification_required = 0,
                last_login_at = ?,
                updated_at = ?
          WHERE id = ?`,
        timestamp, timestamp, timestamp, id
      );
      return repository.findAccountById(id);
    },

    clearAndroidSession(id) {
      run(
        `UPDATE platform_accounts
            SET android_session_confirmed = 0,
                android_session_confirmed_at = NULL,
                login_verification_required = CASE WHEN has_credentials = 1 THEN 1 ELSE 0 END,
                updated_at = ?
          WHERE id = ?`,
        nowIso(), id
      );
      return repository.findAccountById(id);
    },

    // ---- durable account profiles
    listAccountProfiles() {
      return many('SELECT * FROM account_profiles ORDER BY source_label').map(toPublicAccountProfile);
    },
    findAccountProfileById(id) { return one('SELECT * FROM account_profiles WHERE id = ?', id); },
    findAccountProfileByAccountId(accountId) {
      return one('SELECT * FROM account_profiles WHERE account_id = ?', accountId);
    },
    upsertAccountProfile(profile) {
      const timestamp = nowIso();
      const existing = one(
        'SELECT * FROM account_profiles WHERE account_id = ? OR source_label = ?',
        profile.accountId, profile.sourceLabel
      );
      if (!existing) {
        const info = run(
          `INSERT INTO account_profiles
             (account_id, source_label, source_provider, source_device_id, extract_dir,
              app_archive_sha256, identity_archive_sha256, preferred_proxy_id,
              preferred_android, status, loaded_device_id, last_validated_at,
              last_loaded_at, last_error, metadata, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, ?, ?, ?)`,
          profile.accountId, profile.sourceLabel, profile.sourceProvider || 'duoplus',
          profile.sourceDeviceId || null, profile.extractDir,
          profile.appArchiveSha256, profile.identityArchiveSha256,
          profile.preferredProxyId || null, profile.preferredAndroid || null,
          profile.status || 'archived', profile.lastValidatedAt || null,
          toJson(profile.metadata), timestamp, timestamp
        );
        return { id: Number(info.lastInsertRowid), created: true };
      }
      if (existing.account_id !== profile.accountId || existing.source_label !== profile.sourceLabel) {
        throw new Error('The source label or account is already registered to a different profile.');
      }
      run(
        `UPDATE account_profiles
            SET source_provider = ?, source_device_id = ?, extract_dir = ?,
                app_archive_sha256 = ?, identity_archive_sha256 = ?,
                preferred_proxy_id = ?, preferred_android = ?, status = ?,
                last_validated_at = ?, metadata = ?, updated_at = ?
          WHERE id = ?`,
        profile.sourceProvider || existing.source_provider,
        profile.sourceDeviceId || existing.source_device_id,
        profile.extractDir, profile.appArchiveSha256, profile.identityArchiveSha256,
        profile.preferredProxyId || null, profile.preferredAndroid || null,
        profile.status || existing.status, profile.lastValidatedAt || existing.last_validated_at,
        toJson({ ...fromJson(existing.metadata), ...(profile.metadata || {}) }), timestamp, existing.id
      );
      return { id: existing.id, created: false };
    },
    markAccountProfileState(id, { status, loadedDeviceId = null, error = null, validated = false, loaded = false }) {
      const timestamp = nowIso();
      run(
        `UPDATE account_profiles
            SET status = ?, loaded_device_id = ?, last_error = ?,
                last_validated_at = CASE WHEN ? THEN ? ELSE last_validated_at END,
                last_loaded_at = CASE WHEN ? THEN ? ELSE last_loaded_at END,
                updated_at = ?
          WHERE id = ?`,
        status, loadedDeviceId, error ? redact(String(error)).slice(0, 500) : null,
        validated ? 1 : 0, timestamp, loaded ? 1 : 0, timestamp, timestamp, id
      );
      return repository.findAccountProfileById(id);
    },
    clearLoadedProfilesForDevice(deviceId, exceptProfileId) {
      const timestamp = nowIso();
      run(
        `UPDATE account_profiles
            SET status = 'validated', loaded_device_id = NULL, updated_at = ?
          WHERE loaded_device_id = ? AND id <> ?`,
        timestamp, deviceId, exceptProfileId
      );
    },

    // ---- assignments
    listAssignments() { return many('SELECT * FROM device_assignments ORDER BY active DESC, id DESC').map(toPublicAssignment); },
    findAssignmentById(id) { return one('SELECT * FROM device_assignments WHERE id = ?', id); },

    findActiveAssignmentsFor({ accountId = null, deviceId = null, proxyId = null }) {
      const clauses = [];
      const params = [];
      if (accountId !== null) { clauses.push('account_id = ?'); params.push(accountId); }
      if (deviceId !== null) { clauses.push('device_id = ?'); params.push(deviceId); }
      if (proxyId !== null) { clauses.push('proxy_id = ?'); params.push(proxyId); }
      if (!clauses.length) return [];
      return many(`SELECT * FROM device_assignments WHERE active = 1 AND (${clauses.join(' OR ')})`, ...params);
    },

    insertAssignment({ accountId, deviceId = null, proxyId = null, notes = null, createdBy = 'operator' }) {
      const timestamp = nowIso();
      const info = run(
        `INSERT INTO device_assignments (account_id, device_id, proxy_id, active, notes, created_by, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?)`,
        accountId, deviceId, proxyId, notes, createdBy, timestamp, timestamp
      );
      return Number(info.lastInsertRowid);
    },

    releaseAssignment(id) {
      const timestamp = nowIso();
      const info = run(
        'UPDATE device_assignments SET active = 0, released_at = ?, updated_at = ? WHERE id = ? AND active = 1',
        timestamp, timestamp, id
      );
      return info.changes > 0;
    },

    counts() {
      return {
        hosts: one('SELECT count(*) c FROM device_hosts').c,
        devices: one('SELECT count(*) c FROM devices').c,
        proxies: one('SELECT count(*) c FROM proxies').c,
        accounts: one('SELECT count(*) c FROM platform_accounts').c,
        activeAssignments: one('SELECT count(*) c FROM device_assignments WHERE active = 1').c
      };
    }
  };

  return repository;
}
