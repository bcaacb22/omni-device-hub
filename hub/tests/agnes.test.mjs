import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { openDatabase } from '../storage/db.mjs';
import { createAgnesService, parseAssistant } from '../agnes/service.mjs';

const FLEET = {
  generatedAt: '2026-08-26T01:00:00.000Z',
  counts: { devices: { online: 1 }, assignments: { active: 1, ready: 1, blocked: 0 } },
  devices: [{ id: 27, displayName: 'Android 15 A1', adbSerial: '127.0.0.1:5561', androidVersion: '15', status: 'online', assigned: true }],
  accounts: [{ id: 14, externalId: 'A1', platform: 'tiktok', username: 'rocketlegend123' }],
  assignments: [{ id: 19, accountId: 14, deviceId: 27, proxyId: 18, accountPlatform: 'tiktok', accountLabel: 'tiktok/rocketlegend123', deviceLabel: 'Android 15 A1', launchState: 'READY', blockers: [] }]
};

function harness(responses) {
  const db = openDatabase(':memory:');
  const calls = [];
  const handled = [];
  const deviceActions = [];
  const inventory = {
    service: { buildInventory: () => structuredClone(FLEET) },
    handle: async request => {
      handled.push(request);
      if (request.path.includes('/safety/inspect')) return { status: 200, body: { safety: { launchVerified: true, lockdownEnabled: true } } };
      return { status: 200, body: { ok: true } };
    }
  };
  const service = createAgnesService({
    db,
    inventory,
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
    clock: () => new Date('2026-08-26T01:00:00.000Z')
  });
  return { db, service, calls, handled, deviceActions };
}

describe('Agnes operator assistant', () => {
  test('parses strict JSON and degrades to a conversational answer', () => {
    assert.deepEqual(parseAssistant('{"reply":"Ready.","toolCalls":[]}'), { reply: 'Ready.', toolCalls: [] });
    assert.deepEqual(parseAssistant('Plain answer'), { reply: 'Plain answer', toolCalls: [] });
  });

  test('retains conversation history across turns', async () => {
    const h = harness([
      { reply: 'Device 27 is the Android 15 phone.', toolCalls: [] },
      { reply: 'It is assigned to rocketlegend123.', toolCalls: [] }
    ]);
    const first = await h.service.chat({ message: 'Which phone is Android 15?', serial: '127.0.0.1:5561' });
    const second = await h.service.chat({ conversationId: first.conversationId, message: 'Which account is on it?', serial: '127.0.0.1:5561' });
    assert.equal(second.conversationId, first.conversationId);
    assert.equal(second.messages.length, 4);
    assert.match(h.calls[1].map(message => message.content).join('\n'), /Which phone is Android 15/);
    assert.match(h.calls[1].map(message => message.content).join('\n'), /Device 27 is the Android 15 phone/);
  });

  test('runs safe observations automatically and reports actual results', async () => {
    const h = harness([
      { reply: 'I will inspect it.', toolCalls: [{ name: 'inspect_safety', arguments: {} }] },
      { reply: 'Inspection passed: lockdown and launch verification are active.', toolCalls: [] }
    ]);
    const result = await h.service.chat({ message: 'Check whether this phone is safe to launch.', serial: '127.0.0.1:5561' });
    assert.equal(result.completed[0].name, 'inspect_safety');
    assert.equal(result.completed[0].ok, true);
    assert.equal(result.actions.length, 0);
    assert.equal(h.handled.length, 1);
    assert.equal(h.handled[0].actor, 'agnes');
    assert.match(result.reply, /Inspection passed/);
  });

  test('reports source labels as account profiles bound to live ReDroid devices', async () => {
    const h = harness([
      { reply: 'I will check the active profile assignment.', toolCalls: [{ name: 'fleet_status', arguments: {} }] },
      { reply: 'A1 is the rocketlegend123 profile on live ReDroid device 27.', toolCalls: [] }
    ]);
    const result = await h.service.chat({ message: 'Is A1 online?' });
    const toolContext = h.calls[1].map(message => message.content).join('\n');
    assert.match(toolContext, /"accountExternalId":"A1"/);
    assert.match(toolContext, /"deviceId":27/);
    assert.match(toolContext, /account-profile source identifiers/);
    assert.match(result.reply, /device 27/);
  });

  test('queues mutations and executes only after explicit approval', async () => {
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
    assert.deepEqual(h.deviceActions, [{ serial: '127.0.0.1:5561', action: 'reboot', actor: 'agnes' }]);
    assert.equal(executed.action.status, 'completed');
    await assert.rejects(() => h.service.executeAction(result.actions[0].id), /already completed/);
  });
});
