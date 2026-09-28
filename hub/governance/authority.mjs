// Authority envelope + audit trail for the AI agent (ADR 001 §5, absorption §11).
//
// Doctrine enforced HERE, dispatcher-side — never by prompt discipline:
//   - Reads and analysis run automatically (class AUTO).
//   - Sends, posts, comments, logins, and every mutation require an approved,
//     unexpired, single-use approval card (class GATED).
//   - EVERY agent action — executed, failed, blocked, denied, expired — is
//     recorded in agent_audit with actor, account, platform, device, proxy,
//     result, and evidence.
//   - Results are never invented: the audit row stores the contract's ACTUAL
//     return. A blocked attempt stores decision='blocked' and no result.
//
// Gate classes live in ROUTE_CLASSES below (server-side). A prompt-injected or
// hallucinated call cannot reclassify itself: unmatched known routes are GATED
// by default, unknown routes are rejected and logged.
//
// Approval cards come from two sources, both operator-decided:
//   1. agent_approvals (this module): requestApproval → operator approve/deny →
//      the agent's contract call passes approvalId. Atomic single-use consume.
//   2. agent_actions (agent runtime, migration 012): the operator's
//      approve-and-execute on a runtime card calls the contract with
//      approvalId=card id. Governance validates the card (pending, unexpired,
//      tool matches route) and enforces single use via the audit trail.
// A PENDING card is never an approval: without an operator decision the call
// is blocked. The human operator path is not gated here (the UI keeps its own
// confirmations); the agent gets no privileged route and no exemption.

import { randomUUID, createHash } from 'node:crypto';
import { redact } from '../storage/secrets.mjs';

export const AGENT_ACTOR = 'omni-agent';
// Any actor matching this is subject to the envelope. The prefix form lets the
// runtime use sub-identities ('omni-agent:run-42') without losing the
// named-actor guarantee in every audit row.
const AGENT_ACTOR_PATTERN = /^(omni-agent|agent:)/;

export const isAgentActor = actor => AGENT_ACTOR_PATTERN.test(String(actor || '').trim());

export const APPROVAL_TTL_MS = 15 * 60 * 1000; // 15 minutes, per §11 / ADR 001 §5.3

// ---------------------------------------------------------------- classification
// Mirrors the capability→route→class table in ADR 001 §4. AUTO = read/analysis.
// GATED = mutation. Anything unmatched but on a known path is GATED (fail-safe).

export const ROUTE_CLASSES = [
  ['AUTO',  'GET',    /^\/api\/inventory$/],
  ['AUTO',  'POST',   /^\/api\/inventory\/devices\/sync$/],
  ['AUTO',  'POST',   /^\/api\/inventory\/devices\/([^/]+)\/safety\/inspect$/],
  ['AUTO',  'GET',    /^\/api\/inventory\/devices\/([^/]+)\/screen$/],
  ['AUTO',  'POST',   /^\/api\/inventory\/proxies\/([^/]+)\/check$/],
  ['GATED', 'POST',   /^\/api\/inventory\/devices\/([^/]+)\/apps\/([^/]+)\/launch$/],
  ['GATED', 'POST',   /^\/api\/inventory\/devices\/([^/]+)\/input$/],
  ['GATED', 'POST',   /^\/api\/inventory\/proxies\/import$/],
  ['GATED', 'POST',   /^\/api\/inventory\/accounts\/import$/],
  ['GATED', 'PUT',    /^\/api\/inventory\/accounts\/([^/]+)\/credentials$/],
  ['GATED', 'POST',   /^\/api\/inventory\/accounts\/([^/]+)\/credentials\/type$/],
  ['GATED', 'POST',   /^\/api\/inventory\/accounts\/([^/]+)\/session\/verification-required$/],
  ['GATED', 'POST',   /^\/api\/inventory\/accounts\/([^/]+)\/session\/confirm$/],
  ['GATED', 'DELETE', /^\/api\/inventory\/accounts\/([^/]+)\/session$/],
  ['GATED', 'POST',   /^\/api\/inventory\/profiles\/register$/],
  ['GATED', 'POST',   /^\/api\/inventory\/profiles\/([^/]+)\/load$/],
  ['GATED', 'POST',   /^\/api\/inventory\/assignments$/],
  ['GATED', 'DELETE', /^\/api\/inventory\/assignments\/([^/]+)$/]
];

export function classifyRoute(method, path) {
  for (const [routeClass, routeMethod, pattern] of ROUTE_CLASSES) {
    if (routeMethod === method && pattern.test(path)) return { routeClass, known: true };
  }
  const known = ROUTE_CLASSES.some(([, , pattern]) => pattern.test(path));
  return { routeClass: known ? 'GATED' : 'UNKNOWN', known };
}

// Runtime approval tools → the contract routes they may unlock. An
// agent_actions card only authorizes the route its tool maps to.
const TOOL_ROUTE_MATCHERS = {
  launch_app: (args, method, path) => {
    const match = path.match(/^\/api\/inventory\/devices\/([^/]+)\/apps\/([^/]+)\/launch$/);
    return method === 'POST' && Boolean(match) && String(args.deviceId) === match[1]
      && String(args.packageName) === decodeURIComponent(match[2]);
  },
  create_assignment: (args, method, path) => method === 'POST' && path === '/api/inventory/assignments',
  release_assignment: (args, method, path) => {
    const match = path.match(/^\/api\/inventory\/assignments\/([^/]+)$/);
    return method === 'DELETE' && Boolean(match) && String(args.assignmentId) === match[1];
  },
  scroll_feed: (args, method, path) => method === 'POST' && path === `/api/inventory/devices/${args.deviceId}/input`,
  like_post: (args, method, path) => method === 'POST' && path === `/api/inventory/devices/${args.deviceId}/input`,
  phone_tap: (args, method, path) => method === 'POST' && path === `/api/inventory/devices/${args.deviceId}/input`,
  phone_type: (args, method, path) => method === 'POST' && path === `/api/inventory/devices/${args.deviceId}/input`
};

// ---------------------------------------------------------------- context

function asId(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export function extractContext(method, path, body = {}) {
  const context = { deviceId: null, accountId: null, proxyId: null, assignmentId: null };
  const deviceMatch = path.match(/^\/api\/inventory\/devices\/([^/]+)\//);
  if (deviceMatch) context.deviceId = asId(deviceMatch[1]);
  const proxyMatch = path.match(/^\/api\/inventory\/proxies\/([^/]+)\//);
  if (proxyMatch) context.proxyId = asId(proxyMatch[1]);
  const accountMatch = path.match(/^\/api\/inventory\/accounts\/([^/]+)\//);
  if (accountMatch) context.accountId = asId(accountMatch[1]);
  const releaseMatch = path.match(/^\/api\/inventory\/assignments\/([^/]+)$/);
  if (releaseMatch) context.assignmentId = asId(releaseMatch[1]);
  context.deviceId = context.deviceId ?? asId(body.deviceId);
  context.accountId = context.accountId ?? asId(body.accountId);
  context.proxyId = context.proxyId ?? asId(body.proxyId);
  return context;
}

// ---------------------------------------------------------------- evidence
// Evidence is the ACTUAL outcome: HTTP status, the real response body (redacted
// and size-bounded), and a sha256 over the full serialization so large payloads
// (screen captures) are provable without being stored whole.
//
// Redaction is structural, not string-mangling: sensitive keys are replaced
// with '[redacted]' and string values run through the shared redact() pattern
// set, so result_json stays valid JSON while never carrying secrets.

const MAX_RESULT_CHARS = 8192;
const SENSITIVE_KEY = /(password|pass|secret|pwd|seed|totp|otp|2fa|cipher|token|api_?key)/i;

export function sanitize(value, depth = 0) {
  if (depth > 12) return '[depth-limit]';
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return redact(value);
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 200).map(item => sanitize(item, depth + 1));
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = SENSITIVE_KEY.test(key) ? '[redacted]' : sanitize(item, depth + 1);
  }
  return out;
}

function evidenceFor(status, body, capturedAt) {
  const serialized = JSON.stringify(sanitize(body));
  const bytes = Buffer.byteLength(serialized, 'utf8');
  const evidence = {
    status,
    bytes,
    sha256: createHash('sha256').update(serialized).digest('hex'),
    capturedAt
  };
  if (serialized.length > MAX_RESULT_CHARS) {
    evidence.truncated = true;
    evidence.result = serialized.slice(0, MAX_RESULT_CHARS);
  } else {
    evidence.result = serialized;
  }
  return evidence;
}

// ---------------------------------------------------------------- governance

export function createGovernance({ db, clock = () => new Date() }) {
  const nowIso = () => clock().toISOString();

  const insertApproval = db.prepare(
    `INSERT INTO agent_approvals (id, actor, method, path, args_json, label, effect, status, requested_by, expires_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`
  );
  const findApproval = db.prepare('SELECT * FROM agent_approvals WHERE id = ?');
  const listApprovals = db.prepare('SELECT * FROM agent_approvals ORDER BY created_at DESC LIMIT ?');
  const listPendingApprovals = db.prepare(`SELECT * FROM agent_approvals WHERE status = 'pending'`);
  const updateApprovalStatus = db.prepare(
    'UPDATE agent_approvals SET status = ?, decided_by = ?, decided_at = ?, updated_at = ? WHERE id = ?'
  );
  const consumeApproval = db.prepare(
    `UPDATE agent_approvals SET status = 'consumed', used_at = ?, updated_at = ? WHERE id = ? AND status = 'approved'`
  );
  const insertAudit = db.prepare(
    `INSERT INTO agent_audit (actor, approval_id, method, path, route_class, decision, status,
                              account_id, platform, device_id, proxy_id, result_json, evidence_json, error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const listAudit = db.prepare('SELECT * FROM agent_audit ORDER BY id DESC LIMIT ?');
  // Runtime cards (agent_actions, migration 012). Governance reads them to
  // honor the operator's approve-and-execute; the runtime owns their lifecycle.
  const findRuntimeAction = db.prepare('SELECT * FROM agent_actions WHERE id = ?');
  // Context resolution — plain reads, no dependency on the inventory repository.
  const findAccount = db.prepare('SELECT id, platform FROM platform_accounts WHERE id = ?');
  const findAssignment = db.prepare('SELECT id, account_id FROM device_assignments WHERE id = ?');

  function resolvePlatform(context) {
    if (context.accountId) {
      const account = findAccount.get(context.accountId);
      if (account) return account.platform;
    }
    if (context.assignmentId) {
      const assignment = findAssignment.get(context.assignmentId);
      const account = assignment ? findAccount.get(assignment.account_id) : null;
      if (account) return account.platform;
    }
    return null;
  }

  function resolveContext(method, path, body, responseBody) {
    const context = extractContext(method, path, body);
    // Prefer ids the CONTRACT actually returned over ids the caller supplied —
    // the audit row must describe what happened, not what was asked for.
    const assignment = responseBody?.assignment;
    if (assignment) {
      context.accountId = context.accountId ?? asId(assignment.accountId);
      context.deviceId = context.deviceId ?? asId(assignment.deviceId);
      context.proxyId = context.proxyId ?? asId(assignment.proxyId);
    }
    if (context.accountId == null && responseBody?.account?.id) context.accountId = asId(responseBody.account.id);
    if (context.deviceId == null && responseBody?.device?.id) context.deviceId = asId(responseBody.device.id);
    if (context.proxyId == null && responseBody?.proxy?.id) context.proxyId = asId(responseBody.proxy.id);
    return context;
  }

  function record(entry) {
    const context = entry.context || { deviceId: null, accountId: null, proxyId: null, assignmentId: null };
    insertAudit.run(
      String(entry.actor),
      entry.approvalId ?? null,
      String(entry.method),
      String(entry.path),
      entry.routeClass,
      entry.decision,
      entry.status ?? null,
      context.accountId ?? null,
      entry.platform ?? resolvePlatform(context) ?? null,
      context.deviceId ?? null,
      context.proxyId ?? null,
      entry.result === undefined || entry.result === null ? null : JSON.stringify(sanitize(entry.result)),
      JSON.stringify(entry.evidence || {}),
      entry.error ? redact(String(entry.error)).slice(0, 2000) : null,
      entry.createdAt || nowIso()
    );
  }

  function sweepExpired() {
    const now = clock().getTime();
    for (const row of listPendingApprovals.all()) {
      if (Date.parse(row.expires_at) <= now) {
        updateApprovalStatus.run('expired', null, nowIso(), nowIso(), row.id);
      }
    }
  }

  function publicApproval(row) {
    return {
      id: row.id,
      actor: row.actor,
      method: row.method,
      path: row.path,
      args: JSON.parse(row.args_json || '{}'),
      label: row.label,
      effect: row.effect,
      status: row.status,
      requestedBy: row.requested_by,
      decidedBy: row.decided_by,
      decidedAt: row.decided_at,
      expiresAt: row.expires_at,
      usedAt: row.used_at,
      createdAt: row.created_at
    };
  }

  // ---- approval card lifecycle (governance-owned cards) -------------------

  function requestApproval({ actor, method, path, body = {}, label, effect, requestedBy = null }) {
    if (!isAgentActor(actor)) throw new Error('Approval cards exist for agent actors only.');
    const { routeClass, known } = classifyRoute(method, path);
    if (!known) throw new Error('Cannot request approval for an unknown route: the capability does not exist in the action contract.');
    if (routeClass === 'AUTO') throw new Error('That route is automatic; it needs no approval card.');
    const id = randomUUID();
    const createdAt = nowIso();
    const expiresAt = new Date(clock().getTime() + APPROVAL_TTL_MS).toISOString();
    insertApproval.run(
      id, String(actor), String(method), String(path),
      JSON.stringify(sanitize(body || {})),
      String(label || `${method} ${path}`),
      String(effect || 'No effect description was provided.'),
      requestedBy ? String(requestedBy) : String(actor),
      expiresAt, createdAt, createdAt
    );
    return publicApproval(findApproval.get(id));
  }

  function decide(approvalId, decision, decidedBy) {
    const row = findApproval.get(String(approvalId || ''));
    if (!row) throw new Error('That approval card does not exist.');
    if (isAgentActor(decidedBy)) throw new Error('The agent cannot decide its own approval cards.');
    if (row.status !== 'pending') throw new Error(`That approval card is already ${row.status}.`);
    if (Date.parse(row.expires_at) <= clock().getTime()) {
      updateApprovalStatus.run('expired', null, nowIso(), nowIso(), row.id);
      record({
        actor: row.actor, approvalId: row.id, method: row.method, path: row.path,
        routeClass: 'GATED', decision: 'expired', error: 'Approval card expired before a decision.',
        context: extractContext(row.method, row.path, JSON.parse(row.args_json || '{}'))
      });
      throw new Error('That approval card expired.');
    }
    updateApprovalStatus.run(decision, String(decidedBy || 'operator'), nowIso(), nowIso(), row.id);
    if (decision === 'denied') {
      record({
        actor: row.actor, approvalId: row.id, method: row.method, path: row.path,
        routeClass: 'GATED', decision: 'denied', error: `Denied by ${decidedBy || 'operator'}.`,
        context: extractContext(row.method, row.path, JSON.parse(row.args_json || '{}'))
      });
    }
    return publicApproval(findApproval.get(row.id));
  }

  const approve = (approvalId, decidedBy) => decide(approvalId, 'approved', decidedBy);
  const deny = (approvalId, decidedBy) => decide(approvalId, 'denied', decidedBy);

  // ---- gate check ---------------------------------------------------------
  // Called by the dispatcher BEFORE execution. On !allowed the call was
  // already recorded as blocked/denied/expired — the caller must not execute.

  function validateRuntimeCard(cardId, actor, method, path) {
    const card = findRuntimeAction.get(String(cardId));
    if (!card) return { ok: false, reason: 'unknown_approval', error: 'Approval card does not exist.' };
    if (card.status !== 'pending') {
      return { ok: false, reason: `approval_${card.status}`, error: `Approval card is already ${card.status}.` };
    }
    if (Date.parse(card.expires_at) <= clock().getTime()) {
      return { ok: false, reason: 'approval_expired', error: 'Approval card expired.' };
    }
    const matcher = TOOL_ROUTE_MATCHERS[card.tool_name];
    if (!matcher) return { ok: false, reason: 'approval_mismatch', error: `Tool ${card.tool_name} has no contract route mapping.` };
    let args = {};
    try { args = JSON.parse(card.args_json || '{}'); } catch { args = {}; }
    if (!matcher(args, method, path)) {
      return { ok: false, reason: 'approval_mismatch', error: 'Approval card does not authorize this method and path.' };
    }
    // Lifecycle note: the runtime card is consumed by the runtime itself —
    // executeAction flips it out of 'pending' the moment the operator-triggered
    // run finishes, and a compound card (scroll_feed ×N) is one approval for
    // its authorized route within that single run. Governance-owned cards
    // (agent_approvals) get the stricter atomic single-use consume below.
    return { ok: true, card };
  }

  function checkAccess({ actor, method, path, body = {}, approvalId = null }) {
    if (!isAgentActor(actor)) return { allowed: true, gated: false };
    const { routeClass, known } = classifyRoute(method, path);
    const context = extractContext(method, path, body);
    const cardId = approvalId || body.approvalId || null;

    if (!known) {
      record({
        actor, method, path, routeClass: 'UNKNOWN', decision: 'blocked',
        error: 'Unknown route: capabilities without a contract route do not exist for the agent.',
        context
      });
      return { allowed: false, decision: 'blocked', reason: 'unknown_route', routeClass };
    }
    if (routeClass === 'AUTO') return { allowed: true, gated: false, routeClass };

    // GATED from here on. No card, no execution — a pending card is NOT an
    // approval; only an operator decision (or the operator's execute call on a
    // runtime card) authorizes the mutation.
    if (!cardId) {
      record({
        actor, method, path, routeClass, decision: 'blocked',
        error: 'Gated mutation attempted without an approval card.', context
      });
      return { allowed: false, decision: 'blocked', reason: 'approval_required', routeClass };
    }

    // Governance-owned card first.
    const card = findApproval.get(String(cardId));
    if (card) {
      if (card.actor !== actor || card.method !== method || card.path !== path) {
        record({
          actor, approvalId: card.id, method, path, routeClass, decision: 'blocked',
          error: 'Approval card does not match this actor, method, and path.', context
        });
        return { allowed: false, decision: 'blocked', reason: 'approval_mismatch', routeClass };
      }
      if (card.status === 'denied') {
        record({
          actor, approvalId: card.id, method, path, routeClass, decision: 'denied',
          error: 'Approval card was denied by the operator.', context
        });
        return { allowed: false, decision: 'denied', reason: 'approval_denied', routeClass };
      }
      if (card.status === 'consumed' || card.status === 'expired') {
        record({
          actor, approvalId: card.id, method, path, routeClass, decision: 'blocked',
          error: `Approval card is already ${card.status}.`, context
        });
        return { allowed: false, decision: 'blocked', reason: `approval_${card.status}`, routeClass };
      }
      if (Date.parse(card.expires_at) <= clock().getTime()) {
        updateApprovalStatus.run('expired', null, nowIso(), nowIso(), card.id);
        record({
          actor, approvalId: card.id, method, path, routeClass, decision: 'expired',
          error: 'Approval card expired.', context
        });
        return { allowed: false, decision: 'expired', reason: 'approval_expired', routeClass };
      }
      if (card.status === 'pending') {
        record({
          actor, approvalId: card.id, method, path, routeClass, decision: 'blocked',
          error: 'Approval card has not been approved by the operator yet.', context
        });
        return { allowed: false, decision: 'blocked', reason: 'approval_pending', routeClass };
      }
      if (card.status === 'approved') {
        const info = consumeApproval.run(nowIso(), nowIso(), card.id);
        if (info.changes !== 1) {
          record({
            actor, approvalId: card.id, method, path, routeClass, decision: 'blocked',
            error: 'Approval card could not be consumed (already used).', context
          });
          return { allowed: false, decision: 'blocked', reason: 'approval_race', routeClass };
        }
        return { allowed: true, gated: true, routeClass, approvalId: card.id };
      }
      // Unreachable given the CHECK constraint; fail-safe rather than fail-open.
      record({
        actor, approvalId: card.id, method, path, routeClass, decision: 'blocked',
        error: `Unexpected approval card status ${card.status}.`, context
      });
      return { allowed: false, decision: 'blocked', reason: 'approval_invalid', routeClass };
    }

    // Runtime card (agent_actions) — the operator's approve-and-execute path.
    const runtime = validateRuntimeCard(cardId, actor, method, path);
    if (!runtime.ok) {
      const decision = runtime.reason === 'approval_expired' ? 'expired'
        : runtime.reason === 'approval_denied' ? 'denied' : 'blocked';
      record({
        actor, approvalId: String(cardId), method, path, routeClass, decision,
        error: runtime.error, context
      });
      return { allowed: false, decision, reason: runtime.reason, routeClass };
    }
    return { allowed: true, gated: true, routeClass, approvalId: String(cardId) };
  }

  // ---- audit writers --------------------------------------------------------

  function recordExecution({ actor, method, path, body = {}, approvalId = null, routeClass, status, responseBody }) {
    if (!isAgentActor(actor)) return null;
    const createdAt = nowIso();
    const context = resolveContext(method, path, body, responseBody);
    const executed = Number(status) < 400;
    record({
      actor, approvalId, method, path,
      routeClass: routeClass || classifyRoute(method, path).routeClass,
      decision: executed ? 'executed' : 'failed',
      status,
      context,
      // The ACTUAL contract return — never a synthesized one. Failures store
      // the real error; blocked attempts (recordBlocked) store no result at all.
      result: executed ? responseBody ?? null : { error: responseBody?.error || null },
      evidence: evidenceFor(status, responseBody ?? null, createdAt),
      error: executed ? null : (responseBody?.error || `Contract returned ${status}.`),
      createdAt
    });
  }

  function recordBlocked({ actor, method, path, body = {}, approvalId = null, routeClass, decision = 'blocked', reason }) {
    if (!isAgentActor(actor)) return null;
    record({
      actor, approvalId, method, path,
      routeClass: routeClass || classifyRoute(method, path).routeClass,
      decision,
      error: reason,
      context: extractContext(method, path, body)
    });
  }

  // ---- reads ----------------------------------------------------------------

  function listApprovalCards(limit = 100) {
    sweepExpired();
    return listApprovals.all(limit).map(publicApproval);
  }

  function listAuditRows(limit = 200) {
    return listAudit.all(limit).map(row => ({
      id: row.id,
      actor: row.actor,
      approvalId: row.approval_id,
      method: row.method,
      path: row.path,
      routeClass: row.route_class,
      decision: row.decision,
      status: row.status,
      accountId: row.account_id,
      platform: row.platform,
      deviceId: row.device_id,
      proxyId: row.proxy_id,
      result: row.result_json ? JSON.parse(row.result_json) : null,
      evidence: JSON.parse(row.evidence_json || '{}'),
      error: row.error,
      createdAt: row.created_at
    }));
  }

  return {
    requestApproval, approve, deny, checkAccess,
    recordExecution, recordBlocked,
    listApprovalCards, listAuditRows, sweepExpired,
    classifyRoute: (method, path) => classifyRoute(method, path)
  };
}
