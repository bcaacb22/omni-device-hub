// Section router: Welcome / Operations / Maintenance / Administration.
//
// Welcome shows system health and three section cards.
// Operations is the account-first driver view: pick an account,
// everything resolves automatically, live screen + inbox + content.
// Maintenance wraps the existing app shell (sidebar + panels).
// Administration is a skeleton that grows with Clerk.

(() => {
  const $ = s => document.querySelector(s);
  const $$ = s => [...document.querySelectorAll(s)];
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let currentSection = 'welcome';
  let opsView = null; // DeviceView instance for operations
  let opsAccount = null;
  let opsDeviceId = null;

  // --- Section switching ---
  function showSection(name) {
    currentSection = name;
    if (location.hash.slice(1).split('/')[0] !== name) history.replaceState(null, '', '#' + name);
    $$('.sectionView').forEach(panel => {
      const show = panel.dataset.sectionPanel === name;
      panel.hidden = !show;
    });
    // Maintenance shows the existing app shell; others hide it.
    const shell = $('.appShell');
    if (shell) shell.hidden = name !== 'maintenance';
    $$('.sectionTab').forEach(tab => {
      const active = tab.dataset.section === name;
      tab.classList.toggle('active', active);
      active ? tab.setAttribute('aria-current', 'page') : tab.removeAttribute('aria-current');
    });
    if (name === 'welcome') loadWelcome();
    if (name === 'operations') loadOperations();
    if (name === 'admin') loadAdmin();
    if (name !== 'operations' && opsView) { opsView.stop(); opsView = null; opsDeviceId = null; }
  }
  // Hash-based routing: #welcome, #operations, #maintenance, #admin
  function sectionFromHash() {
    const hash = location.hash.slice(1).split('/')[0];
    return ['welcome', 'operations', 'maintenance', 'admin'].includes(hash) ? hash : 'welcome';
  }
  window.addEventListener('hashchange', () => showSection(sectionFromHash()));

  $$('.sectionTab').forEach(tab => { tab.onclick = () => showSection(tab.dataset.section); });
  $$('[data-section-jump]').forEach(btn => { btn.onclick = () => showSection(btn.dataset.sectionJump); });

  // --- Welcome ---
  async function loadWelcome() {
    const el = $('#welcomeHealth');
    try {
      const [report, inventory] = await Promise.all([
        fetch('/api/reporting/summary').then(r => r.json()),
        fetch('/api/inventory').then(r => r.json()).catch(() => ({}))
      ]);
      const devices = report.devices || {};
      const proxies = report.proxies || {};
      const failures = report.failures || {};
      const sessions = report.sessions || {};
      const inbox = report.inbox || {};

      const onlineDevices = devices.online || 0;
      const totalDevices = devices.total || 0;
      const activeProxies = proxies.active || 0;
      const totalProxies = proxies.total || 0;
      const recentFailures = failures.last24h || 0;
      const needsReply = inbox.needsReply || 0;
      const confirmedSessions = sessions.confirmed || 0;

      const problems = [];
      if (onlineDevices === 0) problems.push('No devices online');
      if (recentFailures > 0) problems.push(`${recentFailures} failure${recentFailures === 1 ? '' : 's'} in the last 24h`);
      if (proxies.dead > 0) problems.push(`${proxies.dead} dead prox${proxies.dead === 1 ? 'y' : 'ies'}`);

      const statusClass = problems.length ? 'warn' : 'ok';
      const statusText = problems.length ? problems.join(' · ') : 'All systems nominal';

      el.innerHTML = `
        <div class="welcomeStatus ${statusClass}"><span class="dot ${problems.length ? 'off' : ''}"></span>${esc(statusText)}</div>
        <div class="welcomeStats">
          <div class="welcomeStat"><strong>${onlineDevices}/${totalDevices}</strong><span>Devices online</span></div>
          <div class="welcomeStat"><strong>${activeProxies}/${totalProxies}</strong><span>Proxies active</span></div>
          <div class="welcomeStat"><strong>${needsReply}</strong><span>Needs reply</span></div>
          <div class="welcomeStat"><strong>${confirmedSessions}</strong><span>Sessions confirmed</span></div>
          <div class="welcomeStat"><strong>${report.audit?.totalEvents || 0}</strong><span>Audit events</span></div>
        </div>
      `;
      el.classList.remove('loadingState');
      $('#welcomeGeneratedAt').textContent = report.generatedAt ? `Updated ${esc(report.generatedAt)}` : '';
    } catch (error) {
      el.innerHTML = `<div class="welcomeStatus warn">Could not load system health: ${esc(error.message)}</div>`;
      el.classList.remove('loadingState');
    }
  }

  // --- Operations ---
  async function loadOperations() {
    const list = $('#opsAccountList');
    try {
      const inventory = await fetch('/api/inventory').then(r => r.json());
      const accounts = (inventory.accounts || []).filter(a => a.status !== 'banned');
      const assignments = (inventory.assignments || []).filter(a => a.active);
      const assignmentByAccount = new Map(assignments.map(a => [a.accountId, a]));

      $('#opsAccountCount').textContent = `${accounts.length} accounts`;
      list.innerHTML = accounts.map(account => {
        const assignment = assignmentByAccount.get(account.id);
        const device = assignment?.deviceId ? (inventory.devices || []).find(d => d.id === assignment.deviceId) : null;
        const online = device?.status === 'online';
        const platform = esc(account.platform || '');
        const username = esc(account.username || '');
        const deviceName = device ? esc(device.displayName || device.serial || `device ${device.id}`) : 'no device';
        const dotClass = online ? '' : ' off';
        return `<button class="opsAccountItem" data-account-id="${account.id}" data-device-id="${device?.id || ''}">
          <span class="opsAccountDot${dotClass}"></span>
          <div class="opsAccountInfo">
            <strong>${platform}/${username}</strong>
            <span>${deviceName}${online ? ' · online' : ' · offline'}</span>
          </div>
        </button>`;
      }).join('');
      list.classList.remove('loadingState');

      list.querySelectorAll('.opsAccountItem').forEach(btn => {
        btn.onclick = () => selectOpsAccount(
          Number(btn.dataset.accountId),
          Number(btn.dataset.deviceId) || null,
          inventory
        );
      });
    } catch (error) {
      list.innerHTML = `<div class="emptyState">${esc(error.message)}</div>`;
      list.classList.remove('loadingState');
    }
  }

  async function selectOpsAccount(accountId, deviceId, inventory) {
    const account = (inventory.accounts || []).find(a => a.id === accountId);
    if (!account) return;
    opsAccount = account;

    // Highlight selection
    $$('.opsAccountItem').forEach(item => {
      item.classList.toggle('selected', Number(item.dataset.accountId) === accountId);
    });

    $('#opsEmpty').hidden = true;
    $('#opsWorkspace').hidden = false;

    // Context bar
    const assignment = (inventory.assignments || []).find(a => a.active && a.accountId === accountId);
    const device = deviceId ? (inventory.devices || []).find(d => d.id === deviceId) : null;
    const proxy = assignment?.proxyId ? (inventory.proxies || []).find(p => p.id === assignment.proxyId) : null;
    $('#opsContextBar').innerHTML = `
      <strong>${esc(account.platform)}/${esc(account.username)}</strong>
      ${device ? `<span>→ ${esc(device.displayName || device.serial || 'device ' + device.id)}</span>` : ''}
      ${proxy ? `<span>→ ${esc(proxy.host)}:${proxy.port}</span>` : ''}
    `;

    // Stop previous stream
    if (opsView) { opsView.stop(); opsView = null; }
    opsDeviceId = deviceId;

    if (!deviceId) {
      $('#opsScreenEmpty').hidden = false;
      $('#opsScreenEmpty').innerHTML = '<strong>No device assigned</strong><small>This account has no active device assignment.</small>';
      return;
    }

    // Start live view
    $('#opsScreenEmpty').hidden = true;
    $('#opsLiveStatus').textContent = 'Connecting…';
    $('#opsLiveDot').classList.add('off');

    opsView = new window.DeviceView({
      deviceId,
      canvas: $('#opsScreenCanvas'),
      onStatus: state => {
        const dot = $('#opsLiveDot');
        const status = $('#opsLiveStatus');
        if (state === 'live') {
          dot.classList.remove('off');
          status.textContent = 'Live';
        } else if (state === 'connecting') {
          status.textContent = 'Connecting…';
        } else if (state === 'ended' || String(state).startsWith('error')) {
          dot.classList.add('off');
          status.textContent = state === 'ended' ? 'Stream ended' : 'Stream error';
        }
      }
    });
    opsView.start({ width: 720, bitrate: 2500000 });

    // Wire device controls
    $('#opsBack').onclick = () => opsView?.key('back');
    $('#opsHome').onclick = () => opsView?.key('home');
    $('#opsWake').onclick = () => opsView?.key('wake');
    $('#opsPopOut').onclick = () => {
      if (!opsDeviceId) return;
      window.openPhoneWindow(opsDeviceId, opsAccount?.username || '');
    };
    $('#opsSendText').onclick = () => {
      const text = $('#opsTextInput').value.trim();
      if (text) { opsView?.type(text); $('#opsTextInput').value = ''; }
    };
    $('#opsTextInput').onkeydown = e => { if (e.key === 'Enter') $('#opsSendText').click(); };

    // Load inbox for this account
    loadOpsInbox(accountId);
    loadOpsContent();
  }

  async function loadOpsInbox(accountId) {
    const el = $('#opsInboxList');
    try {
      const result = await fetch('/api/platforms/tiktok/conversations').then(r => r.json());
      const conversations = (result.conversations || [])
        .filter(c => c.accountId === accountId)
        .sort((a, b) => (b.lastMessageAt || '').localeCompare(a.lastMessageAt || ''))
        .slice(0, 20);
      $('#opsInboxCount').textContent = `${conversations.length} threads`;
      if (!conversations.length) {
        el.innerHTML = '<span class="metadata">No conversations for this account.</span>';
        return;
      }
      el.innerHTML = conversations.map(c => `
        <div class="opsInboxItem">
          <strong>${esc(c.peerDisplayName || c.peerUsername || 'unknown')}</strong>
          <span>${esc(c.lastMessageText || '[media]')}</span>
          <time>${esc(c.lastMessageAt ? new Date(c.lastMessageAt).toLocaleDateString() : '')}</time>
        </div>
      `).join('');
    } catch {
      el.innerHTML = '<span class="metadata">Inbox unavailable.</span>';
    }
  }

  async function loadOpsContent() {
    const el = $('#opsContentList');
    try {
      const result = await fetch('/api/content-library/items?approvalState=approved').then(r => r.json());
      const items = (result.items || []).slice(0, 5);
      if (!items.length) {
        el.innerHTML = '<span class="metadata">No approved content yet.</span>';
        return;
      }
      el.innerHTML = items.map(item => `
        <div class="opsContentItem">
          <strong>${esc(item.title)}</strong>
          <span>${esc((item.body || '').slice(0, 80))}</span>
        </div>
      `).join('');
    } catch {
      el.innerHTML = '<span class="metadata">Content unavailable.</span>';
    }
  }

  // --- Administration ---
  async function loadAdmin() {
    const el = $('#adminAuditFeed');
    try {
      const inventory = await fetch('/api/inventory').then(r => r.json());
      const events = (inventory.events || []).slice(0, 20);
      if (!events.length) {
        el.innerHTML = '<div class="emptyState">No audit events yet.</div>';
        return;
      }
      el.innerHTML = events.map(event => `
        <div class="activityRow">
          <span class="eventDot ${event.result === 'ok' ? '' : 'fail'}"></span>
          <strong>${esc(event.eventType)}</strong>
          <span class="activityActor">${esc(event.actor)}</span>
          <span class="activityDetail">${esc(event.detail || '')}</span>
          <time class="activityTime">${esc(event.createdAt ? new Date(event.createdAt).toLocaleString() : '')}</time>
        </div>
      `).join('');
    } catch {
      el.innerHTML = '<div class="emptyState">Audit unavailable.</div>';
    }
  }

  // Initial state from hash
  showSection(sectionFromHash());
  window.showSection = showSection;
})();
