// Overview = the day's work, not a status board.
//
// The queue is conversations whose last message came from the other person, so
// they are waiting on a reply. Oldest first, because the oldest one is the one
// going cold. Anything actually stopping work is shown above it, in plain words.

const esc = value => String(value ?? '').replace(/[&<>"']/g, c => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

function ago(iso) {
  if (!iso) return '';
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return '';
  const mins = Math.max(0, Math.round((Date.now() - then) / 60000));
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

async function getJson(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`${path} failed (${response.status})`);
  return response.json();
}

function renderProblems(host, inventory) {
  const devices = inventory.devices || [];
  const problems = [];

  for (const assignment of inventory.assignments || []) {
    if (!assignment.active || assignment.launchState === 'READY') continue;
    const device = devices.find(d => d.id === assignment.deviceId);
    problems.push({
      what: `${assignment.accountLabel || 'An account'} cannot run`,
      // The blockers are written for engineers; show the first one but lead with
      // what it means for the operator.
      why: `${device ? (device.displayName || device.adbSerial) : 'Its phone'} is not ready. ${esc(assignment.blockers?.[0] || '')}`
    });
  }

  if (!problems.length) { host.innerHTML = ''; return; }
  host.innerHTML = problems.slice(0, 4).map(p => `
    <div class="workFlag">
      <span class="workFlagBar"></span>
      <div><div class="workFlagWhat">${esc(p.what)}</div><div class="workFlagWhy">${p.why}</div></div>
    </div>`).join('');
}

function renderQueue(host, conversations) {
  const waiting = conversations
    .filter(c => !c.archived && (c.status === 'needs_reply' || c.lastMessageDirection === 'inbound'))
    .sort((a, b) => new Date(a.lastMessageAt || 0) - new Date(b.lastMessageAt || 0));

  if (!waiting.length) {
    host.className = '';
    host.innerHTML = `<div class="workDone"><div class="workDoneBig">Nothing waiting.</div>
      <div class="workDoneSmall">Every conversation has been answered.</div></div>`;
    return;
  }

  host.className = 'workList';
  host.innerHTML = `
    <div class="workHead"><h2>Waiting on a reply</h2><span class="workCount">${waiting.length}</span></div>
    ${waiting.slice(0, 40).map(c => {
      const who = c.peerDisplayName || c.peerUsername || 'Unknown';
      const text = (c.lastMessageText || '').trim();
      return `
      <div class="workItem" data-conversation="${esc(c.id)}">
        <div class="workAv">${esc(who.slice(0, 2).toUpperCase())}</div>
        <div class="workBody">
          <div class="workWho">${esc(who)}</div>
          <div class="workSaid">${text ? esc(text) : '<em class="workNoText">Message text is not on the phone yet — open the thread to load it.</em>'}</div>
          <div class="workVia">${esc(c.accountUsername || '')} · ${esc(c.platform || '')}</div>
        </div>
        <div class="workAge">${esc(ago(c.lastMessageAt))}</div>
      </div>`;
    }).join('')}`;

  for (const row of host.querySelectorAll('.workItem')) {
    row.onclick = () => {
      // Hand off to the inbox, which owns threads and sending.
      const button = document.querySelector('[data-view="inbox"]');
      if (button) button.click();
      window.dispatchEvent(new CustomEvent('omni:open-conversation', { detail: { id: row.dataset.conversation } }));
    };
  }
}

export async function renderWork() {
  const queue = document.getElementById('workQueue');
  const problems = document.getElementById('workProblems');
  if (!queue) return;
  try {
    const [inventory, conversations] = await Promise.all([
      getJson('/api/inventory').catch(() => ({})),
      getJson('/api/platforms/tiktok/conversations').catch(() => ({ conversations: [] }))
    ]);
    if (problems) renderProblems(problems, inventory);
    renderQueue(queue, conversations.conversations || []);
  } catch (error) {
    queue.className = '';
    queue.innerHTML = `<div class="workDone"><div class="workDoneSmall">Could not load your work: ${esc(error.message)}</div></div>`;
  }
}

renderWork();
setInterval(renderWork, 60000);
