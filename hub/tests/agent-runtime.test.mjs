import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { openDatabase } from '../storage/db.mjs';
import { createOmniAgentService, parseAssistant, ACTOR, AUTO_TOOLS, APPROVAL_TOOLS, ALL_TOOLS } from '../agent/service.mjs';
import { parseModelSection, loadAgentEndpointConfig, createEndpointCompleter, endpointSelfCheck } from '../agent/config.mjs';

const FLEET = {
  generatedAt: '2026-09-28T01:00:00.000Z',
  counts: { devices: { online: 1 }, assignments: { active: 1, ready: 1, blocked: 0 } },
  devices: [{ id: 27, displayName: 'Android 15 A1', adbSerial: '127.0.0.1:5561', androidVersion: '15', status: 'online', assigned: true }],
  accounts: [{ id: 14, externalId: 'A1', platform: 'tiktok', username: 'rocketlegend123' }],
  assignments: [{ id: 19, accountId: 14, deviceId: 27, proxyId: 18, accountPlatform: 'tiktok', accountLabel: 'tiktok/rocketlegend123', deviceLabel: 'Android 15 A1', launchState: 'READY', blockers: [] }]
};

function harness(responses, { messaging = null } = {}) {
  const db = openDatabase(':memory:');
  const calls = [];
  const handled = [];
  const deviceActions = [];
  const events = [];
  const inventory = {
    service: { buildInventory: () => structuredClone(FLEET) },
    repository: { recordEvent: event => events.push(event) },
    handle: async request => {
      handled.push(request);
      if (request.path.includes('/safety/inspect')) return { status: 200, body: { safety: { launchVerified: true, lockdownEnabled: true } } };
      return { status: 200, body: { ok: true } };
    }
  };
  const service = createOmniAgentService({
    db,
    inventory,
    messaging,
    complete: async messages => {
      calls.push(messages);
      const response = responses.shift();
      if (!response) throw new Error('Unexpected completion call.');
      return JSON.stringify(response);
    },
    runDeviceAction: async (serial, action, actor) => {
      deviceActions.push({ serial, action, actor });
      return { output: 'ok' };
    },
    clock: () => new Date('2026-09-28T01:00:00.000Z')
  });
  return { db, service, calls, handled, deviceActions, events };
}

describe('Omni agent runtime (Hermes endpoint)', () => {
  test('parses strict JSON and degrades to a conversational answer', () => {
    assert.deepEqual(parseAssistant('{"reply":"Ready.","toolCalls":[]}'), { reply: 'Ready.', toolCalls: [] });
    assert.deepEqual(parseAssistant('Plain answer'), { reply: 'Plain answer', toolCalls: [] });
  });

  test('XML-drifted tool calls are parsed as real calls, not echoed as a reply', () => {
    // Regression: a model that emitted tool-call XML blocks plus fabricated
    // result prose used to have the whole text passed through as the reply.
    // parseAssistant must recover the calls so the gate classes run them and
    // the real results rewrite the reply.
    const OPEN = '<' + 'tool_call' + '>';
    const CLOSE = '<' + '/tool_call' + '>';
    const drifted = 'Here are the calls: ' + OPEN + JSON.stringify({ name: 'check_proxy', arguments: { proxyId: 7 } }) + CLOSE + ' They all passed with 100ms latency.';
    const parsed = parseAssistant(drifted);
    assert.deepEqual(parsed.toolCalls, [{ name: 'check_proxy', arguments: { proxyId: 7 } }]);
    assert.ok(!parsed.reply.includes(OPEN), 'tool-call block must be stripped from the reply');
    // An unparseable block is dropped, never executed.
    const junk = parseAssistant(OPEN + 'not json' + CLOSE + ' done.');
    assert.deepEqual(junk.toolCalls, []);
  });

  test('a JSON envelope wrapped in prose is still parsed into tool calls', () => {
    // Regression from live acceptance: the model prefixed the required
    // envelope with prose, strict JSON.parse failed, and the whole text
    // (including the pending tool calls) was echoed as the reply.
    const noisy = 'Let me check.\n\n' + JSON.stringify({
      reply: 'Running the checks.',
      toolCalls: [{ name: 'check_proxy', arguments: { proxyId: 37 } }]
    });
    const parsed = parseAssistant(noisy);
    assert.deepEqual(parsed.toolCalls, [{ name: 'check_proxy', arguments: { proxyId: 37 } }]);
    assert.equal(parsed.reply, 'Running the checks.');
  });

  test('every contract call carries the omni-agent actor', async () => {
    const h = harness([
      { reply: 'I will inspect it.', toolCalls: [{ name: 'inspect_safety', arguments: {} }] },
      { reply: 'Inspection passed.', toolCalls: [] }
    ]);
    const result = await h.service.chat({ message: 'Check whether this phone is safe.', serial: '127.0.0.1:5561' });
    assert.equal(h.handled.length, 1);
    assert.equal(h.handled[0].actor, ACTOR);
    assert.equal(h.handled[0].actor, 'omni-agent');
    assert.equal(result.completed[0].ok, true);
  });

  test('mutations become approval cards and execute only after explicit approval', async () => {
    const h = harness([
      { reply: 'I prepared the restart.', toolCalls: [{ name: 'device_action', arguments: { action: 'reboot' } }] },
      { reply: 'The restart is ready for your approval.', toolCalls: [] }
    ]);
    const result = await h.service.chat({ message: 'Restart this phone.', serial: '127.0.0.1:5561' });
    assert.equal(h.deviceActions.length, 0);
    assert.equal(result.actions.length, 1);
    assert.equal(result.actions[0].status, 'pending');
    const executed = await h.service.executeAction(result.actions[0].id);
    assert.equal(executed.ok, true);
    assert.deepEqual(h.deviceActions, [{ serial: '127.0.0.1:5561', action: 'reboot', actor: 'omni-agent' }]);
    assert.equal(executed.action.status, 'completed');
    await assert.rejects(() => h.service.executeAction(result.actions[0].id), /already completed/);
  });

  test('expired approvals never execute and are recorded as blocked', async () => {
    let t = new Date('2026-09-28T01:00:00.000Z');
    const db = openDatabase(':memory:');
    const inventory = {
      service: { buildInventory: () => structuredClone(FLEET) },
      repository: { recordEvent: event => events.push(event) },
      handle: async () => ({ status: 200, body: { ok: true } })
    };
    const events = [];
    const deviceActions = [];
    const service = createOmniAgentService({
      db, inventory,
      complete: async () => JSON.stringify({ reply: 'Prepared.', toolCalls: [{ name: 'device_action', arguments: { action: 'reboot' } }] }),
      runDeviceAction: async (...a) => { deviceActions.push(a); return {}; },
      clock: () => t
    });
    const result = await service.chat({ message: 'Restart this phone.', serial: '127.0.0.1:5561' });
    t = new Date('2026-09-28T01:20:00.000Z'); // 20 minutes later — past the 15-min expiry
    await assert.rejects(() => service.executeAction(result.actions[0].id), /expired/);
    assert.equal(deviceActions.length, 0);
    assert.ok(events.some(e => e.actor === 'omni-agent' && e.result === 'blocked' && /expired/i.test(e.detail)));
  });

  test('unknown tools are rejected and audited, never executed', async () => {
    const h = harness([
      { reply: 'I cannot do that — no such capability exists.', toolCalls: [{ name: 'rm_everything', arguments: {} }] }
    ]);
    const result = await h.service.chat({ message: 'Delete the fleet.' });
    assert.equal(h.handled.length, 0);
    assert.equal(h.deviceActions.length, 0);
    assert.ok(h.events.some(e => e.actor === 'omni-agent' && e.result === 'blocked' && /rm_everything/.test(e.detail)));
    assert.match(result.reply, /no such capability/);
  });

  test('draft_reply queues a pending receipt and never sends', async () => {
    const queued = [];
    const messaging = {
      listConversations: () => [{ id: 'conv-1', platform: 'tiktok', accountId: 14, peerUsername: 'fan1', status: 'needs_reply', priority: 'normal', unreadCount: 2, lastMessageAt: '2026-09-28T00:00:00.000Z', lastMessageText: 'hello?', archived: false }],
      listMessages: () => [{ role: 'inbound', body: 'hello?' }],
      queueReply: (conversationId, body, options) => { queued.push({ conversationId, body, options }); return { id: 'draft-1' }; }
    };
    const h = harness([
      { reply: 'Reading the inbox.', toolCalls: [{ name: 'inbox_summary', arguments: {} }] },
      { reply: 'Drafting.', toolCalls: [{ name: 'draft_reply', arguments: { conversationId: 'conv-1', body: 'Hi! Yes we can help.' } }] },
      { reply: 'The draft is queued for your review; it will not send until you approve it.', toolCalls: [] }
    ], { messaging });
    const result = await h.service.chat({ message: 'Triage the inbox and draft a reply.' });
    assert.equal(queued.length, 1);
    assert.equal(queued[0].options.actor, 'omni-agent');
    // The draft is a pending receipt — no send path was invoked at all.
    assert.equal(h.handled.length, 0);
    assert.equal(result.completed.filter(c => c.name === 'draft_reply')[0].ok, true);
    assert.match(result.reply, /will not send/);
  });

  test('gate classes are disjoint and frozen (server-side, not prompt-side)', () => {
    for (const tool of AUTO_TOOLS) assert.ok(!APPROVAL_TOOLS.has(tool), `${tool} must not be in both classes`);
    for (const tool of [...AUTO_TOOLS, ...APPROVAL_TOOLS]) assert.ok(ALL_TOOLS.has(tool));
    assert.ok(Object.isFrozen(AUTO_TOOLS) && Object.isFrozen(APPROVAL_TOOLS));
  });

  test('conversation state persists across service instances (restart simulation)', async () => {
    const db = openDatabase(':memory:');
    const inventory = {
      service: { buildInventory: () => structuredClone(FLEET) },
      repository: { recordEvent: () => {} },
      handle: async () => ({ status: 200, body: { ok: true } })
    };
    const responses = [
      { reply: 'Prepared the restart.', toolCalls: [{ name: 'device_action', arguments: { action: 'reboot' } }] },
      { reply: 'Awaiting approval.', toolCalls: [] },
      { reply: 'Done.', toolCalls: [] }
    ];
    const make = () => createOmniAgentService({
      db, inventory,
      complete: async () => JSON.stringify(responses.shift()),
      runDeviceAction: async () => ({ output: 'ok' }),
      clock: () => new Date('2026-09-28T01:00:00.000Z')
    });
    const first = make();
    const chatResult = await first.chat({ message: 'Restart this phone.', serial: '127.0.0.1:5561' });
    assert.equal(chatResult.actions[0].status, 'pending');
    // "Restart": a fresh service instance over the same db (what a hub reboot does).
    const second = make();
    const restored = second.getConversation(chatResult.conversationId);
    assert.equal(restored.actions[0].id, chatResult.actions[0].id);
    assert.equal(restored.actions[0].status, 'pending');
    assert.ok(restored.messages.length >= 2);
    const executed = await second.executeAction(chatResult.actions[0].id);
    assert.equal(executed.ok, true);
  });
});

describe('Hermes endpoint config resolution (ADR 001 §3)', () => {
  const YAML = `model:
  default: test-model
  base_url: https://endpoint.example/v1
  api_mode: chat_completions
  key_env: TEST_KEY_ENV
providers:
  something:
    base_url: https://other.example
`;

  test('parses the top-level model block only', () => {
    const fields = parseModelSection(YAML);
    assert.deepEqual(fields, { default: 'test-model', base_url: 'https://endpoint.example/v1', api_mode: 'chat_completions', key_env: 'TEST_KEY_ENV' });
  });

  test('resolution order: OMNI_HERMES_CONFIG -> ~/.hermes -> LOCALAPPDATA; missing = not configured', async () => {
    const { writeFileSync, mkdtempSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'omni-agent-cfg-'));
    // Isolate: no real ~/.hermes or LOCALAPPDATA leakage into the test.
    const emptyHome = join(dir, 'empty-home');
    const emptyLocal = join(dir, 'empty-local');
    const baseEnv = { HOME: emptyHome, USERPROFILE: emptyHome, LOCALAPPDATA: emptyLocal, TEST_KEY_ENV: 'secret-key-value' };

    const missing = loadAgentEndpointConfig({ env: baseEnv });
    assert.equal(missing.configured, false);
    assert.equal(missing.describe().state, 'not configured');

    // Explicit override wins.
    const overrideFile = join(dir, 'override.yaml');
    writeFileSync(overrideFile, YAML);
    const viaOverride = loadAgentEndpointConfig({ env: { ...baseEnv, OMNI_HERMES_CONFIG: overrideFile } });
    assert.equal(viaOverride.configured, true);
    assert.equal(viaOverride.configPath, overrideFile);

    // ~/.hermes/config.yaml fallback.
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(emptyHome, '.hermes'), { recursive: true });
    writeFileSync(join(emptyHome, '.hermes', 'config.yaml'), YAML);
    const viaHome = loadAgentEndpointConfig({ env: baseEnv });
    assert.equal(viaHome.configured, true);
    assert.equal(viaHome.baseUrl, 'https://endpoint.example/v1');

    // %LOCALAPPDATA% fallback (this Windows worker's real location).
    const emptyHome2 = join(dir, 'empty-home2');
    mkdirSync(join(emptyLocal, 'hermes'), { recursive: true });
    writeFileSync(join(emptyLocal, 'hermes', 'config.yaml'), YAML);
    const viaLocal = loadAgentEndpointConfig({ env: { ...baseEnv, HOME: emptyHome2, USERPROFILE: emptyHome2 } });
    assert.equal(viaLocal.configured, true);

    // Key env var missing -> not configured, with a diagnosable reason.
    const missingKey = loadAgentEndpointConfig({ env: { OMNI_HERMES_CONFIG: overrideFile } });
    assert.equal(missingKey.configured, false);
    assert.equal(missingKey.reason, 'endpoint key env var is not set');
  });

  test('completer posts to <base_url>/chat/completions with bearer auth', async () => {
    const requests = [];
    const cfg = { configured: true, baseUrl: 'https://endpoint.example/v1', model: 'test-model', apiKey: 'secret-key-value' };
    const complete = createEndpointCompleter(cfg, {
      fetchImpl: async (url, options) => {
        requests.push({ url, options });
        return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'ready' } }] }) };
      }
    });
    const out = await complete([{ role: 'user', content: 'ping' }]);
    assert.equal(out, 'ready');
    assert.equal(requests[0].url, 'https://endpoint.example/v1/chat/completions');
    assert.equal(requests[0].options.headers.authorization, 'Bearer secret-key-value');
    assert.equal(JSON.parse(requests[0].options.body).model, 'test-model');
  });

  test('self-check reports degraded on endpoint failure, never throws', async () => {
    const failing = createEndpointCompleter({ configured: true, baseUrl: 'https://x', model: 'm', apiKey: 'k' }, {
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); }
    });
    const result = await endpointSelfCheck(failing, { timeoutMs: 1000 });
    assert.equal(result.ok, false);
    assert.match(result.error, /ECONNREFUSED/);
  });
});
