// Static checks on the Discovery workspace wiring.
//
// These catch a selector pointing at a missing element, a job action that has no
// backend route, and any template that could render a credential.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const html = readFileSync(join(here, '..', 'public', 'index.html'), 'utf8');
const discoveryJs = readFileSync(join(here, '..', 'public', 'discovery.js'), 'utf8');
const serverJs = readFileSync(join(here, '..', 'server.mjs'), 'utf8');

const idsInHtml = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]));

describe('discovery UI wiring', () => {
  test('every element discovery.js targets by id exists in the page', () => {
    const used = [...new Set([...discoveryJs.matchAll(/\$\('#([A-Za-z0-9_-]+)'\)/g)].map(match => match[1]))];
    assert.ok(used.length > 20, `expected many id selectors, found ${used.length}`);
    const missing = used.filter(id => !idsInHtml.has(id));
    assert.deepEqual(missing, [], `ids used by discovery.js but absent from index.html: ${missing.join(', ')}`);
  });

  test('the target picker offers followers and the seed list as separate choices', () => {
    assert.match(html, /id="discoveryJobTarget"[\s\S]*?<option value="followers">Followers<\/option>/);
    assert.match(html, /id="discoveryJobTarget"[\s\S]*?<option value="seed_list">Seed list<\/option>/);
  });

  test('operators can run a job, and live runs confirm the binding and the no-side-effect contract first', () => {
    assert.match(discoveryJs, /data-job-run="1"/);
    assert.match(discoveryJs, /\/api\/discovery\/jobs\/\$\{encodeURIComponent\(job\.id\)\}\/run/);
    assert.match(discoveryJs, /window\.confirm\(`Run live/);
    assert.match(discoveryJs, /No follow, message, post, or comment is performed/);
    assert.match(discoveryJs, /api\('\/api\/discovery\/status'\)/);
    assert.ok(serverJs.includes('discoveryJobRunMatch') && serverJs.includes('/run$/'), 'server exposes the job run route');
  });

  test('the server registers the TikTok followers adapter behind the discovery authorizer', () => {
    assert.match(serverJs, /adapters: \{ tiktok: \{ followers: tiktokDiscovery\.followers \} \}/);
    assert.match(serverJs, /authorize: authorizeDiscoveryJob/);
  });

  test('the discovery templates never render secret-looking fields', () => {
    for (const word of ['password', 'totp', 'secret', 'token', 'cookie']) {
      assert.equal(new RegExp(`\\$\\{[^}]*\\b${word}\\b[^}]*\\}`, 'i').test(discoveryJs), false, `discovery.js interpolates a ${word} field`);
    }
  });
});
