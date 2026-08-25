const $ = s => document.querySelector(s); let devices = [];
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const api = async (url, body, method = 'POST') => { const r = await fetch(url, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }); const data = await r.json().catch(() => ({})); if (!r.ok) throw new Error(data.error || 'Something went wrong.'); return data; };
let toastTimer;
const toast = text => { const node = $('#toast'); node.textContent = text || 'Done.'; node.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => node.classList.remove('show'), 4200); };
const output = text => { $('#output').textContent = text || 'Done.'; toast(text); };
function selected() { return $('#agnesDeviceSelect')?.value || $('#deviceSelect').value; }

const viewLabels = { overview: 'Overview', devices: 'ReDroid Fleet', assignments: 'Assignments', login: 'Supervised Login', accounts: 'Accounts', proxies: 'Proxies', activity: 'Activity', integrations: 'Assistant & integrations' };
function showView(name, updateHash = true) {
  const safeName = viewLabels[name] ? name : 'overview';
  document.querySelectorAll('[data-view-panel]').forEach(panel => { panel.hidden = panel.dataset.viewPanel !== safeName; panel.classList.toggle('active', panel.dataset.viewPanel === safeName); });
  document.querySelectorAll('[data-view]').forEach(button => { const active = button.dataset.view === safeName; button.classList.toggle('active', active); active ? button.setAttribute('aria-current', 'page') : button.removeAttribute('aria-current'); });
  $('#viewTitle').textContent = viewLabels[safeName];
  $('#sidebar').classList.remove('open'); $('#mobileMenu').setAttribute('aria-expanded', 'false');
  if (['devices', 'accounts', 'proxies', 'assignments'].includes(safeName)) document.querySelector(`.tab[data-tab="${safeName}"]`)?.click();
  if (updateHash) history.replaceState(null, '', safeName === 'overview' ? '#overview' : `#${safeName}`);
}
document.querySelectorAll('[data-view]').forEach(button => button.onclick = () => showView(button.dataset.view));
document.querySelectorAll('[data-view-jump]').forEach(button => button.onclick = () => showView(button.dataset.viewJump));
$('#mobileMenu').onclick = () => { const open = $('#sidebar').classList.toggle('open'); $('#mobileMenu').setAttribute('aria-expanded', String(open)); };
window.addEventListener('hashchange', () => showView(location.hash.slice(1), false));

function renderDevices() {
  const area = $('#devices');
  area.classList.remove('loadingState');
  area.innerHTML = devices.length ? devices.map(device => {
    const label = escapeHtml(device.details?.model || device.label || device.serial);
    return `<button class="device" data-serial="${escapeHtml(device.serial)}"><strong>${label}<span>${escapeHtml(device.serial)} · ${escapeHtml(device.state)}</span></strong><span class="tag good">redroid</span></button>`;
  }).join('') : '<div class="emptyState">No registered ReDroid devices are connected. Sync the fleet or check local ADB on the worker.</div>';
  const options = '<option value="">Choose a device</option>' + devices.map(device => `<option value="${escapeHtml(device.serial)}">${escapeHtml(device.details?.model || device.serial)}</option>`).join('');
  $('#deviceSelect').innerHTML = options;
  $('#agnesDeviceSelect').innerHTML = options;
  area.querySelectorAll('[data-serial]').forEach(button => button.onclick = () => { $('#deviceSelect').value = button.dataset.serial; $('#agnesDeviceSelect').value = button.dataset.serial; output(`Selected ${button.dataset.serial}`); });
}
async function load() {
  try {
    const state = await api('/api/overview', null, 'GET'); devices = state.devices || []; renderDevices();
    $('#adbDot').classList.toggle('off', !state.adb.ready); $('#statusText').textContent = state.adb.ready ? `${devices.length} ReDroid device${devices.length === 1 ? '' : 's'} ready` : 'Device controls unavailable';
    $('#lastRefresh').textContent = `Updated ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  } catch (error) { $('#adbDot').classList.add('off'); $('#statusText').textContent = 'Control service unavailable'; toast(error.message); }
}
async function agnesStatus() { try { const result = await api('/api/agnes/status', null, 'GET'); $('#agnesState').textContent = result.connected ? 'Agnes is connected' : 'Agnes is not connected'; $('#connectAgnes').textContent = result.connected ? 'Agnes connected' : 'Connect Agnes'; } catch { $('#agnesState').textContent = 'Agnes status unavailable'; } }
$('#refresh').onclick = () => { load(); $('#refreshInventory').click(); };
$('#connectAgnes').onclick = () => $('#keyDialog').showModal();
$('#saveKey').onclick = async event => { event.preventDefault(); try { await api('/api/agnes/connect', { key: $('#agnesKey').value }); $('#agnesKey').value = ''; $('#keyDialog').close(); await agnesStatus(); toast('Agnes connected.'); } catch (error) { output(error.message); } };
$('#askAgnes').onclick = async () => {
  const plan = $('#plan');
  try {
    plan.className = 'plan'; plan.textContent = 'Agnes is thinking…';
    const result = await api('/api/agnes/ask', { serial: selected(), question: $('#question').value });
    plan.innerHTML = `<p>${escapeHtml(result.answer)}</p>` + (result.steps?.length ? result.steps.map((step, index) => `<div class="step"><div><strong>${index + 1}. ${escapeHtml(step.title || 'Suggested step')}</strong><span>${escapeHtml(step.effect || 'Review before running.')}</span></div>${Array.isArray(step.args) && step.args.length ? `<button data-run="${index}">Run</button>` : ''}</div>`).join('') : '');
    plan.classList.toggle('empty', !result.steps?.length);
    plan.querySelectorAll('[data-run]').forEach(button => button.onclick = async () => { const step = result.steps[Number(button.dataset.run)]; if (!confirm(`Run this step?\n\n${step.title || 'Suggested step'}`)) return; try { button.disabled = true; output('Running step…'); const done = await api('/api/adb/run', { serial: selected(), args: step.args }); output(done.output || 'Done.'); } catch (error) { output(error.message); } finally { button.disabled = false; } });
  } catch (error) { plan.className = 'plan'; plan.textContent = error.message; }
};
document.querySelectorAll('[data-action]').forEach(button => button.onclick = async () => { if (!$('#deviceSelect').value) return output('Choose a device first.'); if (button.dataset.action === 'reboot' && !confirm(`Restart ${$('#deviceSelect').value}? The device will be temporarily unavailable.`)) return; try { button.disabled = true; output('Working…'); const result = await api('/api/adb/action', { serial: $('#deviceSelect').value, action: button.dataset.action }); output(result.output || 'Done.'); } catch (error) { output(error.message); } finally { button.disabled = false; } });
$('#deviceSelect').onchange = () => { $('#agnesDeviceSelect').value = $('#deviceSelect').value; };
$('#agnesDeviceSelect').onchange = () => { $('#deviceSelect').value = $('#agnesDeviceSelect').value; };
$('#openAllCommands').onclick = () => $('#commandsDialog').showModal(); $('#closeCommands').onclick = () => $('#commandsDialog').close();
showView(location.hash.slice(1) || 'overview', false); load(); agnesStatus();
