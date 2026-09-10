import { randomUUID } from 'node:crypto';

const AUTO_TOOLS = new Set(['fleet_status', 'device_status', 'sync_fleet', 'inspect_safety', 'check_proxy']);
const APPROVAL_TOOLS = new Set([
  'device_action', 'launch_app', 'create_assignment', 'release_assignment',
  // On-phone work: scrolling a feed, liking, tapping, and typing. Messaging is
  // deliberately NOT here -- Omni's messaging tool owns conversations and replies.
  'scroll_feed', 'like_post', 'phone_tap', 'phone_type'
]);
const ALL_TOOLS = new Set([...AUTO_TOOLS, ...APPROVAL_TOOLS]);
const MAX_HISTORY = 24;
const MAX_TOOL_ROUNDS = 3;

const clean = value => String(value ?? '').trim();
const asId = value => {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
};
const parseJson = (value, fallback = {}) => {
  try { return JSON.parse(value); } catch { return fallback; }
};

function parseAssistant(content) {
  const raw = clean(content);
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fenced ? fenced[1] : raw;
  try {
    const parsed = JSON.parse(candidate);
    return {
      reply: clean(parsed.reply || parsed.answer),
      toolCalls: Array.isArray(parsed.toolCalls)
        ? parsed.toolCalls.slice(0, 4).map(call => ({ name: clean(call?.name), arguments: call?.arguments && typeof call.arguments === 'object' ? call.arguments : {} }))
        : []
    };
  } catch {
    return { reply: raw || 'I could not form a usable response.', toolCalls: [] };
  }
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

export function createAgnesService({ db, inventory, complete, runDeviceAction, clock = () => new Date() }) {
  const insertConversation = db.prepare(`INSERT INTO agnes_conversations (id, selected_serial, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`);
  const findConversation = db.prepare(`SELECT * FROM agnes_conversations WHERE id = ?`);
  const updateConversation = db.prepare(`UPDATE agnes_conversations SET selected_serial = ?, updated_at = ? WHERE id = ?`);
  const insertMessage = db.prepare(`INSERT INTO agnes_messages (conversation_id, role, content, created_at) VALUES (?, ?, ?, ?)`);
  const listMessages = db.prepare(`SELECT role, content, created_at FROM agnes_messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?`);
  const insertAction = db.prepare(`INSERT INTO agnes_actions (id, conversation_id, tool_name, args_json, label, effect, status, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`);
  const findAction = db.prepare(`SELECT * FROM agnes_actions WHERE id = ?`);
  const updateAction = db.prepare(`UPDATE agnes_actions SET status = ?, result_json = ?, updated_at = ? WHERE id = ?`);
  const listActions = db.prepare(`SELECT * FROM agnes_actions WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 20`);

  const now = () => clock().toISOString();
  const inventorySnapshot = () => inventory.service.buildInventory();
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

  // On-phone gestures go through the same supervised input route the operator UI
  // uses, so the assignment and safety gates apply to Agnes exactly as they do to
  // a human. Agnes never touches ADB directly.
  async function sendPhoneInput(deviceId, input) {
    const response = await inventory.handle({
      method: 'POST', path: `/api/inventory/devices/${deviceId}/input`, body: input, actor: 'agnes'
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
    let snapshot = inventorySnapshot();
    if (name === 'fleet_status') return compactFleet(snapshot);
    if (name === 'device_status') {
      const device = deviceFrom(snapshot, args, conversation);
      if (!device) throw new Error('Choose a known ReDroid device first.');
      const assignment = snapshot.assignments.find(item => item.deviceId === device.id) || null;
      const account = assignment ? snapshot.accounts?.find(item => item.id === assignment.accountId) || null : null;
      return { device, assignment, account };
    }
    if (name === 'sync_fleet') {
      const result = await inventory.handle({ method: 'POST', path: '/api/inventory/devices/sync', body: {}, actor: 'agnes' });
      if (result.status >= 400) throw new Error(result.body.error);
      return { summary: result.body.summary };
    }
    if (name === 'inspect_safety') {
      const device = deviceFrom(snapshot, args, conversation);
      if (!device) throw new Error('Choose a known ReDroid device first.');
      const result = await inventory.handle({ method: 'POST', path: `/api/inventory/devices/${device.id}/safety/inspect`, body: {}, actor: 'agnes' });
      if (result.status >= 400) throw new Error(result.body.error);
      return { deviceId: device.id, safety: result.body.safety };
    }
    if (name === 'check_proxy') {
      const proxyId = asId(args.proxyId);
      if (!proxyId) throw new Error('A valid proxy id is required.');
      const result = await inventory.handle({ method: 'POST', path: `/api/inventory/proxies/${proxyId}/check`, body: {}, actor: 'agnes' });
      if (result.status >= 400) throw new Error(result.body.error);
      return { proxyId, check: result.body.check };
    }
    throw new Error('Agnes requested an unsupported automatic tool.');
  }

  function describeApproval(name, args, conversation) {
    const snapshot = inventorySnapshot();
    const device = deviceFrom(snapshot, args, conversation);
    if (name === 'device_action') {
      const action = clean(args.action);
      if (!['wake', 'sleep', 'home', 'back', 'reboot'].includes(action)) throw new Error('That device action is not allowed.');
      if (!device) throw new Error('Choose a known ReDroid device first.');
      return { args: { serial: device.adbSerial, action }, label: `${action === 'reboot' ? 'Restart' : action[0].toUpperCase() + action.slice(1)} ${device.displayName || device.adbSerial}`, effect: action === 'reboot' ? 'Restarts Android and invalidates safety evidence until it is inspected again.' : `Sends the ${action} control to the selected phone.` };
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
      return {
        args: { deviceId: device.id, direction, times },
        label: `Scroll ${direction} ${times}x on ${device.displayName || device.adbSerial}`,
        effect: `Swipes the feed ${direction} ${times} time(s) on the assigned phone.`
      };
    }
    if (name === 'like_post') {
      if (!device) throw new Error('Choose a known ReDroid device first.');
      return {
        args: { deviceId: device.id },
        label: `Like the current post on ${device.displayName || device.adbSerial}`,
        effect: 'Double-taps the current post to like it. This is a public action on the assigned account.'
      };
    }
    if (name === 'phone_tap') {
      if (!device) throw new Error('Choose a known ReDroid device first.');
      const x = Number(args.x), y = Number(args.y);
      if (!Number.isInteger(x) || !Number.isInteger(y)) throw new Error('Tap needs integer x and y coordinates.');
      return {
        args: { deviceId: device.id, x, y },
        label: `Tap (${x}, ${y}) on ${device.displayName || device.adbSerial}`,
        effect: 'Taps that point on the assigned phone.'
      };
    }
    if (name === 'phone_type') {
      if (!device) throw new Error('Choose a known ReDroid device first.');
      const text = clean(args.text);
      if (!text) throw new Error('Enter the text to type.');
      if (text.length > 256) throw new Error('Type at most 256 characters at a time.');
      return {
        args: { deviceId: device.id, text },
        label: `Type ${text.length} characters on ${device.displayName || device.adbSerial}`,
        effect: 'Types into whatever field is focused on the assigned phone.'
      };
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
    throw new Error('Agnes requested an unsupported approval tool.');
  }

  function queueAction(name, args, conversation) {
    const described = describeApproval(name, args, conversation);
    const createdAt = now();
    const expiresAt = new Date(clock().getTime() + 15 * 60 * 1000).toISOString();
    const id = randomUUID();
    insertAction.run(id, conversation.id, name, JSON.stringify(described.args), described.label, described.effect, expiresAt, createdAt, createdAt);
    return publicAction(findAction.get(id));
  }

  function systemPrompt(snapshot, conversation) {
    return `You are Agnes, the conversational operator assistant inside RealOmni. Understand the user's goal, retain context from prior turns, and carry out work using only the allowed tools below. Never expose passwords, proxy secrets, 2FA seeds, encryption keys, or raw credential fields. Never invent results. If the request is ambiguous and a wrong choice would matter, ask one concise question. Read-only operational tools run automatically. Mutating tools become approval cards and do not run until the operator confirms them. A1, A2, and similar labels identify account profiles imported from source phones; they are not live ReDroid device ids. Never call an account profile offline merely because its historical DuoPlus source record is retired. Resolve the active assignment and report the live ReDroid device that currently hosts the profile.\n\nReturn ONLY JSON: {"reply":"natural concise response","toolCalls":[{"name":"tool_name","arguments":{}}]}. Use no markdown fences. If no tool is needed, toolCalls must be [].\n\nAllowed tools:\n- fleet_status {}: current devices, counts, and active account-profile assignments.\n- device_status {deviceId? or serial?}: selected phone and assignment details.\n- sync_fleet {}: safely refresh observed ADB devices.\n- inspect_safety {deviceId? or serial?}: inspect boot, Super Proxy, lockdown, VPN, and Android egress.\n- check_proxy {proxyId}: run the assigned proxy health/exit check.\n- device_action {deviceId? or serial?, action: wake|sleep|home|back|reboot}: approval required.\n- launch_app {deviceId? or serial?, packageName}: approval required and server-gated. TikTok package is com.zhiliaoapp.musically; Instagram is com.instagram.android.\n- create_assignment {accountId,deviceId,proxyId,override?,notes?}: approval required.\n- release_assignment {assignmentId}: approval required.\n\nSelected device: ${conversation.selected_serial || 'none'}. Current fleet summary: ${JSON.stringify(compactFleet(snapshot))}`;
  }

  async function chat({ conversationId, message, serial }) {
    const text = clean(message);
    if (!text) throw new Error('Write what you want Agnes to do first.');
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
    if (!action) throw new Error('That Agnes action does not exist.');
    if (action.status !== 'pending') throw new Error(`That action is already ${action.status}.`);
    if (Date.parse(action.expires_at) <= clock().getTime()) {
      updateAction.run('cancelled', JSON.stringify({ error: 'Approval expired.' }), now(), action.id);
      throw new Error('That approval expired. Ask Agnes to prepare it again.');
    }
    const args = parseJson(action.args_json);
    try {
      let result;
      if (action.tool_name === 'device_action') result = await runDeviceAction(args.serial, args.action, 'agnes');
      else if (action.tool_name === 'launch_app') result = await inventory.handle({ method: 'POST', path: `/api/inventory/devices/${args.deviceId}/apps/${encodeURIComponent(args.packageName)}/launch`, body: {}, actor: 'agnes' });
      else if (action.tool_name === 'scroll_feed') {
        // Feed geometry is fractional so it holds on any vessel resolution.
        const up = args.direction === 'up';
        for (let index = 0; index < args.times; index += 1) {
          result = await sendPhoneInput(args.deviceId, {
            action: 'swipe',
            x1: 540, y1: up ? 1700 : 900,
            x2: 540, y2: up ? 900 : 1700,
            durationMs: 320
          });
          if (index < args.times - 1) await pause(1200);
        }
      }
      else if (action.tool_name === 'like_post') result = await sendPhoneInput(args.deviceId, { action: 'double_tap', x: 540, y: 1200 });
      else if (action.tool_name === 'phone_tap') result = await sendPhoneInput(args.deviceId, { action: 'tap', x: args.x, y: args.y });
      else if (action.tool_name === 'phone_type') result = await sendPhoneInput(args.deviceId, { action: 'text', text: args.text });
      else if (action.tool_name === 'create_assignment') result = await inventory.handle({ method: 'POST', path: '/api/inventory/assignments', body: args, actor: 'agnes' });
      else if (action.tool_name === 'release_assignment') result = await inventory.handle({ method: 'DELETE', path: `/api/inventory/assignments/${args.assignmentId}`, body: {}, actor: 'agnes' });
      else throw new Error('That Agnes action type is no longer available.');
      if (result?.status >= 400) throw new Error(result.body?.error || 'The requested action failed.');
      const payload = result?.body || result;
      updateAction.run('completed', JSON.stringify(payload), now(), action.id);
      const message = `${action.label} completed successfully.`;
      insertMessage.run(action.conversation_id, 'assistant', message, now());
      return { ok: true, message, action: publicAction(findAction.get(action.id)) };
    } catch (error) {
      updateAction.run('failed', JSON.stringify({ error: error.message }), now(), action.id);
      throw error;
    }
  }

  function getConversation(conversationId) {
    const conversation = findConversation.get(clean(conversationId));
    if (!conversation) throw new Error('That Agnes conversation does not exist.');
    return { conversationId: conversation.id, selectedSerial: conversation.selected_serial, title: conversation.title, messages: listMessages.all(conversation.id, MAX_HISTORY).reverse(), actions: listActions.all(conversation.id).map(publicAction) };
  }

  return { chat, executeAction, getConversation };
}

export { parseAssistant };
