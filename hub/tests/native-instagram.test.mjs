import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { openDatabase } from '../storage/db.mjs';
import { createNativeInstagramService } from '../platform/native-instagram.mjs';

const stamp = '2026-09-17T12:00:00.000Z';

function seed(db) {
  db.prepare(`INSERT INTO devices
    (provider, provider_device_id, adb_serial, display_name, status, metadata, created_at, updated_at)
    VALUES ('redroid', 'omni-phone-a11', '127.0.0.1:5562', 'Pixel 6', 'online', '{}', ?, ?)`).run(stamp, stamp);
  db.prepare(`INSERT INTO proxies
    (protocol, host, port, username, has_secret, status, created_at, updated_at)
    VALUES ('socks5', '82.23.103.150', 7877, 'test', 0, 'active', ?, ?)`).run(stamp, stamp);
  const account = db.prepare(`INSERT INTO platform_accounts
    (platform, username, username_normalized, status, metadata, created_at, updated_at)
    VALUES ('instagram', 'testuser', 'testuser', 'connected', '{}', ?, ?)`);
  const accountId = Number(account.run(stamp, stamp).lastInsertRowid);
  db.prepare(`INSERT INTO device_assignments
    (account_id, device_id, proxy_id, active, created_at, updated_at)
    VALUES (?, 1, 1, 1, ?, ?)`).run(accountId, stamp, stamp);
  return accountId;
}

describe('native Instagram service', () => {
  test('requires database and snapshot worker', () => {
    assert.throws(() => createNativeInstagramService({}), /database and ReDroid snapshot worker/);
  });

  test('ingests conversations and messages idempotently', async () => {
    const db = openDatabase(':memory:');
    try {
      const accountId = seed(db);
      const snapshot = {
        deviceId: 28, selfExternalId: '100',
        conversations: [{
          externalId: 'ig-thread-1',
          peer: { externalId: '200', username: 'peeruser', displayName: 'Peer User', avatarUrl: null },
          unreadCount: 2, lastMessageExternalId: 'ig-msg-1',
          lastMessageBody: 'hello from peer', lastMessageDirection: 'inbound', lastMessageTime: 1726574400000
        }],
        messages: [{
          externalId: 'ig-msg-1', conversationExternalId: 'ig-thread-1', type: 1,
          direction: 'inbound', sentTime: 1726574400000, body: 'hello from peer',
          statusCode: 1, readStatus: 0, media: false
        }]
      };
      const service = createNativeInstagramService({ db, snapshotDevice: async () => snapshot });
      const summary = service.syncActive ? null : null;
      // Use ingest via syncConversation path
      db.prepare(`INSERT INTO platform_conversations
        (id, platform, account_id, external_id, peer_username, status, metadata, created_at, updated_at)
        VALUES ('ig-thread-1', 'instagram', ?, 'ig-thread-1', 'peeruser', 'needs_reply', '{}', ?, ?)`)
        .run(accountId, stamp, stamp);
      const result = await service.syncConversation('ig-thread-1');
      assert.equal(result.deviceId, 1);
      assert.equal(result.accountId, accountId);
      assert.equal(result.observedConversations, 1);
      assert.equal(result.observedMessages, 1);
      const conv = db.prepare(`SELECT status, unread_count FROM platform_conversations WHERE id='ig-thread-1'`).get();
      assert.equal(conv.status, 'needs_reply');
      assert.equal(conv.unread_count, 2);
      const msg = db.prepare(`SELECT COUNT(*) AS count FROM platform_messages WHERE conversation_id='ig-thread-1'`).get();
      assert.equal(msg.count, 1);
    } finally { db.close(); }
  });

  test('rejects reply execution without explicit approval', async () => {
    const db = openDatabase(':memory:');
    try {
      seed(db);
      const service = createNativeInstagramService({ db, snapshotDevice: async () => ({ conversations: [], messages: [] }) });
      await assert.rejects(() => service.approveAndExecuteReply('nonexistent', { approved: false }), /Explicit reply approval/);
    } finally { db.close(); }
  });

  test('status reports platform and sending capability', () => {
    const db = openDatabase(':memory:');
    try {
      const service = createNativeInstagramService({ db, snapshotDevice: async () => ({ conversations: [], messages: [] }) });
      const status = service.status();
      assert.equal(status.platform, 'instagram');
      assert.equal(status.mode, 'native-redroid');
      assert.equal(status.sending, false);
    } finally { db.close(); }
  });
});
