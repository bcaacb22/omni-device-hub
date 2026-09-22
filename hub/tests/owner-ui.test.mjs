import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../owner/public/index.html', import.meta.url), 'utf8');
const js = readFileSync(new URL('../owner/public/owner.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../owner/public/owner.css', import.meta.url), 'utf8');

test('Command Lab is linked from operations but keeps a separate security surface', () => {
  assert.match(html, /Owner Room/);
  assert.match(html, /Separate security boundary/);
  const operationsHtml = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(operationsHtml, /href=["']\/owner\//i);
  // The operations-side link is labeled "Admin" (plain-language nav rename);
  // the separate-credentials warning and the commandLabLink class must remain.
  assert.match(operationsHtml, /commandLabLink/);
  assert.match(operationsHtml, /separate credentials/i);
  assert.match(js, /\/api\/owner\/login/);
  assert.match(js, /X-Omni-Owner-CSRF/);
  assert.doesNotMatch(js, /localStorage|sessionStorage|document\.cookie/);
});

test('Owner Room exposes only constrained home-lab actions', () => {
  for (const action of ['screenshot', 'wake', 'home', 'back', 'reboot']) assert.ok(js.includes(action));
  assert.doesNotMatch(html + js, /raw adb shell|arbitrary command|adb shell input/i);
  assert.match(js, /!== 'REBOOT'/);
  assert.match(html, /No raw shell access/);
});

test('one-time secrets and responsive design are explicit', () => {
  assert.match(html, /DISPLAYED ONCE/);
  assert.match(js, /clearOneTimeDialog/);
  assert.match(js, /clearSensitiveState/);
  assert.match(css, /@media\s*\(max-width:/);
  assert.match(css, /prefers-reduced-motion/);
});

test('connector enrollment supports Windows, Linux, and macOS without exposing arbitrary commands', () => {
  const linuxInstaller = readFileSync(new URL('../../scripts/home/install-owner-connector.sh', import.meta.url), 'utf8');
  const macosInstaller = readFileSync(new URL('../../scripts/home/install-owner-connector-macos.sh', import.meta.url), 'utf8');
  assert.match(html, /Windows · PowerShell/);
  assert.match(html, /Linux · Bash \+ systemd/);
  assert.match(js, /install-owner-connector\.ps1/);
  assert.match(js, /install-owner-connector\.sh/);
  assert.match(html, /macOS · Bash \+ LaunchAgent/);
  assert.match(js, /install-owner-connector-macos\.sh/);
  assert.match(linuxInstaller, /systemctl --user enable --now realomni-owner-connector\.service/);
  assert.match(linuxInstaller, /chmod 0600 .*connector\.json/);
  assert.doesNotMatch(linuxInstaller, /eval|sh -c/);
  assert.match(macosInstaller, /launchctl bootstrap/);
  assert.match(macosInstaller, /chmod 0600 .*connector\.json/);
  assert.doesNotMatch(macosInstaller, /eval|sh -c/);
});
