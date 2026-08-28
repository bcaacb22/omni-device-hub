// Platform-neutral conversation workspace. TikTok is the first read-only adapter.
(() => {
  'use strict';

  const pick = selector => document.querySelector(selector);
  const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
  const request = async (url, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(url, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `Request failed (${response.status}).`);
    return payload;
  };
  const timeLabel = value => {
    const date = new Date(value || '');
    if (Number.isNaN(date.getTime())) return 'No timestamp';
    const elapsed = Date.now() - date.getTime();
    if (elapsed < 60_000) return 'now';
    if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)}m`;
    if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)}h`;
    return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
  };
  const fullTime = value => {
    const date = new Date(value || '');
    return Number.isNaN(date.getTime()) ? 'Time unavailable' : date.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  };
  const initial = value => String(value || '?').trim().slice(0, 1).toUpperCase() || '?';
  const isTyping = target => target?.matches?.('input, textarea, select, [contenteditable="true"]');

  let conversations = [];
  let filtered = [];
  let selectedId = '';
  let filter = 'all';
  let loaded = false;
  let loadingList = false;
  let loadingThread = false;
  let lastSyncedAt = null;
  let pendingReplyAction = null;
  let stages = [];
  let selectedWorkflow = null;
  let loadingWorkflow = false;
  const localPriority = new Map();
  const starterMessages = [
    { id: 'quick-greeting', label: 'Greeting', text: 'Hi! Thanks for reaching out. How can I help?', shortcut: 'greeting' },
    { id: 'quick-follow-up', label: 'Follow-up', text: 'Just checking back in—did you get a chance to review my last message?', shortcut: 'followup' },
    { id: 'quick-acknowledge', label: 'Acknowledgement', text: 'Got it—thank you for the update.', shortcut: 'thanks' }
  ];
  let quickMessages = structuredClone(starterMessages);
  let messageTemplates = structuredClone(starterMessages);

  function selectedConversation() {
    return conversations.find(item => item.id === selectedId) || null;
  }

  function workflowEndpoint(suffix = 'workflow') {
    return `/api/platforms/tiktok/conversations/${encodeURIComponent(selectedId)}/${suffix}`;
  }

  function showWorkflowFeedback(message, kind = '') {
    const node = pick('#workflowFeedback');
    node.className = `workflowFeedback ${kind}`.trim();
    node.textContent = message;
  }

  function showControlFeedback(id, message = '', kind = '') {
    const node = pick(`#${id}`);
    node.className = `workflowControlFeedback ${kind}`.trim();
    node.textContent = message;
  }

  async function loadMessageTemplates() {
    try {
      const result = await request('/api/platforms/tiktok/message-templates');
      messageTemplates = (Array.isArray(result.templates) ? result.templates : []).map(item => ({
        ...item, label: item.name, text: item.body
      }));
      quickMessages = messageTemplates.filter(item => item.kind === 'quick');
      if (!quickMessages.length) quickMessages = structuredClone(starterMessages);
      if (pick('#responseLibraryDialog')?.open) renderResponseLibrary();
    } catch {
      messageTemplates = structuredClone(starterMessages);
      quickMessages = structuredClone(starterMessages);
    }
  }

  function renderStageOptions() {
    const select = pick('#contextStage');
    const current = selectedWorkflow?.stageExternalId || '';
    select.innerHTML = `<option value="">Not set</option>${stages.map(stage => `<option value="${escapeHtml(stage.externalId)}">${escapeHtml(stage.name)}</option>`).join('')}`;
    select.value = current;
  }

  function renderWorkflow() {
    const workflow = selectedWorkflow;
    const present = Boolean(selectedConversation());
    const priority = workflow?.priority || selectedConversation()?.priority || 'normal';
    localPriority.set(selectedId, priority);
    pick('#contextPriority').value = priority;
    pick('#contextStage').disabled = !present || loadingWorkflow;
    renderStageOptions();
    pick('#contextOwner').value = workflow?.assignedOperator || '';
    pick('#contextOwner').disabled = !present || loadingWorkflow;
    pick('#workflowState').textContent = workflow ? String(workflow.status || 'read').replaceAll('_', ' ') : present ? 'Loading' : 'Unassigned';
    pick('#workflowState').className = `tag ${workflow?.status === 'needs_reply' ? 'warn' : ''}`.trim();
    pick('#markConversationRead').disabled = !present || loadingWorkflow || !Number(workflow?.unreadCount);
    pick('#archiveConversation').disabled = !present || loadingWorkflow;
    pick('#archiveConversation').textContent = workflow?.archived ? 'Unarchive' : 'Archive';
    pick('#archiveConversation').setAttribute('aria-pressed', String(Boolean(workflow?.archived)));
    const followup = workflow?.followup || null;
    pick('#contextFollowup').disabled = !present || loadingWorkflow;
    pick('#contextFollowup').textContent = followup ? `Due ${timeLabel(followup.dueAt)}` : 'Schedule follow-up';
    pick('#contextFollowup').classList.toggle('scheduled', Boolean(followup));
    showControlFeedback('followupFeedback', followup ? `${String(followup.mode).replaceAll('_', ' ')} · stops on reply` : '');
    const labels = Array.isArray(workflow?.labels) ? workflow.labels : [];
    pick('#conversationLabels').innerHTML = labels.length
      ? labels.map(label => `<span class="workflowPill">${escapeHtml(label)}<button type="button" data-remove-label="${escapeHtml(label)}" aria-label="Remove ${escapeHtml(label)}">×</button></span>`).join('')
      : '<span class="workflowEmpty">No labels</span>';
    pick('#conversationLabels').querySelectorAll('[data-remove-label]').forEach(button => {
      button.addEventListener('click', () => saveLabels(labels.filter(label => label !== button.dataset.removeLabel)));
    });
    const notes = Array.isArray(workflow?.notes) ? workflow.notes : [];
    pick('#conversationNotes').innerHTML = notes.length
      ? notes.slice(0, 8).map(note => `<article class="workflowNote"><p>${escapeHtml(note.body)}</p><footer><strong>${escapeHtml(note.actor || 'operator')}</strong><time title="${escapeHtml(fullTime(note.createdAt))}">${escapeHtml(timeLabel(note.createdAt))}</time></footer></article>`).join('')
      : '<div class="workflowEmpty">No internal notes yet.</div>';
    updateContext(selectedConversation());
    renderQueue();
  }

  async function loadStages() {
    try {
      await request('/api/platforms/tiktok/c2-shadow/sync-stages', {});
    } catch (error) {
      showWorkflowFeedback(`Stage sync issue: ${error.message}`, 'error');
    }
    try {
      const result = await request('/api/platforms/tiktok/stages');
      stages = Array.isArray(result.stages) ? result.stages : [];
      renderStageOptions();
    } catch (error) {
      showWorkflowFeedback(`Stages unavailable: ${error.message}`, 'error');
    }
  }

  async function loadWorkflow(conversationId) {
    if (!conversationId) return;
    loadingWorkflow = true;
    showControlFeedback('ownerFeedback');
    showControlFeedback('labelsFeedback');
    showControlFeedback('notesFeedback');
    showWorkflowFeedback('Loading workflow…', 'loading');
    renderWorkflow();
    try {
      const result = await request(`/api/platforms/tiktok/conversations/${encodeURIComponent(conversationId)}/workflow`);
      if (selectedId !== conversationId) return;
      selectedWorkflow = result.workflow || null;
      showWorkflowFeedback('Workflow current', 'success');
    } catch (error) {
      if (selectedId !== conversationId) return;
      showWorkflowFeedback(`Workflow unavailable: ${error.message}`, 'error');
    } finally {
      if (selectedId === conversationId) {
        loadingWorkflow = false;
        renderWorkflow();
      }
    }
  }

  async function saveWorkflow(values, successMessage, feedbackId = '') {
    if (!selectedId || loadingWorkflow) return;
    loadingWorkflow = true;
    showWorkflowFeedback('Saving…', 'loading');
    if (feedbackId) showControlFeedback(feedbackId, 'Saving…', 'loading');
    try {
      const result = await request(workflowEndpoint(), { ...values, actor: 'operator' }, 'PUT');
      selectedWorkflow = result.workflow;
      showWorkflowFeedback(successMessage, 'success');
      if (feedbackId) showControlFeedback(feedbackId, 'Saved', 'success');
      renderWorkflow();
    } catch (error) {
      showWorkflowFeedback(error.message, 'error');
      if (feedbackId) showControlFeedback(feedbackId, 'Not saved', 'error');
    } finally {
      loadingWorkflow = false;
      renderWorkflow();
    }
  }

  async function saveStage(stageExternalId) {
    if (!selectedId || loadingWorkflow) return;
    loadingWorkflow = true;
    showWorkflowFeedback('Saving stage…', 'loading');
    try {
      const result = await request(workflowEndpoint('stage'), { stageExternalId, actor: 'operator' }, 'PUT');
      selectedWorkflow = result.workflow;
      showWorkflowFeedback('Lead stage saved in Omni', 'success');
    } catch (error) { showWorkflowFeedback(error.message, 'error'); }
    finally { loadingWorkflow = false; renderWorkflow(); }
  }

  async function saveLabels(labels) {
    if (!selectedId || loadingWorkflow) return;
    loadingWorkflow = true;
    showWorkflowFeedback('Saving labels…', 'loading');
    showControlFeedback('labelsFeedback', 'Saving…', 'loading');
    try {
      const result = await request(workflowEndpoint('labels'), { labels, actor: 'operator' }, 'PUT');
      selectedWorkflow = result.workflow;
      showWorkflowFeedback('Labels saved in Omni', 'success');
      showControlFeedback('labelsFeedback', 'Saved', 'success');
    } catch (error) { showWorkflowFeedback(error.message, 'error'); showControlFeedback('labelsFeedback', 'Not saved', 'error'); }
    finally { loadingWorkflow = false; renderWorkflow(); }
  }

  async function addNote() {
    const field = pick('#conversationNoteDraft');
    const body = field.value.trim();
    if (!selectedId || !body || loadingWorkflow) return;
    loadingWorkflow = true;
    showWorkflowFeedback('Adding note…', 'loading');
    showControlFeedback('notesFeedback', 'Saving…', 'loading');
    try {
      const result = await request(workflowEndpoint('notes'), { body, actor: 'operator' });
      selectedWorkflow = result.workflow;
      field.value = '';
      showWorkflowFeedback('Internal note added', 'success');
      showControlFeedback('notesFeedback', 'Added', 'success');
    } catch (error) { showWorkflowFeedback(error.message, 'error'); showControlFeedback('notesFeedback', 'Not added', 'error'); }
    finally { loadingWorkflow = false; renderWorkflow(); }
  }

  async function changeConversationState(values) {
    if (!selectedId || loadingWorkflow) return;
    loadingWorkflow = true;
    showWorkflowFeedback('Updating TikTok state…', 'loading');
    try {
      const result = await request(workflowEndpoint('state'), { ...values, actor: 'operator' }, 'PUT');
      selectedWorkflow = result.workflow;
      showWorkflowFeedback(values.markRead ? 'Marked read in TikTok' : values.archived ? 'Conversation archived' : 'Conversation restored', 'success');
      await loadConversations();
    } catch (error) { showWorkflowFeedback(error.message, 'error'); }
    finally { loadingWorkflow = false; renderWorkflow(); }
  }

  function updateReviewControl() {
    const button = pick('#sendTikTokMessage');
    const hasConversation = Boolean(selectedConversation());
    const hasDraft = Boolean(pick('#messageDraft').value.trim());
    button.disabled = Boolean(pendingReplyAction) || !hasConversation || !hasDraft;
    button.textContent = pendingReplyAction ? 'Review queued' : !hasConversation ? 'Select a conversation' : !hasDraft ? 'Enter a reply' : 'Review reply';
  }

  function setFreshness(kind, text) {
    const node = pick('#inboxStaleState');
    node.className = `inboxFreshness ${kind || ''}`.trim();
    node.textContent = text;
  }

  function matchesFilter(conversation) {
    if (filter === 'unread') return Number(conversation.unreadCount) > 0;
    if (filter === 'needs_reply') return conversation.status === 'needs_reply' || conversation.lastMessageDirection === 'inbound';
    if (filter === 'priority') return ['high', 'urgent'].includes(localPriority.get(conversation.id) || conversation.priority);
    if (filter === 'followup') return Boolean(conversation.followup);
    if (filter === 'overdue') return Boolean(conversation.followup?.dueAt) && new Date(conversation.followup.dueAt).getTime() <= Date.now();
    if (filter === 'archived') return Boolean(conversation.archived);
    return !conversation.archived;
  }

  function renderQueue() {
    const query = pick('#conversationSearch').value.trim().toLowerCase();
    filtered = conversations.filter(conversation => {
      const haystack = [conversation.accountUsername, conversation.peerUsername, conversation.peerDisplayName, conversation.lastMessageText]
        .map(value => String(value || '').toLowerCase()).join('\n');
      return matchesFilter(conversation) && (!query || haystack.includes(query));
    });
    pick('#conversationCount').textContent = String(filtered.length);
    const queue = pick('#conversationQueue');
    queue.classList.remove('loadingState');
    if (!filtered.length) {
      queue.innerHTML = `<div class="inboxEmpty"><strong>${query ? 'No matching conversations' : 'Queue is empty'}</strong><span>${query ? 'Try another account, peer, or message phrase.' : 'Run TikTok sync to pull the latest C2 shadow state.'}</span></div>`;
      return;
    }
    queue.innerHTML = filtered.map(conversation => {
      const peer = conversation.peerDisplayName || conversation.peerUsername || 'Unknown peer';
      const priority = localPriority.get(conversation.id) || conversation.priority || 'normal';
      const needsReply = conversation.status === 'needs_reply' || conversation.lastMessageDirection === 'inbound';
      const followupDue = conversation.followup?.dueAt ? new Date(conversation.followup.dueAt).getTime() : 0;
      const followupOverdue = followupDue > 0 && followupDue <= Date.now();
      return `<button type="button" class="conversationRow ${conversation.id === selectedId ? 'selected' : ''}" data-conversation-id="${escapeHtml(conversation.id)}" aria-pressed="${conversation.id === selectedId}">
        <span class="conversationRail ${priority === 'urgent' ? 'urgent' : priority === 'high' ? 'high' : ''}" aria-hidden="true"></span>
        <span class="queueAvatar">${escapeHtml(initial(peer))}</span>
        <span class="conversationCopy"><span class="conversationTopline"><strong>${escapeHtml(peer)}</strong><time datetime="${escapeHtml(conversation.lastMessageAt || '')}">${escapeHtml(timeLabel(conversation.lastMessageAt))}</time></span><span class="conversationAccount">@${escapeHtml(conversation.accountUsername || 'unknown')} → @${escapeHtml(conversation.peerUsername || 'unknown')}</span><span class="conversationPreview ${needsReply ? 'needsReply' : ''}">${conversation.lastMessageDirection === 'outbound' ? '<b>You:</b> ' : ''}${escapeHtml(conversation.lastMessageText || 'No message preview')}</span></span>
        <span class="conversationSignals">${Number(conversation.unreadCount) > 0 ? `<b class="unreadCount">${escapeHtml(conversation.unreadCount)}</b>` : ''}${conversation.followup ? `<em class="followupSignal ${followupOverdue ? 'overdue' : ''}" title="${escapeHtml(conversation.followup.note || 'Scheduled follow-up')}">${followupOverdue ? 'overdue' : escapeHtml(timeLabel(conversation.followup.dueAt))}</em>` : ''}${needsReply ? '<em>reply</em>' : ''}</span>
      </button>`;
    }).join('');
    queue.querySelectorAll('[data-conversation-id]').forEach(button => {
      button.addEventListener('click', () => openConversation(button.dataset.conversationId));
    });
  }

  function updateContext(conversation) {
    const present = Boolean(conversation);
    const peer = conversation?.peerDisplayName || conversation?.peerUsername || 'Choose a thread';
    const account = conversation?.accountUsername ? `@${conversation.accountUsername}` : 'No account selected';
    const priority = conversation ? (localPriority.get(conversation.id) || conversation.priority || 'normal') : 'normal';
    pick('#bindingAccount').textContent = account;
    pick('#bindingConversation').textContent = present ? `@${conversation.peerUsername || peer}` : 'Choose a thread';
    pick('#bindingProfile').textContent = present ? `${account} profile` : 'Pending selection';
    pick('#bindingExecution').textContent = present ? 'C2 shadow · approval gated' : 'Approval gated';
    pick('#threadAvatar').textContent = present ? initial(peer) : '—';
    pick('#threadPeerName').textContent = peer;
    pick('#threadPeerHandle').textContent = present ? `@${conversation.peerUsername || 'unknown'} · last activity ${timeLabel(conversation.lastMessageAt)}` : 'Message history will appear here.';
    pick('#threadAccountLabel').textContent = present ? `SENDING IDENTITY · ${account}` : 'NO CONVERSATION SELECTED';
    pick('#contextAccount').textContent = account;
    pick('#contextPeer').textContent = present ? `@${conversation.peerUsername || 'unknown'}` : '—';
    pick('#contextProfile').textContent = present ? `${account} · synchronized identity` : 'Not resolved';
    pick('#contextStage').disabled = !present || loadingWorkflow;
    pick('#contextOwner').disabled = !present || loadingWorkflow;
    pick('#contextPriority').value = priority;
    pick('#contextPriority').disabled = !present;
    pick('#contextFollowup').disabled = true;
    pick('#conversationLabelDraft').disabled = !present || loadingWorkflow;
    pick('#addConversationLabel').disabled = !present || loadingWorkflow;
    pick('#conversationNoteDraft').disabled = !present || loadingWorkflow;
    pick('#addConversationNote').disabled = !present || loadingWorkflow;
    pick('#threadPriority').disabled = !present;
    pick('#threadPriority').setAttribute('aria-pressed', String(['high', 'urgent'].includes(priority)));
    pick('#threadPriority').classList.toggle('active', ['high', 'urgent'].includes(priority));
    pick('#refreshThread').disabled = !present || loadingThread;
    pick('#messageDraft').disabled = !present;
    pick('#openQuickMessages').disabled = !present;
    pick('#openSlashCommands').disabled = !present;
    pick('#inboxWorkspace').classList.toggle('mobileThreadOpen', present);
    updateReviewControl();
  }

  function renderMessages(messages) {
    const thread = pick('#messageThread');
    if (!messages.length) {
      thread.innerHTML = '<div class="inboxEmpty"><strong>No synchronized messages</strong><span>This conversation exists in the queue, but C2 returned no message history for it.</span></div>';
      return;
    }
    thread.innerHTML = `<div class="threadDateMarker"><span>Synchronized history</span></div>${messages.map(message => {
      const outbound = message.direction === 'outbound';
      const mediaCount = Array.isArray(message.media) ? message.media.length : 0;
      return `<article class="messageBubble ${outbound ? 'outbound' : 'inbound'}"><header><strong>${outbound ? 'You' : 'Peer'}</strong><time title="${escapeHtml(fullTime(message.sentAt || message.createdAt))}">${escapeHtml(timeLabel(message.sentAt || message.createdAt))}</time></header><p>${escapeHtml(message.body || (mediaCount ? 'Media attachment' : 'Empty message'))}</p>${mediaCount ? `<span class="messageMedia">${mediaCount} attachment${mediaCount === 1 ? '' : 's'} synchronized</span>` : ''}<footer>${escapeHtml(message.status || (outbound ? 'sent' : 'observed'))}</footer></article>`;
    }).join('')}`;
    requestAnimationFrame(() => { thread.scrollTop = thread.scrollHeight; });
  }

  async function loadMessages(conversationId, synchronize = true) {
    if (!conversationId || loadingThread) return;
    loadingThread = true;
    pick('#refreshThread').disabled = true;
    pick('#threadSyncState').className = 'threadStatusBar syncing';
    pick('#threadSyncState').innerHTML = '<span class="eventDot"></span><span>Synchronizing this thread from C2 shadow…</span>';
    pick('#messageThread').innerHTML = '<div class="messageLoading"><span></span><span></span><span></span><b>Loading message history</b></div>';
    let syncWarning = '';
    try {
      if (synchronize) await request(`/api/platforms/tiktok/conversations/${encodeURIComponent(conversationId)}/sync`, {});
    } catch (error) { syncWarning = error.message; }
    try {
      const result = await request(`/api/platforms/tiktok/conversations/${encodeURIComponent(conversationId)}/messages`);
      if (selectedId !== conversationId) return;
      renderMessages(Array.isArray(result.messages) ? result.messages : []);
      pick('#threadSyncState').className = `threadStatusBar ${syncWarning ? 'stale' : 'good'}`;
      pick('#threadSyncState').innerHTML = `<span class="eventDot ${syncWarning ? 'warn' : 'good'}"></span><span>${escapeHtml(syncWarning ? `Showing cached history · sync issue: ${syncWarning}` : 'Thread synchronized · draft-only controls active')}</span>`;
    } catch (error) {
      if (selectedId !== conversationId) return;
      pick('#messageThread').innerHTML = `<div class="inboxEmpty error"><strong>Message history unavailable</strong><span>${escapeHtml(error.message)}</span><button type="button" id="retryThreadLoad">Try again</button></div>`;
      pick('#retryThreadLoad')?.addEventListener('click', () => loadMessages(conversationId));
      pick('#threadSyncState').className = 'threadStatusBar stale';
      pick('#threadSyncState').innerHTML = '<span class="eventDot warn"></span><span>Thread could not be loaded.</span>';
    } finally {
      loadingThread = false;
      if (selectedId === conversationId) pick('#refreshThread').disabled = false;
    }
  }

  async function openConversation(conversationId) {
    if (!conversationId) return;
    selectedId = conversationId;
    renderQueue();
    updateContext(selectedConversation());
    pendingReplyAction = null;
    selectedWorkflow = null;
    pick('#replyApprovalCard').hidden = true;
    closeComposerMenu();
    await Promise.all([loadMessages(conversationId), loadWorkflow(conversationId)]);
  }

  async function loadConversations({ shadowSync = false } = {}) {
    if (loadingList) return;
    loadingList = true;
    const syncButton = pick('#syncTikTokInbox');
    syncButton.disabled = true;
    syncButton.textContent = shadowSync ? 'Synchronizing…' : 'Loading…';
    setFreshness('syncing', shadowSync ? 'Synchronizing C2 shadow…' : 'Loading Omni conversations…');
    pick('#conversationQueue').className = 'conversationQueue loadingState';
    pick('#conversationQueue').textContent = shadowSync ? 'Reading the latest C2 conversation state…' : 'Loading synchronized conversations…';
    try {
      if (shadowSync) await request('/api/platforms/tiktok/c2-shadow/sync', {});
      const result = await request('/api/platforms/tiktok/conversations');
      conversations = Array.isArray(result.conversations) ? result.conversations : [];
      lastSyncedAt = new Date();
      loaded = true;
      setFreshness('good', `${shadowSync ? 'Synchronized' : 'Loaded'} ${lastSyncedAt.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`);
      renderQueue();
      if (selectedId && !conversations.some(item => item.id === selectedId)) {
        selectedId = '';
        updateContext(null);
      }
    } catch (error) {
      setFreshness('stale', `Unavailable · ${error.message}`);
      if (loaded && conversations.length) {
        renderQueue();
      } else {
        pick('#conversationQueue').className = 'conversationQueue';
        pick('#conversationQueue').innerHTML = `<div class="inboxEmpty error"><strong>Conversation queue unavailable</strong><span>${escapeHtml(error.message)}</span><button id="retryInboxLoad" type="button">Try again</button></div>`;
        pick('#retryInboxLoad')?.addEventListener('click', () => loadConversations());
      }
    } finally {
      loadingList = false;
      syncButton.disabled = false;
      syncButton.textContent = 'Sync TikTok';
    }
  }

  async function setPriority(value) {
    const conversation = selectedConversation();
    if (!conversation) return;
    const previous = selectedWorkflow?.priority || conversation.priority || 'normal';
    localPriority.set(conversation.id, value);
    renderQueue();
    await saveWorkflow({ priority: value }, `Priority set to ${value}`);
    if (!selectedWorkflow) localPriority.set(conversation.id, previous);
  }

  function togglePriority() {
    const conversation = selectedConversation();
    if (!conversation) return;
    const current = localPriority.get(conversation.id) || conversation.priority || 'normal';
    setPriority(['high', 'urgent'].includes(current) ? 'normal' : 'high');
  }

  function insertDraft(text, templateId = '') {
    const draft = pick('#messageDraft');
    if (draft.disabled) return;
    const start = draft.selectionStart ?? draft.value.length;
    const end = draft.selectionEnd ?? draft.value.length;
    draft.value = `${draft.value.slice(0, start)}${text}${draft.value.slice(end)}`;
    draft.focus();
    draft.setSelectionRange(start + text.length, start + text.length);
    pick('#sendTikTokMessage').disabled = !draft.value.trim();
    closeComposerMenu();
    if (templateId) request(`/api/platforms/tiktok/message-templates/${encodeURIComponent(templateId)}/use`, { actor: 'operator' }).catch(() => {});
  }

  function resolveTemplateText(item) {
    const conversation = selectedConversation() || {};
    const values = {
      name: conversation.peerDisplayName || conversation.peerUsername || '',
      username: conversation.peerUsername ? `@${String(conversation.peerUsername).replace(/^@/, '')}` : '',
      account: conversation.accountUsername ? `@${String(conversation.accountUsername).replace(/^@/, '')}` : '',
      platform: 'TikTok',
      operator: selectedWorkflow?.assignedOperator || 'operator'
    };
    return String(item?.text || item?.body || '').replace(/\{\{(name|username|account|platform|operator)\}\}/gi,
      (_, key) => values[String(key).toLowerCase()] || '');
  }

  function insertMessageTemplate(item) {
    if (!item) return;
    insertDraft(resolveTemplateText(item), item.id);
  }

  function renderComposerMenu(mode = 'quick') {
    const menu = pick('#composerMenu');
    if (mode === 'commands') {
      menu.innerHTML = `<header><strong>Commands</strong><span>Insert only · nothing sends</span></header><button type="button" data-command="quick"><kbd>/quick</kbd><span>Open quick messages</span></button><button type="button" data-command="stored"><kbd>/stored</kbd><span>Open stored messages</span></button>${messageTemplates.filter(item => item.shortcut).map(item => `<button type="button" data-template-command="${escapeHtml(item.id)}"><kbd>/${escapeHtml(item.shortcut)}</kbd><span>${escapeHtml(item.label)}</span></button>`).join('')}`;
      menu.querySelector('[data-command="quick"]').onclick = () => renderComposerMenu('quick');
      menu.querySelector('[data-command="stored"]').onclick = () => renderComposerMenu('stored');
      menu.querySelectorAll('[data-template-command]').forEach(button => button.onclick = () => insertMessageTemplate(messageTemplates.find(item => item.id === button.dataset.templateCommand)));
    } else {
      const items = mode === 'stored' ? messageTemplates.filter(item => item.kind === 'stored') : quickMessages;
      menu.innerHTML = `<header><strong>${mode === 'stored' ? 'Stored messages' : 'Quick messages'}</strong><span>Omni team library · insert only</span></header>${items.length ? items.map(item => `<div class="quickMessageRow"><button type="button" data-quick-id="${escapeHtml(item.id)}"><b>${escapeHtml(item.label)}</b><span>${escapeHtml(item.text)}</span></button><button type="button" class="editQuickMessage" data-edit-quick="${escapeHtml(item.id)}" aria-label="Edit ${escapeHtml(item.label)}">Edit</button></div>`).join('') : '<div class="workflowEmpty">No stored messages yet. Use Manage library to add one.</div>'}`;
      menu.querySelectorAll('[data-quick-id]').forEach(button => button.onclick = () => insertMessageTemplate(messageTemplates.find(item => item.id === button.dataset.quickId) || quickMessages.find(item => item.id === button.dataset.quickId)));
      menu.querySelectorAll('[data-edit-quick]').forEach(button => button.onclick = () => {
        const item = messageTemplates.find(entry => entry.id === button.dataset.editQuick);
        closeComposerMenu();
        openResponseLibrary(item || null);
      });
    }
    menu.hidden = false;
  }

  function closeComposerMenu() { pick('#composerMenu').hidden = true; }

  function resetResponseTemplateForm(item = null) {
    pick('#responseTemplateId').value = item?.id || '';
    pick('#responseTemplateKind').value = item?.kind || 'quick';
    pick('#responseTemplateScope').value = item?.scope || 'team';
    pick('#responseTemplateName').value = item?.label || item?.name || '';
    pick('#responseTemplateShortcut').value = item?.shortcut || '';
    pick('#responseTemplatePlatform').value = item?.platform || '';
    pick('#responseTemplateBody').value = item?.text || item?.body || '';
    pick('#deactivateResponseTemplate').hidden = !item;
    pick('#responseTemplateFeedback').textContent = item ? 'Editing existing template.' : 'Create a reusable response.';
  }

  function renderResponseLibrary() {
    const list = pick('#responseLibraryList');
    list.innerHTML = messageTemplates.length ? messageTemplates.map(item => `<button type="button" class="responseLibraryItem" data-library-id="${escapeHtml(item.id)}"><span><strong>${escapeHtml(item.label)}</strong><small>${escapeHtml(item.kind)} · ${escapeHtml(item.scope)}${item.shortcut ? ` · /${escapeHtml(item.shortcut)}` : ''}</small></span><b>${Number(item.useCount || 0)} uses</b></button>`).join('') : '<div class="workflowEmpty">The response library is empty.</div>';
    list.querySelectorAll('[data-library-id]').forEach(button => button.onclick = () => resetResponseTemplateForm(messageTemplates.find(item => item.id === button.dataset.libraryId) || null));
  }

  function openResponseLibrary(item = null) {
    renderResponseLibrary();
    resetResponseTemplateForm(item);
    pick('#responseLibraryDialog').showModal();
  }

  async function saveResponseTemplate(event) {
    event.preventDefault();
    const id = pick('#responseTemplateId').value;
    const payload = {
      kind: pick('#responseTemplateKind').value,
      scope: pick('#responseTemplateScope').value,
      name: pick('#responseTemplateName').value.trim(),
      shortcut: pick('#responseTemplateShortcut').value.trim(),
      platform: pick('#responseTemplatePlatform').value,
      body: pick('#responseTemplateBody').value.trim(),
      actor: 'operator'
    };
    const button = pick('#saveResponseTemplate');
    button.disabled = true;
    pick('#responseTemplateFeedback').textContent = 'Saving…';
    try {
      const result = await request(id ? `/api/platforms/tiktok/message-templates/${encodeURIComponent(id)}` : '/api/platforms/tiktok/message-templates', payload, id ? 'PUT' : 'POST');
      await loadMessageTemplates();
      resetResponseTemplateForm(messageTemplates.find(item => item.id === result.template?.id) || null);
      renderResponseLibrary();
      pick('#responseTemplateFeedback').textContent = 'Saved to the Omni library.';
    } catch (error) { pick('#responseTemplateFeedback').textContent = error.message; }
    finally { button.disabled = false; }
  }

  async function deactivateResponseTemplate() {
    const id = pick('#responseTemplateId').value;
    if (!id) return;
    const button = pick('#deactivateResponseTemplate');
    button.disabled = true;
    try {
      await request(`/api/platforms/tiktok/message-templates/${encodeURIComponent(id)}`, { actor: 'operator' }, 'DELETE');
      await loadMessageTemplates();
      renderResponseLibrary();
      resetResponseTemplateForm(null);
      pick('#responseTemplateFeedback').textContent = 'Template deactivated.';
    } catch (error) { pick('#responseTemplateFeedback').textContent = error.message; }
    finally { button.disabled = false; }
  }

  const localDateTimeValue = date => {
    const shifted = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
    return shifted.toISOString().slice(0, 16);
  };

  function renderFollowupTemplateOptions(selected = '') {
    const select = pick('#followupTemplate');
    select.innerHTML = messageTemplates.map(item => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.label || item.name)}</option>`).join('');
    if (selected) select.value = selected;
  }

  function openFollowupDialog() {
    if (!selectedId) return;
    const current = selectedWorkflow?.followup || null;
    const due = current?.dueAt ? new Date(current.dueAt) : new Date(Date.now() + 24 * 60 * 60 * 1000);
    pick('#followupDueAt').value = localDateTimeValue(due);
    pick('#followupMode').value = current?.mode || 'reminder';
    pick('#followupNote').value = current?.note || '';
    pick('#followupStopOnReply').checked = current?.stopOnReply !== false;
    renderFollowupTemplateOptions(current?.templateId || '');
    pick('#followupTemplateField').hidden = pick('#followupMode').value !== 'approved_template';
    pick('#cancelExistingFollowup').hidden = !current;
    pick('#followupDialogFeedback').textContent = current ? 'Editing the currently scheduled follow-up.' : 'Reminder only is the safest default.';
    pick('#followupDialog').showModal();
  }

  async function saveFollowup(event) {
    event.preventDefault();
    if (!selectedId) return;
    const due = new Date(pick('#followupDueAt').value);
    const mode = pick('#followupMode').value;
    const button = pick('#saveFollowup');
    button.disabled = true;
    pick('#followupDialogFeedback').textContent = 'Saving…';
    try {
      const result = await request(workflowEndpoint('followup'), {
        dueAt: due.toISOString(), mode,
        templateId: mode === 'approved_template' ? pick('#followupTemplate').value : null,
        note: pick('#followupNote').value.trim(), stopOnReply: pick('#followupStopOnReply').checked,
        actor: 'operator'
      }, 'PUT');
      selectedWorkflow.followup = result.followup;
      const conversation = selectedConversation();
      if (conversation) conversation.followup = result.followup;
      renderQueue();
      pick('#followupDialog').close();
      showWorkflowFeedback('Follow-up scheduled', 'success');
      renderWorkflow();
    } catch (error) { pick('#followupDialogFeedback').textContent = error.message; }
    finally { button.disabled = false; }
  }

  async function cancelFollowup() {
    if (!selectedId || !selectedWorkflow?.followup) return;
    const button = pick('#cancelExistingFollowup');
    button.disabled = true;
    try {
      await request(workflowEndpoint('followup'), { actor: 'operator' }, 'DELETE');
      selectedWorkflow.followup = null;
      const conversation = selectedConversation();
      if (conversation) conversation.followup = null;
      renderQueue();
      pick('#followupDialog').close();
      showWorkflowFeedback('Follow-up cancelled', 'success');
      renderWorkflow();
    } catch (error) { pick('#followupDialogFeedback').textContent = error.message; }
    finally { button.disabled = false; }
  }

  function renderReplyAction(action) {
    pendingReplyAction = action || null;
    const card = pick('#replyApprovalCard');
    if (!action) { card.hidden = true; card.innerHTML = ''; updateReviewControl(); return; }
    const state = action.executionState || 'queued';
    const succeeded = state === 'succeeded' && action.result?.verified === true;
    const failed = state === 'failed' || state === 'cancelled';
    card.hidden = false;
    card.className = `replyApprovalCard ${succeeded ? 'verified' : failed ? 'failed' : ''}`.trim();
    card.innerHTML = `<header><div><p class="eyebrow">${succeeded ? 'VERIFIED ACTION RECEIPT' : failed ? 'ACTION FAILED' : 'EXPLICIT APPROVAL REQUIRED'}</p><h3>${succeeded ? 'Reply sent and verified' : failed ? 'Reply was not completed' : 'Review queued TikTok reply'}</h3></div><span class="tag ${succeeded ? 'good' : failed ? 'bad' : 'warn'}">${escapeHtml(succeeded ? 'Verified' : failed ? state : 'Not sent')}</span></header>
      <dl><div><dt>Peer</dt><dd>@${escapeHtml(action.draft?.peerUsername || 'unknown')}</dd></div><div><dt>Sending account</dt><dd>${escapeHtml(selectedConversation()?.accountUsername ? `@${selectedConversation().accountUsername}` : 'Unknown')}</dd></div></dl>
      <blockquote>${escapeHtml(action.draft?.body || '')}</blockquote>
      ${failed ? `<p class="replyFailure">${escapeHtml(action.failureDetail || 'The action could not be completed.')}</p>` : ''}
      <footer>${succeeded ? `<span>Verified by fresh thread sync · ${escapeHtml(fullTime(action.completedAt))}</span><button type="button" data-dismiss-receipt>Close receipt</button>` : failed ? '<button type="button" data-dismiss-receipt>Dismiss</button>' : `<span>Queued only. This expires in 15 minutes and has not contacted TikTok.</span><div><button type="button" data-cancel-reply>Keep as draft</button><button type="button" class="primary" data-approve-reply>Approve &amp; execute</button></div>`}</footer>`;
    card.querySelector('[data-cancel-reply]')?.addEventListener('click', () => renderReplyAction(null));
    card.querySelector('[data-dismiss-receipt]')?.addEventListener('click', () => renderReplyAction(null));
    card.querySelector('[data-approve-reply]')?.addEventListener('click', approveReplyAction);
  }

  async function queueReplyForReview() {
    const conversation = selectedConversation();
    const body = pick('#messageDraft').value.trim();
    if (!conversation || !body || pendingReplyAction) return;
    const button = pick('#sendTikTokMessage');
    button.disabled = true;
    button.textContent = 'Queuing review…';
    try {
      const result = await request(`/api/platforms/tiktok/conversations/${encodeURIComponent(conversation.id)}/replies`, { body, actor: 'operator' });
      renderReplyAction(result.action);
      button.textContent = 'Review queued';
    } catch (error) {
      pick('#threadSyncState').className = 'threadStatusBar stale';
      pick('#threadSyncState').innerHTML = `<span class="eventDot warn"></span><span>${escapeHtml(error.message)}</span>`;
      updateReviewControl();
    }
  }

  async function approveReplyAction(event) {
    // This function is wired only to the explicit approval button above. No key handler calls it.
    const action = pendingReplyAction;
    if (!action?.id) return;
    const button = event.currentTarget;
    button.disabled = true;
    button.textContent = 'Executing…';
    try {
      const result = await request(`/api/platforms/tiktok/reply-actions/${encodeURIComponent(action.id)}/approve-and-execute`, { approved: true, actor: 'operator' });
      renderReplyAction(result.action);
      pick('#messageDraft').value = '';
      updateReviewControl();
      await loadMessages(selectedId, false);
      await loadConversations();
    } catch (error) {
      try {
        const current = await request(`/api/platforms/tiktok/reply-actions/${encodeURIComponent(action.id)}`);
        renderReplyAction(current.action || current);
      } catch {
        action.executionState = 'failed'; action.failureDetail = error.message; renderReplyAction(action);
      }
    }
  }

  function moveSelection(offset) {
    if (!filtered.length) return;
    const currentIndex = filtered.findIndex(item => item.id === selectedId);
    const nextIndex = currentIndex < 0 ? 0 : Math.min(filtered.length - 1, Math.max(0, currentIndex + offset));
    if (filtered[nextIndex]?.id !== selectedId) openConversation(filtered[nextIndex].id);
  }

  pick('#syncTikTokInbox').addEventListener('click', () => loadConversations({ shadowSync: true }));
  pick('#conversationSearch').addEventListener('input', renderQueue);
  pick('#inboxFilters').addEventListener('click', event => {
    const button = event.target.closest('[data-inbox-filter]');
    if (!button) return;
    filter = button.dataset.inboxFilter;
    pick('#inboxFilters').querySelectorAll('button').forEach(item => item.classList.toggle('active', item === button));
    renderQueue();
  });
  pick('#refreshThread').addEventListener('click', () => Promise.all([loadMessages(selectedId), loadWorkflow(selectedId)]));
  pick('#backToInboxQueue').addEventListener('click', () => {
    selectedId = '';
    selectedWorkflow = null;
    pendingReplyAction = null;
    renderReplyAction(null);
    updateContext(null);
    renderStageOptions();
    pick('#conversationLabels').innerHTML = '<span class="workflowEmpty">No labels</span>';
    pick('#conversationNotes').innerHTML = '<div class="workflowEmpty">No internal notes yet.</div>';
    showWorkflowFeedback('Choose a conversation.');
    showControlFeedback('ownerFeedback');
    showControlFeedback('labelsFeedback');
    showControlFeedback('notesFeedback');
    renderQueue();
    pick('#conversationSearch').focus();
  });
  pick('#threadPriority').addEventListener('click', togglePriority);
  pick('#contextPriority').addEventListener('change', event => setPriority(event.target.value));
  pick('#contextStage').addEventListener('change', event => saveStage(event.target.value));
  pick('#contextOwner').addEventListener('blur', event => saveWorkflow({ assignedOperator: event.target.value.trim() }, 'Owner saved', 'ownerFeedback'));
  pick('#contextOwner').addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); }
  });
  pick('#addConversationLabel').addEventListener('click', () => {
    const field = pick('#conversationLabelDraft');
    const label = field.value.trim();
    if (!label) return;
    const labels = [...new Set([...(selectedWorkflow?.labels || []), label])];
    field.value = '';
    saveLabels(labels);
  });
  pick('#conversationLabelDraft').addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); pick('#addConversationLabel').click(); }
  });
  pick('#addConversationNote').addEventListener('click', addNote);
  pick('#markConversationRead').addEventListener('click', () => changeConversationState({ markRead: true }));
  pick('#archiveConversation').addEventListener('click', () => changeConversationState({ archived: !selectedWorkflow?.archived }));
  pick('#contextFollowup').addEventListener('click', openFollowupDialog);
  pick('#followupForm').addEventListener('submit', saveFollowup);
  pick('#closeFollowup').addEventListener('click', () => pick('#followupDialog').close());
  pick('#cancelExistingFollowup').addEventListener('click', cancelFollowup);
  pick('#followupMode').addEventListener('change', event => { pick('#followupTemplateField').hidden = event.target.value !== 'approved_template'; });
  pick('#openQuickMessages').addEventListener('click', () => renderComposerMenu('quick'));
  pick('#openSlashCommands').addEventListener('click', () => renderComposerMenu('commands'));
  pick('#manageResponseLibrary').addEventListener('click', () => openResponseLibrary());
  pick('#closeResponseLibrary').addEventListener('click', () => pick('#responseLibraryDialog').close());
  pick('#newResponseTemplate').addEventListener('click', () => resetResponseTemplateForm(null));
  pick('#responseTemplateForm').addEventListener('submit', saveResponseTemplate);
  pick('#deactivateResponseTemplate').addEventListener('click', deactivateResponseTemplate);
  pick('#inboxComposer').addEventListener('submit', event => { event.preventDefault(); queueReplyForReview(); });
  pick('#messageDraft').addEventListener('input', () => {
    if (pendingReplyAction) renderReplyAction(null);
    updateReviewControl();
  });
  pick('#messageDraft').addEventListener('keydown', event => {
    if (event.key === '/' && !event.ctrlKey && !event.metaKey && pick('#messageDraft').selectionStart === 0 && !pick('#messageDraft').value) {
      event.preventDefault(); renderComposerMenu('commands');
    }
    if (event.key === 'Escape') closeComposerMenu();
  });
  document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault(); pick('#conversationSearch').focus(); pick('#conversationSearch').select(); return;
    }
    if (event.key === 'Escape') { closeComposerMenu(); return; }
    if (isTyping(event.target) || event.ctrlKey || event.metaKey || event.altKey) return;
    const inboxOpen = !document.querySelector('[data-view-panel="inbox"]').hidden;
    if (!inboxOpen) return;
    if (event.key.toLowerCase() === 'j') { event.preventDefault(); moveSelection(1); }
    if (event.key.toLowerCase() === 'k') { event.preventDefault(); moveSelection(-1); }
    if (event.key.toLowerCase() === 'p') { event.preventDefault(); togglePriority(); }
    if (event.key === '/') { event.preventDefault(); pick('#messageDraft').focus(); renderComposerMenu('commands'); }
  });
  window.addEventListener('realomni:inbox-opened', () => { if (!loaded) Promise.all([loadStages(), loadMessageTemplates(), loadConversations()]); });
  updateContext(null);
  if (location.hash === '#inbox') Promise.all([loadStages(), loadMessageTemplates(), loadConversations()]);
})();
