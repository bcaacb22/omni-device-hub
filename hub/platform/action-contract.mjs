// Platform-neutral actions. Adapters translate these requests into TikTok,
// Instagram, Discord, Telegram, Facebook, Snapchat, or future platform behavior.
// Shared policy stays here so an adapter cannot silently weaken approval rules.

export const APPROVAL = Object.freeze({
  AUTOMATIC: 'automatic',
  OPERATOR_INTENT: 'operator_intent',
  EXPLICIT: 'explicit'
});

const define = (domain, approval, adapterRequired, description) =>
  Object.freeze({ domain, approval, adapterRequired, description });

export const PLATFORM_ACTIONS = Object.freeze({
  'conversation.sync': define('conversation', APPROVAL.AUTOMATIC, true, 'Synchronize conversation summaries and cursors.'),
  'message.sync': define('message', APPROVAL.AUTOMATIC, true, 'Synchronize message history for a conversation.'),
  'message.send': define('message', APPROVAL.EXPLICIT, true, 'Send a new external message.'),
  'message.reply': define('message', APPROVAL.EXPLICIT, true, 'Reply inside an existing external conversation.'),
  'conversation.mark_read': define('conversation', APPROVAL.OPERATOR_INTENT, true, 'Change external read state.'),
  'conversation.archive': define('conversation', APPROVAL.OPERATOR_INTENT, true, 'Change external archive state.'),
  'conversation.assign': define('workflow', APPROVAL.OPERATOR_INTENT, false, 'Assign an internal operator.'),
  'conversation.prioritize': define('workflow', APPROVAL.OPERATOR_INTENT, false, 'Set internal priority.'),
  'conversation.stage_change': define('workflow', APPROVAL.OPERATOR_INTENT, false, 'Move the conversation through the lead pipeline.'),
  'conversation.label': define('workflow', APPROVAL.OPERATOR_INTENT, false, 'Add or remove an internal label.'),
  'conversation.note': define('workflow', APPROVAL.OPERATOR_INTENT, false, 'Add an internal note.'),
  'followup.schedule': define('followup', APPROVAL.OPERATOR_INTENT, false, 'Schedule a reminder, draft, or approved follow-up.'),
  'followup.cancel': define('followup', APPROVAL.OPERATOR_INTENT, false, 'Cancel a pending follow-up.'),
  'content.attach': define('content', APPROVAL.OPERATOR_INTENT, false, 'Attach an approved library asset to a draft.'),
  'post.create': define('post', APPROVAL.EXPLICIT, true, 'Publish or schedule an external post.'),
  'comment.create': define('comment', APPROVAL.EXPLICIT, true, 'Create an external comment.'),
  'comment.reply': define('comment', APPROVAL.EXPLICIT, true, 'Reply to an external comment.'),
  'profile.open': define('profile', APPROVAL.EXPLICIT, true, 'Load an account profile into an execution slot.'),
  'profile.login': define('profile', APPROVAL.EXPLICIT, true, 'Perform a supervised platform login.'),
  'profile.verify_session': define('profile', APPROVAL.AUTOMATIC, true, 'Verify the authenticated platform identity.'),
  'profile.close': define('profile', APPROVAL.OPERATOR_INTENT, true, 'Unload an account profile safely.'),
  'campaign.activate': define('campaign', APPROVAL.EXPLICIT, false, 'Activate an approved campaign plan.'),
  'campaign.pause': define('campaign', APPROVAL.OPERATOR_INTENT, false, 'Pause future campaign execution.'),
  'campaign.resume': define('campaign', APPROVAL.EXPLICIT, false, 'Resume a paused campaign.'),
  'campaign.cancel': define('campaign', APPROVAL.EXPLICIT, false, 'Cancel remaining campaign work.'),
  'discovery.job.create': define('discovery', APPROVAL.OPERATOR_INTENT, false, 'Create a persistent discovery or scraping job.'),
  'discovery.job.start': define('discovery', APPROVAL.EXPLICIT, true, 'Start an external platform discovery job through an assigned account, device, and proxy.'),
  'discovery.job.pause': define('discovery', APPROVAL.OPERATOR_INTENT, true, 'Pause further external discovery work.'),
  'discovery.job.resume': define('discovery', APPROVAL.EXPLICIT, true, 'Resume a paused external discovery job.'),
  'discovery.job.retry': define('discovery', APPROVAL.EXPLICIT, true, 'Retry a failed external discovery job from its saved cursor.'),
  'discovery.job.cancel': define('discovery', APPROVAL.EXPLICIT, true, 'Cancel remaining external discovery work.'),
  'discovery.results.ingest': define('discovery', APPROVAL.AUTOMATIC, false, 'Persist and deduplicate results returned by a trusted adapter.'),
  'discovery.lead.create': define('discovery', APPROVAL.OPERATOR_INTENT, false, 'Convert an observed profile or interaction into an internal lead.')
});

export const PLATFORM_ACTION_NAMES = Object.freeze(Object.keys(PLATFORM_ACTIONS));

export function actionDefinition(name) {
  const definition = PLATFORM_ACTIONS[String(name || '')];
  if (!definition) throw new Error(`Unsupported platform action: ${name || '(empty)'}`);
  return definition;
}

export function requiresExplicitApproval(name) {
  return actionDefinition(name).approval === APPROVAL.EXPLICIT;
}

export function assertActionRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('Action request must be an object.');
  const name = String(request.name || '').trim();
  const platform = String(request.platform || '').trim().toLowerCase();
  const actor = String(request.actor || '').trim();
  const idempotencyKey = String(request.idempotencyKey || '').trim();
  const definition = actionDefinition(name);
  if (!platform) throw new Error('Action platform is required.');
  if (!actor) throw new Error('Action actor is required.');
  if (!idempotencyKey) throw new Error('Action idempotencyKey is required.');
  if (!request.accountId && definition.adapterRequired) throw new Error(`Action ${name} requires an accountId.`);
  return Object.freeze({
    ...request,
    name,
    platform,
    actor,
    idempotencyKey,
    definition
  });
}
