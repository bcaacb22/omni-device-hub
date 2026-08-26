import { createHash, randomUUID } from 'node:crypto';
import { transaction } from '../storage/db.mjs';

const nowIso = clock => clock().toISOString();
const json = value => JSON.stringify(value && typeof value === 'object' ? value : {});
const normalizeUsername = value => String(value || '').trim().replace(/^@+/, '').toLowerCase();
const stableId = (kind, value) => `${kind}-${createHash('sha256').update(String(value)).digest('hex').slice(0, 32)}`;

function rowsOf(payload, names = []) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  for (const name of [...names, 'data', 'items', 'results']) if (Array.isArray(payload[name])) return payload[name];
  return [];
}

function cleanStatus(value) {
  const status = String(value || '').toLowerCase();
  return ['unread', 'read', 'needs_reply', 'replied', 'closed'].includes(status) ? status : 'read';
}

function cleanDirection(value) {
  return String(value || '').toLowerCase() === 'outbound' ? 'outbound' : 'inbound';
}

function cleanMessageStatus(value, direction) {
  const status = String(value || '').toLowerCase();
  if (['observed', 'draft', 'queued', 'sending', 'sent', 'delivered', 'failed'].includes(status)) return status;
  return direction === 'outbound' ? 'sent' : 'observed';
}

export function createC2ShadowService({
  db,
  baseUrl = process.env.C2_TIKTOK_BASE_URL || '',
  fetchImpl = fetch,
  clock = () => new Date()
}) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');

  async function get(path) {
    if (!base) throw new Error('C2 TikTok shadow sync is not configured.');
    const response = await fetchImpl(`${base}${path}`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(45000)
    });
    const contentType = response.headers?.get?.('content-type') || '';
    if (!response.ok) throw new Error(`C2 read failed (${response.status}).`);
    if (!contentType.includes('json')) throw new Error('C2 returned a non-JSON response.');
    return response.json();
  }

  async function post(path, body) {
    if (!base) throw new Error('C2 TikTok shadow sync is not configured.');
    const response = await fetchImpl(`${base}${path}`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60000)
    });
    const contentType = response.headers?.get?.('content-type') || '';
    let payload = null;
    if (contentType.includes('json')) payload = await response.json();
    if (!response.ok) throw new Error(`C2 send failed (${response.status}).`);
    if (!payload || typeof payload !== 'object') throw new Error('C2 send returned no verifiable message record.');
    return payload;
  }

  async function put(path, body) {
    if (!base) throw new Error('C2 TikTok shadow sync is not configured.');
    const response = await fetchImpl(`${base}${path}`, {
      method: 'PUT',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(45000)
    });
    const contentType = response.headers?.get?.('content-type') || '';
    let payload = null;
    if (contentType.includes('json')) payload = await response.json();
    if (!response.ok) throw new Error(`C2 update failed (${response.status}).`);
    return payload;
  }

  function sourceConversation(conversationId) {
    const row = db.prepare(`SELECT c.*, json_extract(c.metadata, '$.sourceAccountId') AS source_account_id
      FROM platform_conversations c WHERE c.id = ? AND c.platform = 'tiktok'`).get(String(conversationId || ''));
    if (!row) throw new Error('That TikTok conversation is not registered in Omni.');
    return row;
  }

  function status() {
    return { configured: Boolean(base), mode: 'read-only-shadow', platform: 'tiktok' };
  }

  async function syncConversations({ actor = 'operator' } = {}) {
    const [accountPayload, conversationPayload] = await Promise.all([
      get('/api/accounts'),
      get('/api/conversations')
    ]);
    const c2Accounts = rowsOf(accountPayload, ['accounts']);
    const conversations = rowsOf(conversationPayload, ['conversations']);
    const c2ById = new Map(c2Accounts.map(account => [String(account.id), account]));
    const omniAccounts = db.prepare(
      `SELECT id, username_normalized FROM platform_accounts WHERE platform = 'tiktok'`
    ).all();
    const omniByUsername = new Map(omniAccounts.map(account => [account.username_normalized, account]));
    const existing = db.prepare(
      `SELECT id, account_id FROM platform_conversations WHERE platform = 'tiktok' AND external_id = ?`
    );
    const insert = db.prepare(`INSERT INTO platform_conversations
      (id, platform, account_id, external_id, peer_external_id, peer_username, peer_display_name,
       peer_avatar_url, status, archived, unread_count, stage_key, last_message_text,
       last_message_at, last_message_direction, metadata, created_at, updated_at)
      VALUES (?, 'tiktok', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const update = db.prepare(`UPDATE platform_conversations SET
       account_id = ?, peer_external_id = ?, peer_username = ?, peer_display_name = ?,
       peer_avatar_url = ?, status = ?, archived = ?, unread_count = ?, stage_key = ?,
       last_message_text = ?, last_message_at = ?, last_message_direction = ?, metadata = ?, updated_at = ?
       WHERE id = ?`);
    const stamp = nowIso(clock);
    const summary = { observed: conversations.length, created: 0, updated: 0, ignored: 0, missingAccounts: [] };

    transaction(db, () => {
      for (const source of conversations) {
        const c2Account = c2ById.get(String(source.account_id));
        const username = normalizeUsername(c2Account?.username);
        const omniAccount = omniByUsername.get(username);
        if (!omniAccount || !source?.id) {
          summary.ignored += 1;
          if (username && !summary.missingAccounts.includes(username)) summary.missingAccounts.push(username);
          continue;
        }
        const externalId = String(source.id);
        const current = existing.get(externalId);
        const metadata = json({ source: 'c2-shadow', sourceAccountId: String(source.account_id || '') });
        const values = [
          omniAccount.id,
          source.peer_id == null ? null : String(source.peer_id),
          source.peer_username == null ? null : String(source.peer_username),
          source.peer_display_name == null ? null : String(source.peer_display_name),
          source.peer_avatar == null ? null : String(source.peer_avatar),
          cleanStatus(source.status),
          source.archived ? 1 : 0,
          Math.max(0, Number(source.unread_count) || 0),
          source.pipeline_stage_id == null ? null : String(source.pipeline_stage_id),
          source.last_message_text == null ? null : String(source.last_message_text),
          source.last_message_at == null ? null : String(source.last_message_at),
          source.last_message_direction == null ? null : cleanDirection(source.last_message_direction),
          metadata,
          stamp
        ];
        if (current) {
          update.run(...values, current.id);
          summary.updated += 1;
        } else {
          insert.run(stableId('conversation', externalId), omniAccount.id, externalId, ...values.slice(1), stamp);
          summary.created += 1;
        }
      }
      db.prepare(`INSERT INTO device_events
        (actor, event_type, result, detail, created_at) VALUES (?, 'c2.shadow.conversations', 'ok', ?, ?)`)
        .run(actor, `observed=${summary.observed} created=${summary.created} updated=${summary.updated} ignored=${summary.ignored}`, stamp);
    });
    return summary;
  }

  async function syncStages({ actor = 'operator' } = {}) {
    const stages = rowsOf(await get('/api/pipeline-stages'), ['stages']);
    const stamp = nowIso(clock);
    const find = db.prepare(`SELECT id FROM workflow_stages WHERE platform = 'tiktok' AND key = ?`);
    const insert = db.prepare(`INSERT INTO workflow_stages
      (id, platform, key, name, color, position, active, created_at, updated_at)
      VALUES (?, 'tiktok', ?, ?, ?, ?, 1, ?, ?)`);
    const update = db.prepare(`UPDATE workflow_stages SET name = ?, color = ?, position = ?, active = 1,
      updated_at = ? WHERE id = ?`);
    const summary = { observed: stages.length, created: 0, updated: 0, ignored: 0 };
    transaction(db, () => {
      for (const stage of stages) {
        if (!stage?.id || !String(stage.name || '').trim()) { summary.ignored += 1; continue; }
        const key = String(stage.id);
        const current = find.get(key);
        if (current) {
          update.run(String(stage.name).trim(), stage.color == null ? null : String(stage.color),
            Number(stage.position) || 0, stamp, current.id);
          summary.updated += 1;
        } else {
          insert.run(stableId('stage', key), key, String(stage.name).trim(),
            stage.color == null ? null : String(stage.color), Number(stage.position) || 0, stamp, stamp);
          summary.created += 1;
        }
      }
      db.prepare(`INSERT INTO device_events (actor, event_type, result, detail, created_at)
        VALUES (?, 'c2.shadow.stages', 'ok', ?, ?)`).run(actor,
          `observed=${summary.observed} created=${summary.created} updated=${summary.updated} ignored=${summary.ignored}`, stamp);
    });
    return summary;
  }

  async function syncMessages(conversationId, { actor = 'operator' } = {}) {
    const conversation = db.prepare(
      `SELECT * FROM platform_conversations WHERE id = ? AND platform = 'tiktok'`
    ).get(String(conversationId || ''));
    if (!conversation) throw new Error('That TikTok conversation is not registered in Omni.');
    const payload = await get(`/api/messages?conversation_id=${encodeURIComponent(conversation.external_id)}`);
    const messages = rowsOf(payload, ['messages']);
    const find = db.prepare(
      `SELECT id FROM platform_messages WHERE account_id = ? AND external_id = ?`
    );
    const insert = db.prepare(`INSERT INTO platform_messages
      (id, conversation_id, account_id, external_id, direction, body, media_json, status,
       sent_at, observed_at, metadata, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const update = db.prepare(`UPDATE platform_messages SET
      direction = ?, body = ?, media_json = ?, status = ?, sent_at = ?, observed_at = ?,
      metadata = ?, updated_at = ? WHERE id = ?`);
    const stamp = nowIso(clock);
    const summary = { observed: messages.length, created: 0, updated: 0, ignored: 0 };
    transaction(db, () => {
      for (const source of messages) {
        if (!source?.id) { summary.ignored += 1; continue; }
        const externalId = String(source.id);
        const direction = cleanDirection(source.direction);
        const values = [
          direction,
          source.body == null ? null : String(source.body),
          json(source.media_url ? [{ url: String(source.media_url), source: 'c2-shadow' }] : []),
          cleanMessageStatus(source.status, direction),
          source.sent_at == null ? null : String(source.sent_at),
          stamp,
          json({ source: 'c2-shadow', c2MessageId: source.tiktok_msg_id == null ? null : String(source.tiktok_msg_id) }),
          stamp
        ];
        const current = find.get(conversation.account_id, externalId);
        if (current) {
          update.run(...values, current.id);
          summary.updated += 1;
        } else {
          insert.run(stableId('message', `${conversation.account_id}:${externalId}`), conversation.id,
            conversation.account_id, externalId, ...values.slice(0, 7), stamp, values[7]);
          summary.created += 1;
        }
      }
      db.prepare(`INSERT INTO device_events
        (actor, account_id, event_type, result, detail, created_at)
        VALUES (?, ?, 'c2.shadow.messages', 'ok', ?, ?)`)
        .run(actor, conversation.account_id,
          `conversation=${conversation.id} observed=${summary.observed} created=${summary.created} updated=${summary.updated} ignored=${summary.ignored}`,
          stamp);
    });
    return summary;
  }

  function listConversations({ accountId = null } = {}) {
    const where = accountId ? 'WHERE c.account_id = ?' : '';
    const parameters = accountId ? [Number(accountId)] : [];
    return db.prepare(`SELECT c.*, a.username, a.display_name AS account_display_name
      FROM platform_conversations c
      JOIN platform_accounts a ON a.id = c.account_id
      ${where}
      ORDER BY COALESCE(c.last_message_at, c.updated_at) DESC`).all(...parameters).map(row => ({
        id: row.id,
        platform: row.platform,
        accountId: row.account_id,
        accountUsername: row.username,
        externalId: row.external_id,
        peerUsername: row.peer_username,
        peerDisplayName: row.peer_display_name,
        peerAvatarUrl: row.peer_avatar_url,
        status: row.status,
        archived: Boolean(row.archived),
        unreadCount: row.unread_count,
        priority: row.priority,
        stageKey: row.stage_key,
        assignedOperator: row.assigned_operator,
        lastMessageText: row.last_message_text,
        lastMessageAt: row.last_message_at,
        lastMessageDirection: row.last_message_direction,
        updatedAt: row.updated_at
      }));
  }

  function listMessages(conversationId) {
    return db.prepare(`SELECT id, conversation_id, account_id, external_id, direction, body,
      media_json, status, sent_at, observed_at, created_at, updated_at
      FROM platform_messages WHERE conversation_id = ? ORDER BY COALESCE(sent_at, created_at), id`)
      .all(String(conversationId || '')).map(row => ({
        id: row.id,
        conversationId: row.conversation_id,
        accountId: row.account_id,
        externalId: row.external_id,
        direction: row.direction,
        body: row.body,
        media: JSON.parse(row.media_json || '[]'),
        status: row.status,
        sentAt: row.sent_at,
        observedAt: row.observed_at,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      }));
  }

  function listStages() {
    return db.prepare(`SELECT id, key, name, color, position FROM workflow_stages
      WHERE platform = 'tiktok' AND active = 1 ORDER BY position, name`).all().map(row => ({
        id: row.id, externalId: row.key, name: row.name, color: row.color, position: row.position
      }));
  }

  function getWorkflow(conversationId) {
    const conversation = sourceConversation(conversationId);
    const labels = db.prepare(`SELECT label FROM conversation_labels WHERE conversation_id = ? ORDER BY label`)
      .all(conversation.id).map(row => row.label);
    const notes = db.prepare(`SELECT id, actor, body, source, external_id, created_at, updated_at
      FROM conversation_notes WHERE conversation_id = ? ORDER BY created_at DESC`).all(conversation.id).map(row => ({
        id: row.id, actor: row.actor, body: row.body, source: row.source,
        externalId: row.external_id, createdAt: row.created_at, updatedAt: row.updated_at
      }));
    return {
      conversationId: conversation.id,
      priority: conversation.priority,
      stageExternalId: conversation.stage_key,
      assignedOperator: conversation.assigned_operator,
      archived: Boolean(conversation.archived),
      status: conversation.status,
      unreadCount: conversation.unread_count,
      labels,
      notes
    };
  }

  function updateInternalWorkflow(conversationId, values, { actor = 'operator' } = {}) {
    const conversation = sourceConversation(conversationId);
    const priority = values.priority == null ? conversation.priority : String(values.priority).toLowerCase();
    if (!['low', 'normal', 'high', 'urgent'].includes(priority)) throw new Error('Unknown conversation priority.');
    const assignedOperator = values.assignedOperator === undefined
      ? conversation.assigned_operator
      : (String(values.assignedOperator || '').trim() || null);
    const stamp = nowIso(clock);
    transaction(db, () => {
      db.prepare(`UPDATE platform_conversations SET priority = ?, assigned_operator = ?, updated_at = ? WHERE id = ?`)
        .run(priority, assignedOperator, stamp, conversation.id);
      db.prepare(`INSERT INTO device_events (actor, account_id, event_type, result, detail, created_at)
        VALUES (?, ?, 'conversation.workflow.updated', 'ok', ?, ?)`).run(actor, conversation.account_id,
          `conversation=${conversation.id} priority=${priority} assigned=${assignedOperator || 'unassigned'}`, stamp);
    });
    return getWorkflow(conversation.id);
  }

  function setStage(conversationId, stageExternalId, { actor = 'operator' } = {}) {
    const conversation = sourceConversation(conversationId);
    const stageId = String(stageExternalId || '').trim() || null;
    if (stageId && !db.prepare(`SELECT 1 FROM workflow_stages WHERE platform = 'tiktok' AND key = ? AND active = 1`).get(stageId)) {
      throw new Error('That TikTok lead stage is not registered in Omni.');
    }
    const stamp = nowIso(clock);
    db.prepare(`UPDATE platform_conversations SET stage_key = ?, updated_at = ? WHERE id = ?`)
      .run(stageId, stamp, conversation.id);
    db.prepare(`INSERT INTO device_events (actor, account_id, event_type, result, detail, created_at)
      VALUES (?, ?, 'conversation.stage.changed', 'ok', ?, ?)`).run(actor, conversation.account_id,
        `conversation=${conversation.id} stage=${stageId || 'unassigned'}`, stamp);
    return getWorkflow(conversation.id);
  }

  function setLabels(conversationId, labels, { actor = 'operator' } = {}) {
    const conversation = sourceConversation(conversationId);
    const cleaned = [...new Set((Array.isArray(labels) ? labels : []).map(value => String(value || '').trim()).filter(Boolean))];
    if (cleaned.length > 30 || cleaned.some(label => label.length > 80)) throw new Error('Conversation labels are too large.');
    const stamp = nowIso(clock);
    transaction(db, () => {
      db.prepare(`DELETE FROM conversation_labels WHERE conversation_id = ?`).run(conversation.id);
      const insert = db.prepare(`INSERT INTO conversation_labels (conversation_id, label, actor, created_at) VALUES (?, ?, ?, ?)`);
      for (const label of cleaned) insert.run(conversation.id, label, actor, stamp);
      db.prepare(`INSERT INTO device_events (actor, account_id, event_type, result, detail, created_at)
        VALUES (?, ?, 'conversation.labels.changed', 'ok', ?, ?)`).run(actor, conversation.account_id,
          `conversation=${conversation.id} labels=${cleaned.length}`, stamp);
    });
    return getWorkflow(conversation.id);
  }

  function addNote(conversationId, body, { actor = 'operator' } = {}) {
    const conversation = sourceConversation(conversationId);
    const text = String(body || '').trim();
    if (!text) throw new Error('Write a note first.');
    if (text.length > 4000) throw new Error('The note is too long.');
    const stamp = nowIso(clock);
    const id = randomUUID();
    db.prepare(`INSERT INTO conversation_notes
      (id, conversation_id, actor, body, created_at, updated_at, source, external_id)
      VALUES (?, ?, ?, ?, ?, ?, 'omni', NULL)`).run(id, conversation.id, actor, text, stamp, stamp);
    db.prepare(`INSERT INTO device_events (actor, account_id, event_type, result, detail, created_at)
      VALUES (?, ?, 'conversation.note.added', 'ok', ?, ?)`).run(actor, conversation.account_id,
        `conversation=${conversation.id} source=omni`, stamp);
    return getWorkflow(conversation.id);
  }

  async function setConversationState(conversationId, values, { actor = 'operator' } = {}) {
    const conversation = sourceConversation(conversationId);
    const payload = {};
    if (values.archived !== undefined) payload.archived = values.archived === true;
    if (values.markRead === true) { payload.unread_count = 0; payload.status = 'read'; }
    if (!Object.keys(payload).length) throw new Error('Choose a conversation state change.');
    await put(`/api/conversations/${encodeURIComponent(conversation.external_id)}`, payload);
    const stamp = nowIso(clock);
    db.prepare(`UPDATE platform_conversations SET archived = COALESCE(?, archived),
      unread_count = CASE WHEN ? = 1 THEN 0 ELSE unread_count END,
      status = CASE WHEN ? = 1 THEN 'read' ELSE status END, updated_at = ? WHERE id = ?`)
      .run(payload.archived === undefined ? null : (payload.archived ? 1 : 0), values.markRead === true ? 1 : 0,
        values.markRead === true ? 1 : 0, stamp, conversation.id);
    db.prepare(`INSERT INTO device_events (actor, account_id, event_type, result, detail, created_at)
      VALUES (?, ?, 'conversation.state.changed', 'ok', ?, ?)`).run(actor, conversation.account_id,
        `conversation=${conversation.id} fields=${Object.keys(payload).join(',')}`, stamp);
    return getWorkflow(conversation.id);
  }

  function queueReply(conversationId, body, { actor = 'operator' } = {}) {
    const conversation = db.prepare(
      `SELECT c.*, json_extract(c.metadata, '$.sourceAccountId') AS source_account_id
         FROM platform_conversations c
        WHERE c.id = ? AND c.platform = 'tiktok'`
    ).get(String(conversationId || ''));
    if (!conversation) throw new Error('That TikTok conversation is not registered in Omni.');
    const text = String(body || '').trim();
    if (!text) throw new Error('Write a reply first.');
    if (text.length > 4000) throw new Error('The reply is too long.');
    if (!conversation.source_account_id || !conversation.peer_username) {
      throw new Error('The C2 source account or conversation peer is missing.');
    }
    const createdAt = nowIso(clock);
    const expiresAt = new Date(clock().getTime() + 15 * 60 * 1000).toISOString();
    const id = randomUUID();
    const idempotencyKey = `c2-reply:${conversation.id}:${id}`;
    const request = {
      conversationId: conversation.id,
      sourceConversationId: conversation.external_id,
      sourceAccountId: String(conversation.source_account_id),
      peerUsername: conversation.peer_username,
      body: text
    };
    db.prepare(`INSERT INTO platform_action_receipts
      (id, action_name, idempotency_key, platform, actor, account_id, conversation_id,
       approval_state, execution_state, request_json, evidence_json, created_at, updated_at)
      VALUES (?, 'message.reply', ?, 'tiktok', ?, ?, ?, 'pending', 'queued', ?, ?, ?, ?)`)
      .run(id, idempotencyKey, actor, conversation.account_id, conversation.id, json(request),
        json({ approvalExpiresAt: expiresAt, source: 'c2-shadow' }), createdAt, createdAt);
    return getReplyAction(id);
  }

  function getReplyAction(id) {
    const row = db.prepare(`SELECT id, action_name, platform, actor, account_id, conversation_id,
      approval_state, execution_state, request_json, result_json, evidence_json, failure_code,
      failure_detail, approved_by, approved_at, started_at, completed_at, created_at, updated_at
      FROM platform_action_receipts WHERE id = ? AND action_name = 'message.reply'`).get(String(id || ''));
    if (!row) throw new Error('That reply approval does not exist.');
    const request = JSON.parse(row.request_json || '{}');
    const evidence = JSON.parse(row.evidence_json || '{}');
    return {
      id: row.id,
      actionName: row.action_name,
      platform: row.platform,
      actor: row.actor,
      accountId: row.account_id,
      conversationId: row.conversation_id,
      approvalState: row.approval_state,
      executionState: row.execution_state,
      draft: { peerUsername: request.peerUsername, body: request.body },
      result: row.result_json ? JSON.parse(row.result_json) : null,
      evidence,
      failureCode: row.failure_code,
      failureDetail: row.failure_detail,
      approvedBy: row.approved_by,
      approvedAt: row.approved_at,
      startedAt: row.started_at,
      completedAt: row.completed_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  async function approveAndExecuteReply(id, { actor = 'operator', approved = false } = {}) {
    if (approved !== true) throw new Error('Explicit reply approval is required.');
    const receipt = getReplyAction(id);
    if (receipt.approvalState !== 'pending' || receipt.executionState !== 'queued') {
      throw new Error('That reply is not pending approval.');
    }
    const expiresAt = new Date(receipt.evidence.approvalExpiresAt || 0).getTime();
    if (!expiresAt || expiresAt <= clock().getTime()) {
      const stamp = nowIso(clock);
      db.prepare(`UPDATE platform_action_receipts SET approval_state = 'expired', execution_state = 'cancelled',
        failure_code = 'approval_expired', failure_detail = 'Approval expired before execution.',
        completed_at = ?, updated_at = ? WHERE id = ?`).run(stamp, stamp, receipt.id);
      throw new Error('That reply approval has expired.');
    }
    const row = db.prepare('SELECT request_json FROM platform_action_receipts WHERE id = ?').get(receipt.id);
    const request = JSON.parse(row.request_json);
    const startedAt = nowIso(clock);
    db.prepare(`UPDATE platform_action_receipts SET approval_state = 'approved', execution_state = 'running',
      approved_by = ?, approved_at = ?, started_at = ?, updated_at = ? WHERE id = ?`)
      .run(actor, startedAt, startedAt, startedAt, receipt.id);
    try {
      const sent = await post('/api/messages/send', {
        accountId: request.sourceAccountId,
        peerUsername: request.peerUsername,
        body: request.body
      });
      await syncMessages(request.conversationId, { actor });
      const sourceMessageId = sent.id == null ? null : String(sent.id);
      const platformMessageId = sent.tiktok_msg_id == null ? null : String(sent.tiktok_msg_id);
      const verified = Boolean(
        (sourceMessageId && db.prepare(`SELECT 1 FROM platform_messages WHERE account_id = ? AND external_id = ?`).get(receipt.accountId, sourceMessageId)) ||
        (platformMessageId && db.prepare(`SELECT 1 FROM platform_messages
          WHERE account_id = ? AND json_extract(metadata, '$.c2MessageId') = ?`).get(receipt.accountId, platformMessageId))
      );
      if (!verified) throw new Error('C2 accepted the reply, but a fresh thread sync could not verify it.');
      const completedAt = nowIso(clock);
      const result = { sourceMessageId, platformMessageId, status: String(sent.status || 'sent'), verified: true };
      db.prepare(`UPDATE platform_action_receipts SET execution_state = 'succeeded', result_json = ?,
        evidence_json = ?, completed_at = ?, updated_at = ? WHERE id = ?`)
        .run(json(result), json({ ...receipt.evidence, verifiedBy: 'fresh-thread-sync', verifiedAt: completedAt }),
          completedAt, completedAt, receipt.id);
      return getReplyAction(receipt.id);
    } catch (error) {
      const completedAt = nowIso(clock);
      db.prepare(`UPDATE platform_action_receipts SET execution_state = 'failed', failure_code = 'send_or_verify_failed',
        failure_detail = ?, completed_at = ?, updated_at = ? WHERE id = ?`)
        .run(String(error.message || error).slice(0, 500), completedAt, completedAt, receipt.id);
      throw error;
    }
  }

  return {
    status, syncConversations, syncMessages, syncStages, listConversations, listMessages, listStages,
    getWorkflow, updateInternalWorkflow, setStage, setLabels, addNote, setConversationState,
    queueReply, getReplyAction, approveAndExecuteReply
  };
}
