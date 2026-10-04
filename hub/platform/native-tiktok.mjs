import { createHash } from 'node:crypto';

const json = value => JSON.stringify(value ?? {});
const stableId = (kind, value) => `${kind}-${createHash('sha256').update(String(value)).digest('hex').slice(0, 32)}`;
const iso = value => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? new Date(number).toISOString() : null;
};

export function createNativeTikTokService({ db, snapshotDevice, sendDeviceMessage = null, assignmentReady = null, clock = () => new Date() }) {
  if (!db || typeof snapshotDevice !== 'function') throw new Error('Native TikTok requires the Omni database and ReDroid snapshot worker.');

  function ingest(accountId, deviceId, snapshot, actor = 'operator') {
    const account = db.prepare('SELECT username_normalized, metadata FROM platform_accounts WHERE id=?').get(accountId);
    const accountMetadata = JSON.parse(account?.metadata || '{}');
    const observedId = String(snapshot.selfExternalId || '');
    const expectedId = accountMetadata.nativeSelfExternalId;
    if (!/^\d+$/.test(observedId) || (expectedId
      ? String(expectedId) !== observedId
      : String(snapshot.selfUsername || '').toLowerCase() !== account?.username_normalized)) {
      throw new Error('The foreground TikTok identity does not match the assigned account.');
    }
    const stamp = clock().toISOString();
    const findConversation = db.prepare(`SELECT id, last_message_text, last_message_at,
      last_message_direction FROM platform_conversations WHERE account_id = ? AND external_id = ?`);
    const insertConversation = db.prepare(`INSERT INTO platform_conversations
      (id, platform, account_id, external_id, peer_external_id, peer_username, peer_display_name,
       peer_avatar_url, status, archived, unread_count, last_message_text, last_message_at,
       last_message_direction, metadata, created_at, updated_at)
      VALUES (?, 'tiktok', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`);
    const updateConversation = db.prepare(`UPDATE platform_conversations SET
      peer_external_id=?, peer_username=?, peer_display_name=?, peer_avatar_url=?, status=?,
      unread_count=?, last_message_text=?, last_message_at=?, last_message_direction=?, metadata=?, updated_at=?
      WHERE id=?`);
    const findMessage = db.prepare(`SELECT id FROM platform_messages WHERE account_id = ? AND external_id = ?`);
    const insertMessage = db.prepare(`INSERT INTO platform_messages
      (id, conversation_id, account_id, external_id, direction, body, media_json, status,
       sent_at, observed_at, metadata, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'observed', ?, ?, ?, ?, ?)`);
    const updateMessage = db.prepare(`UPDATE platform_messages SET direction=?, body=?, media_json=?,
      sent_at=?, observed_at=?, metadata=?, updated_at=? WHERE id=?`);
    const conversationIds = new Map();
    const summary = { deviceId, accountId, observedConversations: snapshot.conversations.length,
      observedMessages: snapshot.messages.length, conversationsCreated: 0, conversationsUpdated: 0,
      messagesCreated: 0, messagesUpdated: 0 };
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!expectedId) {
        db.prepare('UPDATE platform_accounts SET metadata=?, updated_at=? WHERE id=?')
          .run(json({ ...accountMetadata, nativeSelfExternalId: observedId }), stamp, accountId);
      }
      for (const source of snapshot.conversations) {
        const current = findConversation.get(accountId, source.externalId);
        const id = current?.id || stableId('conversation', `${accountId}:${source.externalId}`);
        conversationIds.set(source.externalId, id);
        // A transport that cannot read message history (the accessibility reader,
        // used when the app encrypts its store) reports no timestamps and no body.
        // Those fields are what the inbox sorts on, so a null must never overwrite
        // a value already recorded: doing so would strip real ordering and previews
        // from every conversation the moment an encrypted-store vessel synced, and
        // leave those rows sorting by updated_at -- reshuffling the whole inbox on
        // each poll. Absent means "not observed", never "gone".
        const observedAt = iso(source.lastMessageTime);
        const lastMessageAt = observedAt || current?.last_message_at || null;
        const lastMessageBody = source.lastMessageBody || current?.last_message_text || null;
        const lastMessageDirection = source.lastMessageDirection || current?.last_message_direction || null;
        const status = source.unreadCount > 0 || lastMessageDirection === 'inbound' ? 'needs_reply' : 'read';
        const metadata = json({ source: 'native-redroid', deviceId, selfExternalId: snapshot.selfExternalId,
          lastMessageExternalId: source.lastMessageExternalId, readTransport: snapshot.readTransport || 'im-db-pull' });
        const values = [source.peer?.externalId || null, source.peer?.username || null,
          source.peer?.displayName || null, source.peer?.avatarUrl || null, status,
          source.unreadCount || 0, lastMessageBody, lastMessageAt,
          lastMessageDirection, metadata, stamp];
        if (current) { updateConversation.run(...values, id); summary.conversationsUpdated++; }
        else {
          insertConversation.run(id, accountId, source.externalId, ...values.slice(0, 5), values[5],
            ...values.slice(6), stamp);
          summary.conversationsCreated++;
        }
      }
      for (const source of snapshot.messages) {
        const conversationId = conversationIds.get(source.conversationExternalId)
          || findConversation.get(accountId, source.conversationExternalId)?.id;
        if (!conversationId) continue;
        const current = findMessage.get(accountId, source.externalId);
        const id = current?.id || stableId('message', `${accountId}:${source.externalId}`);
        const media = source.media ? [{ type: source.type, source: 'native-redroid' }] : [];
        const metadata = json({ source: 'native-redroid', deviceId, tiktokType: source.type,
          readStatus: source.readStatus, statusCode: source.statusCode });
        const values = [source.direction, source.body || null, json(media), iso(source.sentTime), stamp, metadata, stamp];
        if (current) { updateMessage.run(...values, id); summary.messagesUpdated++; }
        else {
          insertMessage.run(id, conversationId, accountId, source.externalId, ...values.slice(0, 6), stamp, values[6]);
          summary.messagesCreated++;
        }
      }
      db.prepare(`INSERT INTO device_events (actor, device_id, account_id, event_type, result, detail, created_at)
        VALUES (?, ?, ?, 'tiktok.native.sync', 'ok', ?, ?)`).run(actor, deviceId, accountId,
          `conversations=${summary.observedConversations} messages=${summary.observedMessages}`, stamp);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return summary;
  }

  async function syncActive({ actor = 'operator' } = {}) {
    const assignments = db.prepare(`SELECT a.account_id, a.device_id
      FROM device_assignments a JOIN platform_accounts p ON p.id=a.account_id
      WHERE a.active=1 AND a.device_id IS NOT NULL AND p.platform='tiktok' ORDER BY a.id`).all();
    const result = { source: 'native-redroid', assignments: assignments.length, synced: [], failed: [] };
    for (const assignment of assignments) {
      try {
        const snapshot = await snapshotDevice(Number(assignment.device_id));
        result.synced.push(ingest(Number(assignment.account_id), Number(assignment.device_id), snapshot, actor));
      } catch (error) {
        result.failed.push({ accountId: Number(assignment.account_id), deviceId: Number(assignment.device_id), error: error.message });
      }
    }
    return result;
  }

  async function syncConversation(conversationId, { actor = 'operator' } = {}) {
    const context = db.prepare(`SELECT c.account_id, a.device_id FROM platform_conversations c
      JOIN device_assignments a ON a.account_id=c.account_id AND a.active=1
      WHERE c.id=? AND c.platform='tiktok' AND a.device_id IS NOT NULL`).get(String(conversationId));
    if (!context) throw new Error('That conversation has no active TikTok ReDroid assignment.');
    const snapshot = await snapshotDevice(Number(context.device_id));
    return ingest(Number(context.account_id), Number(context.device_id), snapshot, actor);
  }

  function actionRow(id) {
    return db.prepare(`SELECT r.*, c.external_id AS conversation_external_id,
      c.peer_username, c.peer_display_name, c.metadata AS conversation_metadata,
      a.id AS assignment_id, a.device_id AS assigned_device_id, a.proxy_id AS assigned_proxy_id
      FROM platform_action_receipts r
      JOIN platform_conversations c ON c.id=r.conversation_id
      JOIN device_assignments a ON a.account_id=r.account_id AND a.active=1
      WHERE r.id=? AND r.action_name='message.reply' AND r.platform='tiktok'`).get(String(id || ''));
  }

  async function approveAndExecuteReply(id, { actor = 'operator', approved = false } = {}) {
    if (approved !== true) throw new Error('Explicit reply approval is required.');
    if (typeof sendDeviceMessage !== 'function') throw new Error('Native TikTok reply execution is unavailable.');
    const row = actionRow(id);
    if (!row) throw new Error('That native TikTok reply approval does not exist.');
    if (row.approval_state !== 'pending' || row.execution_state !== 'queued') {
      // Crash-mid-send recovery: a receipt stuck 'running' means a previous
      // attempt died between the tap and the receipt write. If the message
      // itself landed (a later sync pulled the outbound), close the receipt
      // as succeeded — NEVER re-send. Nothing landed: leave it to the operator.
      if (row.execution_state === 'running') {
        const request = JSON.parse(row.request_json || '{}');
        const landed = db.prepare(`SELECT external_id FROM platform_messages
            WHERE account_id=? AND conversation_id=? AND direction='outbound' AND body=?
              AND json_extract(metadata,'$.source')='native-redroid'
              AND created_at >= ? LIMIT 1`)
          .get(row.account_id, row.conversation_id, request.body, row.started_at || row.created_at);
        if (landed) {
          const closedAt = clock().toISOString();
          db.prepare(`UPDATE platform_action_receipts SET execution_state='succeeded',
              failure_code=NULL, failure_detail=NULL, result_json=?, completed_at=?, updated_at=? WHERE id=?`)
            .run(json({ status: 'sent', verified: true, recoveredFromAmbiguousState: true }), closedAt, closedAt, row.id);
          return { status: 'sent', verified: true, recoveredFromAmbiguousState: true };
        }
        throw new Error('This reply is already executing. If the device crashed mid-send, the next sync resolves it — re-approve only once the running attempt is confirmed dead.');
      }
      throw new Error('That reply is not pending approval.');
    }
    const evidence = JSON.parse(row.evidence_json || '{}');
    const request = JSON.parse(row.request_json || '{}');
    if (new Date(evidence.approvalExpiresAt || 0).getTime() <= clock().getTime()) {
      const stamp = clock().toISOString();
      db.prepare(`UPDATE platform_action_receipts SET approval_state='expired', execution_state='cancelled',
        failure_code='approval_expired', failure_detail='Approval expired before execution.', completed_at=?, updated_at=? WHERE id=?`)
        .run(stamp, stamp, row.id);
      throw new Error('That reply approval has expired.');
    }
    const metadata = JSON.parse(row.conversation_metadata || '{}');
    if (metadata.source !== 'native-redroid') throw new Error('That conversation is not backed by a native ReDroid profile.');
    if (!row.assigned_device_id || !row.assigned_proxy_id) throw new Error('The TikTok account is missing its active device or proxy binding.');
    if (!/^\d+$/.test(String(metadata.selfExternalId || ''))) {
      throw new Error('Refresh this conversation to verify its TikTok sender identity.');
    }
    const accountMetadata = JSON.parse(db.prepare('SELECT metadata FROM platform_accounts WHERE id=?').get(row.account_id)?.metadata || '{}');
    if (String(accountMetadata.nativeSelfExternalId || '') !== String(metadata.selfExternalId)) {
      throw new Error('The approved conversation does not match the assigned TikTok identity.');
    }
    if (typeof assignmentReady === 'function') await assignmentReady(Number(row.assignment_id), actor);
    const startedAt = clock().toISOString();
    // Atomic claim: only the caller that flips queued->running executes. Two
    // concurrent approvals (double-click, two tabs) cannot both send.
    const claimed = db.prepare(`UPDATE platform_action_receipts SET approval_state='approved', execution_state='running',
        device_id=?, proxy_id=?, approved_by=?, approved_at=?, started_at=?, updated_at=?
        WHERE id=? AND execution_state='queued'`)
      .run(row.assigned_device_id, row.assigned_proxy_id, actor, startedAt, startedAt, startedAt, row.id);
    if (claimed.changes !== 1) {
      const current = actionRow(id);
      // A receipt stuck 'running' means a previous attempt crashed mid-send.
      // Before anything else, check whether the message actually landed: if an
      // identical outbound exists since that attempt started, the send DID
      // happen — close the receipt as succeeded, never re-send.
      if (current?.execution_state === 'running') {
        const landed = db.prepare(`SELECT external_id FROM platform_messages
            WHERE account_id=? AND conversation_id=? AND direction='outbound' AND body=?
              AND json_extract(metadata,'$.source')='native-redroid'
              AND created_at >= ? LIMIT 1`)
          .get(row.account_id, row.conversation_id, request.body, current.started_at || startedAt);
        if (landed) {
          const closedAt = clock().toISOString();
          db.prepare(`UPDATE platform_action_receipts SET execution_state='succeeded',
              failure_code=NULL, failure_detail=NULL, result_json=?, completed_at=?, updated_at=? WHERE id=?`)
            .run(json({ status: 'sent', verified: true, recoveredFromAmbiguousState: true }), closedAt, closedAt, row.id);
          return { status: 'sent', verified: true, recoveredFromAmbiguousState: true };
        }
        throw new Error('This reply is already executing. If the device crashed mid-send, it will resolve on the next sync or can be re-approved once the running attempt is confirmed dead.');
      }
      throw new Error('That reply is not pending approval.');
    }
    try {
      // Duplicate prevention on retry: if an identical outbound landed in this
      // conversation after the receipt was queued, the message is already with
      // the peer — close as succeeded instead of sending it a second time.
      const alreadySent = db.prepare(`SELECT external_id FROM platform_messages
          WHERE account_id=? AND conversation_id=? AND direction='outbound' AND body=?
            AND json_extract(metadata,'$.source')='native-redroid'
            AND created_at >= ? LIMIT 1`)
        .get(row.account_id, row.conversation_id, request.body, row.created_at || startedAt);
      if (alreadySent) {
        const closedAt = clock().toISOString();
        db.prepare(`UPDATE platform_action_receipts SET execution_state='succeeded',
            failure_code=NULL, failure_detail=NULL, result_json=?, completed_at=?, updated_at=? WHERE id=?`)
          .run(json({ status: 'sent', verified: true, duplicatePrevented: true, externalId: String(alreadySent.external_id) }), closedAt, closedAt, row.id);
        return { status: 'sent', verified: true, duplicatePrevented: true };
      }
      const result = await sendDeviceMessage({
        action: 'send', actionId: row.id, deviceId: Number(row.assigned_device_id),
        conversationExternalId: row.conversation_external_id,
        expectedSelfExternalId: String(metadata.selfExternalId),
        peerUsername: row.peer_username, peerDisplayName: row.peer_display_name || '', body: request.body
      });
      if (!result?.verified || result.verification !== 'native-tiktok-im-db' || !result.externalId
          || String(result.selfExternalId || '') !== String(metadata.selfExternalId)) {
        throw new Error('TikTok did not return native database verification for the approved reply.');
      }
      const snapshot = await snapshotDevice(Number(row.assigned_device_id));
      ingest(Number(row.account_id), Number(row.assigned_device_id), snapshot, actor);
      const stored = db.prepare(`SELECT 1 FROM platform_messages WHERE account_id=? AND conversation_id=? AND external_id=?
        AND direction='outbound' AND body=? AND json_extract(metadata,'$.source')='native-redroid'`)
        .get(row.account_id, row.conversation_id, String(result.externalId), request.body);
      if (!stored) throw new Error('The outbound message was verified on Android but was not persisted in Omni.');
      const completedAt = clock().toISOString();
      const publicResult = { externalId: String(result.externalId), sentAt: new Date(Number(result.sentTime)).toISOString(),
        status: 'sent', verified: true };
      db.prepare(`UPDATE platform_action_receipts SET execution_state='succeeded', result_json=?, evidence_json=?,
        completed_at=?, updated_at=? WHERE id=?`).run(json(publicResult), json({ ...evidence,
          verifiedBy: 'native-tiktok-im-db', verifiedAt: completedAt,
          screenshotSha256: result.screenshotSha256, deviceId: Number(row.assigned_device_id), proxyId: Number(row.assigned_proxy_id)
        }), completedAt, completedAt, row.id);
      return publicResult;
    } catch (error) {
      const completedAt = clock().toISOString();
      db.prepare(`UPDATE platform_action_receipts SET execution_state='failed', failure_code='native_send_or_verify_failed',
        failure_detail=?, completed_at=?, updated_at=? WHERE id=?`)
        .run(String(error.message || error).slice(0, 500), completedAt, completedAt, row.id);
      throw error;
    }
  }

  return { status: () => ({ configured: true, mode: 'native-redroid', platform: 'tiktok', sending: Boolean(sendDeviceMessage) }),
    syncActive, syncConversation, approveAndExecuteReply };
}
