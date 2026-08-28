import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { openDatabase } from '../storage/db.mjs';
import {
  APPROVAL,
  PLATFORM_ACTIONS,
  actionDefinition,
  assertActionRequest,
  requiresExplicitApproval
} from '../platform/action-contract.mjs';

describe('platform-neutral action contract', () => {
  test('covers the first TikTok vertical without weakening sensitive approvals', () => {
    for (const name of ['conversation.sync', 'message.sync', 'message.reply', 'conversation.prioritize',
      'conversation.stage_change', 'conversation.note', 'followup.schedule', 'profile.open',
      'profile.verify_session', 'profile.close']) {
      assert.ok(PLATFORM_ACTIONS[name], `missing ${name}`);
    }
    for (const name of ['message.send', 'message.reply', 'post.create', 'comment.create',
      'comment.reply', 'profile.open', 'profile.login', 'campaign.activate']) {
      assert.equal(requiresExplicitApproval(name), true, `${name} must require explicit approval`);
    }
    assert.equal(actionDefinition('conversation.sync').approval, APPROVAL.AUTOMATIC);
  });

  test('requires identity, actor, account context, and idempotency for adapter work', () => {
    const valid = assertActionRequest({
      name: 'message.reply', platform: 'TikTok', actor: 'tim', idempotencyKey: 'reply:abc:1',
      accountId: 16, conversationId: 'conversation-1'
    });
    assert.equal(valid.platform, 'tiktok');
    assert.equal(valid.definition.approval, APPROVAL.EXPLICIT);
    assert.throws(() => assertActionRequest({ name: 'message.reply', platform: 'tiktok', actor: 'tim', idempotencyKey: 'x' }), /accountId/);
    assert.throws(() => assertActionRequest({ name: 'message.reply', platform: 'tiktok', actor: 'tim', accountId: 16 }), /idempotencyKey/);
    assert.throws(() => actionDefinition('tiktok.special_case'), /Unsupported/);
  });
});

describe('platform workflow persistence', () => {
  test('migrates durable conversations, messages, workflow state, and action receipts', () => {
    const db = openDatabase(':memory:');
    try {
      const names = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
      for (const name of ['platform_conversations', 'platform_messages', 'conversation_notes',
        'conversation_labels', 'workflow_stages', 'platform_action_receipts',
        'message_templates', 'conversation_followups']) assert.ok(names.has(name), name);
      assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM message_templates WHERE kind = 'quick' AND active = 1`).get().count, 3);

      const stamp = '2026-08-26T12:00:00.000Z';
      const account = db.prepare(`INSERT INTO platform_accounts
        (platform, username, username_normalized, status, metadata, created_at, updated_at)
        VALUES ('tiktok', 'rocketlegend123', 'rocketlegend123', 'connected', '{}', ?, ?)`);
      const accountId = Number(account.run(stamp, stamp).lastInsertRowid);
      db.prepare(`INSERT INTO platform_conversations
        (id, platform, account_id, external_id, peer_username, status, metadata, created_at, updated_at)
        VALUES ('thread-1', 'tiktok', ?, 'c2-thread-1', 'examplepeer', 'needs_reply', '{}', ?, ?)`)
        .run(accountId, stamp, stamp);
      db.prepare(`INSERT INTO platform_messages
        (id, conversation_id, account_id, external_id, direction, body, status, observed_at, metadata, created_at, updated_at)
        VALUES ('message-1', 'thread-1', ?, 'tiktok-message-1', 'inbound', 'hello', 'observed', ?, '{}', ?, ?)`)
        .run(accountId, stamp, stamp, stamp);
      db.prepare(`INSERT INTO platform_action_receipts
        (id, action_name, idempotency_key, platform, actor, account_id, conversation_id,
         approval_state, execution_state, request_json, created_at, updated_at)
        VALUES ('action-1', 'message.reply', 'reply:thread-1:1', 'tiktok', 'tim', ?, 'thread-1',
                'pending', 'queued', '{}', ?, ?)`)
        .run(accountId, stamp, stamp);
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM platform_messages').get().count, 1);
      assert.equal(db.prepare('SELECT approval_state FROM platform_action_receipts WHERE id = ?').get('action-1').approval_state, 'pending');
      assert.throws(() => db.prepare(`INSERT INTO platform_messages
        (id, conversation_id, account_id, external_id, direction, status, observed_at, metadata, created_at, updated_at)
        VALUES ('message-2', 'thread-1', ?, 'tiktok-message-1', 'inbound', 'observed', ?, '{}', ?, ?)`)
        .run(accountId, stamp, stamp, stamp), /UNIQUE/);
    } finally {
      db.close();
    }
  });
});
