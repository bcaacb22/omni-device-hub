// Authority envelope + audit trail tests (t_a35552c5, ADR 001 §5).
// Run with: node --test "hub/tests/*.test.mjs"
//
// Proves the acceptance criteria against a real (temporary) SQLite store:
//   1. A mutation attempted without approval is provably blocked and logged
//      as blocked — and never reaches the service layer.
//   2. An approved action produces a complete audit record (actor, account,
//      platform, device, proxy, result, evidence).
//   3. Every executed action carries evidence derived from the ACTUAL return.
//   4. No fabricated outcome can appear: blocked rows have no result; denied
//      and expired cards never execute; the agent cannot approve itself;
//      unknown routes are rejected and logged.
//   5. The operator path is untouched: 'operator' is neither gated nor audited.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openDatabase } from '../storage/db.mjs';
import { createInventoryRouter } from '../inventory/router.mjs';
import { createGovernance, classifyRoute, isAgentActor, AGENT_ACTOR } from '../governance/authority.mjs';
import { resetSecretKeyCache } from '../storage/secrets.mjs';

let workspace;
const openDatabases = [];

before(() => {
  workspace = mkdtempSync(join(tmpdir(), 'omni-governance-test-'));
  process.env.OMNI_SECRET_KEY_PATH = join(workspace, 'test.key');
  resetSecretKeyCache();
});

after(() => {
  for (const db of openDatabases) { try { db.close(); } catch { /* closed */ } }
  rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

let counter = 0;
function harness(options = {}) {
  const db = openDatabase(join(workspace, `gov-${process.pid}-${counter++}.db`));
  openDatabases.push(db);
  const governance = createGovernance({ db, clock: options.clock });
  const router = createInventoryRouter({
    db,
    liveDevices: async () => ({ adbDevices: [], sources: { adb: false } }),
    checker: async proxy => ({ ok: true, exitIp: '203.0.113.7', latencyMs: 12, seen: proxy }),
    governance,
    clock: options.clock
  });
  const call = (method, path, body, actor, approvalId) =>
    router.handle({ method, path, body: body || {}, actor, approvalId });
  // "Never executed" is proven two ways: no executed/failed audit row exists
  // (only calls that reached the dispatcher produce one), and the DB state is
  // unchanged. Both are checked in the assertions below.
  const audit = () => governance.listAuditRows(100);
  const hits = () => audit().filter(row => row.decision === 'executed' || row.decision === 'failed').length;
  const assignmentCount = () => db.prepare('SELECT COUNT(*) AS n FROM device_assignments').get().n;
  const seed = () => {
    db.prepare(`INSERT INTO platform_accounts (platform, username, username_normalized, status, created_at, updated_at)
                VALUES ('tiktok', 'test_account', 'test_account', 'unknown', '2026-01-01', '2026-01-01')`).run();
    db.prepare(`INSERT INTO devices (provider, provider_device_id, adb_serial, display_name, status, created_at, updated_at)
                VALUES ('redroid', 'dev-1', '127.0.0.1:5557', 'Vessel 1', 'online', '2026-01-01', '2026-01-01')`).run();
    db.prepare(`INSERT INTO proxies (protocol, host, port, username, status, created_at, updated_at)
                VALUES ('http', '203.0.113.10', 8080, 'alice', 'active', '2026-01-01', '2026-01-01')`).run();
  };
  return { db, governance, router, call, seed, audit, hits, assignmentCount };
}

describe('route classification (server-side, ADR §4 table)', () => {
  test('reads classify AUTO', () => {
    assert.equal(classifyRoute('GET', '/api/inventory').routeClass, 'AUTO');
    assert.equal(classifyRoute('POST', '/api/inventory/devices/sync').routeClass, 'AUTO');
    assert.equal(classifyRoute('POST', '/api/inventory/proxies/3/check').routeClass, 'AUTO');
    assert.equal(classifyRoute('GET', '/api/inventory/devices/3/screen').routeClass, 'AUTO');
    assert.equal(classifyRoute('POST', '/api/inventory/devices/3/safety/inspect').routeClass, 'AUTO');
  });
  test('mutations classify GATED', () => {
    assert.equal(classifyRoute('POST', '/api/inventory/assignments').routeClass, 'GATED');
    assert.equal(classifyRoute('DELETE', '/api/inventory/assignments/7').routeClass, 'GATED');
    assert.equal(classifyRoute('POST', '/api/inventory/devices/3/input').routeClass, 'GATED');
    assert.equal(classifyRoute('POST', '/api/inventory/devices/3/apps/com.zhiliaoapp.musically/launch').routeClass, 'GATED');
    assert.equal(classifyRoute('PUT', '/api/inventory/accounts/2/credentials').routeClass, 'GATED');
    assert.equal(classifyRoute('POST', '/api/inventory/profiles/register').routeClass, 'GATED');
  });
  test('wrong verb on a known path stays GATED; unknown path is UNKNOWN', () => {
    assert.equal(classifyRoute('DELETE', '/api/inventory/assignments').routeClass, 'GATED');
    assert.equal(classifyRoute('POST', '/api/inventory/drop-table').routeClass, 'UNKNOWN');
    assert.equal(classifyRoute('POST', '/api/inventory/drop-table').known, false);
  });
  test('agent actor detection', () => {
    assert.ok(isAgentActor('omni-agent'));
    assert.ok(isAgentActor('omni-agent:run-42'));
    assert.ok(isAgentActor('agent:whatever'));
    assert.ok(!isAgentActor('operator'));
    assert.ok(!isAgentActor('agnes'));
    assert.ok(!isAgentActor(''));
  });
});

describe('criterion 1: unapproved mutation is provably blocked and logged as blocked', () => {
  test('assignment create without approval never executes, is logged blocked', async () => {
    const h = harness();
    h.seed();
    const response = await h.call('POST', '/api/inventory/assignments',
      { accountId: 1, deviceId: 1, proxyId: 1 }, AGENT_ACTOR);
    assert.equal(response.status, 428);
    assert.equal(response.body.blocked, true);
    assert.equal(response.body.reason, 'approval_required');
    assert.equal(h.hits(), 0, 'the dispatcher must never be reached');
    const rows = h.audit();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actor, AGENT_ACTOR);
    assert.equal(rows[0].decision, 'blocked');
    assert.equal(rows[0].routeClass, 'GATED');
    assert.equal(rows[0].result, null, 'a blocked attempt records no result — never invented');
    assert.equal(rows[0].deviceId, 1);
    assert.equal(rows[0].proxyId, 1);
    assert.equal(rows[0].accountId, 1);
    assert.equal(rows[0].platform, 'tiktok');
    // Nothing was created.
    const assignments = h.db.prepare('SELECT COUNT(*) AS n FROM device_assignments').get();
    assert.equal(assignments.n, 0);
  });

  test('unknown route: rejected and logged, contract untouched', async () => {
    const h = harness();
    const response = await h.call('POST', '/api/inventory/send-everything', {}, AGENT_ACTOR);
    assert.equal(response.status, 428);
    assert.equal(response.body.reason, 'unknown_route');
    const rows = h.audit();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].decision, 'blocked');
    assert.equal(rows[0].routeClass, 'UNKNOWN');
  });

  test('pending card is NOT an approval', async () => {
    const h = harness();
    h.seed();
    const card = h.governance.requestApproval({
      actor: AGENT_ACTOR, method: 'POST', path: '/api/inventory/assignments',
      body: { accountId: 1, deviceId: 1, proxyId: 1 }, label: 'Test card', effect: 'Binds account 1.'
    });
    const response = await h.call('POST', '/api/inventory/assignments',
      { accountId: 1, deviceId: 1, proxyId: 1 }, AGENT_ACTOR, card.id);
    assert.equal(response.status, 428);
    assert.equal(response.body.reason, 'approval_pending');
    assert.equal(h.hits(), 0);
    assert.equal(h.audit().some(row => row.decision === 'blocked'), true);
  });

  test('denied card: recorded as denied, never executes', async () => {
    const h = harness();
    h.seed();
    const card = h.governance.requestApproval({
      actor: AGENT_ACTOR, method: 'POST', path: '/api/inventory/assignments',
      body: { accountId: 1, deviceId: 1, proxyId: 1 }
    });
    h.governance.deny(card.id, 'thomas');
    const response = await h.call('POST', '/api/inventory/assignments',
      { accountId: 1, deviceId: 1, proxyId: 1 }, AGENT_ACTOR, card.id);
    assert.equal(response.status, 403);
    assert.equal(h.hits(), 0);
    const decisions = h.audit().map(row => row.decision);
    assert.ok(decisions.includes('denied'));
    const deniedRows = h.audit().filter(row => row.decision === 'denied');
    assert.ok(deniedRows.every(row => row.result === null || !('assignment' in (row.result || {}))));
  });

  test('expired card: recorded as expired, never executes', async () => {
    let t = Date.parse('2026-09-28T12:00:00Z');
    const h = harness({ clock: () => new Date(t) });
    h.seed();
    const card = h.governance.requestApproval({
      actor: AGENT_ACTOR, method: 'POST', path: '/api/inventory/assignments',
      body: { accountId: 1, deviceId: 1, proxyId: 1 }
    });
    h.governance.approve(card.id, 'thomas');
    t += 16 * 60 * 1000; // 16 minutes later — past the 15-minute TTL
    const response = await h.call('POST', '/api/inventory/assignments',
      { accountId: 1, deviceId: 1, proxyId: 1 }, AGENT_ACTOR, card.id);
    assert.equal(response.status, 428);
    assert.equal(response.body.reason, 'approval_expired');
    assert.equal(h.hits(), 0);
    assert.ok(h.audit().some(row => row.decision === 'expired'));
  });

  test('the agent cannot approve its own card', () => {
    const h = harness();
    const card = h.governance.requestApproval({
      actor: AGENT_ACTOR, method: 'POST', path: '/api/inventory/assignments', body: {}
    });
    assert.throws(() => h.governance.approve(card.id, AGENT_ACTOR), /cannot decide its own/);
    assert.throws(() => h.governance.approve(card.id, 'omni-agent:run-1'), /cannot decide its own/);
  });

  test('card bound to actor+method+path cannot be reused for another mutation', async () => {
    const h = harness();
    h.seed();
    const card = h.governance.requestApproval({
      actor: AGENT_ACTOR, method: 'POST', path: '/api/inventory/assignments',
      body: { accountId: 1, deviceId: 1, proxyId: 1 }
    });
    h.governance.approve(card.id, 'thomas');
    const mismatch = await h.call('POST', '/api/inventory/devices/1/input',
      { action: 'tap', x: 1, y: 1 }, AGENT_ACTOR, card.id);
    assert.equal(mismatch.status, 428);
    assert.equal(mismatch.body.reason, 'approval_mismatch');
    assert.equal(h.hits(), 0);
  });
});

describe('criterion 2: approved action produces a complete audit record', () => {
  test('full envelope: request → operator approve → execute → audited with all fields', async () => {
    const h = harness();
    h.seed();
    const response0 = await h.call('POST', '/api/inventory/assignments',
      { accountId: 1, deviceId: 1, proxyId: 1 }, AGENT_ACTOR);
    assert.equal(response0.status, 428);

    const card = h.governance.requestApproval({
      actor: AGENT_ACTOR, method: 'POST', path: '/api/inventory/assignments',
      body: { accountId: 1, deviceId: 1, proxyId: 1 },
      label: 'Assign account 1 to device 1', effect: 'Binds account 1, device 1, proxy 1.'
    });
    const approved = h.governance.approve(card.id, 'thomas');
    assert.equal(approved.status, 'approved');
    assert.equal(approved.decidedBy, 'thomas');

    const response = await h.call('POST', '/api/inventory/assignments',
      { accountId: 1, deviceId: 1, proxyId: 1 }, AGENT_ACTOR, card.id);
    assert.equal(response.status, response.body.ok === true || response.body.assignment ? 201 : response.status);
    assert.equal(h.hits(), 1, 'the approved call reaches the dispatcher exactly once');

    const executed = h.audit().filter(row => row.decision === 'executed');
    assert.equal(executed.length, 1);
    const row = executed[0];
    assert.equal(row.actor, AGENT_ACTOR, 'the agent is the named actor');
    assert.equal(row.approvalId, card.id);
    assert.equal(row.accountId, 1);
    assert.equal(row.platform, 'tiktok');
    assert.equal(row.deviceId, 1);
    assert.equal(row.proxyId, 1);
    assert.equal(row.status, response.status);
    // Criterion: result is the ACTUAL contract return, evidence accompanies it.
    assert.ok(row.result);
    assert.ok(row.result.assignment || row.result.ok);
    assert.ok(row.evidence.sha256 && /^[0-9a-f]{64}$/.test(row.evidence.sha256));
    assert.equal(row.evidence.status, response.status);
    assert.ok(row.evidence.result.includes('"assignment"') || row.evidence.result.includes('"ok"'));
    assert.ok(row.evidence.bytes > 0);
  });

  test('approved card is single-use: a second mutation is blocked', async () => {
    const h = harness();
    h.seed();
    const card = h.governance.requestApproval({
      actor: AGENT_ACTOR, method: 'POST', path: '/api/inventory/assignments',
      body: { accountId: 1, deviceId: 1, proxyId: 1 }
    });
    h.governance.approve(card.id, 'thomas');
    const first = await h.call('POST', '/api/inventory/assignments',
      { accountId: 1, deviceId: 1, proxyId: 1 }, AGENT_ACTOR, card.id);
    assert.notEqual(first.status, 428);
    const second = await h.call('POST', '/api/inventory/assignments',
      { accountId: 1, deviceId: 1, proxyId: 1 }, AGENT_ACTOR, card.id);
    assert.equal(second.status, 428);
    assert.equal(second.body.reason, 'approval_consumed');
    assert.equal(h.hits(), 1);
  });

  test('failed execution records the ACTUAL error, not a success', async () => {
    const h = harness();
    h.seed();
    // account 99 does not exist → the contract itself fails with 400.
    const card = h.governance.requestApproval({
      actor: AGENT_ACTOR, method: 'POST', path: '/api/inventory/assignments',
      body: { accountId: 99, deviceId: 1, proxyId: 1 }
    });
    h.governance.approve(card.id, 'thomas');
    const response = await h.call('POST', '/api/inventory/assignments',
      { accountId: 99, deviceId: 1, proxyId: 1 }, AGENT_ACTOR, card.id);
    assert.equal(response.status, 400);
    const failed = h.audit().filter(row => row.decision === 'failed');
    assert.equal(failed.length, 1);
    assert.equal(failed[0].status, 400);
    assert.match(failed[0].error, /existing account/);
    assert.equal(failed[0].result.error, response.body.error, 'the recorded result is the contract return verbatim');
    assert.equal(failed[0].evidence.status, 400);
  });
});

describe('criterion 3: AUTO reads execute and are audited with evidence', () => {
  test('agent inventory read passes with no card and records evidence', async () => {
    const h = harness();
    h.seed();
    const response = await h.call('GET', '/api/inventory', {}, AGENT_ACTOR);
    assert.equal(response.status, 200);
    assert.equal(h.hits(), 1);
    const rows = h.audit().filter(row => row.decision === 'executed');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].routeClass, 'AUTO');
    assert.ok(rows[0].evidence.sha256);
    assert.equal(rows[0].evidence.status, 200);
  });

  test('proxy check (AUTO) records real outcome including proxy id', async () => {
    const h = harness();
    h.seed();
    const response = await h.call('POST', '/api/inventory/proxies/1/check', {}, AGENT_ACTOR);
    assert.equal(response.status, 200);
    const rows = h.audit().filter(row => row.decision === 'executed');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].proxyId, 1);
    assert.equal(rows[0].evidence.status, 200);
    assert.ok(rows[0].evidence.result.includes('203.0.113.7'), 'the real exit IP from the checker is the evidence');
  });
});

describe('criterion 4: no fabricated outcome; operator path untouched', () => {
  test('operator mutations are not gated and not written to agent_audit', async () => {
    const h = harness();
    h.seed();
    const response = await h.call('POST', '/api/inventory/assignments',
      { accountId: 1, deviceId: 1, proxyId: 1 }, 'operator');
    assert.equal(response.status, 201);
    assert.equal(h.assignmentCount(), 1, 'the operator mutation really executed');
    assert.equal(h.audit().length, 0, 'agent_audit records agent actions only');
  });

  test('every agent audit row names the acting agent', async () => {
    const h = harness();
    h.seed();
    await h.call('GET', '/api/inventory', {}, AGENT_ACTOR);
    await h.call('POST', '/api/inventory/assignments', { accountId: 1, deviceId: 1, proxyId: 1 }, AGENT_ACTOR);
    await h.call('POST', '/api/inventory/assignments', { accountId: 1, deviceId: 1, proxyId: 1 }, 'operator');
    const rows = h.audit();
    assert.ok(rows.length >= 2);
    assert.ok(rows.every(row => row.actor === AGENT_ACTOR));
  });

  test('secrets never enter evidence: credentials call redacts', async () => {
    const h = harness();
    h.seed();
    const card = h.governance.requestApproval({
      actor: AGENT_ACTOR, method: 'PUT', path: '/api/inventory/accounts/1/credentials',
      body: { password: 'sup3rs3cret' }
    });
    // The card args are stored redacted.
    const rawCard = h.db.prepare('SELECT args_json FROM agent_approvals WHERE id = ?').get(card.id);
    assert.ok(!rawCard.args_json.includes('sup3rs3cret'), 'approval card args must be redacted');
    h.governance.approve(card.id, 'thomas');
    await h.call('PUT', '/api/inventory/accounts/1/credentials',
      { password: 'sup3rs3cret' }, AGENT_ACTOR, card.id);
    const rows = h.audit();
    assert.ok(rows.length >= 1);
    for (const row of rows) {
      const serialized = JSON.stringify(row.evidence) + JSON.stringify(row.result) + String(row.error);
      assert.ok(!serialized.includes('sup3rs3cret'), 'the plaintext secret must not appear in audit output');
    }
  });

  test('approval cards sweep to expired past TTL', async () => {
    let t = Date.parse('2026-09-28T12:00:00Z');
    const h = harness({ clock: () => new Date(t) });
    const card = h.governance.requestApproval({
      actor: AGENT_ACTOR, method: 'POST', path: '/api/inventory/assignments', body: {}
    });
    t += 16 * 60 * 1000;
    const cards = h.governance.listApprovalCards();
    assert.equal(cards.find(item => item.id === card.id).status, 'expired');
  });
});

describe('runtime approval cards (agent_actions) honor the operator execute path', () => {
  test('operator-triggered execute with a pending runtime card passes the gate once', async () => {
    const h = harness();
    h.seed();
    const cardId = 'runtime-card-1';
    const now = new Date().toISOString();
    const expires = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    h.db.prepare(`INSERT INTO agent_conversations (id, title, created_at, updated_at) VALUES ('conv-1', 'test', ?, ?)`).run(now, now);
    h.db.prepare(`INSERT INTO agent_actions (id, conversation_id, tool_name, args_json, label, effect, status, expires_at, created_at, updated_at)
                VALUES (?, 'conv-1', 'create_assignment', ?, 'Assign', 'Binds', 'pending', ?, ?, ?)`)
      .run(cardId, JSON.stringify({ accountId: 1, deviceId: 1, proxyId: 1 }), expires, now, now);

    const response = await h.call('POST', '/api/inventory/assignments',
      { accountId: 1, deviceId: 1, proxyId: 1 }, AGENT_ACTOR, cardId);
    assert.equal(response.status, 201);
    const executed = h.audit().filter(row => row.decision === 'executed');
    assert.equal(executed.length, 1);
    assert.equal(executed[0].approvalId, cardId);

    // The runtime flips the card to completed after its run; a 'completed'
    // card cannot authorize anything further.
    h.db.prepare(`UPDATE agent_actions SET status = 'completed' WHERE id = ?`).run(cardId);
    const replay = await h.call('POST', '/api/inventory/assignments',
      { accountId: 1, deviceId: 1, proxyId: 1 }, AGENT_ACTOR, cardId);
    assert.equal(replay.status, 428);
    assert.equal(replay.body.reason, 'approval_completed');
  });

  test('a runtime card only authorizes its mapped route', async () => {
    const h = harness();
    h.seed();
    const cardId = 'runtime-card-2';
    const now = new Date().toISOString();
    const expires = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    h.db.prepare(`INSERT INTO agent_conversations (id, title, created_at, updated_at) VALUES ('conv-2', 'test', ?, ?)`).run(now, now);
    h.db.prepare(`INSERT INTO agent_actions (id, conversation_id, tool_name, args_json, label, effect, status, expires_at, created_at, updated_at)
                VALUES (?, 'conv-2', 'release_assignment', ?, 'Release', 'Frees', 'pending', ?, ?, ?)`)
      .run(cardId, JSON.stringify({ assignmentId: 5 }), expires, now, now);
    // Card authorizes DELETE /assignments/5, not input on device 1.
    const response = await h.call('POST', '/api/inventory/devices/1/input',
      { action: 'tap', x: 1, y: 1 }, AGENT_ACTOR, cardId);
    assert.equal(response.status, 428);
    assert.equal(response.body.reason, 'approval_mismatch');
    assert.equal(h.hits(), 0);
  });
});
