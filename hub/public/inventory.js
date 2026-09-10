// Inventory UI for Omni Device Hub.
//
// Wrapped in an IIFE because app.js declares top-level `const $` in the same global
// script scope; re-declaring it here would break both files.
//
// Display rule: this file never renders a proxy password. The API does not return one,
// and the only credential signal shown is "password stored" / "no password".
(() => {
  'use strict';

  const pick = selector => document.querySelector(selector);
  const escape = value => String(value ?? '').replace(/[&<>"']/g,
    char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

  const request = async (url, body, method = 'POST') => {
    const response = await fetch(url, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || `Request failed (${response.status}).`);
      error.status = response.status;
      error.payload = data;
      throw error;
    }
    return data;
  };

  const say = text => {
    pick('#inventoryOutput').textContent = text || 'Done.';
    const toast = pick('#toast');
    if (toast) {
      toast.textContent = text || 'Done.';
      toast.classList.add('show');
      clearTimeout(say.timer);
      say.timer = setTimeout(() => toast.classList.remove('show'), 4200);
    }
  };

  // Credential presence states come from the server (repository.deriveCredentialState).
  // Only "Authenticated Android session confirmed" is treated as success, because an
  // imported "connected" row proves nothing about an Android login.
  const CREDENTIAL_TONES = {
    credentials_missing: 'warn',
    credentials_available: '',
    login_verification_required: 'warn',
    android_session_confirmed: 'good'
  };
  const CREDENTIAL_FALLBACK_LABELS = {
    credentials_missing: 'Credentials missing',
    credentials_available: 'Credentials available',
    login_verification_required: 'Login verification required',
    android_session_confirmed: 'Authenticated Android session confirmed'
  };
  const SOCIAL_LAUNCH = {
    tiktok: { packageName: 'com.zhiliaoapp.musically', label: 'Launch TikTok' },
    instagram: { packageName: 'com.instagram.android', label: 'Launch Instagram' }
  };

  let state = null;
  let tab = ['devices', 'accounts', 'proxies', 'assignments'].includes(location.hash.slice(1))
    ? location.hash.slice(1) : 'devices';
  let importMode = 'proxies';
  let previewReady = false;
  let importFilePayload = null;
  let loginAssignmentId = null;
  let screenDimensions = null;
  let screenRefreshTimer = null;
  let screenRefreshInFlight = false;
  let screenCaptureBinding = null;
  let screenCaptureExpiryTimer = null;

  const relative = value => {
    if (!value) return 'never';
    const seconds = Math.round((Date.now() - new Date(value).getTime()) / 1000);
    if (Number.isNaN(seconds)) return 'unknown';
    if (seconds < 60) return `${seconds}s ago`;
    if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
    if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
    return `${Math.round(seconds / 86400)}d ago`;
  };

  const chip = (label, value, tone = '') =>
    `<span class="chip ${tone}"><strong>${escape(value)}</strong>${escape(label)}</span>`;

  // ------------------------------------------------------------ counts

  function renderCounts() {
    const counts = state.counts;
    pick('#inventoryCounts').innerHTML = [
      chip('Active ReDroid devices', counts.devices.activeRedroid ?? counts.devices.total, counts.devices.online ? 'good' : 'warn'),
      chip('Retired legacy devices', counts.devices.retiredLegacy ?? 0),
      chip('Active ReDroid assignments', counts.assignments.activeRedroid ?? counts.assignments.active),
      chip('Historical DuoPlus assignments', counts.assignments.historicalDuoplus ?? 0),
      chip('TikTok assignments', counts.assignments.tiktok ?? 0),
      chip('Instagram assignments', counts.assignments.instagram ?? 0),
      chip('READY assignments', counts.assignments.ready, counts.assignments.ready ? 'good' : ''),
      chip('BLOCKED assignments', counts.assignments.blocked, counts.assignments.blocked ? 'bad' : '')
    ].join('');
  }

  // These exception labels remain part of the operator vocabulary and filter model:
  // 'devices', 'proxy failures', 'never checked', 'logged out'.

  function eventMarkup(event) {
    const result = String(event.result || 'recorded').toLowerCase();
    const tone = ['ok', 'passed', 'success', 'ready'].includes(result) ? 'good'
      : (['failed', 'error', 'blocked'].includes(result) ? 'bad' : '');
    const context = [event.deviceId && `device ${event.deviceId}`, event.accountId && `account ${event.accountId}`, event.proxyId && `proxy ${event.proxyId}`].filter(Boolean).join(' · ');
    return `<div class="activityRow"><time class="activityTime" datetime="${escape(event.createdAt || '')}">${escape(relative(event.createdAt))}</time><span class="eventDot ${tone}"></span><div class="activityCopy"><strong>${escape(event.eventType || 'system.event')}</strong><span>${escape(event.detail || context || 'No additional detail recorded.')}</span></div><span class="tag ${tone}">${escape(event.result || 'recorded')}</span></div>`;
  }

  function renderOverview() {
    const assignment = state.assignments.find(item => item.id === 16) || state.assignments[0];
    const pilotState = pick('#pilotState');
    const summary = pick('#pilotSummary');
    const rail = pick('#safetyRail');
    const blockerPanel = pick('#pilotBlockers');
    if (!assignment) {
      pilotState.className = 'tag warn'; pilotState.textContent = 'No assignment';
      summary.className = 'pilotSummary emptyState'; summary.textContent = 'Create an assignment to begin launch-safety verification.';
      rail.innerHTML = ''; blockerPanel.innerHTML = '';
    } else {
      const device = state.devices.find(item => item.id === assignment.deviceId);
      const safety = device?.metadata?.safety || {};
      const ready = assignment.launchState === 'READY';
      pilotState.className = `tag ${ready ? 'good' : 'bad'}`; pilotState.textContent = assignment.launchState;
      summary.className = 'pilotSummary';
      summary.innerHTML = `<div class="summaryCell"><span>Account</span><strong>${escape(assignment.accountLabel)}</strong></div><div class="summaryCell"><span>Device</span><strong>${escape(assignment.deviceLabel || 'No device')}</strong></div><div class="summaryCell"><span>Proxy</span><strong>${escape(assignment.proxyLabel || 'No proxy')}</strong></div>`;
      const steps = [
        ['Device online', device?.status === 'online'],
        ['Super Proxy', Boolean(safety.superProxyInstalled)],
        ['Always-on', safety.alwaysOnVpnPackage === 'com.scheler.superproxy'],
        ['Lockdown', Boolean(safety.lockdownEnabled)],
        ['VPN transport', Boolean(safety.vpnTransportVisible)],
        ['Egress match', Boolean(safety.egressMatchesAssignedProxy)],
        ['Launch ready', ready]
      ];
      rail.innerHTML = steps.map(([label, pass]) => `<div class="railStep ${pass ? 'pass' : 'fail'}"><span class="railDot">${pass ? '✓' : '!'}</span><span>${escape(label)}</span></div>`).join('');
      blockerPanel.className = `blockerPanel ${ready ? 'good' : ''}`;
      blockerPanel.innerHTML = ready ? '<strong>All authoritative launch checks passed.</strong>' : `<strong>Launch is blocked</strong><ul>${(assignment.blockers || []).map(reason => `<li>${escape(reason)}</li>`).join('') || '<li>Awaiting authoritative blocker details.</li>'}</ul>`;
    }

    const counts = state.counts;
    const exceptions = [
      ['bad', 'Blocked assignments', 'Launch gate needs evidence or remediation', counts.assignments.blocked],
      ['bad', 'Proxy failures', 'Dedicated egress checks failed', counts.proxies.unhealthy],
      ['warn', 'Never checked', 'Proxies have no health evidence', counts.proxies.unchecked],
      ['warn', 'Logged-out accounts', 'Imported connection state needs review', counts.accounts.loggedOut],
      ['warn', 'Credentials missing', 'Supervised login cannot start without stored credentials', counts.accounts.credentialsMissing],
      ['warn', 'Login verification required', 'Stored credentials exist but no Android session is confirmed', counts.accounts.loginVerificationRequired],
      ['', 'Unassigned devices', 'Available capacity', counts.devices.unassigned]
    ].filter(item => item[3] > 0);
    pick('#attentionList').className = 'attentionList';
    pick('#attentionList').innerHTML = exceptions.length ? exceptions.map(([tone, label, detail, value]) => `<div class="attentionItem ${tone}"><span class="attentionMark"></span><div><strong>${escape(label)}</strong><span>${escape(detail)}</span></div><b>${escape(value)}</b></div>`).join('') : '<div class="emptyState good">No fleet exceptions are currently reported.</div>';
    const events = (state.events || []).slice().sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    pick('#recentActivity').className = 'activityList';
    pick('#recentActivity').innerHTML = events.length ? events.slice(0, 5).map(eventMarkup).join('') : '<div class="emptyState">No audit events have been recorded yet.</div>';
    pick('#activityFeed').className = 'activityList';
    pick('#activityFeed').innerHTML = events.length ? events.map(eventMarkup).join('') : '<div class="emptyState">Activity will appear after inventory, safety, and assignment operations.</div>';
  }

  // ------------------------------------------------------------ filtering

  function activeFilter() { return pick('#inventoryFilter').value; }
  function searchTerm() { return pick('#inventorySearch').value.trim().toLowerCase(); }

  function allowedIds(kind) {
    const filter = activeFilter();
    const map = {
      devices: { devicesWithoutAccounts: 'devicesWithoutAccounts' },
      accounts: { unmatchedAccounts: 'unmatchedAccounts', loggedOutAccounts: 'loggedOutAccounts' },
      proxies: { unusedProxies: 'unusedProxies', proxyFailures: 'proxyFailures' },
      assignments: { blockedAssignments: 'blockedAssignments' }
    };
    const key = map[kind][filter];
    // A filter aimed at another tab must not silently empty this one.
    if (!key) return null;
    return new Set(state.filters[key]);
  }

  const matches = (item, fields) => {
    const term = searchTerm();
    if (!term) return true;
    return fields.some(field => String(field ?? '').toLowerCase().includes(term));
  };

  // ------------------------------------------------------------ panels

  function yn(value, yes = 'yes', no = 'no', empty = 'unknown') {
    if (value === true) return yes;
    if (value === false) return no;
    return empty;
  }

  const eligibleLoginAssignments = () => (state?.assignments || [])
    .filter(assignment => assignment.active !== false && assignment.deviceId);

  const loginAssignmentForDevice = deviceId => eligibleLoginAssignments()
    .find(assignment => Number(assignment.deviceId) === Number(deviceId)) || null;

  const accountForAssignment = assignment => state?.accounts.find(account => account.id === assignment?.accountId) || null;
  const deviceForAssignment = assignment => state?.devices.find(device => device.id === assignment?.deviceId) || null;
  const profileIdentity = assignment => {
    const account = accountForAssignment(assignment);
    const sourceId = account?.externalId ? `${account.externalId} · ` : '';
    const platform = account?.platform || assignment?.accountPlatform || 'account';
    const username = account?.username || assignment?.accountUsername || assignment?.accountLabel?.split('/').slice(1).join('/') || assignment?.accountId || 'unknown';
    return `${sourceId}${platform[0].toUpperCase()}${platform.slice(1)}/${username}`;
  };
  const bindingIdentity = assignment => {
    const account = accountForAssignment(assignment);
    const source = account?.externalId ? `${account.externalId} profile` : `${assignment?.accountPlatform || 'Account'} profile`;
    return `${source} → ReDroid ${assignment?.deviceId || 'unassigned'} → Proxy ${assignment?.proxyId || 'unassigned'}`;
  };

  function clearLoginScreen() {
    screenDimensions = null;
    screenCaptureBinding = null;
    clearTimeout(screenCaptureExpiryTimer);
    pick('#deviceScreen').hidden = true;
    pick('#deviceScreen').removeAttribute('src');
    pick('#deviceScreenEmpty').hidden = false;
    pick('#deviceScreenEmpty').innerHTML = '<strong>Screen unavailable</strong><small>Choose an assignment, then refresh the device screen.</small>';
    pick('#screenLiveDot').classList.add('off');
    pick('#screenObservedAt').textContent = 'No screen captured';
  }

  async function openAssignedDeviceConsole(deviceId) {
    const assignment = loginAssignmentForDevice(deviceId);
    if (!assignment) {
      say('This device needs an active account-profile assignment before its live console can open.');
      return;
    }

    loginAssignmentId = assignment.id;
    clearLoginScreen();
    showView('login');
    renderSupervisedLogin();
    const autoRefresh = pick('#autoRefreshScreen');
    autoRefresh.checked = true;
    clearInterval(screenRefreshTimer);
    screenRefreshTimer = setInterval(() => refreshLoginScreen(true), 30000);
    setLoginStatus('Opening live console', 'The assignment is selected. Capturing a fresh Android screen now.');
    await refreshLoginScreen();
  }

  function renderDevices() {
    const hostById = new Map(state.hosts.map(host => [host.id, host]));
    const allowed = allowedIds('devices');
    const retired = device => device.status === 'retired' || device.provider === 'duoplus' || device.provider === 'ldplayer' || device.provider === 'physical';
    const fleet = (state.fleet || []).filter(device => !allowed || allowed.has(device.id));
    const activeDevices = state.devices.filter(device => !retired(device));
    const retiredDevices = state.devices.filter(retired);
    const assignedDeviceIds = new Set(state.assignments.map(a => a.deviceId).filter(Boolean));

    const board = pick('#fleetBoard');
    if (board) {
      board.classList.remove('loadingState');
      board.innerHTML = fleet.length ? fleet.map(device => {
        const worker = device.worker ? `${device.worker.name}${device.worker.address ? ` (${device.worker.address})` : ''}` : 'unknown worker';
        const consoleAssignment = loginAssignmentForDevice(device.id);
        const profile = consoleAssignment ? profileIdentity(consoleAssignment) : 'Unassigned ReDroid device';
        return `<article class="fleetCard">
          <header>
            <div class="fleetIdentity"><strong>${escape(profile)}</strong>${consoleAssignment ? `<span class="bindingLine">${escape(bindingIdentity(consoleAssignment))}</span>` : ''}<span>ReDroid device ${escape(device.id)} · ${escape(device.displayName)} · Android ${escape(device.androidVersion || 'unknown')}</span></div>
            <span class="tag ${device.status === 'online' ? 'good' : 'bad'}">${escape(device.status)}</span>
            <span class="tag ${device.launchState === 'READY' ? 'good' : (device.launchState === 'BLOCKED' ? 'bad' : 'warn')}">${escape(device.launchState)}</span>
          </header>
          <dl class="fleetMeta">
            <div><dt>GCP worker</dt><dd>${escape(worker)}</dd></div>
            <div><dt>Android / boot</dt><dd>${escape(device.androidVersion || 'unknown')} · boot ${escape(yn(device.bootCompleted, 'complete', 'incomplete'))}</dd></div>
            <div><dt>Container</dt><dd>${escape(device.container?.name || 'unknown')} · ${escape(device.container?.status || 'unknown')}</dd></div>
            <div><dt>ADB bridge</dt><dd>${escape(device.adbSerial || 'none')} · ${escape(device.adbState || device.status)} · ${device.adbBridgeHealthy ? 'healthy' : 'down'}</dd></div>
            <div><dt>Account profile</dt><dd>${escape(consoleAssignment ? profileIdentity(consoleAssignment) : 'unassigned')}</dd></div>
            <div><dt>Proxy</dt><dd>${escape(device.proxy?.display || 'none')}</dd></div>
            <div><dt>Super Proxy</dt><dd>${escape(yn(device.superProxyInstalled, 'installed', 'missing'))}</dd></div>
            <div><dt>Always-on VPN</dt><dd>${escape(yn(device.alwaysOnVpn))}</dd></div>
            <div><dt>Lockdown</dt><dd>${escape(yn(device.lockdown))}</dd></div>
            <div><dt>VPN transport</dt><dd>${escape(yn(device.vpnTransport, 'visible', 'not seen'))}</dd></div>
            <div><dt>Android egress IP</dt><dd>${escape(device.observedExitIp || 'not observed')}</dd></div>
            <div><dt>Last inspection</dt><dd>${escape(relative(device.lastInspection))}</dd></div>
          </dl>
          <div class="fleetActions">
            ${device.adbSerial ? `<button data-inspect-safety="${device.id}"${device.status === 'online' ? '' : ' disabled'}>Inspect</button>
            <button data-restart-device="${escape(device.adbSerial)}"${device.status === 'online' ? '' : ' disabled'}>Restart</button>
            <button data-open-console="${device.id}" class="primary"${consoleAssignment ? ` aria-label="Open Device for ${escape(profileIdentity(consoleAssignment))}" title="Open this assignment in Supervised Login"` : ' disabled aria-disabled="true" title="Assign an active account profile before opening this device."'}>Open Device</button>` : ''}
          </div>
        </article>`;
      }).join('') : '<div class="emptyState">No active ReDroid devices. Register a GCP ReDroid device and sync.</div>';
    }

    const rows = activeDevices
      .filter(device => !allowed || allowed.has(device.id))
      .filter(device => matches(device, [device.displayName, device.adbSerial, device.providerDeviceId, device.provider]));

    pick('#panelDevices').innerHTML = (rows.length ? rows.map(device => {
      const host = device.hostId ? hostById.get(device.hostId) : null;
      const assigned = assignedDeviceIds.has(device.id);
      const safety = device.metadata?.safety;
      const safetyLine = safety
        ? `safety checked ${escape(relative(safety.observedAt))} · boot ${safety.bootCompleted ? 'complete' : 'incomplete'} · Super Proxy ${safety.superProxyInstalled ? 'installed' : 'missing'} · always-on ${safety.alwaysOnVpnPackage === 'com.scheler.superproxy' ? 'yes' : 'no'} · lockdown ${safety.lockdownEnabled ? 'yes' : 'no'} · VPN ${safety.vpnTransportVisible ? 'seen' : 'not seen'} · assignment ${escape(safety.assignmentId ?? 'none')} / proxy ${escape(safety.proxyId ?? 'none')} · Android exit ${escape(safety.observedExitIp || 'not observed')} / assigned exit ${escape(safety.assignedProxyExitIp || 'not verified')} · egress match ${safety.egressMatchesAssignedProxy ? 'yes' : 'no'} · launch verified ${safety.launchVerified ? 'yes' : 'no'}`
        : (device.adbSerial ? 'live safety state has not been inspected' : 'live ADB safety inspection is unavailable for this provider');
      return `<div class="record">
        <div class="recordMain">
          <strong>${escape(device.displayName || device.providerDeviceId)}</strong>
          <span>${escape(device.provider)} · ${escape(device.adbSerial || device.providerDeviceId)}${device.androidVersion ? ` · Android ${escape(device.androidVersion)}` : ''}</span>
          <span>${host ? `host ${escape(host.name)}${host.address ? ` (${escape(host.address)})` : ''}` : 'no host recorded'}${device.dataPath ? ` · data ${escape(device.dataPath)}` : ''} · seen ${escape(relative(device.lastSeenAt))}</span>
          <span>${safetyLine}</span>
        </div>
        <div class="recordSide">
          <span class="tag ${device.status === 'online' ? 'good' : (device.status === 'unknown' ? '' : 'bad')}">${escape(device.status)}</span>
          <span class="tag ${assigned ? 'good' : 'warn'}">${assigned ? 'assigned' : 'unassigned'}</span>
          ${device.adbSerial ? `<button data-inspect-safety="${device.id}"${device.status === 'online' ? '' : ' disabled'}>Inspect safety</button>` : ''}
        </div>
      </div>`;
    }).join('') : emptyMessage('devices'))
      + (retiredDevices.length
        ? `<details class="retiredFold"><summary>Retired legacy devices (${retiredDevices.length})</summary>`
          + retiredDevices.map(device => `<div class="record retired">
              <div class="recordMain"><strong>${escape(device.displayName || device.providerDeviceId)}</strong>
              <span>${escape(device.provider)} · ${escape(device.providerDeviceId)} · source record only — never a live execution phone</span></div>
              <div class="recordSide"><span class="tag">${escape(device.status)}</span></div>
            </div>`).join('')
          + '</details>'
        : '');

    const bindInspect = root => {
      root.querySelectorAll('[data-inspect-safety]').forEach(button => {
        button.onclick = async () => {
          button.disabled = true;
          const original = button.textContent;
          button.textContent = 'Inspecting…';
          try {
            const result = await request(`/api/inventory/devices/${button.dataset.inspectSafety}/safety/inspect`, {});
            const safety = result.safety;
            say(`Safety inspection recorded for assignment ${safety.assignmentId ?? 'none'} and proxy ${safety.proxyId ?? 'none'}: boot ${safety.bootCompleted ? 'complete' : 'incomplete'}, Super Proxy ${safety.superProxyInstalled ? 'installed' : 'missing'}, always-on ${safety.alwaysOnVpnPackage === 'com.scheler.superproxy' ? 'yes' : 'no'}, lockdown ${safety.lockdownEnabled ? 'yes' : 'no'}, VPN ${safety.vpnTransportVisible ? 'seen' : 'not seen'}, Android exit ${safety.observedExitIp || 'not observed'}, assigned exit ${safety.assignedProxyExitIp || 'not verified'}, egress ${safety.egressMatchesAssignedProxy ? 'matched' : 'not matched'}, launch verified ${safety.launchVerified ? 'yes' : 'no'}.`);
            await load();
          } catch (error) {
            say(error.message);
            button.disabled = false;
            button.textContent = original;
          }
        };
      });
    };
    bindInspect(pick('#panelDevices'));
    if (board) {
      bindInspect(board);
      board.querySelectorAll('[data-restart-device]').forEach(button => {
        button.onclick = async () => {
          if (!confirm(`Restart ${button.dataset.restartDevice}? VPN lockdown is left enabled.`)) return;
          try {
            button.disabled = true;
            const result = await request('/api/adb/action', { serial: button.dataset.restartDevice, action: 'reboot' });
            say(result.output || 'Restart requested.');
            await load();
          } catch (error) { say(error.message); button.disabled = false; }
        };
      });
      board.querySelectorAll('[data-open-console]').forEach(button => {
        button.onclick = () => openAssignedDeviceConsole(Number(button.dataset.openConsole));
      });
    }
  }

  function renderAccounts() {
    const allowed = allowedIds('accounts');
    const assignedByAccount = new Map(state.assignments.map(a => [a.accountId, a]));
    const rows = state.accounts
      .filter(account => !allowed || allowed.has(account.id))
      .filter(account => matches(account, [account.username, account.displayName, account.platform]));

    pick('#panelAccounts .panelBody').innerHTML = rows.length ? rows.map(account => {
      const assignment = assignedByAccount.get(account.id);
      // Presence and state only. The API never returns a password or a 2FA seed.
      const credentialTone = CREDENTIAL_TONES[account.credentialState] ?? 'warn';
      const credentialLabel = account.credentialStateLabel
        || CREDENTIAL_FALLBACK_LABELS[account.credentialState]
        || 'Credentials missing';
      const secretDetail = [
        account.hasCredentials ? 'password stored' : 'no password stored',
        account.hasTotp ? '2FA seed stored' : null,
        account.credentialsUpdatedAt ? `updated ${escape(relative(account.credentialsUpdatedAt))}` : null
      ].filter(Boolean).join(' · ');
      // An imported "connected" value is inventory metadata, not proof of an Android
      // login, so it is never styled as success on its own.
      const importedTone = account.androidSessionConfirmed ? 'good' : '';
      return `<div class="record">
        <div class="recordMain">
          <strong>${escape(account.platform)}/${escape(account.username)}</strong>
          <span>${escape(account.displayName || 'no display name')}${account.transport ? ` · ${escape(account.transport)}` : ''} · ${secretDetail}</span>
          <span>${assignment
            ? `device ${escape(assignment.deviceLabel || 'none')} · proxy ${escape(assignment.proxyLabel || 'none')}`
            : 'not assigned to a device or proxy'}</span>
          <span>${account.androidSessionConfirmed
            ? `Android session confirmed ${escape(relative(account.androidSessionConfirmedAt))}`
            : 'no confirmed Android session'}</span>
        </div>
        <div class="recordSide">
          <span class="tag ${credentialTone}">${escape(credentialLabel)}</span>
          <span class="tag ${importedTone}" title="Imported inventory status. Not proof of an Android login.">imported ${escape(account.status)}</span>
          <span class="tag ${assignment ? 'good' : 'warn'}">${assignment ? 'matched' : 'unmatched'}</span>
        </div>
      </div>`;
    }).join('') : emptyMessage('accounts');
  }

  function renderProfiles() {
    const panel = pick('#panelProfiles .panelBody');
    if (!panel) return;
    const profiles = state.profiles || [];
    const accountById = new Map(state.accounts.map(account => [account.id, account]));
    const slots = state.devices.filter(device => device.provider === 'redroid' && device.status === 'online');
    panel.innerHTML = profiles.length ? profiles.map(profile => {
      const account = accountById.get(profile.accountId);
      const loaded = profile.loadedDeviceId ? state.devices.find(device => device.id === profile.loadedDeviceId) : null;
      return `<div class="record">
        <div class="recordMain">
          <strong>${escape(profile.sourceLabel)} · ${escape(account ? `${account.platform}/${account.username}` : `account ${profile.accountId}`)}</strong>
          <span>${profile.archiveRegistered ? 'verified archive registered' : 'archive missing'} · preferred proxy ${escape(profile.preferredProxyId || 'none')} · Android ${escape(profile.preferredAndroid || 'unspecified')}</span>
          <span>${loaded ? `loaded on ReDroid device ${escape(loaded.id)} (${escape(loaded.displayName)})` : 'stored and ready to load into a ReDroid slot'}${profile.lastError ? ` · ${escape(profile.lastError)}` : ''}</span>
        </div>
        <div class="recordSide">
          <span class="tag ${profile.status === 'loaded' ? 'good' : profile.status === 'error' ? 'bad' : 'warn'}">${escape(profile.status)}</span>
          <select data-profile-device="${profile.id}" aria-label="ReDroid slot for ${escape(profile.sourceLabel)}">
            <option value="">Choose slot</option>${slots.map(device => `<option value="${device.id}">Device ${escape(device.id)} · Android ${escape(device.androidVersion || 'unknown')}</option>`).join('')}
          </select>
          <button data-load-profile="${profile.id}" class="primary">Load profile</button>
        </div>
      </div>`;
    }).join('') : '<p class="muted">No recovered account profiles are registered yet.</p>';

    panel.querySelectorAll('[data-load-profile]').forEach(button => {
      button.onclick = async () => {
        const profileId = Number(button.dataset.loadProfile);
        const select = panel.querySelector(`[data-profile-device="${profileId}"]`);
        const deviceId = Number(select?.value);
        if (!deviceId) { say('Choose a ReDroid execution slot first.'); return; }
        if (!confirm('Load this durable account profile into the selected slot? Any existing assignment on that slot will be safely released and audited.')) return;
        button.disabled = true;
        button.textContent = 'Loading…';
        try {
          const result = await request(`/api/inventory/profiles/${profileId}/load`, { deviceId, override: true });
          say(`${result.profile.sourceLabel} loaded on device ${deviceId} and passed the proxy/VPN gate.`);
          await load();
        } catch (error) {
          say(`Profile load failed: ${error.message}`);
          button.disabled = false;
          button.textContent = 'Load profile';
          await load();
        }
      };
    });
  }

  function renderProxies() {
    const allowed = allowedIds('proxies');
    const assignedProxyIds = new Set(state.assignments.map(a => a.proxyId).filter(Boolean));
    const rows = state.proxies
      .filter(proxy => !allowed || allowed.has(proxy.id))
      .filter(proxy => matches(proxy, [proxy.host, proxy.username, proxy.country, proxy.label, String(proxy.port)]));

    pick('#panelProxies .panelBody').innerHTML = rows.length ? rows.map(proxy => {
      const assigned = assignedProxyIds.has(proxy.id);
      const checkTone = proxy.lastCheckResult === 'ok' ? 'good' : (proxy.lastCheckResult === 'failed' ? 'bad' : 'warn');
      return `<div class="record">
        <div class="recordMain">
          <strong>${escape(proxy.display)}</strong>
          <span>${escape(proxy.country || 'no country')}${proxy.metadata?.kind ? ` · ${escape(proxy.metadata.kind)}` : ''} · ${proxy.hasSecret ? 'password stored' : 'no password stored'}</span>
          <span>checked ${escape(relative(proxy.lastCheckedAt))}${proxy.verifiedExitIp ? ` · exit ${escape(proxy.verifiedExitIp)}` : ''}${proxy.lastCheckError ? ` · ${escape(proxy.lastCheckError)}` : ''}</span>
        </div>
        <div class="recordSide">
          <span class="tag ${proxy.status === 'active' ? 'good' : (proxy.status === 'unknown' ? '' : 'bad')}">${escape(proxy.status)}</span>
          <span class="tag ${checkTone}">${escape(proxy.lastCheckResult || 'never checked')}</span>
          <span class="tag ${assigned ? 'good' : 'warn'}">${assigned ? 'in use' : 'unused'}</span>
          <button data-check="${proxy.id}">Check</button>
        </div>
      </div>`;
    }).join('') : emptyMessage('proxies');

    pick('#panelProxies').querySelectorAll('[data-check]').forEach(button => {
      button.onclick = async () => {
        const id = button.dataset.check;
        button.disabled = true;
        const original = button.textContent;
        button.textContent = 'Checking…';
        try {
          const result = await request(`/api/inventory/proxies/${id}/check`, {});
          say(result.check.passed
            ? `Proxy ${id} passed. Exit IP ${result.check.exitIp} in ${result.check.latencyMs}ms.`
            : `Proxy ${id} failed: ${result.check.error}`);
          await load();
        } catch (error) {
          say(error.message);
          button.disabled = false;
          button.textContent = original;
        }
      };
    });
  }

  function renderAssignments() {
    const allowed = allowedIds('assignments');
    const rows = state.assignments
      .filter(assignment => !allowed || allowed.has(assignment.id))
      .filter(assignment => matches(assignment, [assignment.accountLabel, assignment.deviceLabel, assignment.proxyLabel]));

    pick('#panelAssignments .panelBody').innerHTML = rows.length ? rows.map(assignment => {
      const launch = SOCIAL_LAUNCH[assignment.accountPlatform];
      const device = deviceForAssignment(assignment);
      return `<div class="record">
        <div class="recordMain">
          <strong>${escape(profileIdentity(assignment))}</strong>
          <span class="bindingLine">${escape(bindingIdentity(assignment))}</span>
          <span>ReDroid device ${escape(assignment.deviceId || 'none')} · ${escape(assignment.deviceLabel || 'unnamed')} · Android ${escape(device?.androidVersion || 'unknown')}</span>
          ${(assignment.blockers || []).length
            ? `<ul class="blockers">${assignment.blockers.map(reason => `<li>${escape(reason)}</li>`).join('')}</ul>`
            : (assignment.launchState === 'READY' ? '<span>All authoritative launch checks passed.</span>' : '<span>Launch is blocked; no blocker detail was returned.</span>')}
        </div>
        <div class="recordSide">
          <span class="tag ${assignment.launchState === 'READY' ? 'good' : 'bad'}">${escape(assignment.launchState)}</span>
          ${assignment.deviceId ? `<button data-open-assignment-device="${assignment.deviceId}" class="primary" aria-label="Open Device for ${escape(profileIdentity(assignment))}">Open Device</button>` : ''}
          ${launch && assignment.deviceId ? `<button
            data-launch-device="${assignment.deviceId}"
            data-launch-package="${escape(launch.packageName)}"
            data-launch-label="${escape(launch.label)}"
            class="${assignment.launchState === 'READY' ? 'primary' : 'ghost'}"
            title="The server re-checks credentials, assignment, VPN lockdown, proxy health, and Android egress before launch."
          >${escape(launch.label)}</button>` : ''}
          <button data-release="${assignment.id}" class="danger">Release</button>
        </div>
      </div>`;
    }).join('') : emptyMessage('assignments');

    pick('#panelAssignments').querySelectorAll('[data-launch-package]').forEach(button => {
      button.onclick = async () => {
        const label = button.dataset.launchLabel || 'Launch app';
        if (!confirm(`${label} through the assignment-bound server gate? A fresh safety inspection runs before any launch.`)) return;
        button.disabled = true;
        const original = button.textContent;
        button.textContent = 'Checking gate…';
        try {
          const result = await request(
            `/api/inventory/devices/${button.dataset.launchDevice}/apps/${button.dataset.launchPackage}/launch`,
            {}
          );
          say(`${label} authorized and started through assignment ${result.assignmentId}.`);
          await load();
        } catch (error) {
          const blockers = error.payload?.blockers || [];
          say(blockers.length ? `Launch blocked: ${blockers.join(' ')}` : error.message);
          button.disabled = false;
          button.textContent = original;
          await load();
        }
      };
    });

    pick('#panelAssignments').querySelectorAll('[data-open-assignment-device]').forEach(button => {
      button.onclick = () => openAssignedDeviceConsole(Number(button.dataset.openAssignmentDevice));
    });

    pick('#panelAssignments').querySelectorAll('[data-release]').forEach(button => {
      button.onclick = async () => {
        if (!confirm('Release this assignment? The device and proxy become free to reassign.')) return;
        try {
          await request(`/api/inventory/assignments/${button.dataset.release}`, null, 'DELETE');
          say('Assignment released.');
          await load();
        } catch (error) { say(error.message); }
      };
    });
  }

  function emptyMessage(kind) {
    const filtered = activeFilter() !== 'all' || searchTerm();
    return `<p class="muted">${filtered
      ? `No ${kind} match this filter or search.`
      : `No ${kind} yet. ${kind === 'devices' ? 'Choose Sync live devices.' : `Use the import button to add ${kind}.`}`}</p>`;
  }

  function renderHistorical() {
    const panel = pick('#panelHistorical .panelBody');
    if (!panel) return;
    const rows = state.historicalAssignments || [];
    panel.innerHTML = rows.length ? rows.map(assignment => `<div class="record retired">
      <div class="recordMain">
        <strong>Assignment ${escape(assignment.id)}</strong>
        <span>account ${escape(assignment.accountId)} · device ${escape(assignment.deviceId || 'none')} · proxy ${escape(assignment.proxyId || 'none')}</span>
        <span>Source record only — never a live execution phone. Archived and excluded from fleet capacity.</span>
      </div>
      <div class="recordSide"><span class="tag">archived</span></div>
    </div>`).join('') : '<p class="muted">No historical DuoPlus assignments are archived.</p>';
  }

  function renderAssignPickers() {
    const assignedAccounts = new Set(state.assignments.map(a => a.accountId));
    const assignedDevices = new Set(state.assignments.map(a => a.deviceId).filter(Boolean));
    const assignedProxies = new Set(state.assignments.map(a => a.proxyId).filter(Boolean));

    pick('#assignAccount').innerHTML = '<option value="">Choose an account</option>' + state.accounts
      .map(account => `<option value="${account.id}">${escape(account.platform)}/${escape(account.username)}${assignedAccounts.has(account.id) ? ' (already assigned)' : ''}</option>`)
      .join('');
    pick('#assignDevice').innerHTML = '<option value="">No device</option>' + state.devices
      .filter(device => device.provider === 'redroid' && device.status !== 'retired')
      .map(device => `<option value="${device.id}">${escape(device.displayName || device.providerDeviceId)} · ${escape(device.provider)}${assignedDevices.has(device.id) ? ' (in use)' : ''}</option>`)
      .join('');
    pick('#assignProxy').innerHTML = '<option value="">No proxy</option>' + state.proxies
      .map(proxy => `<option value="${proxy.id}">${escape(proxy.display)}${assignedProxies.has(proxy.id) ? ' (in use)' : ''}</option>`)
      .join('');
  }

  function renderTab() {
    ['devices', 'accounts', 'proxies', 'assignments'].forEach(name => {
      const panel = pick(`#panel${name[0].toUpperCase()}${name.slice(1)}`);
      const button = document.querySelector(`.tab[data-tab="${name}"]`);
      const on = name === tab;
      panel.hidden = !on;
      button.classList.toggle('on', on);
      button.setAttribute('aria-selected', String(on));
    });
  }

  function render() {
    if (!state) return;
    renderCounts();
    renderOverview();
    renderDevices();
    renderAccounts();
    renderProfiles();
    renderProxies();
    renderAssignments();
    renderHistorical();
    renderAssignPickers();
    renderSupervisedLogin();
    renderTab();
  }

  // ------------------------------------------------------------ supervised login

  const selectedLoginAssignment = () => state?.assignments.find(item => item.id === loginAssignmentId) || null;
  const loginAccount = assignment => state?.accounts.find(item => item.id === assignment?.accountId) || null;
  const loginDevice = assignment => state?.devices.find(item => item.id === assignment?.deviceId) || null;
  const loginProxy = assignment => state?.proxies.find(item => item.id === assignment?.proxyId) || null;
  const loginPackage = assignment => SOCIAL_LAUNCH[assignment?.accountPlatform]?.packageName || null;

  function setLoginStatus(title, detail, tone = '') {
    const node = pick('#loginWorkflowStatus');
    node.className = `workflowStatus ${tone}`;
    node.innerHTML = `<span class="eventDot ${tone === 'good' ? 'good' : tone === 'bad' ? 'bad' : ''}"></span><div><strong>${escape(title)}</strong><span>${escape(detail)}</span></div>`;
  }

  function setLoginBusy(button, busy, label) {
    button.disabled = busy;
    if (label) button.textContent = busy ? 'Working…' : label;
  }

  function renderSupervisedLogin() {
    const select = pick('#loginAssignment');
    const eligible = eligibleLoginAssignments();
    select.innerHTML = '<option value="">Choose an assignment</option>' + eligible.map(assignment =>
      `<option value="${assignment.id}">${escape(assignment.accountPlatform)} · ${escape(assignment.accountUsername || `account ${assignment.accountId}`)} · device ${escape(assignment.deviceId)}</option>`).join('');
    if (loginAssignmentId && eligible.some(item => item.id === loginAssignmentId)) select.value = String(loginAssignmentId);
    else if (loginAssignmentId) loginAssignmentId = null;

    const assignment = selectedLoginAssignment();
    const account = loginAccount(assignment);
    const device = loginDevice(assignment);
    const proxy = loginProxy(assignment);
    const hasSelection = Boolean(assignment && account && device);
    const credentialState = account?.credentialState || 'credentials_missing';
    const confirmed = credentialState === 'android_session_confirmed' || Boolean(account?.androidSessionConfirmedAt);
    const hasCredentials = Boolean(account?.hasCredentials || account?.hasPassword || credentialState !== 'credentials_missing');
    const proxyOk = proxy?.lastCheckResult === 'ok';
    const safety = device?.safety || {};
    const safetyOk = Boolean(safety.launchVerified || (safety.lockdownEnabled && safety.vpnTransportVisible && safety.egressMatchesAssignedProxy));
    const blockers = assignment?.blockers || [];
    const packageMissing = blockers.some(reason => /not installed|package.*missing/i.test(reason));
    const packageOk = hasSelection && Boolean(loginPackage(assignment)) && !packageMissing;
    const ready = assignment?.launchState === 'READY';
    const freshScreen = Boolean(screenCaptureBinding
      && screenCaptureBinding.assignmentId === assignment?.id
      && screenCaptureBinding.deviceId === assignment?.deviceId
      && Date.now() - screenCaptureBinding.capturedAt < 60000);

    pick('#loginAssignmentSummary').innerHTML = hasSelection
      ? `<strong>${escape(account.platform)}/${escape(account.username)}</strong><span>Device ${escape(device.displayName || device.providerDeviceId)} · Proxy ${escape(proxy?.display || proxy?.id || 'not assigned')}</span>`
      : 'Select an assignment to bind every action to one account, device, and proxy.';

    const steps = [
      ['Assigned account', Boolean(account), account ? `${account.platform}/${account.username}` : 'Missing'],
      ['Proxy check', proxyOk, proxyOk ? `exit ${proxy.verifiedExitIp || 'verified'}` : 'Run proxy check'],
      ['Android safety', safetyOk, safetyOk ? 'lockdown and egress verified' : 'Inspect safety'],
      ['Package installed', packageOk, packageOk ? `${assignment.accountPlatform} available` : 'App unavailable'],
      ['Credentials stored', hasCredentials, hasCredentials ? 'write-only secret present' : 'Add credentials'],
      ['Android session', confirmed, confirmed ? 'operator confirmed' : 'Not confirmed']
    ];
    pick('#loginReadinessRail').innerHTML = hasSelection ? steps.map(([label, pass, detail], index) =>
      `<div class="loginRailStep ${pass ? 'pass' : 'fail'}"><span class="loginRailIndex">${pass ? '✓' : index + 1}</span><div><strong>${escape(label)}</strong><span>${escape(detail)}</span></div></div>`).join('')
      : '<div class="emptyState">Choose an assignment to inspect readiness.</div>';
    pick('#loginBlockers').className = `loginBlockers ${ready ? 'good' : 'bad'}`;
    pick('#loginBlockers').innerHTML = ready
      ? '<strong>Launch gate ready.</strong><span>The server will re-check every condition before launch.</span>'
      : `<strong>${hasSelection ? 'Launch remains blocked.' : 'No assignment selected.'}</strong>${hasSelection ? `<ul>${blockers.map(reason => `<li>${escape(reason)}</li>`).join('') || '<li>Complete the unfinished readiness steps.</li>'}</ul>` : ''}`;

    for (const id of ['loginPassword', 'loginTotp', 'clearCredentialsForm', 'saveCredentials', 'refreshScreen', 'autoRefreshScreen', 'loginWake', 'loginBack', 'loginHome', 'loginTextInput', 'sendLoginText', 'loginProxyCheck', 'loginSafetyInspect', 'markVerificationRequired', 'rejectAndroidSession']) pick(`#${id}`).disabled = !hasSelection;
    pick('#confirmAndroidSession').disabled = !hasSelection || !freshScreen;
    pick('#confirmAndroidSession').title = freshScreen ? 'Confirm only after visually verifying the logged-in Android session.' : 'Refresh the live screen before confirming an authenticated session.';
    pick('#fillLoginUsername').disabled = !hasSelection;
    pick('#fillLoginPassword').disabled = !hasSelection || !account?.hasCredentials;
    pick('#fillLoginTotp').disabled = !hasSelection || !account?.hasTotp;
    pick('#loginGatedLaunch').disabled = !hasSelection || !loginPackage(assignment);
    pick('#deviceViewport').disabled = !hasSelection || !screenDimensions;
    pick('#credentialState').className = `tag ${CREDENTIAL_TONES[credentialState] || ''}`;
    pick('#credentialState').textContent = account?.credentialStateLabel || CREDENTIAL_FALLBACK_LABELS[credentialState] || 'Credentials missing';
    pick('#loginGateState').className = `tag ${ready ? 'good' : 'bad'}`;
    pick('#loginGateState').textContent = ready ? 'READY' : hasSelection ? 'BLOCKED' : 'WAITING';
    pick('#loginOverallState').className = `tag ${ready ? 'good' : hasSelection ? 'bad' : 'warn'}`;
    pick('#loginOverallState').textContent = ready ? 'Session ready' : hasSelection ? 'Operator action required' : 'Choose assignment';
    pick('#loginGatedLaunch').textContent = `3. ${SOCIAL_LAUNCH[assignment?.accountPlatform]?.label || 'Gated launch'}`;
    pick('#loginGatedLaunch').className = ready ? 'primary' : 'ghost';
  }

  async function refreshLoginScreen(quiet = false) {
    const assignment = selectedLoginAssignment();
    if (!assignment?.deviceId) return;
    if (screenRefreshInFlight) return;
    screenRefreshInFlight = true;
    const button = pick('#refreshScreen');
    if (!quiet) setLoginBusy(button, true, 'Refresh screen');
    try {
      const result = await request(`/api/inventory/devices/${assignment.deviceId}/screen`, null, 'GET');
      screenDimensions = { width: Number(result.width), height: Number(result.height) };
      screenCaptureBinding = { assignmentId: assignment.id, deviceId: assignment.deviceId, capturedAt: Date.now() };
      clearTimeout(screenCaptureExpiryTimer);
      screenCaptureExpiryTimer = setTimeout(() => renderSupervisedLogin(), 60000);
      const image = pick('#deviceScreen');
      image.src = `data:${result.mimeType || 'image/png'};base64,${result.imageBase64}`;
      image.hidden = false;
      pick('#deviceScreenEmpty').hidden = true;
      pick('#deviceViewport').disabled = false;
      pick('#screenLiveDot').classList.remove('off');
      pick('#screenObservedAt').textContent = `Captured ${relative(result.observedAt)}`;
      renderSupervisedLogin();
      if (!quiet) setLoginStatus('Screen refreshed', 'Click the image to tap, or continue the sign-in manually.', 'good');
    } catch (error) {
      screenDimensions = null;
      screenCaptureBinding = null;
      clearTimeout(screenCaptureExpiryTimer);
      pick('#deviceScreen').hidden = true;
      pick('#deviceScreen').removeAttribute('src');
      pick('#deviceScreenEmpty').hidden = false;
      pick('#deviceScreenEmpty').innerHTML = `<strong>Screen temporarily unavailable</strong><small>${escape(error.message)} Selected assignment retained. Use Refresh screen to retry.</small>`;
      pick('#screenLiveDot').classList.add('off');
      renderSupervisedLogin();
      if (!quiet) setLoginStatus('Screen unavailable', error.message, 'bad');
    } finally {
      screenRefreshInFlight = false;
      if (!quiet) setLoginBusy(button, false, 'Refresh screen');
    }
  }

  async function loginInput(action, extra = {}) {
    const assignment = selectedLoginAssignment();
    if (!assignment?.deviceId) return;
    await request(`/api/inventory/devices/${assignment.deviceId}/input`, { action, ...extra });
  }

  pick('#loginAssignment').onchange = event => {
    loginAssignmentId = Number(event.target.value) || null;
    clearInterval(screenRefreshTimer);
    screenRefreshTimer = null;
    pick('#autoRefreshScreen').checked = false;
    clearLoginScreen();
    renderSupervisedLogin();
    setLoginStatus(loginAssignmentId ? 'Assignment selected' : 'Waiting for an assignment', loginAssignmentId ? 'Refresh the screen and work through the readiness rail.' : 'The next safe action will appear here.');
  };
  pick('#refreshScreen').onclick = () => refreshLoginScreen();
  pick('#autoRefreshScreen').onchange = event => {
    clearInterval(screenRefreshTimer);
    screenRefreshTimer = event.target.checked ? setInterval(() => refreshLoginScreen(true), 30000) : null;
    setLoginStatus(event.target.checked ? 'Auto refresh enabled' : 'Auto refresh stopped', event.target.checked ? 'The device image updates every thirty seconds without overlapping captures.' : 'Use Refresh screen for a new capture.');
  };
  // Pointer geometry for the live screen. The image is letterboxed to fit, so a
  // click has to be scaled back into Android's own coordinate space.
  function viewportPoint(event) {
    const image = pick('#deviceScreen');
    const rect = image.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    if (event.clientX < rect.left || event.clientX > rect.right) return null;
    if (event.clientY < rect.top || event.clientY > rect.bottom) return null;
    return {
      x: Math.round((event.clientX - rect.left) / rect.width * screenDimensions.width),
      y: Math.round((event.clientY - rect.top) / rect.height * screenDimensions.height),
      localX: event.clientX - rect.left,
      localY: event.clientY - rect.top
    };
  }

  // A press that moves is a swipe, a press that does not is a tap. Without this the
  // console could only tap, so feeds could not be scrolled and nothing could be
  // dragged. The threshold is in Android pixels so it behaves the same at any
  // display size.
  const DRAG_THRESHOLD_PX = 24;
  let dragOrigin = null;

  // Browsers start a native image drag on mousedown, which swallows pointerup and
  // would make every swipe silently do nothing.
  pick('#deviceScreen').ondragstart = () => false;

  pick('#deviceViewport').onpointerdown = event => {
    if (!screenDimensions) return;
    const point = viewportPoint(event);
    if (!point) return;
    dragOrigin = { ...point, at: Date.now() };
    pick('#deviceViewport').setPointerCapture?.(event.pointerId);
  };

  pick('#deviceViewport').onpointercancel = () => { dragOrigin = null; };

  pick('#deviceViewport').onpointerup = async event => {
    if (!screenDimensions || !dragOrigin) return;
    const start = dragOrigin;
    dragOrigin = null;
    pick('#deviceViewport').releasePointerCapture?.(event.pointerId);
    const end = viewportPoint(event) || start;
    const travelled = Math.hypot(end.x - start.x, end.y - start.y);

    if (travelled < DRAG_THRESHOLD_PX) {
      const marker = pick('#tapMarker');
      marker.style.left = `${start.localX}px`; marker.style.top = `${start.localY}px`; marker.classList.add('show');
      setTimeout(() => marker.classList.remove('show'), 450);
      try { await loginInput('tap', { x: start.x, y: start.y }); setLoginStatus('Tap sent', `Android coordinate ${start.x}, ${start.y}.`, 'good'); setTimeout(() => refreshLoginScreen(true), 450); }
      catch (error) { setLoginStatus('Tap failed', error.message, 'bad'); }
      return;
    }

    // Match the gesture's real duration so Android reads a flick as a flick and a
    // slow drag as a drag; a fixed duration turns every swipe into the same fling.
    const durationMs = Math.min(Math.max(Date.now() - start.at, 60), 1200);
    try {
      await loginInput('swipe', { x1: start.x, y1: start.y, x2: end.x, y2: end.y, durationMs });
      setLoginStatus('Swipe sent', `${start.x}, ${start.y} to ${end.x}, ${end.y} over ${durationMs}ms.`, 'good');
      setTimeout(() => refreshLoginScreen(true), 600);
    } catch (error) { setLoginStatus('Swipe failed', error.message, 'bad'); }
  };
  for (const [id, action] of [['loginWake', 'wake'], ['loginBack', 'back'], ['loginHome', 'home']]) pick(`#${id}`).onclick = async () => {
    try { await loginInput(action); setLoginStatus(`${action[0].toUpperCase()}${action.slice(1)} sent`, 'The command was sent to the selected device.', 'good'); setTimeout(() => refreshLoginScreen(true), 400); }
    catch (error) { setLoginStatus('Device command failed', error.message, 'bad'); }
  };
  pick('#sendLoginText').onclick = async () => {
    const input = pick('#loginTextInput'); if (!input.value) return;
    try { await loginInput('text', { text: input.value }); input.value = ''; setLoginStatus('Text sent', 'The local entry field was cleared.', 'good'); setTimeout(() => refreshLoginScreen(true), 400); }
    catch (error) { setLoginStatus('Text entry failed', error.message, 'bad'); }
  };
  pick('#clearCredentialsForm').onclick = () => { pick('#loginPassword').value = ''; pick('#loginTotp').value = ''; setLoginStatus('Credential form cleared', 'No stored credential was changed.'); };
  pick('#credentialForm').onsubmit = async event => {
    event.preventDefault(); const assignment = selectedLoginAssignment(); const account = loginAccount(assignment);
    if (!account || !pick('#loginPassword').value) return setLoginStatus('Password required', 'Enter the account password before saving.', 'bad');
    const button = pick('#saveCredentials'); setLoginBusy(button, true, 'Save / rotate credentials');
    try {
      await request(`/api/inventory/accounts/${account.id}/credentials`, { password: pick('#loginPassword').value, totp: pick('#loginTotp').value }, 'PUT');
      pick('#loginPassword').value = ''; pick('#loginTotp').value = '';
      setLoginStatus('Credentials stored', 'The write-only fields were cleared immediately.', 'good'); await load();
    } catch (error) { setLoginStatus('Credential save failed', error.message, 'bad'); }
    finally { setLoginBusy(button, false, 'Save / rotate credentials'); }
  };

  async function typeStoredCredential(field, buttonId, label) {
    const assignment = selectedLoginAssignment();
    const account = loginAccount(assignment);
    if (!account) return;
    const button = pick(`#${buttonId}`);
    setLoginBusy(button, true, label);
    try {
      await request(`/api/inventory/accounts/${account.id}/credentials/type`, { field });
      setLoginStatus(`${label} sent`, 'The server typed the stored value into the focused Android field without returning it to this page.', 'good');
      setTimeout(() => refreshLoginScreen(true), 350);
    } catch (error) {
      setLoginStatus(`${label} failed`, `${error.message} Focus the correct Android field before trying again.`, 'bad');
    } finally {
      setLoginBusy(button, false, label);
    }
  }
  pick('#fillLoginUsername').onclick = () => typeStoredCredential('username', 'fillLoginUsername', 'Fill username');
  pick('#fillLoginPassword').onclick = () => typeStoredCredential('password', 'fillLoginPassword', 'Fill password');
  pick('#fillLoginTotp').onclick = () => typeStoredCredential('totp', 'fillLoginTotp', 'Fill current 2FA');

  async function runLoginOperation(buttonId, title, operation, finalLabel = title) {
    const button = pick(`#${buttonId}`); setLoginBusy(button, true, finalLabel);
    try { await operation(); setLoginStatus(title, 'Operation completed and was recorded in activity.', 'good'); await load(); }
    catch (error) { setLoginStatus(`${title} failed`, error.message, 'bad'); }
    finally { setLoginBusy(button, false, finalLabel); }
  }
  pick('#loginProxyCheck').onclick = () => { const a = selectedLoginAssignment(); runLoginOperation('loginProxyCheck', 'Proxy refreshed', () => request(`/api/inventory/proxies/${a.proxyId}/check`, {}), '1. Refresh proxy'); };
  pick('#loginSafetyInspect').onclick = () => { const a = selectedLoginAssignment(); runLoginOperation('loginSafetyInspect', 'Safety inspected', () => request(`/api/inventory/devices/${a.deviceId}/safety/inspect`, {}), '2. Inspect safety'); };
  pick('#loginGatedLaunch').onclick = () => { const a = selectedLoginAssignment(); const app = SOCIAL_LAUNCH[a.accountPlatform]; runLoginOperation('loginGatedLaunch', `${app.label} requested`, () => request(`/api/inventory/devices/${a.deviceId}/apps/${app.packageName}/launch`, {}), `3. ${app.label}`); };
  pick('#markVerificationRequired').onclick = () => { const a = selectedLoginAssignment(); runLoginOperation('markVerificationRequired', 'Verification required recorded', () => request(`/api/inventory/accounts/${a.accountId}/session/verification-required`, {}), 'Mark verification required'); };
  pick('#confirmAndroidSession').onclick = () => { const a = selectedLoginAssignment(); if (!confirm('Confirm only if the Android screen visibly shows the assigned account fully logged in. Continue?')) return; runLoginOperation('confirmAndroidSession', 'Authenticated Android session confirmed', () => request(`/api/inventory/accounts/${a.accountId}/session/confirm`, {}), 'Confirm authenticated session'); };
  pick('#rejectAndroidSession').onclick = () => { const a = selectedLoginAssignment(); if (!confirm('Reject and clear the stored Android session confirmation?')) return; runLoginOperation('rejectAndroidSession', 'Session confirmation cleared', () => request(`/api/inventory/accounts/${a.accountId}/session`, null, 'DELETE'), 'Reject / clear confirmation'); };

  async function load() {
    try {
      state = await request('/api/inventory', null, 'GET');
      render();
      say(`Inventory updated ${new Date(state.generatedAt).toLocaleTimeString()}. `
        + `${state.counts.devices.total} devices, ${state.counts.accounts.total} accounts, `
        + `${state.counts.proxies.total} proxies, ${state.counts.assignments.active} active assignments.`);
    } catch (error) {
      say(`Inventory could not load: ${error.message}`);
    }
  }

  // ------------------------------------------------------------ importer

  function openImporter(mode) {
    importMode = mode;
    previewReady = false;
    const isProxy = mode === 'proxies';
    pick('#importTitle').textContent = isProxy ? 'Import proxies' : 'Import accounts';
    pick('#importTemplateTitle').textContent = isProxy ? 'Start with the proxy template' : 'Start with the account template';
    pick('#importTemplateDescription').textContent = isProxy
      ? 'Fill in type, address, port, username, and password using the prepared columns.'
      : 'Fill in platform, username, password, and optional 2FA seed using the prepared columns.';
    pick('#importTemplateDownload').href = isProxy
      ? '/templates/RealOmni_Proxy_Import_Template.xlsx'
      : '/templates/RealOmni_Account_Import_Template.xlsx';
    pick('#importTemplateDownload').setAttribute('aria-label', isProxy
      ? 'Download proxy import template as an Excel workbook'
      : 'Download account import template as an Excel workbook');
    pick('#secureImportNote').innerHTML = isProxy
      ? '<strong>Secrets stay private.</strong> Proxy passwords are write-only, encrypted on import, and never returned in preview.'
      : '<strong>Secrets stay private.</strong> Passwords and 2FA seeds are write-only, encrypted on import, and never returned in preview.';
    pick('#importHint').textContent = isProxy
      ? 'Choose an Excel or CSV file, or paste proxy rows. Preview first: duplicates and unreadable lines are listed before anything is saved.'
      : 'Choose an Excel or CSV file, or paste account rows. Preview first. Accounts are matched on platform plus username, ignoring case and a leading @.';
    pick('#importText').placeholder = isProxy
      ? 'host:port:user:pass\nprotocol://user:pass@host:port\nhost:port'
      : 'instagram,warm_account_one\ntiktok,warm_account_two';
    pick('#protocolField').hidden = !isProxy;
    pick('#platformField').hidden = isProxy;
    pick('#importText').value = '';
    pick('#importFile').value = '';
    importFilePayload = null;
    pick('#commitImport').disabled = true;
    pick('#importResult').className = 'plan empty';
    pick('#importResult').textContent = 'The preview will list new rows, existing rows, duplicates, and any line that cannot be read.';
    pick('#importDialog').showModal();
  }

  function importPayload(commit) {
    const payload = { text: pick('#importText').value, commit };
    if (importFilePayload) Object.assign(payload, importFilePayload);
    if (importMode === 'proxies') payload.defaultProtocol = pick('#importProtocol').value;
    else if (pick('#importPlatform').value) payload.defaultPlatform = pick('#importPlatform').value;
    return payload;
  }

  function describeRow(row) {
    if (importMode === 'proxies') {
      return `${escape(row.proxy.display)} · ${row.proxy.hasSecret ? 'password stored' : 'no password'}${row.proxy.country ? ` · ${escape(row.proxy.country)}` : ''}`;
    }
    return `${escape(row.account.platform)}/${escape(row.account.username)}${row.account.displayName ? ` · ${escape(row.account.displayName)}` : ''}`;
  }

  function renderImportResult(result, committed) {
    const summary = result.summary || {};
    const target = pick('#importResult');
    const parts = [];

    parts.push(`<p><strong>${committed ? 'Imported.' : 'Preview only. Nothing has been saved.'}</strong> `
      + `${summary.total ?? 0} rows read · ${summary.valid ?? 0} readable · ${summary.new ?? 0} new · `
      + `${summary.existing ?? 0} already in Omni · ${summary.duplicateInFile ?? 0} repeated in this file · `
      + `${summary.invalid ?? 0} unreadable · ${summary.skipped ?? 0} skipped</p>`);

    if (committed && result.written) {
      parts.push(`<p class="good">Created ${result.written.created}, updated ${result.written.updated}, unchanged ${result.written.unchanged}.</p>`);
    }
    if (result.invalidRows?.length) {
      parts.push('<p class="bad">Lines that could not be read:</p><ul class="blockers">'
        + result.invalidRows.map(row => `<li>Line ${row.lineNumber}: ${escape(row.errors.join(' '))}</li>`).join('')
        + '</ul>');
    }
    if (result.duplicateGroups?.length) {
      parts.push('<p class="warn">Repeated in this file (only the first is saved):</p><ul class="blockers">'
        + result.duplicateGroups.map(group => `<li>Lines ${group.lineNumbers.join(', ')}</li>`).join('')
        + '</ul>');
    }
    if (result.skippedRows?.length) {
      parts.push(`<p class="muted">${result.skippedRows.length} row(s) skipped: `
        + `${escape(result.skippedRows.slice(0, 3).map(row => `line ${row.lineNumber}`).join(', '))}`
        + `${result.skippedRows.length > 3 ? '…' : ''}</p>`);
    }
    if (result.rows?.length) {
      const shown = result.rows.slice(0, 60);
      parts.push('<div class="previewRows">' + shown.map(row =>
        `<div class="previewRow"><span class="tag ${row.action === 'new' ? 'good' : (row.action === 'existing' ? '' : 'warn')}">${escape(row.action)}</span>`
        + `<span>Line ${row.lineNumber}: ${describeRow(row)}</span></div>`).join('')
        + (result.rows.length > shown.length ? `<p class="muted">…and ${result.rows.length - shown.length} more.</p>` : '')
        + '</div>');
    }

    target.className = 'plan';
    target.innerHTML = parts.join('');
  }

  // ------------------------------------------------------------ wiring

  document.querySelectorAll('.tab').forEach(button => {
    button.onclick = () => { tab = button.dataset.tab; renderTab(); };
  });
  pick('#inventoryFilter').onchange = render;
  pick('#inventorySearch').oninput = render;
  pick('#refreshInventory').onclick = load;

  pick('#syncDevices').onclick = async () => {
    const button = pick('#syncDevices');
    button.disabled = true;
    say('Reading live devices…');
    try {
      const result = await request('/api/inventory/devices/sync', {});
      state = result.inventory;
      render();
      const summary = result.summary;
      say(`Sync finished. ${summary.devicesCreated} new, ${summary.devicesUpdated} updated, `
        + `${summary.devicesUnchanged} unchanged, ${summary.markedOffline} marked offline, `
        + `${summary.hostsCreated} new host(s).`);
    } catch (error) {
      say(`Sync failed: ${error.message}`);
    } finally {
      button.disabled = false;
    }
  };

  pick('#importProxies').onclick = () => openImporter('proxies');
  pick('#importAccounts').onclick = () => openImporter('accounts');
  pick('#closeImport').onclick = event => { event.preventDefault(); pick('#importDialog').close(); };

  pick('#importFile').onchange = async event => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.name.toLowerCase().endsWith('.xlsx')) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = '';
      const chunkSize = 0x8000;
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
      }
      importFilePayload = { fileName: file.name, fileBase64: btoa(binary) };
      pick('#importText').value = '';
    } else {
      importFilePayload = null;
      pick('#importText').value = await file.text();
    }
    previewReady = false;
    pick('#commitImport').disabled = true;
    say(`Loaded ${file.name}. Choose Preview.`);
  };

  pick('#importText').oninput = () => {
    importFilePayload = null;
    pick('#importFile').value = '';
    previewReady = false;
    pick('#commitImport').disabled = true;
  };

  pick('#previewImport').onclick = async event => {
    event.preventDefault();
    const endpoint = `/api/inventory/${importMode}/import`;
    try {
      const result = await request(endpoint, importPayload(false));
      renderImportResult(result, false);
      previewReady = result.summary.valid > 0 && result.summary.invalid === 0;
      pick('#commitImport').disabled = !previewReady;
      if (result.summary.invalid > 0) {
        pick('#importResult').insertAdjacentHTML('afterbegin',
          '<p class="bad">Fix the lines listed below before importing. A file with unreadable lines is never partly saved.</p>');
      }
    } catch (error) {
      pick('#importResult').className = 'plan';
      pick('#importResult').innerHTML = `<p class="bad">${escape(error.message)}</p>`
        + (error.payload?.invalidRows?.length
          ? '<ul class="blockers">' + error.payload.invalidRows.map(row =>
            `<li>Line ${row.lineNumber}: ${escape(row.errors.join(' '))}</li>`).join('') + '</ul>'
          : '');
      pick('#commitImport').disabled = true;
    }
  };

  pick('#commitImport').onclick = async event => {
    event.preventDefault();
    if (!previewReady) return;
    const endpoint = `/api/inventory/${importMode}/import`;
    try {
      const result = await request(endpoint, importPayload(true));
      renderImportResult(result, true);
      pick('#commitImport').disabled = true;
      previewReady = false;
      await load();
    } catch (error) {
      pick('#importResult').className = 'plan';
      pick('#importResult').innerHTML = `<p class="bad">${escape(error.message)} Nothing was saved.</p>`;
    }
  };

  pick('#createAssignment').onclick = async () => {
    const accountId = pick('#assignAccount').value;
    if (!accountId) return say('Choose an account first.');
    const deviceId = pick('#assignDevice').value || null;
    const proxyId = pick('#assignProxy').value || null;
    if (!deviceId && !proxyId) return say('Choose a device, a proxy, or both.');

    const override = pick('#assignOverride').checked;
    if (override && !confirm('Override assignment conflicts? Existing links will be released and the change will be recorded in the audit trail.')) return;
    try {
      const result = await request('/api/inventory/assignments', { accountId, deviceId, proxyId, override });
      say(result.overrode?.length
        ? `Assigned. Released ${result.overrode.length} previous assignment(s); the change is in the audit trail.`
        : 'Assigned.');
      pick('#assignOverride').checked = false;
      await load();
    } catch (error) {
      if (error.status === 409) {
        const conflicts = (error.payload.conflicts || [])
          .map(conflict => `${conflict.accountLabel}: ${conflict.reasons.join('; ')}`)
          .join(' | ');
        say(`Blocked (409). ${conflicts}. Tick "Override an existing assignment" to reassign.`);
        return;
      }
      say(error.message);
    }
  };

  load();
})();
