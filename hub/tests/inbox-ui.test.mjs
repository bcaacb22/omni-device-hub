import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const publicDir = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'public');
const html = readFileSync(join(publicDir, 'index.html'), 'utf8');
const js = readFileSync(join(publicDir, 'inbox.js'), 'utf8');
const css = readFileSync(join(publicDir, 'styles.css'), 'utf8');
const inboxHtml = html.slice(html.indexOf('data-view-panel="inbox"'), html.indexOf('data-view-panel="devices"'));
const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]));

describe('Unified Inbox UI', () => {
  test('is a first-class navigable workspace with all functional controls', () => {
    assert.match(html, /data-view="inbox"/);
    assert.match(html, /data-view-panel="inbox"/);
    // Plain-language nav rename: the workspace heading is "Messages" (was
    // "Unified Inbox"); it must still be a real panel with its scope line.
    assert.match(html, /id="inboxHeading">Messages</);
    assert.match(html, /TikTok · native ReDroid/);
    for (const id of [
      'syncTikTokInbox', 'conversationSearch', 'inboxFilters', 'conversationQueue',
      'messageThread', 'messageDraft', 'openQuickMessages', 'openSlashCommands',
      'sendTikTokMessage', 'replyApprovalCard', 'contextPriority', 'contextStage', 'contextOwner',
      'contextFollowup', 'conversationLabels', 'conversationLabelDraft', 'addConversationLabel',
      'conversationNotes', 'conversationNoteDraft', 'addConversationNote', 'markConversationRead',
      'archiveConversation', 'workflowFeedback', 'backToInboxQueue', 'followupDialog', 'followupForm',
      'followupDueAt', 'followupMode', 'followupTemplate', 'followupStopOnReply', 'cancelExistingFollowup',
      'manageResponseLibrary', 'responseLibraryDialog', 'responseLibraryList', 'newResponseTemplate',
      'responseTemplateForm', 'responseTemplateKind', 'responseTemplateScope', 'responseTemplateName',
      'responseTemplateShortcut', 'responseTemplatePlatform', 'responseTemplateBody',
      'deactivateResponseTemplate', 'saveResponseTemplate', 'closeResponseLibrary'
    ]) assert.ok(ids.has(id), `missing inbox control #${id}`);
    assert.match(html, /<script src="\/inbox\.js(\?v=\d+)?"><\/script>/);
  });

  test('wires native sync, per-thread sync, message reads, and local search filters', () => {
    assert.match(js, /\/api\/platforms\/tiktok\/native\/sync/);
    assert.match(js, /conversations\/\$\{encodeURIComponent\(conversationId\)\}\/sync/);
    assert.match(js, /conversations\/\$\{encodeURIComponent\(conversationId\)\}\/messages/);
    for (const filter of ['all', 'unread', 'needs_reply', 'priority', 'followup', 'overdue', 'archived']) {
      assert.match(html, new RegExp(`data-inbox-filter="${filter}"`));
    }
    assert.match(js, /accountUsername, conversation\.peerUsername, conversation\.peerDisplayName, conversation\.lastMessageText/);
  });

  test('implements required hotkeys without approving or executing from a key handler', () => {
    for (const key of ["'j'", "'k'", "'p'", "'/'"]) assert.match(js, new RegExp(key.replace('/', '\\/')));
    assert.match(js, /event\.ctrlKey \|\| event\.metaKey/);
    const keyHandler = js.slice(js.indexOf("document.addEventListener('keydown'"));
    assert.doesNotMatch(keyHandler, /approveReplyAction\(/);
    assert.doesNotMatch(keyHandler, /approve-and-execute/);
    assert.doesNotMatch(keyHandler, /event\.key\.toLowerCase\(\) === 'f'/);
    assert.doesNotMatch(inboxHtml, /<kbd>F<\/kbd>/);
  });

  test('uses an explicit two-step reply approval and never calls C2 send directly', () => {
    assert.match(js, /conversations\/\$\{encodeURIComponent\(conversation\.id\)\}\/replies/);
    assert.match(js, /reply-actions\/\$\{encodeURIComponent\(action\.id\)\}\/approve-and-execute/);
    assert.match(js, /approved: true, actor: 'operator'/);
    assert.match(js, /data-approve-reply/);
    assert.match(html, /Drafting cannot send/);
    assert.match(html, /APPROVAL GATED/);
    assert.doesNotMatch(inboxHtml, /No external action can run|READ ONLY/);
    assert.match(js, /Verified in TikTok’s native message database/);
    assert.doesNotMatch(js, /\/api\/messages\/send/);
    assert.doesNotMatch(js, /fetch\([^\n]+messages\/send/);
  });

  test('persists Omni-native workflow controls and bridges only external conversation state', () => {
    assert.match(js, /\/api\/platforms\/tiktok\/stages/);
    assert.match(js, /workflowEndpoint\(\)/);
    assert.match(js, /workflowEndpoint\('stage'\)/);
    assert.match(js, /workflowEndpoint\('labels'\)/);
    assert.match(js, /workflowEndpoint\('notes'\)/);
    assert.match(js, /workflowEndpoint\('state'\)/);
    assert.match(js, /assignedOperator: event\.target\.value\.trim\(\)/);
    assert.match(js, /markRead: true/);
    assert.match(js, /archived: !selectedWorkflow\?\.archived/);
    assert.match(html, /Schedule follow-up/);
    assert.match(html, /id="contextFollowup"[^>]+disabled/);
    assert.match(js, /message-templates/);
    assert.match(js, /workflowEndpoint\('followup'\)/);
    assert.match(js, /stopOnReply/);
    assert.match(js, /conversation\.followup\?\.dueAt/);
    assert.match(js, /filter === 'overdue'/);
    assert.match(css, /\.followupSignal\.overdue/);
    assert.match(js, /'DELETE'/);
    assert.match(html, /Nothing sends automatically/);
    assert.doesNotMatch(js, /https?:\/\/[^'"`]*c2/i);
  });

  test('provides a persistent managed response library with variable-safe draft insertion', () => {
    assert.match(html, /Quick and stored messages/);
    for (const variable of ['name', 'username', 'account', 'platform', 'operator']) {
      assert.match(html, new RegExp(`\\{\\{${variable}\\}\\}`));
    }
    assert.match(js, /resolveTemplateText/);
    assert.match(js, /data-template-command/);
    assert.match(js, /renderComposerMenu\('stored'\)/);
    assert.match(js, /message-templates[^\n]+payload[^\n]+'POST'/);
    assert.match(js, /message-templates\/\$\{encodeURIComponent\(id\)\}[^\n]+payload[^\n]+'PUT'/);
    assert.match(js, /message-templates\/\$\{encodeURIComponent\(id\)\}[^\n]+actor: 'operator'[^\n]+'DELETE'/);
    assert.doesNotMatch(js, /localStorage/);
    assert.doesNotMatch(js, /window\.prompt|\bprompt\(/);
    assert.match(css, /\.responseLibraryDialog/);
    assert.match(css, /\.responseLibraryGrid/);
    assert.match(css, /@media\(max-width:760px\).*\.responseLibraryGrid/s);
  });

  test('escapes remote values and never renders secret-bearing account fields', () => {
    assert.match(js, /const escapeHtml/);
    for (const field of ['peerDisplayName', 'peerUsername', 'accountUsername', 'lastMessageText', 'body', 'status']) assert.match(js, new RegExp(field));
    assert.ok((js.match(/escapeHtml\(/g) || []).length > 25, 'remote rendering should consistently use escapeHtml');
    assert.doesNotMatch(js, /\.password\b|\.totp_secret\b|\.session_data\b|\.twoFactorSeed\b/);
    assert.doesNotMatch(inboxHtml, /Account password|2FA Seed/);
  });

  test('styles desktop and responsive queue/thread/context layouts and safe states', () => {
    assert.match(css, /\.inboxWorkspace\{display:grid/);
    assert.match(css, /\.conversationRow\.selected/);
    assert.match(css, /\.messageBubble\.inbound/);
    assert.match(css, /\.messageBubble\.outbound/);
    assert.match(css, /\.replyApprovalCard\.verified/);
    assert.match(css, /@media\(max-width:820px\).*\.inboxWorkspace/s);
    assert.match(css, /@media\(max-width:1360px\)\{\.inboxWorkspace/);
    assert.match(css, /\.threadHeadActions\{[^}]*flex-wrap:wrap/);
    assert.match(css, /\.inboxWorkspace\.mobileThreadOpen \.inboxQueue\{display:none\}/);
    assert.match(css, /\.inboxEmpty\.error/);
  });
});
