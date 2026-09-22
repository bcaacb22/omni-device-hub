import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { openDatabase } from '../storage/db.mjs';
import { createNativeInstagramService } from '../platform/native-instagram.mjs';

const stamp = '2026-09-17T12:00:00.000Z';

function harness({ sendDeviceMessage = null, assignmentReady = null } = {}) {
  const db = openDatabase(':memory:');
  const accountId = Number(db.prepare(`INSERT INTO platform_accounts
    (platform,username,username_normalized,status,metadata,created_at,updated_at)
    VALUES ('instagram','sampleuser','sampleuser','connected','{}',?,?)`).run(stamp, stamp).lastInsertRowid);
  const hostId = Number(db.prepare(`INSERT INTO device_hosts
    (provider,name,address,status,metadata,created_at,updated_at)
    VALUES ('redroid','worker-2','local','online','{}',?,?)`).run(stamp, stamp).lastInsertRowid);
  const deviceId = Number(db.prepare(`INSERT INTO devices
    (host_id,provider,provider_device_id,display_name,status,metadata,created_at,updated_at)
    VALUES (?,'redroid','omni-phone-a11','Pixel 6','online','{}',?,?)`).run(hostId, stamp, stamp).lastInsertRowid);
  const proxyId = Number(db.prepare(`INSERT INTO proxies
    (protocol,host,port,username,status,metadata,created_at,updated_at)
    VALUES ('socks5','82.23.103.150',7877,'test','active','{}',?,?)`).run(stamp, stamp).lastInsertRowid);
  db.prepare(`INSERT INTO device_assignments (account_id,device_id,proxy_id,active,created_at,updated_at)
    VALUES (?,?,?,1,?,?)`).run(accountId, deviceId, proxyId, stamp, stamp);
  const snapshot = {
    deviceId, selfExternalId: '11111111111',
    conversations: [{ externalId: 'T1', peer: { externalId: '22222222222', username: 'peeruser', displayName: 'Peer User' },
      unreadCount: 1, lastMessageExternalId: 'S1', lastMessageBody: 'hello from peer',
      lastMessageDirection: 'inbound', lastMessageTime: Date.parse(stamp) }],
    messages: [{ externalId: 'S1', conversationExternalId: 'T1', type: 'text',
      direction: 'inbound', body: 'hello from peer', sentTime: Date.parse(stamp), statusCode: 0, readStatus: 0, media: false }]
  };
  return { db, accountId, deviceId, snapshot, service: createNativeInstagramService({ db,
    snapshotDevice: async () => snapshot, sendDeviceMessage, assignmentReady, clock: () => new Date(stamp) }) };
}

function queueReply(h, conversationId, body = 'Approved reply', actionId = '22222222-2222-4222-8222-222222222222') {
  h.db.prepare(`INSERT INTO platform_action_receipts
    (id,action_name,idempotency_key,platform,actor,account_id,conversation_id,approval_state,execution_state,
     request_json,evidence_json,created_at,updated_at)
    VALUES (?,'message.reply',?,'instagram','tim',?,?,'pending','queued',?,?,?,?)`)
    .run(actionId, `native-reply:${actionId}`, h.accountId, conversationId,
      JSON.stringify({ body }), JSON.stringify({ approvalExpiresAt: '2026-09-17T12:15:00.000Z' }), stamp, stamp);
  return actionId;
}

describe('native Instagram service', () => {
  test('requires database and snapshot worker', () => {
    assert.throws(() => createNativeInstagramService({}), /database and ReDroid snapshot worker/);
  });

  test('ingests conversations and messages idempotently', async () => {
    const h = harness();
    try {
      const first = await h.service.syncActive({ actor: 'tim' });
      assert.equal(first.synced[0].conversationsCreated, 1);
      assert.equal(first.synced[0].messagesCreated, 1);
      const conv = h.db.prepare(`SELECT * FROM platform_conversations`).get();
      assert.equal(JSON.parse(conv.metadata).source, 'native-redroid');
      assert.equal(conv.peer_username, 'peeruser');
      assert.equal(conv.status, 'needs_reply');
      const second = await h.service.syncActive({ actor: 'tim' });
      assert.equal(second.synced[0].conversationsCreated, 0);
      assert.equal(h.db.prepare(`SELECT COUNT(*) count FROM platform_messages`).get().count, 1);
    } finally { h.db.close(); }
  });

  test('executes an approved reply and persists direct.db verification', async () => {
    let readyChecked = 0;
    const sentAt = Date.parse(stamp);
    let h;
    h = harness({
      assignmentReady: async () => { readyChecked++; },
      sendDeviceMessage: async request => {
        assert.equal(request.action, 'send');
        assert.equal(request.body, 'Approved reply');
        h.snapshot.messages.push({ externalId: 'S9', conversationExternalId: 'T1', type: 'text',
          direction: 'outbound', body: 'Approved reply', sentTime: sentAt, statusCode: 0, readStatus: 0, media: false });
        return { externalId: 'S9', sentTime: sentAt, verified: true,
          verification: 'native-instagram-direct-db', screenshotSha256: 'a'.repeat(64) };
      }
    });
    try {
      await h.service.syncActive();
      const conversation = h.db.prepare(`SELECT id FROM platform_conversations`).get();
      const actionId = queueReply(h, conversation.id);
      const result = await h.service.approveAndExecuteReply(actionId, { actor: 'tim', approved: true });
      assert.equal(result.verified, true);
      assert.equal(result.externalId, 'S9');
      assert.equal(readyChecked, 1);
      const receipt = h.db.prepare(`SELECT * FROM platform_action_receipts WHERE id=?`).get(actionId);
      assert.equal(receipt.execution_state, 'succeeded');
      assert.equal(JSON.parse(receipt.evidence_json).verifiedBy, 'native-instagram-direct-db');
    } finally { h.db.close(); }
  });

  test('rejects a reply whose verification is not the direct.db sentinel', async () => {
    // A UI-only "verified" flag (the old instagram-ui-thread path) must NOT be
    // accepted: the gate requires proof the message landed in direct.db.
    const h = harness({
      assignmentReady: async () => {},
      sendDeviceMessage: async () => ({ externalId: 'S9', sentTime: Date.parse(stamp),
        verified: true, verification: 'instagram-ui-thread' })
    });
    try {
      await h.service.syncActive();
      const conversation = h.db.prepare(`SELECT id FROM platform_conversations`).get();
      const actionId = queueReply(h, conversation.id);
      await assert.rejects(() => h.service.approveAndExecuteReply(actionId, { actor: 'tim', approved: true }),
        /did not return direct\.db verification/);
      const receipt = h.db.prepare(`SELECT * FROM platform_action_receipts WHERE id=?`).get(actionId);
      assert.equal(receipt.execution_state, 'failed');
      assert.equal(receipt.failure_code, 'native_send_or_verify_failed');
      assert.equal(h.db.prepare(`SELECT COUNT(*) count FROM platform_messages WHERE direction='outbound'`).get().count, 0);
    } finally { h.db.close(); }
  });

  test('rejects reply execution without explicit approval', async () => {
    const h = harness();
    try {
      await assert.rejects(() => h.service.approveAndExecuteReply('nonexistent', { approved: false }), /Explicit reply approval/);
    } finally { h.db.close(); }
  });

  test('status reports platform and sending capability', () => {
    const h = harness();
    try {
      const status = h.service.status();
      assert.equal(status.platform, 'instagram');
      assert.equal(status.mode, 'native-redroid');
      assert.equal(status.sending, false);
    } finally { h.db.close(); }
  });
});
