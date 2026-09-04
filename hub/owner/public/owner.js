'use strict';

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const state = {
  user: null,
  csrf: null,
  expiresAt: null,
  overview: null,
  selectedConnectorId: null,
  selectedDevice: null,
  pendingJobId: null,
  oneTimeSecret: null,
  refreshTimer: null
};

const CAPABILITY_LABELS = {
  view: ['View room', 'Status, connectors, jobs, and audit'],
  home_lab: ['Home lab', 'See private machines and devices'],
  device_control: ['Device control', 'Capture, wake, Home, and Back'],
  recovery: ['Recovery', 'Authorize device reboot'],
  secrets: ['Secret operations', 'Reserved owner-only secret controls']
};

const ACTION_LABELS = {
  discover: 'Refresh device list', screenshot: 'Capture screen', wake: 'Wake', home: 'Home', back: 'Back', reboot: 'Reboot'
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function appendText(parent, tag, className, text) {
  const node = el(tag, className, text);
  parent.append(node);
  return node;
}

function formatTime(value, fallback = 'Never') {
  if (!value) return fallback;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return fallback;
  return date.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function relativeTime(value) {
  if (!value) return 'never seen';
  const seconds = Math.round((Date.now() - new Date(value).getTime()) / 1000);
  if (seconds < 15) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
}

function notify(message, error = false) {
  const toast = $('#toast');
  toast.textContent = String(message || (error ? 'Operation failed.' : 'Done.'));
  toast.classList.toggle('error', error);
  toast.classList.add('show');
  clearTimeout(notify.timer);
  notify.timer = setTimeout(() => toast.classList.remove('show'), 4300);
}

function showNotice(message, error = false) {
  const notice = $('#globalNotice');
  notice.textContent = String(message || '');
  notice.classList.toggle('error', error);
  notice.hidden = !message;
}

function clearSensitiveState() {
  state.csrf = null;
  state.oneTimeSecret = null;
  $('#password').value = '';
  $('#secretFields').replaceChildren();
  $('#installCommand').textContent = '';
  $('#linuxInstallCommand').textContent = '';
  $('#macosInstallCommand').textContent = '';
  $('#installCommands').hidden = true;
  $('#installCommandWrap').hidden = true;
  $('#linuxInstallCommandWrap').hidden = true;
  $('#macosInstallCommandWrap').hidden = true;
  $('#secretAcknowledged').checked = false;
  $('#dismissSecret').disabled = true;
  $('#deviceScreenshot').removeAttribute('src');
  $('#deviceScreenshot').hidden = true;
}

function lockRoom(message = '') {
  clearInterval(state.refreshTimer);
  state.refreshTimer = null;
  state.user = null;
  state.overview = null;
  state.expiresAt = null;
  state.selectedConnectorId = null;
  state.selectedDevice = null;
  state.pendingJobId = null;
  clearSensitiveState();
  if ($('#secretDialog').open) $('#secretDialog').close();
  if ($('#rebootDialog').open) $('#rebootDialog').close();
  $('#room').hidden = true;
  $('#lockScreen').hidden = false;
  $('#loginError').hidden = !message;
  $('#loginError').textContent = message;
  setTimeout(() => $('#username').focus(), 0);
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.mutate) headers['X-Omni-Owner-CSRF'] = state.csrf || '';
  const response = await fetch(path, {
    method: options.method || (options.body !== undefined ? 'POST' : 'GET'),
    credentials: 'same-origin',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    cache: 'no-store'
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && !options.noLock401) {
    lockRoom('Your Owner Room session is missing or expired. Sign in again.');
    const error = new Error(data.error || 'Owner Room session expired.');
    error.status = 401;
    throw error;
  }
  if (!response.ok) {
    const error = new Error(data.error || `Owner Room returned ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function hasScope(scope) {
  return state.user?.role === 'owner' || state.user?.scopes?.includes(scope);
}

function showRoom(user, expiresAt = null) {
  state.user = user;
  if (expiresAt) state.expiresAt = expiresAt;
  $('#lockScreen').hidden = true;
  $('#room').hidden = false;
  $('#identityName').textContent = user.displayName || user.username || 'Owner';
  $('#identityChip').classList.toggle('emergency', user.role === 'emergency');
  applyPermissions();
  updateSessionNote();
  clearInterval(state.refreshTimer);
  state.refreshTimer = setInterval(() => {
    updateSessionNote();
    if (!document.hidden) loadOverview({ quiet: true });
  }, 10000);
}

function updateSessionNote() {
  const note = $('#sessionNote');
  const role = state.user?.role === 'owner' ? 'Owner' : 'Emergency';
  if (!state.expiresAt) { note.textContent = `${role} session`; return; }
  const minutes = Math.max(0, Math.ceil((new Date(state.expiresAt).getTime() - Date.now()) / 60000));
  note.textContent = `${role} · ${minutes}m remaining`;
  if (minutes <= 0) lockRoom('Your Owner Room session expired. Sign in again.');
}

function applyPermissions() {
  const owner = state.user?.role === 'owner';
  const accessTab = $('[data-section="access"]');
  const connectorsTab = $('[data-section="connectors"]');
  accessTab.hidden = !owner;
  connectorsTab.hidden = !owner;
  $('#emergencyForm').hidden = !owner;
  $('#connectorForm').hidden = !owner;
  $('#refreshDevices').hidden = !hasScope('home_lab');
  $('#openReboot').hidden = !hasScope('recovery');
  if (!hasScope('home_lab') && $('[data-section-panel="laboratory"]').classList.contains('active')) showSection('audit');
}

function showSection(name) {
  const allowed = name === 'access' || name === 'connectors' ? state.user?.role === 'owner' : (name !== 'laboratory' || hasScope('home_lab'));
  const safe = allowed ? name : 'audit';
  $$('[data-section-panel]').forEach(panel => {
    const active = panel.dataset.sectionPanel === safe;
    panel.hidden = !active;
    panel.classList.toggle('active', active);
  });
  $$('.navTab').forEach(tab => {
    const active = tab.dataset.section === safe;
    tab.classList.toggle('active', active);
    active ? tab.setAttribute('aria-current', 'page') : tab.removeAttribute('aria-current');
  });
}

function updateStatusStrip() {
  const overview = state.overview || {};
  const connectors = overview.connectors || [];
  const activeUsers = (overview.users || []).filter(user => user.role === 'emergency' && user.active && (!user.expiresAt || new Date(user.expiresAt) > new Date()));
  const pendingJobs = (overview.jobs || []).filter(job => ['queued', 'claimed'].includes(job.status));
  const online = connectors.filter(connector => connector.active && connector.online).length;
  $('#apiStatusText').textContent = 'Operational';
  $('#apiStatus').className = 'signal';
  $('#connectorStatusText').textContent = connectors.length ? `${online}/${connectors.filter(item => item.active).length} online` : 'Not paired';
  $('#connectorSignal').className = `signal cool ${online ? '' : 'off'}`.trim();
  $('#accessStatusText').textContent = activeUsers.length ? `${activeUsers.length} active` : (state.user?.role === 'owner' ? 'None active' : 'Scoped session');
  $('#accessSignal').className = `signal ${activeUsers.length ? 'warn' : ''}`.trim();
  $('#jobsStatusText').textContent = pendingJobs.length ? `${pendingJobs.length} queued / running` : 'Queue clear';
  $('#jobsSignal').className = `signal ${pendingJobs.length ? 'warn' : ''}`.trim();
}

function connectorDevices(connector) {
  return Array.isArray(connector?.metadata?.devices) ? connector.metadata.devices : [];
}

function currentSelectionExists(connectors) {
  return connectors.some(connector => connector.id === state.selectedConnectorId && connectorDevices(connector).some(device => device.serial === state.selectedDevice));
}

function renderLab() {
  const root = $('#connectorList');
  const connectors = (state.overview?.connectors || []).filter(connector => connector.active);
  root.replaceChildren();
  if (!connectors.length) {
    const empty = el('div', 'emptyState'); appendText(empty, 'strong', '', 'No home connector paired'); appendText(empty, 'p', '', state.user?.role === 'owner' ? 'Open Connectors to pair the home workstation.' : 'The owner has not paired a machine for this room.'); root.append(empty);
    state.selectedConnectorId = null;
    state.selectedDevice = null;
    state.pendingJobId = null;
    updateDeviceConsole();
    return;
  }
  if (!currentSelectionExists(connectors)) {
    const firstOnline = connectors.find(item => item.online && connectorDevices(item).length) || connectors.find(item => connectorDevices(item).length);
    const fallback = firstOnline || connectors.find(item => item.online) || connectors[0];
    if (fallback) { state.selectedConnectorId = fallback.id; state.selectedDevice = connectorDevices(fallback)[0]?.serial || null; }
  }
  connectors.forEach(connector => {
    const group = el('section', `connectorGroup${connector.online ? '' : ' offline'}`);
    const summary = el('div', 'connectorSummary'); const top = el('div', 'connectorSummaryTop');
    const copy = el('div'); appendText(copy, 'strong', '', connector.name); appendText(copy, 'p', '', `${connector.metadata?.hostname || 'Hostname unavailable'} · ${connectorDevices(connector).length} device${connectorDevices(connector).length === 1 ? '' : 's'}`);
    appendText(top, 'span', `statusBadge ${connector.online ? '' : 'offline'}`, connector.online ? 'Online' : 'Offline'); top.prepend(copy); summary.append(top); group.append(summary);
    const list = el('div', 'deviceList');
    const devices = connectorDevices(connector);
    if (!devices.length) {
      const empty = el('div', 'emptyState'); appendText(empty, 'strong', '', connector.online ? 'No ADB devices reported' : 'Connector offline'); appendText(empty, 'p', '', connector.online ? 'Start LDPlayer or connect an authorized ADB device.' : `Last seen ${relativeTime(connector.lastSeenAt)}.`); list.append(empty);
    } else devices.forEach(device => {
      const selected = state.selectedConnectorId === connector.id && state.selectedDevice === device.serial;
      const button = el('button', `deviceChoice${selected ? ' active' : ''}`); button.type = 'button'; button.disabled = !connector.online;
      button.append(el('i')); const name = el('span'); appendText(name, 'strong', '', device.details?.model || device.name || device.serial); appendText(name, 'small', '', device.serial); button.append(name); appendText(button, 'span', '', device.state || 'unknown');
      button.addEventListener('click', () => setDeviceSelection(connector.id, device.serial)); list.append(button);
    });
    group.append(list); root.append(group);
  });
  updateDeviceConsole();
}

function setDeviceSelection(connectorId, serial) {
  state.selectedConnectorId = connectorId;
  state.selectedDevice = serial;
  state.pendingJobId = null;
  $('#deviceScreenshot').removeAttribute('src');
  $('#deviceScreenshot').hidden = true;
  $('#screenEmpty').hidden = false;
  $('#captureTime').textContent = 'Awaiting capture';
  renderLab();
}

function updateDeviceConsole() {
  const connector = (state.overview?.connectors || []).find(item => item.id === state.selectedConnectorId);
  const device = connectorDevices(connector).find(item => item.serial === state.selectedDevice);
  const enabled = Boolean(connector?.online && device && hasScope('device_control'));
  $('#selectedDeviceName').textContent = device?.details?.model || device?.name || device?.serial || 'Device console';
  $('#selectedDeviceMeta').textContent = device ? `${connector.name} · ${device.serial}` : 'Select an LDPlayer or ADB device';
  $('#deviceState').textContent = !device ? 'No device' : connector.online ? (device.state || 'Connected') : 'Offline';
  $('#deviceState').className = `statusBadge ${!device || !connector?.online ? 'muted' : ''}`;
  $('#captureScreen').disabled = !enabled;
  $$('.button[data-device-action]').forEach(button => { button.disabled = !enabled; });
  $('#openReboot').disabled = !enabled || !hasScope('recovery');
}

function renderUsers() {
  const root = $('#emergencyUsers'); root.replaceChildren();
  const users = (state.overview?.users || []).filter(user => user.role === 'emergency');
  if (!users.length) { const empty = el('div', 'emptyState'); appendText(empty, 'strong', '', 'No emergency identities'); appendText(empty, 'p', '', 'Create one only when delegated access is needed.'); root.append(empty); return; }
  users.forEach(user => {
    const active = user.active && (!user.expiresAt || new Date(user.expiresAt) > new Date());
    const row = el('div', 'recordRow'); const main = el('div', 'recordMain'); appendText(main, 'strong', '', user.displayName || user.username); appendText(main, 'span', '', `@${user.username} · ${active ? 'active' : 'inactive'}`);
    const meta = el('div', 'recordMeta'); appendText(meta, 'strong', '', user.expiresAt ? `Expires ${formatTime(user.expiresAt)}` : 'No expiry'); appendText(meta, 'span', '', (user.scopes || []).join(' · ') || 'View only');
    const actions = el('div', 'recordActions'); const revoke = el('button', 'button quiet', active ? 'Revoke' : 'Revoked'); revoke.type = 'button'; revoke.disabled = !active; revoke.addEventListener('click', () => revokeUser(user)); actions.append(revoke); row.append(main, meta, actions); root.append(row);
  });
}

function renderConnectors() {
  const root = $('#connectorRoster'); root.replaceChildren(); const connectors = state.overview?.connectors || [];
  if (!connectors.length) { const empty = el('div', 'emptyState'); appendText(empty, 'strong', '', 'No connectors paired'); appendText(empty, 'p', '', 'Create the first machine token to bring the home lab online.'); root.append(empty); return; }
  connectors.forEach(connector => {
    const row = el('div', 'recordRow'); const main = el('div', 'recordMain'); appendText(main, 'strong', '', connector.name); appendText(main, 'span', '', `${connector.active ? (connector.online ? 'online' : 'offline') : 'revoked'} · ${connectorDevices(connector).length} device${connectorDevices(connector).length === 1 ? '' : 's'}`);
    const meta = el('div', 'recordMeta'); appendText(meta, 'strong', '', connector.metadata?.hostname || 'Hostname unavailable'); appendText(meta, 'span', '', `v${connector.metadata?.version || '—'} · last seen ${relativeTime(connector.lastSeenAt)}`);
    const actions = el('div', 'recordActions'); const revoke = el('button', 'button quiet', connector.active ? 'Revoke' : 'Revoked'); revoke.type = 'button'; revoke.disabled = !connector.active; revoke.addEventListener('click', () => revokeConnector(connector)); actions.append(revoke); row.append(main, meta, actions); root.append(row);
  });
}

function renderAudit() {
  const root = $('#auditTimeline'); root.replaceChildren(); const events = state.overview?.events || [];
  if (!events.length) { const empty = el('div', 'emptyState'); appendText(empty, 'strong', '', 'No audit events yet'); appendText(empty, 'p', '', 'Owner Room activity will appear here.'); root.append(empty); return; }
  events.forEach(event => {
    const row = el('div', 'auditRow'); appendText(row, 'time', 'auditTime', formatTime(event.createdAt));
    const actor = el('div', 'auditActor'); appendText(actor, 'strong', '', event.actor || 'unknown'); appendText(actor, 'span', '', event.eventType || 'owner.event');
    const detail = el('div', 'auditDetail'); appendText(detail, 'strong', '', event.detail || 'No detail recorded.'); appendText(detail, 'span', '', `Event ${event.id || '—'}`);
    appendText(row, 'span', `resultText ${event.result === 'ok' ? '' : 'bad'}`, event.result || 'unknown'); row.append(actor, detail, row.lastChild); root.append(row);
  });
}

function renderCapabilities() {
  const root = $('#capabilityChoices');
  const capabilities = (state.overview?.capabilities || []).filter(scope => scope !== 'secrets');
  const signature = capabilities.join('|');
  if (root.dataset.signature === signature) return;
  root.dataset.signature = signature;
  root.replaceChildren();
  capabilities.forEach(scope => {
    const label = el('label', 'capabilityChoice'); const input = el('input'); input.type = 'checkbox'; input.name = 'scope'; input.value = scope; input.checked = ['view', 'home_lab', 'device_control', 'recovery'].includes(scope);
    const copy = el('span'); const words = CAPABILITY_LABELS[scope] || [scope, 'Scoped Owner Room capability']; appendText(copy, 'strong', '', words[0]); appendText(copy, 'span', '', words[1]); label.append(input, copy); root.append(label);
  });
}

function inspectPendingJob() {
  if (!state.pendingJobId) return;
  const job = (state.overview?.jobs || []).find(item => item.id === state.pendingJobId);
  if (!job) return;
  const feedback = $('#jobFeedback'); const mark = feedback.querySelector('.eventMark'); const title = feedback.querySelector('strong'); const detail = feedback.querySelector('p');
  mark.className = `eventMark ${job.status === 'failed' ? 'failed' : ['queued', 'claimed'].includes(job.status) ? 'idle' : ''}`;
  title.textContent = `${ACTION_LABELS[job.action] || job.action} · ${job.status}`;
  detail.textContent = job.status === 'failed' ? (job.result?.error || 'The connector reported a failure.') : ['queued', 'claimed'].includes(job.status) ? `${job.connectorName} is processing the request.` : `Completed ${relativeTime(job.completedAt)}.`;
  if (job.status === 'completed' && job.action === 'screenshot' && job.result?.mimeType === 'image/png' && job.result?.imageBase64) {
    $('#deviceScreenshot').src = `data:image/png;base64,${job.result.imageBase64}`;
    $('#deviceScreenshot').hidden = false; $('#screenEmpty').hidden = true; $('#captureTime').textContent = `Captured ${formatTime(job.result.capturedAt || job.completedAt)}`;
  }
  if (['completed', 'failed', 'cancelled'].includes(job.status)) state.pendingJobId = null;
}

function renderOverview() {
  updateStatusStrip(); renderLab(); renderUsers(); renderConnectors(); renderAudit(); renderCapabilities(); inspectPendingJob();
}

async function loadOverview({ quiet = false } = {}) {
  try {
    const result = await api('/api/owner/overview');
    state.overview = result;
    if (result.user) { state.user = result.user; $('#identityName').textContent = result.user.displayName || result.user.username; }
    renderOverview(); showNotice('');
  } catch (error) {
    if (error.status === 401) return;
    $('#apiStatus').className = 'signal off'; $('#apiStatusText').textContent = 'Unavailable';
    showNotice(`Owner API unavailable: ${error.message}`, true);
    if (!quiet) notify(error.message, true);
  }
}

async function queueJob(action, confirmation) {
  const connector = (state.overview?.connectors || []).find(item => item.id === state.selectedConnectorId);
  if (!connector || !state.selectedDevice && action !== 'discover') return notify('Select an online home-lab device first.', true);
  try {
    const result = await api('/api/owner/jobs', { mutate: true, body: { connectorId: connector.id, action, target: action === 'discover' ? null : state.selectedDevice, confirmation } });
    state.pendingJobId = result.id;
    const feedback = $('#jobFeedback'); feedback.querySelector('.eventMark').className = 'eventMark idle'; feedback.querySelector('strong').textContent = `${ACTION_LABELS[action] || action} · queued`; feedback.querySelector('p').textContent = `${connector.name} will claim this request.`;
    notify(`${ACTION_LABELS[action] || action} queued.`);
    setTimeout(() => loadOverview({ quiet: true }), 1100);
  } catch (error) { notify(error.message, true); }
}

function showOneTimeSecret(config) {
  state.oneTimeSecret = config;
  $('#secretTitle').textContent = config.title;
  $('#secretExplanation').textContent = config.explanation;
  const fields = $('#secretFields'); fields.replaceChildren();
  config.fields.forEach(field => {
    const wrap = el('div', 'secretField'); appendText(wrap, 'label', '', field.label); const value = el('div', 'secretValue'); appendText(value, 'code', '', field.value); const copy = el('button', 'button action', 'Copy'); copy.type = 'button'; copy.addEventListener('click', () => copyText(field.value, copy)); value.append(copy); wrap.append(value); fields.append(wrap);
  });
  const windowsCommand = config.commands?.windows || config.command || '';
  const linuxCommand = config.commands?.linux || '';
  const macosCommand = config.commands?.macos || '';
  $('#installCommands').hidden = !windowsCommand && !linuxCommand && !macosCommand;
  $('#installCommandWrap').hidden = !windowsCommand;
  $('#linuxInstallCommandWrap').hidden = !linuxCommand;
  $('#macosInstallCommandWrap').hidden = !macosCommand;
  $('#installCommand').textContent = windowsCommand;
  $('#linuxInstallCommand').textContent = linuxCommand;
  $('#macosInstallCommand').textContent = macosCommand;
  $('#secretAcknowledged').checked = false; $('#dismissSecret').disabled = true;
  $('#secretDialog').showModal();
}

async function copyText(value, button) {
  try { await navigator.clipboard.writeText(value); const original = button.textContent; button.textContent = 'Copied'; setTimeout(() => { button.textContent = original; }, 1200); }
  catch { notify('Clipboard access was blocked. Select and copy the value manually.', true); }
}

function clearOneTimeDialog() {
  state.oneTimeSecret = null;
  $('#secretFields').replaceChildren(); $('#installCommand').textContent = ''; $('#linuxInstallCommand').textContent = ''; $('#macosInstallCommand').textContent = ''; $('#installCommands').hidden = true; $('#installCommandWrap').hidden = true; $('#linuxInstallCommandWrap').hidden = true; $('#macosInstallCommandWrap').hidden = true; $('#secretAcknowledged').checked = false; $('#dismissSecret').disabled = true;
}

async function revokeUser(user) {
  if (!confirm(`Revoke emergency identity @${user.username}? Any active session will end immediately.`)) return;
  try { await api(`/api/owner/users/${user.id}/revoke`, { mutate: true, body: {} }); notify(`Emergency identity @${user.username} revoked.`); await loadOverview(); }
  catch (error) { notify(error.message, true); }
}

async function revokeConnector(connector) {
  if (!confirm(`Revoke ${connector.name}? Its token and queued jobs will stop working immediately.`)) return;
  try { await api(`/api/owner/connectors/${connector.id}/revoke`, { mutate: true, body: {} }); notify(`${connector.name} revoked.`); await loadOverview(); }
  catch (error) { notify(error.message, true); }
}

$('#loginForm').addEventListener('submit', async event => {
  event.preventDefault(); const button = event.submitter; button.disabled = true; $('#loginError').hidden = true;
  try {
    const result = await api('/api/owner/login', { noLock401: true, body: { username: $('#username').value, password: $('#password').value } });
    state.csrf = result.csrf; state.expiresAt = result.expiresAt; $('#password').value = ''; showRoom(result.user, result.expiresAt); await loadOverview();
  } catch (error) {
    $('#loginError').textContent = error.message; $('#loginError').hidden = false; $('#password').value = ''; $('#password').focus();
  } finally { button.disabled = false; }
});

$('#lockRoom').addEventListener('click', async () => {
  try { await api('/api/owner/logout', { mutate: true, body: {} }); } catch (error) { if (error.status !== 401) notify(error.message, true); }
  lockRoom();
});
$('#refreshOverview').addEventListener('click', () => loadOverview());
$$('.navTab').forEach(tab => tab.addEventListener('click', () => showSection(tab.dataset.section)));
$('#refreshDevices').addEventListener('click', () => queueJob('discover'));
$('#captureScreen').addEventListener('click', () => queueJob('screenshot'));
$$('[data-device-action]').forEach(button => button.addEventListener('click', () => queueJob(button.dataset.deviceAction)));
$('#openReboot').addEventListener('click', () => { $('#rebootConfirmation').value = ''; $('#rebootDialog').showModal(); $('#rebootConfirmation').focus(); });
$('#cancelReboot').addEventListener('click', () => $('#rebootDialog').close());
$('#rebootForm').addEventListener('submit', event => { event.preventDefault(); if ($('#rebootConfirmation').value !== 'REBOOT') return notify('Type REBOOT exactly to authorize the restart.', true); $('#rebootDialog').close(); queueJob('reboot', 'REBOOT'); $('#rebootConfirmation').value = ''; });

$('#emergencyForm').addEventListener('submit', async event => {
  event.preventDefault(); const button = event.submitter; button.disabled = true;
  try {
    const scopes = $$('#capabilityChoices input:checked').map(input => input.value);
    const result = await api('/api/owner/emergency-access', { mutate: true, body: { username: $('#emergencyUsername').value, displayName: $('#emergencyDisplayName').value, expiresInHours: Number($('#emergencyDuration').value), scopes } });
    showOneTimeSecret({ title: 'Save emergency credentials now', explanation: `Access expires ${formatTime(result.expiresAt)}. The password cannot be viewed again.`, fields: [{ label: 'USERNAME', value: result.username }, { label: 'ONE-TIME PASSWORD', value: result.password }] });
    event.currentTarget.reset(); await loadOverview();
  } catch (error) { notify(error.message, true); } finally { button.disabled = false; }
});

$('#connectorForm').addEventListener('submit', async event => {
  event.preventDefault(); const button = event.submitter; button.disabled = true;
  try {
    const result = await api('/api/owner/connectors', { mutate: true, body: { name: $('#connectorName').value } });
    const server = location.origin;
    const commands = {
      windows: `powershell -NoProfile -ExecutionPolicy Bypass -File .\\scripts\\home\\install-owner-connector.ps1 -Server '${server}' -Token '${result.token}'`,
      linux: `workdir="$(mktemp -d)" && curl -fLsS --user realomni -o "$workdir/connector.tar.gz" '${server}/downloads/realomni-owner-connector-linux.tar.gz' && tar -xzf "$workdir/connector.tar.gz" -C "$workdir" && bash "$workdir/install-owner-connector.sh" --server '${server}' --token '${result.token}'`,
      macos: `workdir="$(mktemp -d)" && curl -fLsS --user realomni -o "$workdir/connector.tar.gz" '${server}/downloads/realomni-owner-connector-macos.tar.gz' && tar -xzf "$workdir/connector.tar.gz" -C "$workdir" && bash "$workdir/install-owner-connector-macos.sh" --server '${server}' --token '${result.token}'`
    };
    showOneTimeSecret({ title: 'Save connector token now', explanation: 'Run the command matching the home computer operating system from the RealOmni repository. The machine token cannot be viewed again.', fields: [{ label: 'CONNECTOR', value: result.name }, { label: 'MACHINE TOKEN', value: result.token }], commands });
    event.currentTarget.reset(); await loadOverview();
  } catch (error) { notify(error.message, true); } finally { button.disabled = false; }
});

$('#copyCommand').addEventListener('click', () => copyText($('#installCommand').textContent, $('#copyCommand')));
$('#copyLinuxCommand').addEventListener('click', () => copyText($('#linuxInstallCommand').textContent, $('#copyLinuxCommand')));
$('#copyMacosCommand').addEventListener('click', () => copyText($('#macosInstallCommand').textContent, $('#copyMacosCommand')));
$('#secretAcknowledged').addEventListener('change', event => { $('#dismissSecret').disabled = !event.currentTarget.checked; });
$('#secretDialog').addEventListener('close', clearOneTimeDialog);
$('#secretDialog').addEventListener('cancel', event => { if (state.oneTimeSecret) { event.preventDefault(); notify('Confirm that you saved the one-time secret before closing.', true); } });

document.addEventListener('visibilitychange', () => { if (!document.hidden && state.user) loadOverview({ quiet: true }); });

(async function initialize() {
  try {
    const session = await api('/api/owner/session', { noLock401: true });
    state.csrf = session.csrf || null;
    showRoom(session.user, session.expiresAt || null);
    await loadOverview();
  } catch (error) {
    lockRoom(error.status === 401 ? '' : 'Owner Room is unavailable. Check the private service and try again.');
  }
})();
