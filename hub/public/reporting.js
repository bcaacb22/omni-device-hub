// Reporting panel (§28).
//
// Fetches /api/reporting/summary and renders every dimension as a card.
// Dimensions whose subsystems are not yet built show "not yet available".

(() => {
  const $ = s => document.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let report = null;

  function card(title, rows, note) {
    const body = rows.map(([label, value]) =>
      `<div class="reportRow"><span class="reportLabel">${esc(label)}</span><span class="reportValue">${esc(value)}</span></div>`
    ).join('');
    const footnote = note ? `<p class="reportNote">${esc(note)}</p>` : '';
    return `<article class="surface reportCard"><div class="sectionHead"><h2>${esc(title)}</h2></div><div class="reportBody">${body}</div>${footnote}</article>`;
  }

  function notBuilt(title) {
    return `<article class="surface reportCard reportCardMuted"><div class="sectionHead"><h2>${esc(title)}</h2></div><div class="reportBody"><p class="reportNote">Not yet available — subsystem not built.</p></div></article>`;
  }

  function render() {
    const grid = $('#reportingGrid');
    if (!report) { grid.innerHTML = '<div class="emptyState">No report loaded.</div>'; return; }
    const r = report;
    const cards = [];

    cards.push(card('Inbox workload', [
      ['Total conversations', r.inbox.total],
      ['Needs reply', r.inbox.needsReply],
      ['Read', r.inbox.read],
      ['Archived', r.inbox.archived],
      ['Urgent priority', r.inbox.urgent],
      ['High priority', r.inbox.high]
    ]));

    cards.push(card('Follow-ups', [
      ['Pending', r.followups.pending],
      ['Overdue', r.followups.overdue],
      ['Completed', r.followups.completed],
      ['Cancelled', r.followups.cancelled]
    ]));

    cards.push(card('Lead stages', [
      ['Total leads', r.leads.total],
      ['New', r.leads.new],
      ['Qualified', r.leads.qualified],
      ['Converted', r.leads.converted],
      ['Not interested', r.leads.notInterested],
      ['Closed', r.leads.closed]
    ]));

    const workloadRows = r.operatorWorkload.length
      ? r.operatorWorkload.map(item => [item.actor, item.actions])
      : [['No recorded actions', 0]];
    cards.push(card('Operator workload', workloadRows));

    cards.push(card('Account & credential health', [
      ['Total accounts', r.accounts.total],
      ['Connected', r.accounts.connected],
      ['Disconnected', r.accounts.disconnected],
      ['Banned', r.accounts.banned],
      ['With password', r.accounts.withPassword],
      ['With 2FA seed', r.accounts.withTotp]
    ]));

    cards.push(card('Session state', [
      ['Android session confirmed', r.sessions.confirmed],
      ['Login verification required', r.sessions.verificationRequired]
    ]));

    cards.push(card('Profile recovery', [
      ['Total profiles', r.profiles.total],
      ['Validated', r.profiles.validated],
      ['Loaded', r.profiles.loaded],
      ['Error', r.profiles.error]
    ]));

    cards.push(card('Proxy health', [
      ['Total proxies', r.proxies.total],
      ['Active', r.proxies.active],
      ['Dead', r.proxies.dead],
      ['Unknown', r.proxies.unknown],
      ['Checked', r.proxies.checked],
      ['Never checked', r.proxies.neverChecked]
    ]));

    cards.push(card('Device utilization', [
      ['Total devices', r.devices.total],
      ['Online', r.devices.online],
      ['Offline', r.devices.offline],
      ['Retired', r.devices.retired],
      ['Active assignments', r.devices.activeAssignments],
      ['Total assignments', r.devices.totalAssignments]
    ]));

    cards.push(card('Discovery', [
      ['Jobs', r.discovery.jobs],
      ['Results', r.discovery.results],
      ['Leads', r.discovery.leads],
      ['Completed jobs', r.discovery.completedJobs],
      ['Failed jobs', r.discovery.failedJobs]
    ]));

    cards.push(card('Templates & content', [
      ['Templates', r.templates.total],
      ['Active templates', r.templates.active],
      ['Template uses', r.templates.totalUses],
      ['Content asset uses', r.contentUsage.totalUses]
    ]));

    cards.push(card('Failures & retries', [
      ['Total failures', r.failures.total],
      ['Failures (last 24h)', r.failures.last24h]
    ]));

    cards.push(card('Audit volume', [
      ['Total events', r.audit.totalEvents]
    ]));

    cards.push(notBuilt('Incubator'));
    cards.push(notBuilt('Campaigns'));
    cards.push(notBuilt('Posting & comments'));

    grid.innerHTML = cards.join('');
    grid.classList.remove('loadingState');
    $('#reportingGeneratedAt').textContent = r.generatedAt ? `Generated ${esc(r.generatedAt)}` : '';
  }

  async function load() {
    try {
      const response = await fetch('/api/reporting/summary');
      if (!response.ok) throw new Error(`Report failed (${response.status}).`);
      report = await response.json();
      render();
    } catch (error) {
      $('#reportingGrid').innerHTML = `<div class="emptyState">${esc(error.message)}</div>`;
      $('#reportingGrid').classList.remove('loadingState');
    }
  }

  $('#refreshReporting').onclick = load;

  // Load when the reporting view is shown.
  const observer = new MutationObserver(() => {
    const panel = document.querySelector('[data-view-panel="reporting"]');
    if (panel && !panel.hidden && !report) load();
  });
  observer.observe(document.body, { attributes: true, attributeFilter: ['hidden'], subtree: true });

  window.loadReporting = load;
})();
