import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { openDatabase } from '../storage/db.mjs';
import { createC2ShadowService } from '../platform/c2-shadow.mjs';

const stamp = '2026-08-26T13:00:00.000Z';
const response = body => ({
  ok: true,
  status: 200,
  headers: { get: name => name.toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null },
  json: async () => structuredClone(body)
});

function harness({ sentMessage = null, inboundAt = stamp } = {}) {
  const db = openDatabase(':memory:');
  const accountId = Number(db.prepare(`INSERT INTO platform_accounts
    (platform, username, username_normalized, status, metadata, created_at, updated_at)
    VALUES ('tiktok', 'rocketlegend123', 'rocketlegend123', 'connected', '{}', ?, ?)`)
    .run(stamp, stamp).lastInsertRowid);
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/api/accounts')) return response([
      { id: 'c2-account-1', username: 'rocketlegend123', password: 'must-not-store', totp_secret: 'must-not-store', session_data: 'must-not-store' }
    ]);
    if (url.endsWith('/api/conversations')) return response([
      { id: 'c2-thread-1', account_id: 'c2-account-1', peer_username: 'lead-one', peer_display_name: 'Lead One',
        last_message_text: 'Hello', last_message_at: stamp, last_message_direction: 'inbound', unread_count: 1,
        archived: false, labels: ['priority'], pipeline_stage_id: 'engaged', status: 'read' }
    ]);
    if (url.endsWith('/api/pipeline-stages')) return response([
      { id: 'stage-engaged', name: 'Engaged', color: '#22c55e', position: 2 },
      { id: 'stage-new', name: 'New', color: '#64748b', position: 1 }
    ]);
    if (url.includes('/api/messages?')) return response([
      { id: 'c2-message-1', account_id: 'c2-account-1', conversation_id: 'c2-thread-1', direction: 'inbound',
        body: 'Hello', media_url: null, sent_at: inboundAt, status: 'delivered', tiktok_msg_id: 'platform-message-1' },
      ...(sentMessage ? [sentMessage] : [])
    ]);
    if (url.endsWith('/api/messages/send')) return response(sentMessage);
    if (url.includes('/api/conversations/') && url.endsWith('/notes') && options.method === 'POST') {
      return response({ id: 'c2-note-1', body: JSON.parse(options.body).body, created_at: stamp });
    }
    if (url.includes('/api/conversations/') && options.method === 'PUT') return response(JSON.parse(options.body));
    throw new Error(`unexpected ${url}`);
  };
  const service = createC2ShadowService({ db, baseUrl: 'https://c2.example', fetchImpl, clock: () => new Date(stamp) });
  return { db, accountId, calls, service };
}

describe('C2 TikTok read-only shadow adapter', () => {
  test('imports conversations by account identity without storing C2 secrets', async () => {
    const h = harness();
    try {
      const result = await h.service.syncConversations({ actor: 'tim' });
      assert.deepEqual(result, { observed: 1, created: 1, updated: 0, ignored: 0, missingAccounts: [] });
      assert.equal(h.calls.every(call => call.options.method === 'GET'), true);
      const conversation = h.service.listConversations()[0];
      assert.equal(conversation.accountId, h.accountId);
      assert.equal(conversation.peerUsername, 'lead-one');
      const storedText = [
        ...h.db.prepare(`SELECT peer_username, peer_display_name, last_message_text, metadata
          FROM platform_conversations`).all().flatMap(Object.values),
        ...h.db.prepare(`SELECT detail FROM device_events WHERE event_type LIKE 'c2.shadow.%'`).all().flatMap(Object.values)
      ].join('\n');
      assert.doesNotMatch(storedText, /must-not-store/);
      const second = await h.service.syncConversations({ actor: 'tim' });
      assert.equal(second.created, 0);
      assert.equal(second.updated, 1);
      assert.equal(h.service.listConversations().length, 1);
    } finally { h.db.close(); }
  });

  test('conversation list scopes to active accounts and an empty scope lists nothing', async () => {
    const h = harness();
    try {
      await h.service.syncConversations({ actor: 'tim' });
      const retired = Number(h.db.prepare(`INSERT INTO platform_accounts
        (platform, username, username_normalized, status, metadata, created_at, updated_at)
        VALUES ('tiktok', 'retired', 'retired', 'disconnected', '{}', ?, ?)`).run(stamp, stamp).lastInsertRowid);
      h.db.prepare(`INSERT INTO platform_conversations
        (id, platform, account_id, external_id, peer_external_id, peer_username, peer_display_name,
         peer_avatar_url, status, archived, unread_count, last_message_text, last_message_at,
         last_message_direction, metadata, created_at, updated_at)
        VALUES ('conversation-ghost', 'tiktok', ?, 'ghost-1', null, 'ghost', null, null, 'read', 0, 0,
                'old', ?, null, '{"source":"native-redroid"}', ?, ?)`).run(retired, stamp, stamp, stamp);
      assert.equal(h.service.listConversations().length, 2);
      assert.deepEqual(h.service.listConversations({ accountIds: [h.accountId] }).map(item => item.externalId),
        ['c2-thread-1']);
      assert.deepEqual(h.service.listConversations({ accountIds: [] }), []);
    } finally { h.db.close(); }
  });

  test('synchronizes one thread idempotently and keeps platform identity', async () => {
    const h = harness();
    try {
      await h.service.syncConversations();
      const conversation = h.service.listConversations()[0];
      const first = await h.service.syncMessages(conversation.id, { actor: 'tim' });
      assert.equal(first.created, 1);
      const message = h.service.listMessages(conversation.id)[0];
      assert.equal(message.externalId, 'c2-message-1');
      assert.equal(message.body, 'Hello');
      const second = await h.service.syncMessages(conversation.id, { actor: 'tim' });
      assert.equal(second.created, 0);
      assert.equal(second.updated, 1);
      assert.equal(h.service.listMessages(conversation.id).length, 1);
    } finally { h.db.close(); }
  });

  test('threads with no observed message time keep a stable inbox position', async () => {
    // The accessibility transport reads identity and unread state but cannot see
    // message timestamps, so those threads arrive with last_message_at null.
    // Ordering must not depend on a per-poll field: sorting nulls by updated_at
    // makes every unseen thread tie on each sync, and ties resolve by insertion
    // order -- so the inbox reshuffles whenever a later sync discovers a new row.
    const db = openDatabase(':memory:');
    const clock = { value: '2026-09-30T12:00:00.000Z' };
    db.prepare(`INSERT INTO platform_accounts
      (platform, username, username_normalized, status, metadata, created_at, updated_at)
      VALUES ('tiktok', 'card4life38', 'card4life38', 'connected', '{}', ?, ?)`)
      .run(stamp, stamp);
    // thread-2 is only discovered on the second sync, as happens when a later
    // scroll reveals rows the first read never reached.
    const discovered = { value: false };
    const untimed = thread => ({ id: thread, account_id: 'c2-account-1', peer_username: thread,
      peer_display_name: thread, last_message_text: null, last_message_at: null,
      last_message_direction: null, unread_count: 1, archived: false, status: 'read' });
    const service = createC2ShadowService({
      db, baseUrl: 'https://c2.example', clock: () => new Date(clock.value),
      fetchImpl: async url => {
        if (url.endsWith('/api/accounts')) return response([{ id: 'c2-account-1', username: 'card4life38' }]);
        if (url.endsWith('/api/pipeline-stages')) return response([]);
        if (url.endsWith('/api/conversations')) return response(discovered.value
          ? [untimed('thread-1'), untimed('thread-2')]
          : [untimed('thread-1')]);
        throw new Error(`unexpected ${url}`);
      }
    });
    try {
      await service.syncConversations();                       // 12:00 -> thread-1 created
      discovered.value = true;
      clock.value = '2026-09-30T13:00:00.000Z';
      await service.syncConversations();                        // 13:00 -> thread-2 created
      const order = () => service.listConversations().map(row => row.externalId);
      const second = order();
      assert.deepEqual(second, ['thread-2', 'thread-1']);       // newer discovery first

      clock.value = '2026-09-30T14:00:00.000Z';
      await service.syncConversations();                        // both updated_at -> 14:00 (a tie)
      assert.deepEqual(order(), second, 'polling must not reshuffle threads with no observed time');
      assert.deepEqual(order(), second, 'a repeat poll must be equally stable');
    } finally { db.close(); }
  });
  test('a thread with no observed time never outranks one with real messages', async () => {
    // The UI transport discovers conversations without timestamps. Sorting them
    // by created_at alone put freshly-discovered EMPTY threads above every live
    // conversation — operators opened the top of their inbox and saw nothing.
    // Content-bearing threads sort first, untimed ones after, each group stable.
    const db = openDatabase(':memory:');
    const clock = { value: '2026-09-30T12:00:00.000Z' };
    db.prepare(`INSERT INTO platform_accounts
      (platform, username, username_normalized, status, metadata, created_at, updated_at)
      VALUES ('tiktok', 'card4life38', 'card4life38', 'connected', '{}', ?, ?)`)
      .run(stamp, stamp);
    const service = createC2ShadowService({
      db, baseUrl: 'https://c2.example', clock: () => new Date(clock.value),
      fetchImpl: async url => {
        if (url.endsWith('/api/accounts')) return response([{ id: 'c2-account-1', username: 'card4life38' }]);
        if (url.endsWith('/api/pipeline-stages')) return response([]);
        if (url.endsWith('/api/conversations')) return response([
          { id: 'live', account_id: 'c2-account-1', peer_username: 'live-peer', peer_display_name: 'Live',
            last_message_text: 'Hello', last_message_at: '2026-09-01T00:00:00.000Z',
            last_message_direction: 'inbound', unread_count: 0, archived: false, status: 'read' },
          { id: 'untimed', account_id: 'c2-account-1', peer_username: 'ui-peer', peer_display_name: 'Untimed',
            last_message_text: null, last_message_at: null, last_message_direction: null,
            unread_count: 2, archived: false, status: 'needs_reply' }
        ]);
        throw new Error(`unexpected ${url}`);
      }
    });
    try {
      await service.syncConversations();
      clock.value = '2026-09-30T14:00:00.000Z';
      await service.syncConversations();
      assert.deepEqual(service.listConversations().map(row => row.externalId), ['live', 'untimed']);
    } finally { db.close(); }
  });
  test('ignores unknown C2 accounts instead of inventing Omni profiles', async () => {
    const db = openDatabase(':memory:');
    const service = createC2ShadowService({
      db, baseUrl: 'https://c2.example', clock: () => new Date(stamp),
      fetchImpl: async url => response(url.endsWith('/api/accounts')
        ? [{ id: 'unknown', username: 'not-in-omni', password: 'hidden' }]
        : [{ id: 'thread', account_id: 'unknown', peer_username: 'lead' }])
    });
    try {
      const result = await service.syncConversations();
      assert.equal(result.ignored, 1);
      assert.deepEqual(result.missingAccounts, ['not-in-omni']);
      assert.equal(service.listConversations().length, 0);
    } finally { db.close(); }
  });

  test('queues a reply without sending and fails closed after C2 removal', async () => {
    const sentMessage = { id: 'c2-sent-1', account_id: 'c2-account-1', conversation_id: 'c2-thread-1',
      direction: 'outbound', body: 'Approved reply', media_url: null, sent_at: stamp,
      status: 'sent', tiktok_msg_id: 'platform-sent-1' };
    const h = harness({ sentMessage });
    try {
      await h.service.syncConversations();
      const conversation = h.service.listConversations()[0];
      const queued = h.service.queueReply(conversation.id, 'Approved reply', { actor: 'tim' });
      assert.equal(queued.approvalState, 'pending');
      assert.equal(queued.executionState, 'queued');
      assert.equal(h.calls.some(call => call.options.method === 'POST'), false);
      await assert.rejects(() => h.service.approveAndExecuteReply(queued.id, { actor: 'tim' }), /Explicit/);
      await assert.rejects(() => h.service.approveAndExecuteReply(queued.id, { actor: 'tim', approved: true }), /Native TikTok reply execution/);
      assert.equal(h.calls.some(call => call.url.endsWith('/api/messages/send')), false);
    } finally { h.db.close(); }
  });

  test('keeps workflow and read/archive state native to Omni after C2 removal', async () => {
    const h = harness();
    try {
      await h.service.syncConversations();
      const conversation = h.service.listConversations()[0];
      const stages = await h.service.syncStages({ actor: 'tim' });
      assert.equal(stages.created, 2);
      assert.deepEqual(h.service.listStages().map(stage => stage.name), ['New', 'Engaged']);

      let workflow = h.service.updateInternalWorkflow(conversation.id,
        { priority: 'high', assignedOperator: 'alex' }, { actor: 'tim' });
      assert.equal(workflow.priority, 'high');
      assert.equal(workflow.assignedOperator, 'alex');

      workflow = h.service.setStage(conversation.id, 'stage-engaged', { actor: 'tim' });
      assert.equal(workflow.stageExternalId, 'stage-engaged');
      workflow = h.service.setLabels(conversation.id, ['priority', 'lead'], { actor: 'tim' });
      assert.deepEqual(workflow.labels, ['lead', 'priority']);
      workflow = h.service.addNote(conversation.id, 'Call back tomorrow.', { actor: 'tim' });
      assert.equal(workflow.notes[0].body, 'Call back tomorrow.');
      assert.equal(workflow.notes[0].source, 'omni');
      workflow = await h.service.setConversationState(conversation.id,
        { markRead: true, archived: true }, { actor: 'tim' });
      assert.equal(workflow.unreadCount, 0);
      assert.equal(workflow.archived, true);

      const writes = h.calls.filter(call => call.options.method !== 'GET');
      assert.deepEqual(writes, []);
    } finally { h.db.close(); }
  });

  test('persists the shared message library and tracks insertion without sending', async () => {
    const h = harness();
    try {
      const templates = h.service.listMessageTemplates();
      assert.equal(templates.length, 3);
      const greeting = templates.find(item => item.shortcut === 'greeting');
      assert.equal(greeting.kind, 'quick');
      const updated = h.service.updateMessageTemplate(greeting.id, { body: 'Hello from the team.' }, { actor: 'tim' });
      assert.equal(updated.body, 'Hello from the team.');
      const used = h.service.recordMessageTemplateUse(greeting.id, { actor: 'tim' });
      assert.equal(used.useCount, 1);
      assert.equal(h.calls.length, 0, 'template work must remain Omni-native');
      assert.equal(h.db.prepare(`SELECT COUNT(*) AS count FROM device_events
        WHERE event_type IN ('message.template.updated', 'message.template.used')`).get().count, 2);
    } finally { h.db.close(); }
  });

  test('manages quick and stored responses with collision-safe shortcuts and safe deactivation', async () => {
    const h = harness();
    try {
      const created = h.service.createMessageTemplate({
        kind: 'stored', scope: 'team', platform: 'tiktok', name: 'Lead follow-up',
        shortcut: 'lead_next', body: 'Hello {{name}}, following up from {{account}}.'
      }, { actor: 'tim' });
      assert.equal(created.kind, 'stored');
      assert.equal(created.shortcut, 'lead_next');
      assert.equal(h.service.listMessageTemplates().some(item => item.id === created.id), true);

      const updated = h.service.updateMessageTemplate(created.id, {
        name: 'Lead follow-up v2', body: 'Hi {{username}} — {{operator}} checking in.'
      }, { actor: 'tim' });
      assert.equal(updated.name, 'Lead follow-up v2');
      assert.match(updated.body, /\{\{operator\}\}/);
      assert.equal(h.service.recordMessageTemplateUse(created.id, { actor: 'tim' }).useCount, 1);

      await assert.rejects(async () => h.service.createMessageTemplate({
        kind: 'quick', scope: 'team', platform: null, name: 'Collision', shortcut: 'lead_next', body: 'Nope'
      }), /already assigned/);

      await h.service.syncConversations();
      const conversation = h.service.listConversations()[0];
      h.service.scheduleFollowup(conversation.id, {
        mode: 'approved_template', templateId: created.id, dueAt: '2026-08-26T17:00:00.000Z'
      }, { actor: 'tim' });
      assert.throws(() => h.service.deactivateMessageTemplate(created.id, { actor: 'tim' }), /Cancel or replace/);
      h.service.cancelFollowup(conversation.id, { actor: 'tim' });
      assert.deepEqual(h.service.deactivateMessageTemplate(created.id, { actor: 'tim' }), { id: created.id, active: false });
      assert.equal(h.service.listMessageTemplates().some(item => item.id === created.id), false);
      assert.equal(h.calls.filter(call => call.options.method !== 'GET').length, 0);
    } finally { h.db.close(); }
  });

  test('schedules, replaces, exposes, and cancels a fail-safe follow-up without contacting C2', async () => {
    const h = harness();
    try {
      await h.service.syncConversations();
      const conversation = h.service.listConversations()[0];
      const first = h.service.scheduleFollowup(conversation.id, {
        mode: 'reminder', dueAt: '2026-08-26T14:00:00.000Z', note: 'Check in', stopOnReply: true
      }, { actor: 'tim' });
      assert.equal(first.mode, 'reminder');
      assert.equal(first.stopOnReply, true);
      assert.equal(h.service.getWorkflow(conversation.id).followup.id, first.id);
      assert.equal(h.service.listConversations()[0].followup.id, first.id);
      assert.equal(h.service.listConversations()[0].followup.dueAt, '2026-08-26T14:00:00.000Z');

      const template = h.service.listMessageTemplates().find(item => item.shortcut === 'followup');
      const second = h.service.scheduleFollowup(conversation.id, {
        mode: 'approved_template', templateId: template.id, dueAt: '2026-08-26T15:00:00.000Z'
      }, { actor: 'tim' });
      assert.notEqual(second.id, first.id);
      assert.equal(h.db.prepare(`SELECT status FROM conversation_followups WHERE id = ?`).get(first.id).status, 'cancelled');
      assert.equal(h.service.cancelFollowup(conversation.id, { actor: 'tim' }), null);
      assert.equal(h.service.getFollowup(conversation.id), null);
      assert.equal(h.service.listConversations()[0].followup, null);
      assert.equal(h.calls.filter(call => call.options.method !== 'GET').length, 0);
    } finally { h.db.close(); }
  });

  test('automatically cancels a stop-on-reply follow-up when a newer inbound message is observed', async () => {
    const h = harness({ inboundAt: '2026-08-26T14:00:00.000Z' });
    try {
      await h.service.syncConversations();
      const conversation = h.service.listConversations()[0];
      h.service.scheduleFollowup(conversation.id, {
        mode: 'reminder', dueAt: '2026-08-26T16:00:00.000Z', stopOnReply: true
      }, { actor: 'tim' });
      const sync = await h.service.syncMessages(conversation.id, { actor: 'tim' });
      assert.equal(sync.followupsCancelled, 1);
      assert.equal(h.service.getFollowup(conversation.id), null);
      assert.equal(h.db.prepare(`SELECT COUNT(*) AS count FROM device_events
        WHERE event_type = 'followup.cancelled_on_reply'`).get().count, 1);
    } finally { h.db.close(); }
  });
});
