import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { openDatabase } from '../storage/db.mjs';
import { createScrapingService } from '../platform/scraping.mjs';
import { createDiscoveryRunner } from '../platform/discovery-runner.mjs';
import { createTikTokDiscoveryAdapter, normalizeFollowerRows, seedFromJob } from '../platform/tiktok-discovery.mjs';

const at = '2026-09-04T12:00:00.000Z';

function evidence(overrides = {}) {
  return {
    seedUsername: 'catturd',
    deviceId: 27,
    followers: [
      { username: 'Alpha.One', displayName: 'Alpha' },
      { username: '@beta_two', displayName: 'Beta' },
      { username: 'alpha.one', displayName: 'Duplicate' },
      { username: 'catturd', displayName: 'Seed itself' },
      { username: 'not a handle!', displayName: 'Rejected' },
      { username: 'gamma3', displayName: null }
    ],
    scrolls: 2, screens: 3, exhausted: true,
    followStateBefore: 'Follow', followStateAfter: 'Follow',
    sideEffects: 'none', screenshotSha256: 'a'.repeat(64),
    ...overrides
  };
}

function job(overrides = {}) {
  return { id: 'job-1', platform: 'tiktok', targetType: 'followers', query: '@catturd',
    accountId: 1, deviceId: 27, proxyId: 1, maxResults: 50, config: {}, ...overrides };
}

function harness({ callWorker, runCap, scrollCap } = {}) {
  const db = openDatabase(':memory:');
  const scraping = createScrapingService({ db, clock: () => new Date(at) });
  const adapter = createTikTokDiscoveryAdapter({ callWorker, runCap, scrollCap });
  const runner = createDiscoveryRunner({ scraping, authorize: async () => ({ authorized: true }),
    adapters: { tiktok: { followers: adapter.followers } } });
  db.prepare(`INSERT INTO platform_accounts (id,platform,username,username_normalized,status,metadata,created_at,updated_at)
    VALUES (1,'tiktok','catturd','catturd','connected','{}',?,?)`).run(at, at);
  db.prepare(`INSERT INTO devices (id,provider,provider_device_id,adb_serial,display_name,android_version,status,metadata,created_at,updated_at)
    VALUES (27,'redroid','omni-device-15-canary','127.0.0.1:5561','Android 15','15','online','{}',?,?)`).run(at, at);
  db.prepare(`INSERT INTO proxies (id,protocol,host,port,username,status,metadata,created_at,updated_at)
    VALUES (1,'socks5','127.0.0.2',1080,'runner','active','{}',?,?)`).run(at, at);
  return { db, scraping, runner, adapter, close: () => db.close() };
}

describe('TikTok follower discovery adapter', () => {
  test('accepts exactly one seed handle or profile URL', () => {
    assert.equal(seedFromJob(job({ query: 'https://www.tiktok.com/@Catturd?lang=en' })), 'catturd');
    assert.throws(() => seedFromJob(job({ query: '@one, @two' })), /exactly one/);
    assert.throws(() => seedFromJob(job({ query: '' })), /exactly one/);
    assert.throws(() => seedFromJob(job({ query: 'https://www.tiktok.com/@x?token=abc' })), /secret parameter/);
  });

  test('normalizes worker rows: lowercases, strips @, drops the seed, invalid handles, and repeats', () => {
    const rows = normalizeFollowerRows(evidence().followers, 'catturd');
    assert.deepEqual(rows, [
      { username: 'alpha.one', displayName: 'Alpha' },
      { username: 'beta_two', displayName: 'Beta' },
      { username: 'gamma3', displayName: null }
    ]);
  });

  test('sends one bounded, read-only request to the native worker and maps evidence to profile results', async () => {
    const calls = [];
    const adapter = createTikTokDiscoveryAdapter({ callWorker: async payload => { calls.push(payload); return evidence(); }, runCap: 100, scrollCap: 25 });
    const response = await adapter.followers({ job: job(), actor: 'tim', limit: 2 });
    assert.deepEqual(calls, [{ action: 'followers', deviceId: 27, seedUsername: 'catturd', limit: 2, maxScrolls: 25 }]);
    assert.equal(response.results.length, 2);
    assert.deepEqual(response.results.map(item => item.externalId), ['profile:alpha.one', 'profile:beta_two']);
    assert.equal(response.results[0].profileUrl, 'https://www.tiktok.com/@alpha.one');
    assert.equal(response.results[0].sourceUrl, 'https://www.tiktok.com/@catturd');
    assert.equal(response.results[0].metadata.discoverySource, 'tiktok_followers');
    assert.equal(response.results[0].metadata.seedUsername, 'catturd');
    assert.equal(response.results[0].metadata.deviceId, 27);
    assert.equal(response.results[0].metadata.actor, 'tim');
    assert.deepEqual(JSON.parse(response.cursor), { seed: 'catturd', scrolls: 2, exhausted: true, lastUsername: 'beta_two' });
    assert.equal(response.progress.sideEffects, 'none');
    assert.equal(response.progress.followState, 'Follow');
    assert.equal(response.progress.rawRows, 6);
  });

  test('caps every run at the adapter limit regardless of what the job or runner asks for', async () => {
    const calls = [];
    const adapter = createTikTokDiscoveryAdapter({ callWorker: async payload => { calls.push(payload); return evidence(); }, runCap: 3 });
    await adapter.followers({ job: job({ maxResults: 10000 }), limit: 5000 });
    assert.equal(calls[0].limit, 3);
    assert.equal(adapter.limits.maxPerRun, 3);
    const tighter = createTikTokDiscoveryAdapter({ callWorker: async payload => { calls.push(payload); return evidence(); } });
    await tighter.followers({ job: job({ config: { perRunLimit: 2 } }), limit: 50 });
    assert.equal(calls[1].limit, 2);
  });

  test('rejects worker evidence that is not certified side-effect free or shows a follow-state change', async () => {
    const cases = [
      [evidence({ sideEffects: 'follow' }), /side-effect-free/],
      [evidence({ followStateAfter: 'Following' }), /follow state changed/],
      [evidence({ followStateBefore: null, followStateAfter: null }), /follow state changed/],
      [evidence({ seedUsername: 'someone_else' }), /different profile/],
      [{ ok: true }, /did not return a follower list/]
    ];
    for (const [payload, match] of cases) {
      const adapter = createTikTokDiscoveryAdapter({ callWorker: async () => payload });
      await assert.rejects(() => adapter.followers({ job: job(), limit: 10 }), match);
    }
  });

  test('refuses jobs that are not TikTok follower jobs bound to a ReDroid device', async () => {
    const adapter = createTikTokDiscoveryAdapter({ callWorker: async () => evidence() });
    await assert.rejects(() => adapter.followers({ job: job({ platform: 'instagram' }), limit: 1 }), /only serves TikTok/);
    await assert.rejects(() => adapter.followers({ job: job({ targetType: 'following' }), limit: 1 }), /only collects followers/);
    await assert.rejects(() => adapter.followers({ job: job({ deviceId: null }), limit: 1 }), /bound ReDroid device/);
  });

  test('through the runner: persists stable ids, deduplicates a rerun, and never exceeds the job maximum', async () => {
    let calls = 0;
    const h = harness({ callWorker: async () => { calls += 1; return evidence(); } });
    try {
      const created = h.runner.createJob({ name: 'Catturd followers', platform: 'tiktok', targetType: 'followers',
        query: '@catturd', accountId: 1, deviceId: 27, proxyId: 1, maxResults: 2 });
      const first = await h.runner.run(created.id, { actor: 'tim' });
      assert.equal(first.job.status, 'completed');
      assert.deepEqual(first.job.counts, { observed: 2, stored: 2, duplicates: 0, rejected: 0 });
      const ids = h.scraping.listResults({ jobId: created.id }).items.map(item => item.id).sort();
      assert.equal(ids.length, 2);

      const rerun = h.runner.createJob({ name: 'Catturd followers again', platform: 'tiktok', targetType: 'followers',
        query: 'https://www.tiktok.com/@catturd', accountId: 1, deviceId: 27, proxyId: 1, maxResults: 2 });
      const second = await h.runner.run(rerun.id, { actor: 'tim' });
      assert.deepEqual(second.job.counts, { observed: 2, stored: 0, duplicates: 2, rejected: 0 });
      assert.deepEqual(h.scraping.listResults({ jobId: rerun.id }).items.map(item => item.id).sort(), ids);
      assert.equal(h.db.prepare('SELECT COUNT(*) count FROM scrape_results').get().count, 2);
      assert.equal(calls, 2);
      assert.equal(h.runner.status().availableAdapters.some(entry => entry.platform === 'tiktok' && entry.target === 'followers'), true);
    } finally { h.close(); }
  });

  test('a worker failure marks the job failed without storing partial results', async () => {
    const h = harness({ callWorker: async () => { throw new Error('TikTok left the Followers list unexpectedly.'); } });
    try {
      const created = h.runner.createJob({ name: 'Broken', platform: 'tiktok', targetType: 'followers',
        query: '@catturd', accountId: 1, deviceId: 27, proxyId: 1, maxResults: 5 });
      await assert.rejects(() => h.runner.run(created.id), /Followers list/);
      assert.equal(h.scraping.getJob(created.id).status, 'failed');
      assert.equal(h.db.prepare('SELECT COUNT(*) count FROM scrape_results').get().count, 0);
    } finally { h.close(); }
  });
});
