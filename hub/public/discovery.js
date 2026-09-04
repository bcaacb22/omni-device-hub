(() => {
  'use strict';

  const $ = selector => document.querySelector(selector);
  const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
  const titleCase = value => String(value || '').replaceAll('_', ' ').replace(/\b\w/g, character => character.toUpperCase());
  const number = value => Number(value || 0).toLocaleString();
  const state = { loaded: false, loading: false, jobs: [], results: [], leads: [], inventory: null, summary: null, resultTotal: 0, resultLimit: 50, resultOffset: 0 };
  let filterTimer;

  const api = async (url, options = {}) => {
    const response = await fetch(url, options);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
    return data;
  };

  const jsonRequest = (url, method, body) => api(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });

  const safeUrl = value => {
    try {
      const url = new URL(String(value || ''), window.location.origin);
      return ['http:', 'https:'].includes(url.protocol) ? url.href : '';
    } catch { return ''; }
  };

  const timeLabel = value => {
    const date = new Date(value || 0);
    if (!Number.isFinite(date.getTime()) || !date.getTime()) return 'Not recorded';
    const distance = Date.now() - date.getTime();
    const minutes = Math.floor(distance / 60000);
    const relative = minutes < 1 ? 'just now' : minutes < 60 ? `${minutes}m ago` : minutes < 1440 ? `${Math.floor(minutes / 60)}h ago` : `${Math.floor(minutes / 1440)}d ago`;
    return `${relative} · ${date.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
  };

  const setStatus = (message, tone = '') => {
    const node = $('#discoveryStatus');
    node.className = `discoveryStatus ${tone}`.trim();
    node.textContent = message;
  };

  const setFreshness = (label, tone = '') => {
    const node = $('#discoveryFreshness');
    node.className = `discoveryFreshness ${tone}`.trim();
    node.querySelector('span').textContent = label;
  };

  const inventoryMaps = () => {
    const inventory = state.inventory || {};
    return {
      accounts: new Map((inventory.accounts || []).map(item => [Number(item.id), item])),
      devices: new Map((inventory.devices || []).map(item => [Number(item.id), item])),
      proxies: new Map((inventory.proxies || []).map(item => [Number(item.id), item]))
    };
  };

  const bindingFor = assignment => {
    if (!assignment) return null;
    const maps = inventoryMaps();
    const account = maps.accounts.get(Number(assignment.accountId));
    const device = maps.devices.get(Number(assignment.deviceId));
    const proxy = maps.proxies.get(Number(assignment.proxyId));
    return {
      assignment,
      account: account?.username ? `${account.platform}/${account.username}` : assignment.accountLabel || `account ${assignment.accountId}`,
      device: device?.displayName || device?.providerDeviceId || assignment.deviceLabel || `device ${assignment.deviceId}`,
      proxy: proxy?.display || assignment.proxyLabel || `proxy ${assignment.proxyId}`,
      ready: assignment.launchState === 'READY'
    };
  };

  function renderSummary() {
    const summary = state.summary || { jobs: {}, results: { total: 0 }, leads: { total: 0, byStatus: {} } };
    const jobs = summary.jobs || {};
    const activeJobs = Number(jobs.queued || 0) + Number(jobs.running || 0);
    const bound = state.jobs.filter(job => job.accountId && job.deviceId && job.proxyId).length;
    const rejected = state.jobs.reduce((sum, job) => sum + Number(job.counts?.rejected || 0), 0);
    const attention = Number(jobs.failed || 0) + rejected;
    $('#discoveryJobsKpi').textContent = number(activeJobs);
    $('#discoveryJobsMeta').textContent = `${number(jobs.queued)} queued · ${number(jobs.running)} running`;
    $('#discoveryBindingsKpi').textContent = number(bound);
    $('#discoveryBindingsMeta').textContent = `${number(state.jobs.length)} total job${state.jobs.length === 1 ? '' : 's'}`;
    $('#discoveryResultsKpi').textContent = number(summary.results?.total);
    $('#discoveryResultsMeta').textContent = summary.results?.total ? `${number(summary.results.byPlatformAndType?.length)} platform/type sets` : 'No findings stored yet';
    $('#discoveryLeadsKpi').textContent = number(summary.leads?.total);
    const leadStates = Object.entries(summary.leads?.byStatus || {}).filter(([, count]) => count).map(([status, count]) => `${number(count)} ${status}`).join(' · ');
    $('#discoveryLeadsMeta').textContent = leadStates || 'No leads qualified yet';
    $('#discoveryAttentionKpi').textContent = number(attention);
    $('#discoveryAttentionMeta').textContent = `${number(jobs.failed)} failed · ${number(rejected)} rejected`;
    document.querySelector('.flowAttention').classList.toggle('hasAttention', attention > 0);
  }

  function renderAssignmentOptions() {
    const select = $('#discoveryJobAssignment');
    const platform = $('#discoveryJobPlatform').value;
    const seedList = $('#discoveryJobTarget').value === 'seed_list';
    const assignments = (state.inventory?.assignments || []).filter(item => !item.accountPlatform || item.accountPlatform === platform);
    const prior = select.value;
    const emptyLabel = seedList ? 'Unbound seed-list job' : assignments.length ? 'Choose account → phone → proxy' : `No active ${titleCase(platform)} assignment`;
    select.innerHTML = `<option value="">${escapeHtml(emptyLabel)}</option>` + assignments.map(assignment => {
      const binding = bindingFor(assignment);
      return `<option value="${escapeHtml(assignment.id)}">${escapeHtml(binding.account)} · ${escapeHtml(binding.device)} · ${escapeHtml(binding.proxy)} · ${binding.ready ? 'READY' : 'BLOCKED'}</option>`;
    }).join('');
    if (assignments.some(item => String(item.id) === prior)) select.value = prior;
    select.required = !seedList;
    renderBindingPreview();
  }

  function renderBindingPreview() {
    const id = $('#discoveryJobAssignment').value;
    const assignment = (state.inventory?.assignments || []).find(item => String(item.id) === String(id));
    const preview = $('#discoveryBindingPreview');
    if (!assignment) {
      const seedList = $('#discoveryJobTarget').value === 'seed_list';
      preview.className = `discoveryBindingPreview ${seedList ? 'unbound' : 'missing'}`;
      preview.innerHTML = seedList
        ? '<span><b>UNBOUND SEED LIST</b> Records can be stored now; external execution still requires a safe binding later.</span>'
        : '<span><b>BINDING REQUIRED</b> External discovery runs only through an assigned account, ReDroid phone, and dedicated proxy.</span>';
      return;
    }
    const binding = bindingFor(assignment);
    preview.className = `discoveryBindingPreview ${binding.ready ? 'ready' : 'blocked'}`;
    preview.innerHTML = `<span><b>ACCOUNT</b>${escapeHtml(binding.account)}</span><i aria-hidden="true">→</i><span><b>REDROID</b>${escapeHtml(binding.device)}</span><i aria-hidden="true">→</i><span><b>PROXY</b>${escapeHtml(binding.proxy)}</span><em>${binding.ready ? 'READY' : 'BLOCKED'}</em>`;
  }

  const runnable = job => job.targetType === 'seed_list' || (state.adapters || []).some(entry => entry.platform === job.platform && (entry.target === '*' || entry.target === job.targetType));
  const jobActions = job => {
    const run = runnable(job) ? [{ run: true, label: job.status === 'failed' ? 'Retry now' : 'Run now', primary: true }] : [];
    if (job.status === 'draft') return [...run, { status: 'queued', label: 'Queue' }, { status: 'cancelled', label: 'Cancel' }];
    if (job.status === 'queued') return [...run, { status: 'paused', label: 'Pause' }, { status: 'cancelled', label: 'Cancel' }];
    if (job.status === 'running') return [{ status: 'paused', label: 'Pause' }, { status: 'cancelled', label: 'Cancel' }];
    if (job.status === 'paused') return [...run, { status: 'queued', label: 'Resume queue' }, { status: 'cancelled', label: 'Cancel' }];
    if (job.status === 'failed') return [...run, { status: 'queued', label: 'Requeue' }, { status: 'cancelled', label: 'Cancel' }];
    return [];
  };

  function renderJobs() {
    const queue = $('#discoveryJobQueue');
    const platform = $('#discoveryJobsPlatform').value;
    const status = $('#discoveryJobsStatus').value;
    const visibleJobs = state.jobs.filter(job => (!platform || job.platform === platform) && (!status || job.status === status));
    if (!visibleJobs.length) {
      queue.innerHTML = `<div class="discoveryEmpty"><strong>${state.jobs.length ? 'No jobs match these filters' : 'No discovery jobs yet'}</strong><span>${state.jobs.length ? 'Choose another platform or state.' : 'Create a draft to define the source, or queue a job for an installed platform adapter.'}</span></div>`;
      populateJobFilter();
      return;
    }
    const maps = inventoryMaps();
    queue.innerHTML = visibleJobs.map(job => {
      const account = maps.accounts.get(Number(job.accountId));
      const device = maps.devices.get(Number(job.deviceId));
      const proxy = maps.proxies.get(Number(job.proxyId));
      const binding = job.accountId ? `${account?.platform || job.platform}/${account?.username || `account ${job.accountId}`} → ${device?.displayName || `device ${job.deviceId}`} → ${proxy?.display || `proxy ${job.proxyId}`}` : 'Unbound seed-list job';
      const counts = job.counts || {};
      const observed = Number(counts.observed || 0);
      const max = Number(job.maxResults || 0);
      const progress = Math.min(100, Math.max(0, Number(job.progress?.percent ?? (max ? observed / max * 100 : 0))));
      const actions = jobActions(job).map(action => action.run
        ? `<button type="button" class="primary" data-job-id="${escapeHtml(job.id)}" data-job-run="1">${escapeHtml(action.label)}</button>`
        : `<button type="button" class="${action.primary ? 'primary' : 'ghost'}" data-job-id="${escapeHtml(job.id)}" data-job-state="${escapeHtml(action.status)}">${escapeHtml(action.label)}</button>`).join('');
      return `<article class="discoveryJob state-${escapeHtml(job.status)}">
        <header><div><span class="discoveryState ${escapeHtml(job.status)}"><i></i>${escapeHtml(job.status)}</span><strong>${escapeHtml(job.name)}</strong></div><time>${escapeHtml(timeLabel(job.updatedAt || job.createdAt))}</time></header>
        <div class="discoveryJobQuery"><b>${escapeHtml(job.platform)} · ${escapeHtml(titleCase(job.targetType))}</b><span>${escapeHtml(job.query)}</span></div>
        <div class="discoveryJobBinding"><span aria-hidden="true">⇄</span><span>${escapeHtml(binding)}</span></div>
        <div class="discoveryJobProgress"><span style="width:${progress.toFixed(1)}%"></span></div>
        <dl><div><dt>Observed</dt><dd>${number(counts.observed)}</dd></div><div><dt>Stored</dt><dd>${number(counts.stored)}</dd></div><div><dt>Duplicates</dt><dd>${number(counts.duplicates)}</dd></div><div class="${Number(counts.rejected) ? 'attention' : ''}"><dt>Rejected</dt><dd>${number(counts.rejected)}</dd></div></dl>
        ${job.error ? `<p class="discoveryJobError"><b>Failure</b>${escapeHtml(job.error)}</p>` : ''}
        ${job.status === 'queued' ? `<p class="discoveryQueueNotice">${runnable(job) ? 'Queued jobs run only when an operator selects Run now; nothing runs on a timer.' : 'Queued means waiting for a platform adapter; it does not mean results were collected.'}</p>` : ''}
        <footer><span>${number(observed)} / ${number(max)} maximum</span><div>${actions}</div></footer>
      </article>`;
    }).join('');
    queue.querySelectorAll('[data-job-state]').forEach(button => button.addEventListener('click', () => transitionJob(button)));
    queue.querySelectorAll('[data-job-run]').forEach(button => button.addEventListener('click', () => runJob(button)));
    populateJobFilter();
  }

  async function runJob(button) {
    const job = state.jobs.find(item => item.id === button.dataset.jobId);
    if (!job) return;
    if (job.targetType !== 'seed_list') {
      const maps = inventoryMaps();
      const account = maps.accounts.get(Number(job.accountId));
      const device = maps.devices.get(Number(job.deviceId));
      const who = `${account?.platform || job.platform}/${account?.username || `account ${job.accountId}`} on ${device?.displayName || `device ${job.deviceId}`}`;
      if (!window.confirm(`Run live ${titleCase(job.targetType)} discovery for "${job.query}" through ${who}?\n\nThe server re-checks the proxy, VPN lockdown, and Android egress first. The app opens on the assigned ReDroid phone, reads the list, and leaves. No follow, message, post, or comment is performed.`)) return;
    }
    const buttons = [...button.parentElement.querySelectorAll('button')];
    buttons.forEach(item => { item.disabled = true; });
    button.textContent = 'Running…';
    setStatus(`${job.name} is running on the assigned phone. This can take a few minutes.`, 'busy');
    try {
      const result = await jsonRequest(`/api/discovery/jobs/${encodeURIComponent(job.id)}/run`, 'POST', { actor: 'operator' });
      await refreshCore();
      const summary = result.summary || {};
      setStatus(`${job.name} finished: ${number(summary.stored)} new, ${number(summary.duplicates)} already known, ${number(summary.rejected)} rejected.`, 'ready');
    } catch (error) {
      await refreshCore().catch(() => {});
      setStatus(`${job.name} did not complete: ${error.message}`, 'error');
    }
  }

  function populateJobFilter() {
    const select = $('#discoveryResultJob');
    const prior = select.value;
    select.innerHTML = '<option value="">All jobs</option>' + state.jobs.map(job => `<option value="${escapeHtml(job.id)}">${escapeHtml(job.name)}</option>`).join('');
    if (state.jobs.some(job => job.id === prior)) select.value = prior;
  }

  async function transitionJob(button) {
    const job = state.jobs.find(item => item.id === button.dataset.jobId);
    const next = button.dataset.jobState;
    if (!job) return;
    if (next === 'cancelled' && !window.confirm(`Cancel “${job.name}”?\n\nThe job will remain in history and cannot be reopened.`)) return;
    const prior = button.textContent;
    button.disabled = true;
    button.textContent = 'Working…';
    try {
      await jsonRequest(`/api/discovery/jobs/${encodeURIComponent(job.id)}/state`, 'PUT', { status: next, actor: 'operator' });
      await refreshCore();
      setStatus(`${job.name} moved to ${next}.`, 'ready');
    } catch (error) {
      button.disabled = false;
      button.textContent = prior;
      setStatus(`Job state was not changed: ${error.message}`, 'error');
    }
  }

  const metricsLabel = metrics => Object.entries(metrics || {}).filter(([, value]) => ['number', 'string'].includes(typeof value)).slice(0, 3)
    .map(([key, value]) => `${titleCase(key)} ${typeof value === 'number' ? number(value) : value}`).join(' · ');

  function renderResults() {
    const body = $('#discoveryResultRows');
    $('#discoveryResultCount').textContent = `${number(state.resultTotal)} result${state.resultTotal === 1 ? '' : 's'}`;
    if (!state.results.length) {
      body.innerHTML = '<tr><td colspan="6"><div class="discoveryEmpty"><strong>No results match</strong><span>Run an adapter-backed job or clear filters to see persistent findings.</span></div></td></tr>';
    } else {
      body.innerHTML = state.results.map(result => {
        const identity = result.displayName || (result.username ? `@${result.username.replace(/^@/, '')}` : result.externalId);
        const secondary = result.body || (result.username && result.displayName ? `@${result.username.replace(/^@/, '')}` : result.externalId);
        const link = safeUrl(result.sourceUrl || result.profileUrl);
        return `<tr>
          <td><div class="discoveryIdentity"><strong>${escapeHtml(identity)}</strong><span>${escapeHtml(secondary || 'No description')}</span>${link ? `<a href="${escapeHtml(link)}" target="_blank" rel="noreferrer">Open source ↗</a>` : ''}</div></td>
          <td><span class="discoveryPlatform">${escapeHtml(result.platform)}</span><small>${escapeHtml(result.resultType)}</small></td>
          <td class="discoverySignals">${escapeHtml(metricsLabel(result.metrics) || 'No metrics')}</td>
          <td><time>${escapeHtml(timeLabel(result.lastSeenAt))}</time></td>
          <td>${result.lead ? `<span class="discoveryLeadBadge ${escapeHtml(result.lead.priority)}">${escapeHtml(result.lead.status)} · ${escapeHtml(result.lead.priority)}</span>` : '<span class="discoveryNotLead">Not qualified</span>'}</td>
          <td class="actions">${result.lead ? '<span class="discoveryDone">Converted</span>' : `<button type="button" class="ghost" data-convert-result="${escapeHtml(result.id)}">Convert to lead</button>`}</td>
        </tr>`;
      }).join('');
      body.querySelectorAll('[data-convert-result]').forEach(button => button.addEventListener('click', () => openLeadDialog(button.dataset.convertResult)));
    }
    const start = state.resultTotal ? state.resultOffset + 1 : 0;
    const end = Math.min(state.resultTotal, state.resultOffset + state.results.length);
    $('#discoveryPageStatus').textContent = `Showing ${number(start)}–${number(end)} of ${number(state.resultTotal)}`;
    $('#discoveryPreviousPage').disabled = state.resultOffset <= 0;
    $('#discoveryNextPage').disabled = state.resultOffset + state.resultLimit >= state.resultTotal;
  }

  function renderLeads() {
    const queue = $('#discoveryLeadQueue');
    if (!state.leads.length) {
      queue.innerHTML = '<div class="discoveryEmpty"><strong>No qualified leads yet</strong><span>Convert a persistent finding when it deserves internal follow-up. Nothing is sent to the platform.</span></div>';
      return;
    }
    queue.innerHTML = state.leads.map(lead => {
      const identity = lead.displayName || (lead.username ? `@${lead.username.replace(/^@/, '')}` : lead.resultId);
      const link = safeUrl(lead.sourceUrl || lead.profileUrl);
      return `<article class="discoveryLead priority-${escapeHtml(lead.priority)}"><span class="leadPriority">${escapeHtml(lead.priority)}</span><div><strong>${escapeHtml(identity)}</strong><span>${escapeHtml(lead.platform)} · ${escapeHtml(lead.stageKey || lead.status)}${lead.assignedOperator ? ` · ${escapeHtml(lead.assignedOperator)}` : ''}</span>${lead.notes ? `<p>${escapeHtml(lead.notes)}</p>` : ''}</div><aside><span>${escapeHtml(lead.status)}</span><time>${escapeHtml(timeLabel(lead.updatedAt || lead.createdAt))}</time>${link ? `<a href="${escapeHtml(link)}" target="_blank" rel="noreferrer">Source ↗</a>` : ''}</aside></article>`;
    }).join('');
  }

  const resultParams = () => {
    const params = new URLSearchParams({ limit: String(state.resultLimit), offset: String(state.resultOffset) });
    const fields = [['platform', '#discoveryResultPlatform'], ['resultType', '#discoveryResultType'], ['q', '#discoveryResultQuery'], ['lead', '#discoveryResultLead'], ['jobId', '#discoveryResultJob']];
    for (const [key, selector] of fields) {
      const value = $(selector).value.trim();
      if (value) params.set(key, value);
    }
    return params;
  };

  async function loadResults() {
    $('#discoveryResultRows').innerHTML = '<tr><td colspan="6"><div class="discoveryLoading"><span></span>Loading persistent results…</div></td></tr>';
    try {
      const result = await api(`/api/discovery/results?${resultParams()}`);
      state.results = Array.isArray(result.items) ? result.items : [];
      state.resultTotal = Number(result.total || 0);
      state.resultLimit = Number(result.limit || 50);
      state.resultOffset = Number(result.offset || 0);
      renderResults();
    } catch (error) {
      $('#discoveryResultRows').innerHTML = `<tr><td colspan="6"><div class="discoveryEmpty error"><strong>Results unavailable</strong><span>${escapeHtml(error.message)}</span><button type="button" data-retry-results>Try again</button></div></td></tr>`;
      $('[data-retry-results]')?.addEventListener('click', loadResults);
    }
  }

  async function refreshCore() {
    const [summary, jobs, leads, status] = await Promise.all([
      api('/api/discovery/summary'), api('/api/discovery/jobs'), api('/api/discovery/leads'),
      api('/api/discovery/status').catch(() => ({ availableAdapters: [] }))
    ]);
    state.summary = summary;
    state.adapters = Array.isArray(status.availableAdapters) ? status.availableAdapters : [];
    state.jobs = Array.isArray(jobs.items) ? jobs.items : [];
    state.leads = Array.isArray(leads.items) ? leads.items : [];
    renderSummary();
    renderJobs();
    renderLeads();
  }

  async function loadDiscovery() {
    if (state.loading) return;
    state.loading = true;
    $('#refreshDiscovery').disabled = true;
    $('#refreshDiscovery').textContent = 'Refreshing…';
    setFreshness('Refreshing', 'loading');
    setStatus('Reading jobs, stored findings, leads, and active execution bindings…', 'loading');
    try {
      const [inventory] = await Promise.all([api('/api/inventory'), refreshCore()]);
      state.inventory = inventory;
      renderAssignmentOptions();
      renderJobs();
      await loadResults();
      state.loaded = true;
      const now = new Date();
      setFreshness(`Updated ${now.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`, 'ready');
      setStatus('Discovery records are current. Selection alone never executes a job or creates a lead.', 'ready');
    } catch (error) {
      setFreshness('Refresh failed', 'error');
      setStatus(`Discovery unavailable: ${error.message}`, 'error');
      $('#discoveryJobQueue').innerHTML = `<div class="discoveryEmpty error"><strong>Could not load Discovery</strong><span>${escapeHtml(error.message)}</span><button type="button" data-retry-discovery>Try again</button></div>`;
      $('[data-retry-discovery]')?.addEventListener('click', loadDiscovery);
    } finally {
      state.loading = false;
      $('#refreshDiscovery').disabled = false;
      $('#refreshDiscovery').textContent = 'Refresh discovery';
    }
  }

  async function createJob(event) {
    event.preventDefault();
    const queue = event.submitter?.value === 'queue';
    const targetType = $('#discoveryJobTarget').value;
    const assignmentId = $('#discoveryJobAssignment').value;
    const feedback = $('#discoveryJobFeedback');
    if (targetType !== 'seed_list' && !assignmentId) {
      feedback.className = 'discoveryFormFeedback error';
      feedback.textContent = 'Choose an account → ReDroid → proxy binding for external discovery.';
      $('#discoveryJobAssignment').focus();
      return;
    }
    const assignment = (state.inventory?.assignments || []).find(item => String(item.id) === String(assignmentId));
    const controls = [...event.currentTarget.elements];
    controls.forEach(control => { control.disabled = true; });
    feedback.className = 'discoveryFormFeedback loading';
    feedback.textContent = queue ? 'Queueing job…' : 'Creating draft…';
    try {
      const payload = {
        name: $('#discoveryJobName').value.trim(), platform: $('#discoveryJobPlatform').value,
        targetType, query: $('#discoveryJobQuery').value.trim(), maxResults: Number($('#discoveryJobLimit').value), queue,
        accountId: assignment?.accountId || null, deviceId: assignment?.deviceId || null, proxyId: assignment?.proxyId || null,
        config: { assignmentId: assignment?.id || null, source: 'operator-ui' }, actor: 'operator'
      };
      const result = await jsonRequest('/api/discovery/jobs', 'POST', payload);
      $('#discoveryJobName').value = '';
      $('#discoveryJobQuery').value = '';
      feedback.className = 'discoveryFormFeedback success';
      feedback.textContent = result.job?.status === 'queued' ? 'Job queued. It has not run until an adapter reports results.' : 'Draft saved.';
      await refreshCore();
    } catch (error) {
      feedback.className = 'discoveryFormFeedback error';
      feedback.textContent = error.message;
    } finally { controls.forEach(control => { control.disabled = false; }); renderAssignmentOptions(); }
  }

  function openLeadDialog(resultId) {
    const result = state.results.find(item => item.id === resultId);
    if (!result) return;
    $('#discoveryLeadForm').reset();
    $('#discoveryLeadResultId').value = result.id;
    $('#discoveryLeadSourceJobId').value = $('#discoveryResultJob').value;
    $('#discoveryLeadIdentity').textContent = `${titleCase(result.platform)} ${titleCase(result.resultType)} · ${result.displayName || (result.username ? `@${result.username}` : result.externalId)}`;
    $('#discoveryLeadFeedback').className = 'discoveryFormFeedback';
    $('#discoveryLeadFeedback').textContent = 'This creates an internal Omni lead only. No message is sent.';
    $('#discoveryLeadDialog').showModal();
    $('#discoveryLeadPriority').focus();
  }

  async function convertLead(event) {
    event.preventDefault();
    const button = $('#saveDiscoveryLead');
    const feedback = $('#discoveryLeadFeedback');
    button.disabled = true;
    button.textContent = 'Converting…';
    feedback.className = 'discoveryFormFeedback loading';
    feedback.textContent = 'Creating internal lead…';
    try {
      const sourceJobId = $('#discoveryLeadSourceJobId').value || null;
      await jsonRequest(`/api/discovery/results/${encodeURIComponent($('#discoveryLeadResultId').value)}/leads`, 'POST', {
        priority: $('#discoveryLeadPriority').value, status: $('#discoveryLeadStatus').value,
        stageKey: $('#discoveryLeadStage').value.trim() || null, assignedOperator: $('#discoveryLeadOwner').value.trim() || null,
        tags: $('#discoveryLeadTags').value.split(',').map(tag => tag.trim()).filter(Boolean),
        notes: $('#discoveryLeadNotes').value.trim() || null, sourceJobId, actor: 'operator'
      });
      $('#discoveryLeadDialog').close();
      await Promise.all([refreshCore(), loadResults()]);
      setStatus('Finding converted to an internal Omni lead. No platform action was taken.', 'ready');
    } catch (error) {
      feedback.className = 'discoveryFormFeedback error';
      feedback.textContent = error.message;
    } finally { button.disabled = false; button.textContent = 'Convert to lead'; }
  }

  $('#refreshDiscovery')?.addEventListener('click', loadDiscovery);
  $('#discoveryJobForm')?.addEventListener('submit', createJob);
  $('#discoveryJobPlatform')?.addEventListener('change', renderAssignmentOptions);
  $('#discoveryJobTarget')?.addEventListener('change', renderAssignmentOptions);
  $('#discoveryJobAssignment')?.addEventListener('change', renderBindingPreview);
  $('#discoveryJobsPlatform')?.addEventListener('change', renderJobs);
  $('#discoveryJobsStatus')?.addEventListener('change', renderJobs);
  $('#discoveryResultFilters')?.addEventListener('submit', event => event.preventDefault());
  ['#discoveryResultPlatform', '#discoveryResultType', '#discoveryResultLead', '#discoveryResultJob'].forEach(selector => $(selector)?.addEventListener('change', () => { state.resultOffset = 0; loadResults(); }));
  $('#discoveryResultQuery')?.addEventListener('input', () => { clearTimeout(filterTimer); filterTimer = setTimeout(() => { state.resultOffset = 0; loadResults(); }, 280); });
  $('#clearDiscoveryFilters')?.addEventListener('click', () => {
    $('#discoveryResultFilters').reset(); state.resultOffset = 0; loadResults();
  });
  $('#discoveryPreviousPage')?.addEventListener('click', () => { state.resultOffset = Math.max(0, state.resultOffset - state.resultLimit); loadResults(); });
  $('#discoveryNextPage')?.addEventListener('click', () => { state.resultOffset += state.resultLimit; loadResults(); });
  $('#discoveryLeadForm')?.addEventListener('submit', convertLead);
  $('#closeDiscoveryLead')?.addEventListener('click', () => $('#discoveryLeadDialog').close());
  $('#cancelDiscoveryLead')?.addEventListener('click', () => $('#discoveryLeadDialog').close());
  window.addEventListener('realomni:discovery-opened', () => { if (!state.loaded) loadDiscovery(); });
  if (document.querySelector('[data-view-panel="discovery"]')?.classList.contains('active')) queueMicrotask(loadDiscovery);
})();
