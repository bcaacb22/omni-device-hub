// Omni agent runtime — the single AI execution path for RealOmni (ADR 001).
//
// This module replaces hub/agnes/service.mjs in place. It is the ONLY AI driver:
// every act is one inventory.handle({...actor: 'omni-agent'}) call (or an
// equally-audited platform-contract call); no direct ADB, no second HTTP client,
// no side channels. The LLM endpoint is Thomas's Hermes chat-completions config,
// resolved at boot by ./config.mjs — never hardcoded, never accepted over HTTP.
//
// Gate classes live here as server-side sets (ADR §5.6): a prompt-injected or
// hallucinated tool call cannot reclassify itself; unknown tools are rejected.
// Authority envelope: reads/analysis automatic; drafts require operator review
// before send; sends/mutations become approval cards with 15-minute expiry;
// every action records actor/account/platform/device/proxy/result/evidence;
// blocked attempts are recorded as blocked; results are never invented.

import { randomUUID } from 'node:crypto';

export const ACTOR = 'omni-agent';

// AUTO: reads, observations, analysis, and DRAFT production only. Nothing in
// this set changes external state — a draft is a pending receipt that still
// requires operator approval through the platform contract before it sends.
export const AUTO_TOOLS = Object.freeze(new Set([
  'fleet_status', 'device_status', 'sync_fleet', 'inspect_safety', 'check_proxy',
  'inbox_summary', 'conversation_read', 'draft_reply'
]));
// APPROVAL: every mutation. These never execute at request time; they become
// persisted approval cards the operator must confirm within 15 minutes.
export const APPROVAL_TOOLS = Object.freeze(new Set([
  'device_action', 'launch_app', 'create_assignment', 'release_assignment',
  'scroll_feed', 'like_post', 'phone_tap', 'phone_type'
]));
export const ALL_TOOLS = Object.freeze(new Set([...AUTO_TOOLS, ...APPROVAL_TOOLS]));

const MAX_HISTORY = 24;
const MAX_TOOL_ROUNDS = 3;
const APPROVAL_TTL_MINUTES = 15;

const clean = value => String(value ?? '').trim();
const asId = value => {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
};
const parseJson = (value, fallback = {}) => {
  try { return JSON.parse(value); } catch { return fallback; }
};

// Some models drift from the required JSON envelope and emit tool calls as
// <tool_call>{json}</tool_call> blocks (often followed by prose that describes
// results as if the calls had already run — results that never existed).
// Failing to parse that shape used to pass the whole raw text through as the
// reply, so fabricated outcomes could reach the operator. Recovery here: parse
// the XML blocks into real toolCalls (the gate classes still decide what runs)
// and strip them from the reply. The surviving prose is a claim, not evidence;
// the tool round that follows produces the actual results, and the next
// completion rewrites the reply from them.
// Marker tags are assembled from parts so this source file itself never
// contains a literal tool-call block that a transcript parser could misread.
const XML_OPEN = '<' + 'tool_call' + '>';
const XML_CLOSE = '<' + '/tool_call' + '>';

function parseXmlToolCalls(raw) {
  const calls = [];
  let rest = raw;
  while (true) {
    const start = rest.indexOf(XML_OPEN);
    if (start === -1) break;
    const end = rest.indexOf(XML_CLOSE, start);
    if (end === -1) { rest = rest.slice(0, start); break; }
    const body = rest.slice(start + XML_OPEN.length, end);
    try {
      const parsed = JSON.parse(body);
      if (parsed && typeof parsed === 'object' && clean(parsed.name)) {
        calls.push({
          name: clean(parsed.name),
          arguments: parsed.arguments && typeof parsed.arguments === 'object' ? parsed.arguments : {}
        });
      }
    } catch { /* an unparseable block is dropped, never executed */ }
    rest = rest.slice(0, start) + rest.slice(end + XML_CLOSE.length);
  }
  return { calls, rest };
}

// The model sometimes prefixes or suffixes the required JSON envelope with
// prose. Scan for a balanced JSON object whose parse yields a usable envelope
// ({reply?...} with optional toolCalls) instead of demanding the whole
// message be strict JSON.
function extractJsonEnvelope(raw) {
  let from = 0;
  for (;;) {
    const start = raw.indexOf('{', from);
    if (start === -1) return null;
    let depth = 0, inString = false, escaped = false;
    for (let i = start; i < raw.length; i += 1) {
      const ch = raw[i];
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') { inString = !inString; continue; }
      if (inString) continue;
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try {
            const parsed = JSON.parse(raw.slice(start, i + 1));
            if (parsed && typeof parsed === 'object' && ('reply' in parsed || 'answer' in parsed || Array.isArray(parsed.toolCalls))) {
              return parsed;
            }
          } catch { /* keep scanning */ }
          break;
        }
      }
    }
    from = start + 1;
  }
}

export function parseAssistant(content) {
  const raw = clean(content);
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fenced ? fenced[1] : raw;
  const envelope = (() => {
    try { const parsed = JSON.parse(candidate); return parsed && typeof parsed === 'object' ? parsed : null; }
    catch { return extractJsonEnvelope(raw); }
  })();
  if (envelope) {
    return {
      reply: clean(envelope.reply || envelope.answer),
      toolCalls: Array.isArray(envelope.toolCalls)
        ? envelope.toolCalls.slice(0, 4).map(call => ({
            name: clean(call?.name),
            arguments: call?.arguments && typeof call.arguments === 'object' ? call.arguments : {}
          }))
        : []
    };
  }
  const xml = parseXmlToolCalls(raw);
  if (xml.calls.length) {
    return { reply: clean(xml.rest), toolCalls: xml.calls.slice(0, 4) };
  }
  return { reply: raw || 'I could not form a usable response.', toolCalls: [] };
}
function publicAction(row) {
  return {
    id: row.id,
    label: row.label,
    effect: row.effect,
    status: row.status,
    toolName: row.tool_name,
    expiresAt: row.expires_at,
    result: row.result_json ? parseJson(row.result_json, null) : null
  };
}

// deps:
//   db          — hub SQLite (agent_* tables from migration 012)
//   inventory   — the action contract router (inventory.handle / .service / .repository)
//   complete    — LLM completer built from the Hermes endpoint config
//   runDeviceAction — the same gated device-control fn the operator UI uses
//   messaging   — optional { listConversations, listMessages, queueReply } bound
//                 to the platform workflow service (inbox triage/drafts)
//   recordAudit — optional ({actor, eventType, result, detail, deviceId, accountId, proxyId})
//                 hook; governance (t_a35552c5) may replace/extend it. Defaults to
//                 repository.recordEvent so every executed/blocked attempt lands in
//                 device_events with actor 'omni-agent'.
export function createOmniAgentService({
  db, inventory, complete, runDeviceAction, messaging = null, recordAudit = null, clock = () => new Date()
}) {
  const insertConversation = db.prepare(`INSERT INTO agent_conversations (id, selected_serial, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`);
  const findConversation = db.prepare(`SELECT * FROM agent_conversations WHERE id = ?`);
  const updateConversation = db.prepare(`UPDATE agent_conversations SET selected_serial = ?, updated_at = ? WHERE id = ?`);
  const insertMessage = db.prepare(`INSERT INTO agent_messages (conversation_id, role, content, created_at) VALUES (?, ?, ?, ?)`);
  const listMessages = db.prepare(`SELECT role, content, created_at FROM agent_messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?`);
  const insertAction = db.prepare(`INSERT INTO agent_actions (id, conversation_id, tool_name, args_json, label, effect, status, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`);
  const findAction = db.prepare(`SELECT * FROM agent_actions WHERE id = ?`);
  const updateAction = db.prepare(`UPDATE agent_actions SET status = ?, result_json = ?, updated_at = ? WHERE id = ?`);
  const listActions = db.prepare(`SELECT * FROM agent_actions WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 20`);

  const now = () => clock().toISOString();
  const inventorySnapshot = () => inventory.service.buildInventory();
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

  function audit({ eventType, result, detail, deviceId = null, accountId = null, proxyId = null }) {
    try {
      if (typeof recordAudit === 'function') {
        recordAudit({ actor: ACTOR, eventType, result, detail, deviceId, accountId, proxyId });
        return;
      }
      inventory.repository?.recordEvent?.({
        actor: ACTOR, deviceId, accountId, proxyId, eventType, result, detail
      });
    } catch { /* audit write must never mask the real outcome; governance owns hardening */ }
  }

  // Every on-phone gesture goes through the same supervised input route the
  // operator UI uses, so assignment and safety gates apply to the agent exactly
  // as they do to a human. The agent never touches ADB directly.
  // approvalId: governance (ADR 001 §5) requires the operator-approved action
  // card id on GATED routes — executeAction passes its card so the envelope
  // recognizes the approval; without one the dispatcher blocks the call.
  async function sendPhoneInput(deviceId, input, approvalId = null) {
    const response = await inventory.handle({
      method: 'POST', path: `/api/inventory/devices/${deviceId}/input`, body: input, actor: ACTOR, approvalId
    });
    if (response?.status >= 400) throw new Error(response.body?.error || 'The phone rejected that input.');
    return response;
  }

  function ensureConversation({ conversationId, serial, firstMessage }) {
    let conversation = conversationId ? findConversation.get(conversationId) : null;
    const stamp = now();
    if (!conversation) {
      const id = randomUUID();
      insertConversation.run(id, clean(serial) || null, clean(firstMessage).slice(0, 72) || 'New conversation', stamp, stamp);
      conversation = findConversation.get(id);
    } else if (serial !== undefined && clean(serial) !== clean(conversation.selected_serial)) {
      updateConversation.run(clean(serial) || null, stamp, conversation.id);
      conversation = findConversation.get(conversation.id);
    }
    return conversation;
  }

  function deviceFrom(snapshot, args, conversation) {
    const id = asId(args.deviceId);
    const serial = clean(args.serial || conversation.selected_serial);
    return snapshot.devices.find(device => (id && device.id === id) || (serial && device.adbSerial === serial));
  }

  function compactFleet(snapshot) {
    const accountsById = new Map((snapshot.accounts || []).map(account => [account.id, account]));
    const assignmentSummary = assignment => {
      const account = accountsById.get(assignment.accountId) || null;
      return {
        id: assignment.id,
        accountId: assignment.accountId,
        accountExternalId: account?.externalId || null,
        platform: assignment.accountPlatform || account?.platform || assignment.platform || null,
        username: account?.username || assignment.accountLabel?.split('/').slice(1).join('/') || assignment.username || null,
        accountLabel: assignment.accountLabel || null,
        deviceId: assignment.deviceId,
        deviceLabel: assignment.deviceLabel || null,
        proxyId: assignment.proxyId,
        launchState: assignment.launchState,
        blockers: assignment.blockers || assignment.launchBlockers || []
      };
    };
    return {
      generatedAt: snapshot.generatedAt,
      counts: snapshot.counts,
      identitySemantics: 'A1, A2, and similar labels are account-profile source identifiers. They are not live ReDroid device ids. A retired DuoPlus source record does not mean its account profile is offline; use activeAssignments to locate the live ReDroid device.',
      devices: snapshot.devices.map(device => ({ id: device.id, name: device.displayName, serial: device.adbSerial, androidVersion: device.androidVersion, status: device.status, assigned: device.assigned })),
      activeAssignments: snapshot.assignments.map(assignmentSummary)
    };
  }

  async function executeAutoTool(name, args, conversation) {
    const snapshot = inventorySnapshot();
    if (name === 'fleet_status') return compactFleet(snapshot);
    if (name === 'device_status') {
      const device = deviceFrom(snapshot, args, conversation);
      if (!device) throw new Error('Choose a known ReDroid device first.');
      const assignment = snapshot.assignments.find(item => item.deviceId === device.id) || null;
      const account = assignment ? snapshot.accounts?.find(item => item.id === assignment.accountId) || null : null;
      return { device, assignment, account };
    }
    if (name === 'sync_fleet') {
      const result = await inventory.handle({ method: 'POST', path: '/api/inventory/devices/sync', body: {}, actor: ACTOR });
      if (result.status >= 400) throw new Error(result.body.error);
      return { summary: result.body.summary };
    }
    if (name === 'inspect_safety') {
      const device = deviceFrom(snapshot, args, conversation);
      if (!device) throw new Error('Choose a known ReDroid device first.');
      const result = await inventory.handle({ method: 'POST', path: `/api/inventory/devices/${device.id}/safety/inspect`, body: {}, actor: ACTOR });
      if (result.status >= 400) throw new Error(result.body.error);
      return { deviceId: device.id, safety: result.body.safety };
    }
    if (name === 'check_proxy') {
      const proxyId = asId(args.proxyId);
      if (!proxyId) throw new Error('A valid proxy id is required.');
      const result = await inventory.handle({ method: 'POST', path: `/api/inventory/proxies/${proxyId}/check`, body: {}, actor: ACTOR });
      if (result.status >= 400) throw new Error(result.body.error);
      return { proxyId, check: result.body.check };
    }
    if (name === 'inbox_summary') {
      if (!messaging) throw new Error('The inbox adapter is not wired yet.');
      const conversations = messaging.listConversations();
      const needsWork = conversations.filter(item => ['unread', 'needs_reply'].includes(item.status) && !item.archived);
      return {
        total: conversations.length,
        needingAttention: needsWork.length,
        queue: needsWork.slice(0, 20).map(item => ({
          id: item.id, platform: item.platform, accountId: item.accountId,
          peer: item.peerUsername || item.peerDisplayName || item.peerExternalId,
          status: item.status, priority: item.priority, unreadCount: item.unreadCount,
          lastMessageAt: item.lastMessageAt, lastMessageText: item.lastMessageText
        }))
      };
    }
    if (name === 'conversation_read') {
      if (!messaging) throw new Error('The inbox adapter is not wired yet.');
      const conversationId = clean(args.conversationId);
      if (!conversationId) throw new Error('A conversation id is required.');
      const messages = messaging.listMessages(conversationId);
      if (!messages?.length) throw new Error('That conversation has no registered messages in Omni.');
      return { conversationId, messages: messages.slice(-40) };
    }
    if (name === 'draft_reply') {
      // Drafts are AUTO because a draft changes no external state: queueReply
      // creates a pending platform_action_receipts card, and the actual send
      // still requires the operator's approve-and-execute (EXPLICIT class in
      // the platform action contract). The agent can never send by itself.
      if (!messaging?.queueReply) throw new Error('The reply adapter is not wired yet.');
      const conversationId = clean(args.conversationId);
      const body = clean(args.body);
      if (!conversationId) throw new Error('A conversation id is required.');
      if (!body) throw new Error('Write the draft reply first.');
      const action = messaging.queueReply(conversationId, body, { actor: ACTOR });
      audit({ eventType: 'agent.draft_reply', result: 'queued', detail: `Draft reply queued for operator review on conversation ${conversationId}.` });
      return {
        draftId: action?.id || null,
        status: 'pending_operator_approval',
        note: 'The draft is queued as an approval receipt. It sends only if the operator approves it through the inbox; the agent cannot send.'
      };
    }
    throw new Error('The agent requested an unsupported automatic tool.');
  }

  function describeApproval(name, args, conversation) {
    const snapshot = inventorySnapshot();
    const device = deviceFrom(snapshot, args, conversation);
    if (name === 'device_action') {
      const action = clean(args.action);
      if (!['wake', 'sleep', 'home', 'back', 'reboot'].includes(action)) throw new Error('That device action is not allowed.');
      if (!device) throw new Error('Choose a known ReDroid device first.');
      return { args: { serial: device.adbSerial, action, deviceId: device.id }, label: `${action === 'reboot' ? 'Restart' : action[0].toUpperCase() + action.slice(1)} ${device.displayName || device.adbSerial}`, effect: action === 'reboot' ? 'Restarts Android and invalidates safety evidence until it is inspected again.' : `Sends the ${action} control to the selected phone.` };
    }
    if (name === 'launch_app') {
      if (!device) throw new Error('Choose a known ReDroid device first.');
      const packageName = clean(args.packageName);
      if (!['com.zhiliaoapp.musically', 'com.instagram.android'].includes(packageName)) throw new Error('Only the gated TikTok and Instagram launch paths are available.');
      return { args: { deviceId: device.id, packageName }, label: `Launch ${packageName === 'com.instagram.android' ? 'Instagram' : 'TikTok'}`, effect: 'Runs the server launch gate, then opens the assigned social app only if credentials/session, VPN lockdown, proxy health, and Android egress all pass.' };
    }
    if (name === 'scroll_feed') {
      if (!device) throw new Error('Choose a known ReDroid device first.');
      const direction = clean(args.direction).toLowerCase() || 'up';
      if (!['up', 'down'].includes(direction)) throw new Error('Scroll direction must be up or down.');
      const times = Math.min(Math.max(asId(args.times) || 1, 1), 10);
      return { args: { deviceId: device.id, direction, times }, label: `Scroll ${direction} ${times}x on ${device.displayName || device.adbSerial}`, effect: `Swipes the feed ${direction} ${times} time(s) on the assigned phone.` };
    }
    if (name === 'like_post') {
      if (!device) throw new Error('Choose a known ReDroid device first.');
      return { args: { deviceId: device.id }, label: `Like the current post on ${device.displayName || device.adbSerial}`, effect: 'Double-taps the current post to like it. This is a public action on the assigned account.' };
    }
    if (name === 'phone_tap') {
      if (!device) throw new Error('Choose a known ReDroid device first.');
      const x = Number(args.x), y = Number(args.y);
      if (!Number.isInteger(x) || !Number.isInteger(y)) throw new Error('Tap needs integer x and y coordinates.');
      return { args: { deviceId: device.id, x, y }, label: `Tap (${x}, ${y}) on ${device.displayName || device.adbSerial}`, effect: 'Taps that point on the assigned phone.' };
    }
    if (name === 'phone_type') {
      if (!device) throw new Error('Choose a known ReDroid device first.');
      const text = clean(args.text);
      if (!text) throw new Error('Enter the text to type.');
      if (text.length > 256) throw new Error('Type at most 256 characters at a time.');
      return { args: { deviceId: device.id, text }, label: `Type ${text.length} characters on ${device.displayName || device.adbSerial}`, effect: 'Types into whatever field is focused on the assigned phone.' };
    }
    if (name === 'create_assignment') {
      const accountId = asId(args.accountId), deviceId = asId(args.deviceId), proxyId = asId(args.proxyId);
      if (!accountId || !deviceId || !proxyId) throw new Error('Account, device, and proxy ids are required.');
      return { args: { accountId, deviceId, proxyId, override: args.override === true, notes: clean(args.notes).slice(0, 500) }, label: `Assign account ${accountId} to device ${deviceId}`, effect: `Binds account ${accountId}, device ${deviceId}, and proxy ${proxyId}${args.override === true ? ' and releases conflicts' : ''}.` };
    }
    if (name === 'release_assignment') {
      const assignmentId = asId(args.assignmentId);
      if (!assignmentId) throw new Error('A valid assignment id is required.');
      return { args: { assignmentId }, label: `Release assignment ${assignmentId}`, effect: 'Deactivates the assignment, frees its device and proxy, and invalidates bound safety evidence.' };
    }
    throw new Error('The agent requested an unsupported approval tool.');
  }

  function queueAction(name, args, conversation) {
    const described = describeApproval(name, args, conversation);
    const createdAt = now();
    const expiresAt = new Date(clock().getTime() + APPROVAL_TTL_MINUTES * 60 * 1000).toISOString();
    const id = randomUUID();
    insertAction.run(id, conversation.id, name, JSON.stringify(described.args), described.label, described.effect, expiresAt, createdAt, createdAt);
    return publicAction(findAction.get(id));
  }

  function systemPrompt(snapshot, conversation) {
    return `You are the Omni agent, the operational AI inside RealOmni and the liaison between the operator and the fleet. Understand the operator's goal, retain context from prior turns, and carry out work using only the allowed tools below. Never expose passwords, proxy secrets, 2FA seeds, encryption keys, or raw credential fields. Never invent results — report only what the tools actually returned; a blocked or failed action is reported as blocked or failed. If the request is ambiguous and a wrong choice would matter, ask one concise question. Read-only and draft tools run automatically. Mutating tools become approval cards with a 15-minute expiry and do not run until the operator confirms them. A1, A2, and similar labels identify account profiles imported from source phones; they are not live ReDroid device ids. Never call an account profile offline merely because its historical DuoPlus source record is retired. Resolve the active assignment and report the live ReDroid device that currently hosts the profile.\n\nReturn ONLY JSON: {"reply":"natural concise response","toolCalls":[{"name":"tool_name","arguments":{}}]}. Use no markdown fences. If no tool is needed, toolCalls must be [].\n\nAllowed tools:\n- fleet_status {}: current devices, counts, and active account-profile assignments.\n- device_status {deviceId? or serial?}: selected phone and assignment details.\n- sync_fleet {}: safely refresh observed ADB devices.\n- inspect_safety {deviceId? or serial?}: inspect boot, Super Proxy, lockdown, VPN, and Android egress.\n- check_proxy {proxyId}: run the assigned proxy health/exit check.\n- inbox_summary {}: conversations needing attention across platforms.\n- conversation_read {conversationId}: recent messages in one conversation.\n- draft_reply {conversationId, body}: queue a draft reply for operator review. Drafts never send by themselves; the operator approves the send separately.\n- device_action {deviceId? or serial?, action: wake|sleep|home|back|reboot}: approval required.\n- launch_app {deviceId? or serial?, packageName}: approval required and server-gated. TikTok package is com.zhiliaoapp.musically; Instagram is com.instagram.android.\n- create_assignment {accountId,deviceId,proxyId,override?,notes?}: approval required.\n- release_assignment {assignmentId}: approval required.\n- scroll_feed {deviceId? or serial?, direction: up|down, times?}: approval required.\n- like_post {deviceId? or serial?}: approval required.\n- phone_tap {deviceId? or serial?, x, y}: approval required.\n- phone_type {deviceId? or serial?, text}: approval required.\n\nSelected device: ${conversation.selected_serial || 'none'}. Current fleet summary: ${JSON.stringify(compactFleet(snapshot))}`;
  }

  async function chat({ conversationId, message, serial }) {
    const text = clean(message);
    if (!text) throw new Error('Write what you want the agent to do first.');
    const conversation = ensureConversation({ conversationId, serial, firstMessage: text });
    const stamp = now();
    insertMessage.run(conversation.id, 'user', text, stamp);
    updateConversation.run(conversation.selected_serial, stamp, conversation.id);

    const history = listMessages.all(conversation.id, MAX_HISTORY).reverse().map(item => ({ role: item.role, content: item.content }));
    const messages = [{ role: 'system', content: systemPrompt(inventorySnapshot(), conversation) }, ...history];
    const completed = [];
    const pending = [];
    let reply = '';

    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
      const response = parseAssistant(await complete(messages));
      reply = response.reply;
      // Unknown tools are rejected outright (ADR §5.6) and the rejection is
      // audited: the trail shows what the agent tried, even when blocked.
      const rejected = response.toolCalls.filter(call => !ALL_TOOLS.has(call.name));
      for (const call of rejected) {
        audit({ eventType: 'agent.tool_rejected', result: 'blocked', detail: `Rejected unsupported tool request: ${call.name || '(empty)'}` });
      }
      const calls = response.toolCalls.filter(call => ALL_TOOLS.has(call.name));
      if (!calls.length) break;
      const results = [];
      for (const call of calls) {
        try {
          if (AUTO_TOOLS.has(call.name)) {
            const result = await executeAutoTool(call.name, call.arguments, conversation);
            completed.push({ name: call.name, ok: true });
            results.push({ name: call.name, ok: true, result });
          } else {
            const action = queueAction(call.name, call.arguments, conversation);
            pending.push(action);
            results.push({ name: call.name, ok: true, pendingApproval: { id: action.id, label: action.label, effect: action.effect } });
          }
        } catch (error) {
          completed.push({ name: call.name, ok: false, error: error.message });
          results.push({ name: call.name, ok: false, error: error.message });
          audit({ eventType: `agent.${call.name}`, result: 'blocked', detail: error.message });
        }
      }
      messages.push({ role: 'assistant', content: JSON.stringify(response) });
      messages.push({ role: 'system', content: `Tool results: ${JSON.stringify(results)}. Explain what actually completed and what still needs operator approval. Do not request the same tool again. Return the required JSON.` });
      if (pending.length) {
        const finalResponse = parseAssistant(await complete(messages));
        reply = finalResponse.reply || reply;
        break;
      }
    }

    reply = reply || (pending.length ? 'I prepared the requested action for your approval.' : 'Done.');
    insertMessage.run(conversation.id, 'assistant', reply, now());
    return { conversationId: conversation.id, reply, completed, actions: pending, messages: listMessages.all(conversation.id, MAX_HISTORY).reverse() };
  }

  async function executeAction(actionId) {
    const action = findAction.get(clean(actionId));
    if (!action) throw new Error('That agent action does not exist.');
    if (action.status !== 'pending') throw new Error(`That action is already ${action.status}.`);
    if (Date.parse(action.expires_at) <= clock().getTime()) {
      updateAction.run('cancelled', JSON.stringify({ error: 'Approval expired.' }), now(), action.id);
      audit({ eventType: `agent.${action.tool_name}`, result: 'blocked', detail: 'Approval expired before execution.', deviceId: parseJson(action.args_json).deviceId ?? null });
      throw new Error('That approval expired. Ask the agent to prepare it again.');
    }
    const args = parseJson(action.args_json);
    try {
      let result;
      // Every gated contract call carries the operator-approved card id
      // (action.id): governance validates and single-use-consumes it there.
      // This is the only way the agent's mutations pass the authority envelope.
      if (action.tool_name === 'device_action') result = await runDeviceAction(args.serial, args.action, ACTOR);
      else if (action.tool_name === 'launch_app') result = await inventory.handle({ method: 'POST', path: `/api/inventory/devices/${args.deviceId}/apps/${encodeURIComponent(args.packageName)}/launch`, body: {}, actor: ACTOR, approvalId: action.id });
      else if (action.tool_name === 'scroll_feed') {
        // Feed geometry matches the supervised input contract the UI uses.
        const up = args.direction === 'up';
        for (let index = 0; index < args.times; index += 1) {
          result = await sendPhoneInput(args.deviceId, {
            action: 'swipe',
            x1: 540, y1: up ? 1700 : 900,
            x2: 540, y2: up ? 900 : 1700,
            durationMs: 320
          }, action.id);
          if (index < args.times - 1) await pause(1200);
        }
      }
      else if (action.tool_name === 'like_post') result = await sendPhoneInput(args.deviceId, { action: 'double_tap', x: 540, y: 1200 }, action.id);
      else if (action.tool_name === 'phone_tap') result = await sendPhoneInput(args.deviceId, { action: 'tap', x: args.x, y: args.y }, action.id);
      else if (action.tool_name === 'phone_type') result = await sendPhoneInput(args.deviceId, { action: 'text', text: args.text }, action.id);
      else if (action.tool_name === 'create_assignment') result = await inventory.handle({ method: 'POST', path: '/api/inventory/assignments', body: args, actor: ACTOR, approvalId: action.id });
      else if (action.tool_name === 'release_assignment') result = await inventory.handle({ method: 'DELETE', path: `/api/inventory/assignments/${args.assignmentId}`, body: {}, actor: ACTOR, approvalId: action.id });
      else throw new Error('That agent action type is no longer available.');
      if (result?.status >= 400) throw new Error(result.body?.error || 'The requested action failed.');
      const payload = result?.body || result;
      updateAction.run('completed', JSON.stringify(payload), now(), action.id);
      audit({ eventType: `agent.${action.tool_name}`, result: 'ok', detail: `${action.label} completed.`, deviceId: args.deviceId ?? null });
      const message = `${action.label} completed successfully.`;
      insertMessage.run(action.conversation_id, 'assistant', message, now());
      return { ok: true, message, action: publicAction(findAction.get(action.id)) };
    } catch (error) {
      updateAction.run('failed', JSON.stringify({ error: error.message }), now(), action.id);
      audit({ eventType: `agent.${action.tool_name}`, result: 'failed', detail: error.message, deviceId: args.deviceId ?? null });
      throw error;
    }
  }

  function getConversation(conversationId) {
    const conversation = findConversation.get(clean(conversationId));
    if (!conversation) throw new Error('That agent conversation does not exist.');
    return { conversationId: conversation.id, selectedSerial: conversation.selected_serial, title: conversation.title, messages: listMessages.all(conversation.id, MAX_HISTORY).reverse(), actions: listActions.all(conversation.id).map(publicAction) };
  }

  return { chat, executeAction, getConversation };
}
