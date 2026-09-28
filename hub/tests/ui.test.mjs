// Static checks on the Device Hub UI.
//
// These catch the failure modes that a headless browser would otherwise be needed for:
// a selector pointing at an element that does not exist, a global collision with the
// existing app.js, or a template that renders a credential.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const publicDir = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'public');
const html = readFileSync(join(publicDir, 'index.html'), 'utf8');
const inventoryJs = readFileSync(join(publicDir, 'inventory.js'), 'utf8');
const appJs = readFileSync(join(publicDir, 'app.js'), 'utf8');
const css = readFileSync(join(publicDir, 'styles.css'), 'utf8');

const idsInHtml = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]));

describe('inventory UI wiring', () => {
  test('account and proxy XLSX templates are visible and the picker accepts them', () => {
    assert.match(html, /RealOmni_Account_Import_Template\.xlsx/);
    assert.match(html, /RealOmni_Proxy_Import_Template\.xlsx/);
    assert.match(html, /id="importFile"[^>]+accept="\.xlsx,\.csv,\.tsv,\.txt"/);
    assert.match(html, /Passwords and 2FA seeds are write-only/);
    assert.match(inventoryJs, /fileBase64/);
  });

  test('every element the script targets by id exists in the page', () => {
    const selectors = [...inventoryJs.matchAll(/pick\('#([A-Za-z0-9_-]+)'/g)].map(match => match[1]);
    assert.ok(selectors.length > 15, `expected many id selectors, found ${selectors.length}`);
    const missing = [...new Set(selectors)].filter(id => !idsInHtml.has(id));
    assert.deepEqual(missing, [], `these ids are used by inventory.js but absent from index.html: ${missing.join(', ')}`);
  });

  test('panel ids derived at runtime exist', () => {
    for (const name of ['devices', 'accounts', 'proxies', 'assignments']) {
      const id = `panel${name[0].toUpperCase()}${name.slice(1)}`;
      assert.ok(idsInHtml.has(id), `${id} is missing from index.html`);
    }
  });

  test('the page has no duplicate element ids', () => {
    const all = [...html.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]);
    const duplicates = all.filter((id, index) => all.indexOf(id) !== index);
    assert.deepEqual([...new Set(duplicates)], []);
  });

  test('both scripts are loaded, inventory last', () => {
    const appIndex = html.indexOf('/app.js');
    const inventoryIndex = html.indexOf('/inventory.js');
    assert.ok(appIndex > -1, 'app.js is no longer loaded');
    assert.ok(inventoryIndex > appIndex, 'inventory.js must load after app.js');
  });

  test('inventory.js cannot collide with app.js globals', () => {
    // app.js declares a top-level `const $`; a second top-level declaration would
    // throw and break both files.
    assert.match(appJs, /^const \$ = s => document\.querySelector/m);
    assert.ok(inventoryJs.trimStart().startsWith('//') || inventoryJs.includes('(() => {'),
      'inventory.js should be wrapped');
    assert.ok(inventoryJs.includes('(() => {') && inventoryJs.trimEnd().endsWith('})();'),
      'inventory.js must be wrapped in an IIFE');
    assert.equal(/^const \$\s*=/m.test(inventoryJs), false, 'inventory.js must not redeclare $');
    assert.equal(/^let devices\b/m.test(inventoryJs), false, 'inventory.js must not redeclare devices');
  });

  test('the existing device controls are untouched', () => {
    for (const id of ['devices', 'fleetBoard', 'deviceSelect', 'question', 'plan', 'output',
      'refresh', 'askAgnes', 'openAllCommands', 'commandsDialog', 'panelHistorical']) {
      assert.ok(idsInHtml.has(id), `existing control #${id} disappeared from index.html`);
    }
    for (const action of ['wake', 'sleep', 'home', 'back', 'reboot']) {
      assert.ok(html.includes(`data-action="${action}"`), `quick action ${action} disappeared`);
    }
  });

  test('the assistant surface is a neutral agent placeholder, never Agnes', () => {
    // Agnes is retired as the AI (ADR 001). The desk remains as the wiring point
    // for the Hermes-endpoint agent runtime; no user-visible copy may present
    // Agnes as the executing AI, and the vendor key-intake dialog must stay gone.
    assert.equal(/\bAgnes\b/.test(html), false, 'index.html still presents Agnes to the operator');
    assert.equal(/'Agnes'|"Agnes"|\bAgnes\b/.test(appJs.replace(/agnesConversationId/g, '')), false,
      'app.js still presents Agnes to the operator');
    assert.equal(idsInHtml.has('keyDialog'), false, 'the Agnes key-intake dialog must not return');
    assert.equal(idsInHtml.has('connectAgnes'), false, 'the Agnes connect button must not return');
    assert.equal(idsInHtml.has('agnesKey'), false, 'the Agnes key input must not return');
    assert.ok(idsInHtml.has('askAgnes') && idsInHtml.has('agnesTranscript'),
      'the agent desk wiring points must survive as placeholders');
    assert.match(html, /Operations Agent/);
  });

  test('the UI never renders a password', () => {
    // The API does not return one; this guards against a template being added later.
    assert.equal(/\.password\b/.test(inventoryJs), false, 'inventory.js references a password field');
    assert.ok(inventoryJs.includes('password stored'), 'expected the presence-only password indicator');
    assert.ok(inventoryJs.includes('no password stored'));
  });

  test('escapes interpolated values', () => {
    assert.ok(inventoryJs.includes('const escape = value =>'), 'no escaping helper found');
    // Spot-check that user-supplied strings go through escape() in record templates.
    assert.ok(inventoryJs.includes('escape(proxy.display)'));
    assert.ok(inventoryJs.includes('escape(account.username)'));
    assert.ok(inventoryJs.includes('escape(device.displayName || device.providerDeviceId)'));
  });

  test('shows the required counts and filters', () => {
    for (const label of ['Active ReDroid devices', 'Retired legacy devices', 'Active ReDroid assignments',
      'Historical DuoPlus assignments', 'TikTok assignments', 'Instagram assignments',
      'READY assignments', 'BLOCKED assignments', 'proxy failures', 'never checked']) {
      assert.ok(inventoryJs.includes(`'${label}'`), `count "${label}" is not rendered`);
    }
    for (const filter of ['unmatchedAccounts', 'unusedProxies', 'devicesWithoutAccounts',
      'proxyFailures', 'loggedOutAccounts', 'blockedAssignments']) {
      assert.ok(html.includes(`value="${filter}"`), `filter ${filter} is missing from the page`);
    }
  });

  test('import flow requires a preview before it can commit', () => {
    assert.ok(inventoryJs.includes("pick('#commitImport').disabled = true"));
    assert.ok(inventoryJs.includes('if (!previewReady) return;'),
      'commit must refuse to run without a successful preview');
    assert.ok(inventoryJs.includes('importPayload(false)') && inventoryJs.includes('importPayload(true)'));
  });

  test('assignment conflicts are surfaced with the override hint', () => {
    assert.ok(inventoryJs.includes('error.status === 409'));
    assert.ok(inventoryJs.includes('Override an existing assignment'));
    assert.ok(html.includes('id="assignOverride"'));
  });

  test('social launch controls use only the assignment-bound server gate', () => {
    assert.ok(inventoryJs.includes("label: 'Launch TikTok'"));
    assert.ok(inventoryJs.includes("label: 'Launch Instagram'"));
    assert.ok(inventoryJs.includes('/apps/${button.dataset.launchPackage}/launch'));
    assert.ok(inventoryJs.includes('Launch blocked:'));
    assert.equal(/\b(?:monkey|am start)\b/.test(inventoryJs), false,
      'the browser must never launch a social app through generic ADB');
  });

  test('supervised login is assignment-bound, write-only, and never uses generic ADB', () => {
    assert.match(html, /data-view="login"/);
    for (const id of ['loginAssignment', 'loginPassword', 'loginTotp', 'deviceViewport', 'deviceScreenCanvas',
      'deviceScreenEmpty', 'refreshScreen', 'autoRefreshScreen', 'loginWake', 'loginBack', 'loginHome',
      'loginTextInput', 'sendLoginText', 'loginProxyCheck', 'loginSafetyInspect', 'loginGatedLaunch',
      'markVerificationRequired', 'confirmAndroidSession', 'rejectAndroidSession', 'loginReadinessRail',
      'fillLoginUsername', 'fillLoginPassword', 'fillLoginTotp']) {
      assert.ok(idsInHtml.has(id), `supervised-login control #${id} is missing`);
    }
    assert.ok(inventoryJs.includes('/credentials`'));
    assert.ok(inventoryJs.includes('/session/verification-required`'));
    assert.ok(inventoryJs.includes('/session/confirm`'));
    assert.ok(inventoryJs.includes('/input`'));
    assert.ok(inventoryJs.includes("pick('#loginPassword').value = ''; pick('#loginTotp').value = ''"), 'write-only values must clear after save');
    assert.equal(/\/api\/adb\/run/.test(inventoryJs), false, 'supervised login must never call generic ADB');
    assert.match(html, /CAPTCHA and 2FA are human-only/);
    assert.match(html, /imported “connected” label is not login proof/);
    assert.match(html, /First tap the correct field in the live device screen/);
    assert.match(html, /id="loginTotp"[^>]+autocomplete="off"/);
    assert.ok(inventoryJs.includes('/credentials/type`'));
    for (const field of ['username', 'password', 'totp']) {
      assert.ok(inventoryJs.includes(`typeStoredCredential('${field}'`), `stored ${field} typing is not wired`);
    }
    assert.ok(inventoryJs.includes("pick('#fillLoginPassword').disabled = !hasSelection || !account?.hasCredentials"));
    assert.ok(inventoryJs.includes("pick('#fillLoginTotp').disabled = !hasSelection || !account?.hasTotp"));
    assert.equal(/result\.(?:password|totp)|data\.(?:password|totp)/.test(inventoryJs), false,
      'stored credential typing must never read a secret from a response');
    assert.ok(inventoryJs.includes("pick('#confirmAndroidSession').disabled = !hasSelection || !freshScreen"),
      'session confirmation must require a fresh screen capture for the selected assignment');
    assert.ok(inventoryJs.includes('screenCaptureBinding = null'), 'screen-capture authority must be invalidatable');
    assert.ok(inventoryJs.includes("pick('#loginGatedLaunch').className = ready ? 'primary' : 'ghost'"),
      'blocked launches must not keep primary emphasis');
  });

  test('Open Device actions route into the assignment-bound live Android workspace', () => {
    assert.equal(inventoryJs.includes('/api/adb/open'), false,
      'Fleet must not ask the headless worker to spawn desktop scrcpy');
    assert.ok(inventoryJs.includes('data-open-console='), 'Fleet cards must expose the console action');
    assert.ok(inventoryJs.includes('>Open Device</button>'), 'the required action label must be obvious');
    assert.ok(inventoryJs.includes('data-open-assignment-device='), 'active assignment rows must expose the same action');
    assert.ok(inventoryJs.includes('loginAssignmentForDevice(deviceId)'),
      'the console action must resolve authority from the assignment bound to that device');
    assert.ok(inventoryJs.includes('loginAssignmentId = assignment.id'),
      'the matching assignment must be selected before opening the console');
    assert.ok(inventoryJs.includes("showView('login')"),
      'the Fleet action must navigate to the existing Supervised Login view');
    const openConsole = inventoryJs.slice(inventoryJs.indexOf('async function openAssignedDeviceConsole'), inventoryJs.indexOf('function renderDevices'));
    assert.match(openConsole, /startLiveView\(deviceId\)/,
      'opening the console must start the live Android stream immediately');
    assert.match(openConsole, /clearLoginScreen\(\)/,
      'opening a device must reset stale screen state before streaming');
    assert.match(inventoryJs, /Assign an active account profile before opening this device/,
      'unassigned devices must explain why the console action is disabled');
  });

  test('profile/device identity and retired-source semantics are unambiguous', () => {
    assert.match(html, /A1\/A2 labels identify account profiles; live execution runs on assigned ReDroid devices\./);
    assert.ok(inventoryJs.includes('${source} → ReDroid'));
    assert.ok(inventoryJs.includes('Source record only — never a live execution phone'));
    assert.equal(/data-open[^>]+[\s\S]{0,160}historical DuoPlus/i.test(inventoryJs), false,
      'historical DuoPlus records must never expose an Open Device action');
  });

  test('screen observation is assignment-bound and fails closed', () => {
    // The confirm-session gate requires a recent live observation of THIS
    // assignment's device; a lost stream must invalidate it, never leak an
    // observation across assignments.
    assert.match(inventoryJs, /function markScreenLive\(deviceId\)/);
    assert.match(inventoryJs, /loginAssignmentForDevice\(deviceId\)/);
    assert.match(inventoryJs, /screenCaptureBinding = \{ assignmentId: assignment\.id, deviceId, capturedAt: Date\.now\(\) \}/);
    assert.match(inventoryJs, /function invalidateScreenBinding\(\)/);
    assert.match(inventoryJs, /Date\.now\(\) - screenCaptureBinding\.capturedAt < 60000/,
      'observation must expire so the gate closes when the stream goes silent');
    const statusHandler = inventoryJs.slice(inventoryJs.indexOf('function startLiveView'), inventoryJs.indexOf('function markScreenLive'));
    assert.match(statusHandler, /markScreenLive\(deviceId\)/, 'a live frame must record the observation');
    assert.match(statusHandler, /invalidateScreenBinding\(\)/, 'a failed or ended stream must clear the observation');
    assert.match(inventoryJs, /pick\('#confirmAndroidSession'\)\.disabled = !hasSelection \|\| !freshScreen/,
      'session confirmation must require a fresh screen observation for the selected assignment');
  });

  test('styles cover the new markup and stay responsive', () => {
    for (const selector of ['.counts', '.chip', '.tabs', '.tab', '.record', '.recordMain',
      '.recordSide', '.tag', '.blockers', '.assignForm', '.previewRow', 'dialog.importer']) {
      assert.ok(css.includes(selector), `stylesheet is missing ${selector}`);
    }
    const mobileBlocks = css.match(/@media\(max-width:820px\)/g) || [];
    assert.ok(mobileBlocks.length >= 2, 'the new markup has no mobile layout rules');
    assert.ok(css.includes('.assignForm{grid-template-columns:1fr}'),
      'the assignment form should collapse to one column on small screens');
    for (const selector of ['.loginConsoleGrid', '.deviceViewport', '.loginReadinessRail', '.credentialCard', '.loginActionGrid', '.storedCredentialButtons']) {
      assert.ok(css.includes(selector), `stylesheet is missing ${selector}`);
    }
  });
});

describe('GCP cutover UI copy', () => {
  test('the workspace is the ReDroid fleet, not Cloud Phones', () => {
    // The nav label is plain-language ("Phones") but the workspace still
    // identifies itself as the ReDroid fleet (eyebrow + control-plane footer).
    assert.match(html, /REDROID FLEET/i);
    assert.match(html, /data-view="devices"[^>]*><span>Phones<\/span>/);
    assert.equal(/Cloud phones/i.test(html), false);
    assert.equal(/startCloud/.test(html), false);
    assert.equal(/DUOPLUS/.test(html), false);
    assert.equal(/\/api\/cloud\/(start|power)/.test(appJs), false);
  });
});
