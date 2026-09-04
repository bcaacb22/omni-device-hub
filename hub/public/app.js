const $ = s => document.querySelector(s); let devices = [];
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const api = async (url, body, method = 'POST') => { const r = await fetch(url, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }); const data = await r.json().catch(() => ({})); if (!r.ok) throw new Error(data.error || 'Something went wrong.'); return data; };
let toastTimer;
const toast = text => { const node = $('#toast'); node.textContent = text || 'Done.'; node.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => node.classList.remove('show'), 4200); };
const output = text => { $('#output').textContent = text || 'Done.'; toast(text); };
function selected() { return $('#agnesDeviceSelect')?.value || $('#deviceSelect').value; }

const viewLabels = { overview: 'Overview', inbox: 'Unified Inbox', discovery: 'Discovery', content: 'Content Library', platforms: 'Platforms', devices: 'ReDroid Fleet', assignments: 'Assignments', login: 'Supervised Login', accounts: 'Accounts', proxies: 'Proxies', activity: 'Activity', integrations: 'Assistant & integrations' };
function showView(name, updateHash = true) {
  const safeName = viewLabels[name] ? name : 'overview';
  document.querySelectorAll('[data-view-panel]').forEach(panel => { panel.hidden = panel.dataset.viewPanel !== safeName; panel.classList.toggle('active', panel.dataset.viewPanel === safeName); });
  document.querySelectorAll('[data-view]').forEach(button => { const active = button.dataset.view === safeName; button.classList.toggle('active', active); active ? button.setAttribute('aria-current', 'page') : button.removeAttribute('aria-current'); });
  $('#viewTitle').textContent = viewLabels[safeName];
  document.querySelector('.globalFilters').hidden = ['inbox', 'discovery', 'content', 'platforms'].includes(safeName);
  $('#sidebar').classList.remove('open'); $('#mobileMenu').setAttribute('aria-expanded', 'false');
  if (['devices', 'accounts', 'proxies', 'assignments'].includes(safeName)) document.querySelector(`.tab[data-tab="${safeName}"]`)?.click();
  if (updateHash) history.replaceState(null, '', safeName === 'overview' ? '#overview' : `#${safeName}`);
  if (safeName === 'inbox') window.dispatchEvent(new CustomEvent('realomni:inbox-opened'));
  if (safeName === 'discovery') window.dispatchEvent(new CustomEvent('realomni:discovery-opened'));
  if (safeName === 'platforms') window.dispatchEvent(new CustomEvent('realomni:platforms-opened'));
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
  const deviceOptions = devices.map(device => `<option value="${escapeHtml(device.serial)}">${escapeHtml(device.details?.model || device.serial)}</option>`).join('');
  $('#deviceSelect').innerHTML = '<option value="">Choose a device</option>' + deviceOptions;
  $('#agnesDeviceSelect').innerHTML = '<option value="">Entire fleet</option>' + deviceOptions;
  area.querySelectorAll('[data-serial]').forEach(button => button.onclick = () => { $('#deviceSelect').value = button.dataset.serial; $('#agnesDeviceSelect').value = button.dataset.serial; output(`Selected ${button.dataset.serial}`); });
}
async function load() {
  try {
    const state = await api('/api/overview', null, 'GET'); devices = state.devices || []; renderDevices();
    $('#adbDot').classList.toggle('off', !state.adb.ready); $('#statusText').textContent = state.adb.ready ? `${devices.length} ReDroid device${devices.length === 1 ? '' : 's'} ready` : 'Device controls unavailable';
    $('#lastRefresh').textContent = `Updated ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  } catch (error) { $('#adbDot').classList.add('off'); $('#statusText').textContent = 'Control service unavailable'; toast(error.message); }
}
let agnesConnected = false;
let agnesBusy = false;
let agnesConversationId = (() => { try { return sessionStorage.getItem('agnesConversationId') || ''; } catch { return ''; } })();
const AGNES_TOOL_LABELS = { fleet_status: 'Fleet status checked', device_status: 'Device status checked', sync_fleet: 'Fleet sync completed', inspect_safety: 'Safety inspection completed', check_proxy: 'Proxy check completed' };
const rememberAgnesConversation = id => { agnesConversationId = id || ''; try { if (agnesConversationId) sessionStorage.setItem('agnesConversationId', agnesConversationId); else sessionStorage.removeItem('agnesConversationId'); } catch {} };
const setAgnesBusy = busy => {
  agnesBusy = busy; $('#askAgnes').disabled = busy || !agnesConnected; $('#question').disabled = busy;
  $('#agnesDeviceSelect').disabled = busy; $('#newAgnesConversation').disabled = busy;
  $('#askAgnes').textContent = busy ? 'Working…' : 'Send';
};
const formatAgnesTime = value => {
  const date = new Date(value); return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
};
function renderAgnesMessages(messages = [], receipt = null) {
  const transcript = $('#agnesTranscript');
  if (!messages.length) {
    transcript.innerHTML = '<div class="agnesWelcome" id="agnesWelcome"><p class="eyebrow">START HERE</p><h3>What should Agnes handle?</h3><p>Ask naturally. She will show what she checked, what she learned, and anything that still needs your approval.</p><div class="agnesStarters"><button type="button" data-agnes-prompt="What is online?">What is online?</button><button type="button" data-agnes-prompt="Inspect the selected phone">Inspect the selected phone</button><button type="button" data-agnes-prompt="Why is an assignment blocked?">Why is an assignment blocked?</button></div></div>';
    wireAgnesStarters(); return;
  }
  transcript.innerHTML = messages.map(message => {
    const operator = message.role === 'user';
    return `<article class="agnesMessage ${operator ? 'operator' : 'assistantReply'}"><header><strong>${operator ? 'You' : 'Agnes'}</strong>${message.created_at ? `<time>${escapeHtml(formatAgnesTime(message.created_at))}</time>` : ''}</header><p>${escapeHtml(message.content)}</p></article>`;
  }).join('');
  if (receipt && (receipt.completed?.length || receipt.actions?.length)) {
    const completed = (receipt.completed || []).map(item => `<span class="agnesReceiptItem ${item.ok ? 'done' : 'failed'}"><b>${item.ok ? '✓' : '!'}</b>${escapeHtml(item.ok ? (AGNES_TOOL_LABELS[item.name] || 'Inspection completed') : (item.error || `${item.name} failed`))}</span>`).join('');
    const pending = receipt.actions?.length ? `<span class="agnesReceiptItem approval"><b>→</b>${receipt.actions.length} action${receipt.actions.length === 1 ? '' : 's'} ready for approval</span>` : '';
    transcript.insertAdjacentHTML('beforeend', `<aside class="agnesTurnReceipt" aria-label="Agnes action receipt"><span class="agnesReceiptLabel">ACTION RECEIPT</span><div>${completed}${pending}</div></aside>`);
  }
  requestAnimationFrame(() => { transcript.scrollTop = transcript.scrollHeight; });
}
function renderAgnesActions(actions = []) {
  const dock = $('#agnesActions'); dock.hidden = !actions.length;
  dock.innerHTML = actions.map(action => {
    const status = ['completed', 'failed', 'cancelled'].includes(action.status) ? action.status : 'pending';
    const statusLabel = status === 'pending' ? 'Approval required' : status === 'completed' ? 'Completed' : status === 'cancelled' ? 'Expired' : 'Failed';
    return `<article class="agnesActionCard ${status}" data-agnes-action="${escapeHtml(action.id)}"><div class="agnesActionMark" aria-hidden="true"></div><div class="agnesActionCopy"><span class="agnesActionStatus">${escapeHtml(statusLabel)}</span><strong>${escapeHtml(action.label || 'Prepared action')}</strong><p>${escapeHtml(action.effect || 'Review this change before it runs.')}</p></div>${status === 'pending' ? `<button type="button" class="agnesApprove" data-approve-agnes="${escapeHtml(action.id)}" data-action-label="${escapeHtml(action.label || 'Prepared action')}">Approve &amp; run</button>` : `<span class="tag ${status === 'completed' ? 'good' : 'bad'}">${escapeHtml(statusLabel)}</span>`}</article>`;
  }).join('');
  dock.querySelectorAll('[data-approve-agnes]').forEach(button => button.onclick = () => executeAgnesAction(button.dataset.approveAgnes, button.dataset.actionLabel));
}
async function loadAgnesConversation() {
  if (!agnesConversationId) { renderAgnesMessages([]); renderAgnesActions([]); return; }
  try {
    const conversation = await api(`/api/agnes/conversations/${encodeURIComponent(agnesConversationId)}`, null, 'GET');
    if (conversation.selectedSerial !== undefined) { $('#agnesDeviceSelect').value = conversation.selectedSerial || ''; $('#deviceSelect').value = conversation.selectedSerial || ''; }
    renderAgnesMessages(conversation.messages || []); renderAgnesActions(conversation.actions || []);
  } catch { rememberAgnesConversation(''); renderAgnesMessages([]); renderAgnesActions([]); }
}
async function agnesStatus() {
  try {
    const result = await api('/api/agnes/status', null, 'GET'); agnesConnected = Boolean(result.connected);
    $('#agnesState').textContent = agnesConnected ? 'Connected' : 'Disconnected'; $('#agnesConnectionDot').classList.toggle('off', !agnesConnected);
    $('#connectAgnes').textContent = agnesConnected ? 'Reconnect' : 'Connect'; $('#connectAgnes').disabled = false;
  } catch { agnesConnected = false; $('#agnesState').textContent = 'Unavailable'; $('#agnesConnectionDot').classList.add('off'); }
  setAgnesBusy(false);
}
$('#refresh').onclick = () => { load(); $('#refreshInventory').click(); window.dispatchEvent(new CustomEvent('realomni:platforms-refresh')); };
$('#connectAgnes').onclick = () => $('#keyDialog').showModal();
$('#saveKey').onclick = async event => { event.preventDefault(); try { await api('/api/agnes/connect', { key: $('#agnesKey').value }); $('#agnesKey').value = ''; $('#keyDialog').close(); await agnesStatus(); toast('Agnes connected.'); } catch (error) { output(error.message); } };
async function sendAgnesMessage(message = $('#question').value) {
  const text = String(message || '').trim(); if (!text || agnesBusy) return;
  if (!agnesConnected) { $('#question').value = text; $('#keyDialog').showModal(); return; }
  try {
    setAgnesBusy(true); $('#question').value = '';
    const result = await api('/api/agnes/chat', { conversationId: agnesConversationId || undefined, serial: selected(), message: text });
    rememberAgnesConversation(result.conversationId); renderAgnesMessages(result.messages || [], { completed: result.completed || [], actions: result.actions || [] });
    const conversation = await api(`/api/agnes/conversations/${encodeURIComponent(agnesConversationId)}`, null, 'GET'); renderAgnesActions(conversation.actions || result.actions || []);
  } catch (error) { toast(error.message); $('#question').value = text; }
  finally { setAgnesBusy(false); $('#question').focus(); }
}
async function executeAgnesAction(actionId, label) {
  if (!confirm(`Approve and run this action?\n\n${label}\n\nAgnes will carry out this state-changing operation now.`)) return;
  const button = document.querySelector(`[data-approve-agnes="${CSS.escape(actionId)}"]`);
  try { if (button) { button.disabled = true; button.textContent = 'Running…'; } const result = await api(`/api/agnes/actions/${encodeURIComponent(actionId)}/execute`, {}); toast(result.message || 'Agnes completed the action.'); await loadAgnesConversation(); await load(); $('#refreshInventory')?.click(); }
  catch (error) { toast(error.message); await loadAgnesConversation(); }
}
function wireAgnesStarters() { document.querySelectorAll('[data-agnes-prompt]').forEach(button => button.onclick = () => sendAgnesMessage(button.dataset.agnesPrompt)); }
$('#agnesComposer').onsubmit = event => { event.preventDefault(); sendAgnesMessage(); };
$('#question').onkeydown = event => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); sendAgnesMessage(); } };
$('#newAgnesConversation').onclick = () => { rememberAgnesConversation(''); renderAgnesMessages([]); renderAgnesActions([]); $('#question').value = ''; $('#question').focus(); };
document.querySelectorAll('[data-action]').forEach(button => button.onclick = async () => { if (!$('#deviceSelect').value) return output('Choose a device first.'); if (button.dataset.action === 'reboot' && !confirm(`Restart ${$('#deviceSelect').value}? The device will be temporarily unavailable.`)) return; try { button.disabled = true; output('Working…'); const result = await api('/api/adb/action', { serial: $('#deviceSelect').value, action: button.dataset.action }); output(result.output || 'Done.'); } catch (error) { output(error.message); } finally { button.disabled = false; } });
$('#deviceSelect').onchange = () => { $('#agnesDeviceSelect').value = $('#deviceSelect').value; };
$('#agnesDeviceSelect').onchange = () => { $('#deviceSelect').value = $('#agnesDeviceSelect').value; };
$('#openAllCommands').onclick = () => $('#commandsDialog').showModal(); $('#closeCommands').onclick = () => $('#commandsDialog').close();
wireAgnesStarters(); showView(location.hash.slice(1) || 'overview', false); load(); agnesStatus().then(loadAgnesConversation);
