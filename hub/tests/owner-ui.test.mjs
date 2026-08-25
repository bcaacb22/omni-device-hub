import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../owner/public/index.html', import.meta.url), 'utf8');
const js = readFileSync(new URL('../owner/public/owner.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../owner/public/owner.css', import.meta.url), 'utf8');

test('Owner Room is a separate, unlinked application security surface', () => {
  assert.match(html, /Owner Room/);
  assert.match(html, /Separate security boundary/);
  assert.doesNotMatch(readFileSync(new URL('../public/index.html', import.meta.url), 'utf8'), /href=["']\/owner/i);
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

