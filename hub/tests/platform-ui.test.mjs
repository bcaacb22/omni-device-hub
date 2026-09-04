import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const publicDir = join(import.meta.dirname, '..', 'public');
const html = readFileSync(join(publicDir, 'index.html'), 'utf8');
const app = readFileSync(join(publicDir, 'app.js'), 'utf8');
const script = readFileSync(join(publicDir, 'platforms.js'), 'utf8');
const css = readFileSync(join(publicDir, 'styles.css'), 'utf8');

test('Platforms is a first-class navigable workspace', () => {
  assert.match(html, /data-view="platforms"/);
  assert.match(html, /data-view-panel="platforms"/);
  assert.match(html, /id="platformsGrid"/);
  assert.match(html, /src="\/platforms\.js"/);
  assert.match(app, /platforms: 'Platforms'/);
  assert.match(app, /realomni:platforms-opened/);
});

test('readiness rendering is server-driven, escaped, and read-only', () => {
  assert.match(script, /fetch\('\/api\/platforms\/catalog'\)/);
  assert.match(script, /fetch\('\/api\/inventory'\)/);
  assert.match(script, /const escape = value =>/);
  assert.match(script, /platform\.adapters\?\.\[capability\]/);
  assert.equal(/fetch\([^)]*,\s*\{[^}]*method:\s*['"]POST/is.test(script), false);
  for (const label of ['Operational', 'Foundation ready', 'Not configured', 'Not applicable']) {
    assert.ok(script.includes(label) || html.includes(label), `missing status label ${label}`);
  }
  for (const key of ['tiktok', 'instagram', 'facebook', 'snapchat']) assert.ok(script.includes(`'${key}'`));
});

test('workspace includes loading, empty-error recovery, and responsive layouts', () => {
  assert.match(html, /platformSkeleton/);
  assert.match(script, /Readiness unavailable/);
  assert.match(script, /retryPlatforms/);
  assert.match(css, /\.platformsGrid\{display:grid/);
  assert.match(css, /@media\(max-width:900px\)\{\.platformsGrid\{grid-template-columns:1fr\}/);
  assert.match(css, /@media\(max-width:560px\)[\s\S]*?\.readinessLadder\{grid-template-columns:1fr/);
});
