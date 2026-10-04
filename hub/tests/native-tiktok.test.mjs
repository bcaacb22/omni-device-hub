import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../storage/db.mjs';
import { createNativeTikTokService } from '../platform/native-tiktok.mjs';

const stamp = '2026-08-30T00:00:00.000Z';

function harness({ sendDeviceMessage = null, assignmentReady = null } = {}) {
  const db = openDatabase(':memory:');
  const accountId = Number(db.prepare(`INSERT INTO platform_accounts
    (platform,username,username_normalized,status,metadata,created_at,updated_at)
    VALUES ('tiktok','catturd','catturd','connected','{}',?,?)`).run(stamp, stamp).lastInsertRowid);
  const hostId = Number(db.prepare(`INSERT INTO device_hosts
    (provider,name,address,status,metadata,created_at,updated_at)
    VALUES ('redroid','worker','local','online','{}',?,?)`).run(stamp, stamp).lastInsertRowid);
  const deviceId = Number(db.prepare(`INSERT INTO devices
    (host_id,provider,provider_device_id,display_name,status,metadata,created_at,updated_at)
    VALUES (?,'redroid','device-27','Android 15','online','{}',?,?)`).run(hostId, stamp, stamp).lastInsertRowid);
  const proxyId = Number(db.prepare(`INSERT INTO proxies
    (protocol,host,port,username,status,metadata,created_at,updated_at)
    VALUES ('socks5','127.0.0.1',1080,'','active','{}',?,?)`).run(stamp, stamp).lastInsertRowid);
  db.prepare(`INSERT INTO device_assignments (account_id,device_id,proxy_id,active,created_at,updated_at)
    VALUES (?,?,?,1,?,?)`).run(accountId, deviceId, proxyId, stamp, stamp);
  const snapshot = {
    selfExternalId: '7454145068153963563',
    selfUsername: 'catturd',
    conversations: [{ externalId: 'thread-1', peer: { externalId: '2', username: 'lead', displayName: 'Lead' },
      unreadCount: 1, lastMessageExternalId: 'message-1', lastMessageBody: 'Hello',
      lastMessageDirection: 'inbound', lastMessageTime: Date.parse(stamp) }],
    messages: [{ externalId: 'message-1', conversationExternalId: 'thread-1', type: 7,
      direction: 'inbound', body: 'Hello', sentTime: Date.parse(stamp), statusCode: 0, readStatus: 0, media: false }]
  };
  const clock = { value: stamp };
  return { db, accountId, deviceId, snapshot, clock, service: createNativeTikTokService({ db,
    snapshotDevice: async () => snapshot, sendDeviceMessage, assignmentReady,
    clock: () => new Date(clock.value) }) };
}

describe('native TikTok ReDroid ingestion', () => {
  test('stores native conversations and messages in Omni idempotently', async () => {
    const h = harness();
    try {
      const first = await h.service.syncActive({ actor: 'tim' });
      assert.equal(first.synced[0].conversationsCreated, 1);
      assert.equal(first.synced[0].messagesCreated, 1);
      const conversation = h.db.prepare(`SELECT * FROM platform_conversations`).get();
      const message = h.db.prepare(`SELECT * FROM platform_messages`).get();
      assert.equal(JSON.parse(conversation.metadata).source, 'native-redroid');
      assert.equal(conversation.peer_username, 'lead');
      assert.equal(message.body, 'Hello');
      assert.equal(JSON.parse(message.metadata).source, 'native-redroid');
      const second = await h.service.syncActive({ actor: 'tim' });
      assert.equal(second.synced[0].conversationsCreated, 0);
      assert.equal(second.synced[0].messagesCreated, 0);
      assert.equal(h.db.prepare(`SELECT COUNT(*) count FROM platform_conversations`).get().count, 1);
      assert.equal(h.db.prepare(`SELECT COUNT(*) count FROM platform_messages`).get().count, 1);
    } finally { h.db.close(); }
  });
  test('an accessibility-read snapshot never erases recorded ordering data', async () => {
    const h = harness();
    try {
      await h.service.syncActive({ actor: 'tim' });
      const before = h.db.prepare(`SELECT last_message_at, last_message_text, last_message_direction
        FROM platform_conversations`).get();
      assert.equal(before.last_message_at, stamp);
      assert.equal(before.last_message_text, 'Hello');

      // The encrypted-store vessel re-reads the same thread through the UI
      // transport, which observes identity and unread state but no timestamps.
      h.snapshot.readTransport = 'ui-accessibility';
      h.snapshot.messages = [];
      h.snapshot.conversations = [{ externalId: 'thread-1',
        peer: { externalId: '2', username: 'lead', displayName: 'Lead' },
        unreadCount: 3, lastMessageExternalId: null, lastMessageBody: null,
        lastMessageDirection: null, lastMessageTime: 0 }];

      await h.service.syncActive({ actor: 'tim' });
      const after = h.db.prepare(`SELECT last_message_at, last_message_text, last_message_direction,
        unread_count, json_extract(metadata,'$.readTransport') AS transport
        FROM platform_conversations`).get();

      // Ordering data survives: a null means "not observed", never "gone".
      assert.equal(after.last_message_at, stamp);
      assert.equal(after.last_message_text, 'Hello');
      assert.equal(after.last_message_direction, 'inbound');
      assert.equal(after.transport, 'ui-accessibility');
      // Fields the UI reader can observe still update.
      assert.equal(after.unread_count, 3);
    } finally { h.db.close(); }
  });
  test('a UI-read conversation keeps its inbox position across repeated syncs', async () => {
    const h = harness();
    try {
      await h.service.syncActive({ actor: 'tim' });
      h.snapshot.readTransport = 'ui-accessibility';
      h.snapshot.messages = [];
      h.snapshot.conversations = [{ externalId: 'thread-1',
        peer: { externalId: '2', username: 'lead', displayName: 'Lead' },
        unreadCount: 0, lastMessageExternalId: null, lastMessageBody: null,
        lastMessageDirection: null, lastMessageTime: 0 }];
      // Later polls advance the clock, so updated_at moves away from the
      // originally recorded message time.
      h.clock.value = '2026-09-30T12:00:00.000Z';
      await h.service.syncActive({ actor: 'tim' });
      h.clock.value = '2026-09-30T13:00:00.000Z';
      await h.service.syncActive({ actor: 'tim' });
      const row = h.db.prepare(`SELECT last_message_at, updated_at, created_at,
        COALESCE(last_message_at, created_at) AS sort_key FROM platform_conversations`).get();
      // The sort key must come from the preserved message time, never from a
      // per-poll timestamp. listConversations sorts on
      // COALESCE(last_message_at, created_at): if last_message_at were nulled the
      // row would fall through to created_at, and had that fallback been
      // updated_at instead, every poll would drag the row to the top of the
      // inbox and reshuffle the whole list.
      assert.equal(row.last_message_at, stamp);
      assert.equal(row.updated_at, '2026-09-30T13:00:00.000Z');
      assert.equal(row.sort_key, stamp);
      assert.notEqual(row.sort_key, row.updated_at);
    } finally { h.db.close(); }
  });
  test('rejects a foreign foreground account before ingestion and pins a verified UID', async () => {
    const h = harness();
    try {
      h.snapshot.selfUsername = 'other_account';
      const foreign = await h.service.syncActive();
      assert.match(foreign.failed[0].error, /identity does not match/);
      assert.equal(h.db.prepare('SELECT COUNT(*) count FROM platform_conversations').get().count, 0);
      h.snapshot.selfUsername = 'catturd';
      await h.service.syncActive();
      assert.equal(JSON.parse(h.db.prepare('SELECT metadata FROM platform_accounts').get().metadata).nativeSelfExternalId,
        h.snapshot.selfExternalId);
      h.snapshot.selfExternalId = '123456789';
      const switched = await h.service.syncActive();
      assert.match(switched.failed[0].error, /identity does not match/);
      assert.equal(h.db.prepare('SELECT COUNT(*) count FROM platform_conversations').get().count, 1);
    } finally { h.db.close(); }
  });

  test('executes only an approved ready reply and persists native verification', async () => {
    let readyChecked = 0;
    const sentExternalId = 'outbound-native-1';
    const sentAt = Date.parse(stamp);
    let h;
    h = harness({
      assignmentReady: async () => { readyChecked++; },
      sendDeviceMessage: async request => {
        assert.equal(request.action, 'send');
        assert.equal(request.body, 'Approved reply');
        h.snapshot.messages.push({ externalId: sentExternalId, conversationExternalId: 'thread-1', type: 7,
          direction: 'outbound', body: 'Approved reply', sentTime: sentAt, statusCode: 0, readStatus: 0, media: false });
        return { externalId: sentExternalId, sentTime: sentAt, verified: true,
          selfExternalId: request.expectedSelfExternalId,
          verification: 'native-tiktok-im-db', screenshotSha256: 'a'.repeat(64) };
      }
    });
    try {
      await h.service.syncActive();
      const conversation = h.db.prepare(`SELECT id FROM platform_conversations`).get();
      const actionId = '11111111-1111-4111-8111-111111111111';
      h.db.prepare(`INSERT INTO platform_action_receipts
        (id,action_name,idempotency_key,platform,actor,account_id,conversation_id,approval_state,execution_state,
         request_json,evidence_json,created_at,updated_at)
        VALUES (?,'message.reply',?,'tiktok','tim',?,?,'pending','queued',?,?,?,?)`)
        .run(actionId, `native-reply:${actionId}`, h.accountId, conversation.id,
          JSON.stringify({ body: 'Approved reply' }), JSON.stringify({ approvalExpiresAt: '2026-08-30T00:15:00.000Z' }), stamp, stamp);
      const result = await h.service.approveAndExecuteReply(actionId, { actor: 'tim', approved: true });
      assert.equal(result.verified, true);
      assert.equal(readyChecked, 1);
      assert.equal(h.db.prepare(`SELECT COUNT(*) count FROM platform_messages WHERE direction='outbound'`).get().count, 1);
      const receipt = h.db.prepare(`SELECT * FROM platform_action_receipts WHERE id=?`).get(actionId);
      assert.equal(receipt.execution_state, 'succeeded');
      assert.equal(JSON.parse(receipt.evidence_json).verifiedBy, 'native-tiktok-im-db');
    } finally { h.db.close(); }
  });
  test('a second approval of the same receipt never sends twice', async () => {
    let sends = 0;
    let h;
    h = harness({
      sendDeviceMessage: async request => {
        sends++;
        h.snapshot.messages.push({ externalId: 'outbound-once', conversationExternalId: 'thread-1', type: 7,
          direction: 'outbound', body: 'Approved reply', sentTime: Date.parse(stamp), statusCode: 0, readStatus: 0, media: false });
        return { externalId: 'outbound-once', sentTime: Date.parse(stamp), verified: true,
          selfExternalId: request.expectedSelfExternalId,
          verification: 'native-tiktok-im-db', screenshotSha256: 'a'.repeat(64) };
      }
    });
    try {
      await h.service.syncActive();
      const conversation = h.db.prepare('SELECT id FROM platform_conversations').get();
      const actionId = '22222222-2222-4222-8222-222222222222';
      h.db.prepare(`INSERT INTO platform_action_receipts
        (id,action_name,idempotency_key,platform,actor,account_id,conversation_id,approval_state,execution_state,
         request_json,evidence_json,created_at,updated_at)
        VALUES (?,'message.reply',?,'tiktok','tim',?,?,'pending','queued',?,?,?,?)`)
        .run(actionId, `native-reply:${actionId}`, h.accountId, conversation.id,
          JSON.stringify({ body: 'Approved reply' }), JSON.stringify({ approvalExpiresAt: '2026-08-30T00:15:00.000Z' }), stamp, stamp);
      const first = await h.service.approveAndExecuteReply(actionId, { actor: 'tim', approved: true });
      assert.equal(first.verified, true);
      // Double-click / second tab: the receipt is already succeeded, so the
      // executor must refuse without touching the device.
      await assert.rejects(h.service.approveAndExecuteReply(actionId, { actor: 'tim', approved: true }),
        /not pending approval/);
      assert.equal(sends, 1);
      assert.equal(h.db.prepare(`SELECT COUNT(*) count FROM platform_messages WHERE direction='outbound'`).get().count, 1);
    } finally { h.db.close(); }
  });
  test('an outbound that already landed closes the receipt without re-sending', async () => {
    // Crash-mid-send recovery: the receipt is stuck 'running' but the message
    // IS in the conversation (the next sync pulled it). Approving again must
    // close it as succeeded (duplicatePrevented), never send a second copy.
    let sends = 0;
    let h;
    h = harness({
      sendDeviceMessage: async () => { sends++; throw new Error('must never be called'); }
    });
    try {
      await h.service.syncActive();
      const conversation = h.db.prepare('SELECT id FROM platform_conversations').get();
      // The landed outbound, ingested by a later sync.
      h.db.prepare(`INSERT INTO platform_messages
        (id,account_id,conversation_id,external_id,direction,body,sent_at,observed_at,status,metadata,created_at,updated_at)
        VALUES ('landed-outbound-1',?,?,'outbound-landed','outbound','Approved reply',?,?, 'sent',?,?,?)`)
        .run(h.accountId, conversation.id, stamp, stamp,
          JSON.stringify({ source: 'native-redroid' }), '2026-08-30T00:05:00.000Z', '2026-08-30T00:05:00.000Z');
      const actionId = '33333333-3333-4333-8333-333333333333';
      h.db.prepare(`INSERT INTO platform_action_receipts
        (id,action_name,idempotency_key,platform,actor,account_id,conversation_id,approval_state,execution_state,
         request_json,evidence_json,created_at,updated_at,started_at)
        VALUES (?,'message.reply',?,'tiktok','tim',?,?,'approved','running',?,?,?,?,?)`)
        .run(actionId, `native-reply:${actionId}`, h.accountId, conversation.id,
          JSON.stringify({ body: 'Approved reply' }), JSON.stringify({ approvalExpiresAt: '2026-08-30T00:15:00.000Z' }),
          stamp, stamp, '2026-08-30T00:04:00.000Z');
      const result = await h.service.approveAndExecuteReply(actionId, { actor: 'tim', approved: true });
      assert.equal(result.recoveredFromAmbiguousState, true);
      assert.equal(sends, 0);
      const receipt = h.db.prepare('SELECT execution_state, result_json FROM platform_action_receipts WHERE id=?').get(actionId);
      assert.equal(receipt.execution_state, 'succeeded');
      assert.equal(JSON.parse(receipt.result_json).recoveredFromAmbiguousState, true);
      assert.equal(h.db.prepare(`SELECT COUNT(*) count FROM platform_messages WHERE direction='outbound'`).get().count, 1);
    } finally { h.db.close(); }
  });
  test('never marks a foreign sender receipt as a successful reply', async () => {
    const h = harness({ sendDeviceMessage: async () => ({
      verified: true, verification: 'native-tiktok-im-db', externalId: 'foreign-message',
      selfExternalId: '123456789', sentTime: Date.parse(stamp)
    }) });
    try {
      await h.service.syncActive();
      const conversation = h.db.prepare('SELECT id FROM platform_conversations').get();
      h.db.prepare(`INSERT INTO platform_action_receipts
        (id,action_name,idempotency_key,platform,actor,account_id,conversation_id,approval_state,execution_state,
         request_json,evidence_json,created_at,updated_at)
        VALUES ('foreign-receipt','message.reply','foreign-receipt','tiktok','operator',?,?,'pending','queued',?,?,?,?)`)
        .run(h.accountId, conversation.id, JSON.stringify({ body: 'Approved reply' }),
          JSON.stringify({ approvalExpiresAt: '2026-08-30T00:15:00.000Z' }), stamp, stamp);
      await assert.rejects(h.service.approveAndExecuteReply('foreign-receipt', { approved: true }), /native database verification/);
      const receipt = h.db.prepare("SELECT execution_state FROM platform_action_receipts WHERE id='foreign-receipt'").get();
      assert.equal(receipt.execution_state, 'failed');
      assert.equal(h.db.prepare("SELECT COUNT(*) count FROM platform_messages WHERE direction='outbound'").get().count, 0);
    } finally { h.db.close(); }
  });
});
