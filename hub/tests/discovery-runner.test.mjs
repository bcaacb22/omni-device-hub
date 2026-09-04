import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { openDatabase } from '../storage/db.mjs';
import { createScrapingService } from '../platform/scraping.mjs';
import { createDiscoveryRunner, parseSeedList } from '../platform/discovery-runner.mjs';

const at = '2026-09-02T12:00:00.000Z';

function harness({ adapters = {}, authorize = null } = {}) {
  const db = openDatabase(':memory:');
  const scraping = createScrapingService({ db, clock: () => new Date(at) });
  const runner = createDiscoveryRunner({ scraping, adapters, authorize });
  return { db, scraping, runner, close: () => db.close() };
}

function addBindings(db, platform = 'tiktok') {
  db.prepare(`INSERT INTO platform_accounts
    (id,platform,username,username_normalized,status,metadata,created_at,updated_at)
    VALUES (1,?,?,?,'connected','{}',?,?)`).run(platform, 'runner_account', 'runner_account', at, at);
  db.prepare(`INSERT INTO devices
    (id,provider,provider_device_id,adb_serial,display_name,android_version,status,metadata,created_at,updated_at)
    VALUES (1,'redroid','runner-device','127.0.0.1:5599','Runner','15','online','{}',?,?)`).run(at, at);
  db.prepare(`INSERT INTO proxies
    (id,protocol,host,port,username,status,metadata,created_at,updated_at)
    VALUES (1,'socks5','127.0.0.2',1080,'runner','active','{}',?,?)`).run(at, at);
}

function externalJob(runner, values = {}) {
  return runner.createJob({ name: 'Profiles', platform: 'tiktok', targetType: 'profile', query: '@target',
    accountId: 1, deviceId: 1, proxyId: 1, maxResults: 2, ...values });
}

describe('platform-neutral discovery runner', () => {
  test('parses and runs seed lists locally with normalized, deduplicated profiles and a hard max', async () => {
    const parsed = parseSeedList('@Alpha, alpha\nhttps://www.tiktok.com/@Beta/?lang=en\ninvalid handle', { maxResults: 5 });
    assert.deepEqual(parsed.map(item => item.username), ['alpha', 'beta']);
    const h = harness();
    try {
      const job = h.runner.createJob({ name: 'Seeds', platform: 'tiktok', targetType: 'seed_list',
        query: '@Alpha, alpha\nhttps://www.tiktok.com/@Beta/\n@Gamma', maxResults: 2 });
      const result = await h.runner.run(job.id, { actor: 'tim' });
      assert.equal(result.job.status, 'completed');
      assert.deepEqual(result.job.counts, { observed: 2, stored: 2, duplicates: 0, rejected: 0 });
      assert.deepEqual(h.scraping.listResults({ jobId: job.id }).items.map(item => item.username).sort(), ['alpha', 'beta']);
      assert.equal(h.db.prepare(`SELECT COUNT(*) count FROM device_events WHERE event_type='scrape.job.state'`).get().count, 2);
    } finally { h.close(); }
  });

  test('authorizes a fully bound external job before invoking its platform adapter', async () => {
    const calls = [];
    const h = harness({ authorize: async (job, actor) => { calls.push(['authorize', job.id, actor]); return { authorized: true }; },
      adapters: { tiktok: { profile: async ({ job, actor, limit }) => {
        calls.push(['adapter', job.id, actor, limit]);
        return { results: [
          { resultType: 'profile', externalId: 'one', username: 'One' },
          { resultType: 'profile', externalId: 'two', username: 'Two' },
          { resultType: 'profile', externalId: 'three', username: 'Three' }
        ], cursor: 'done', progress: { page: 1 } };
      } } } });
    try {
      addBindings(h.db);
      const job = externalJob(h.runner);
      const result = await h.runner.run(job.id, { actor: 'tim' });
      assert.equal(result.job.status, 'completed');
      assert.equal(result.job.cursor, 'done');
      assert.equal(result.job.counts.observed, 2);
      assert.deepEqual(result.job.progress, { page: 1, returned: 3, accepted: 2, truncated: 1 });
      assert.deepEqual(calls.map(call => call[0]), ['authorize', 'adapter']);
      assert.equal(calls[1][3], 2);
      assert.equal(h.runner.status(job.id).adapterAvailable, true);
    } finally { h.close(); }
  });

  test('fails external jobs deterministically when a binding, adapter, or authorization is missing or denied', async () => {
    const cases = [
      { setup: () => harness({ authorize: async () => true, adapters: { tiktok: async () => [] } }),
        job: runner => runner.createJob({ name: 'Unbound', platform: 'tiktok', targetType: 'profile', query: '@x' }), match: /requires an account/ },
      { setup: () => harness({ authorize: async () => true }), job: runner => externalJob(runner), match: /No tiktok adapter/ },
      { setup: () => harness({ adapters: { tiktok: async () => [] } }), job: runner => externalJob(runner), match: /authorization is not configured/ },
      { setup: () => harness({ authorize: async () => ({ authorized: false, reason: 'Binding is stale.' }), adapters: { tiktok: async () => [] } }),
        job: runner => externalJob(runner), match: /Binding is stale/ }
    ];
    for (const entry of cases) {
      const h = entry.setup();
      try {
        addBindings(h.db);
        const job = entry.job(h.runner);
        await assert.rejects(() => h.runner.run(job.id), entry.match);
        const failed = h.scraping.getJob(job.id);
        assert.equal(failed.status, 'failed');
        assert.match(failed.error, entry.match);
      } finally { h.close(); }
    }
  });

  test('marks adapter errors failed, redacts secret values, and retries failed jobs legally', async () => {
    let attempt = 0;
    const h = harness({ authorize: async () => true, adapters: { tiktok: async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('token=do-not-store Bearer also-secret');
      return [{ resultType: 'profile', externalId: 'recovered', username: 'Recovered' }];
    } } });
    try {
      addBindings(h.db);
      const job = externalJob(h.runner);
      await assert.rejects(() => h.runner.run(job.id), error => {
        assert.equal(error.message.includes('do-not-store'), false);
        assert.equal(error.message.includes('also-secret'), false);
        assert.match(error.message, /\[redacted\]/);
        return true;
      });
      const failed = h.scraping.getJob(job.id);
      assert.equal(failed.status, 'failed');
      assert.equal(failed.error.includes('do-not-store'), false);
      assert.equal(failed.error.includes('also-secret'), false);
      const result = await h.runner.run(job.id);
      assert.equal(result.job.status, 'completed');
      assert.equal(result.job.counts.stored, 1);
    } finally { h.close(); }
  });

  test('rejects secret-looking job and adapter fields before persistence', async () => {
    const h = harness({ authorize: async () => true, adapters: { tiktok: async () => [{
      resultType: 'profile', externalId: 'unsafe', username: 'unsafe', metadata: { accessToken: 'never' }
    }] } });
    try {
      addBindings(h.db);
      assert.throws(() => h.runner.createJob({ name: 'Unsafe', platform: 'tiktok', targetType: 'seed_list',
        query: '@safe', config: { password: 'never' } }), /secret field/);
      assert.throws(() => parseSeedList('https://user:password@example.com/@safe'), /cannot contain credentials/);
      const job = externalJob(h.runner);
      await assert.rejects(() => h.runner.run(job.id), /secret field/);
      assert.equal(h.scraping.getJob(job.id).status, 'failed');
      assert.equal(h.scraping.listResults({ jobId: job.id }).total, 0);
    } finally { h.close(); }
  });

  test('coalesces concurrent execution so an adapter runs only once', async () => {
    let releases;
    const gate = new Promise(resolve => { releases = resolve; });
    let calls = 0;
    const h = harness({ authorize: async () => true, adapters: { tiktok: async () => {
      calls += 1;
      await gate;
      return [{ resultType: 'profile', externalId: 'once', username: 'Once' }];
    } } });
    try {
      addBindings(h.db);
      const job = externalJob(h.runner);
      const first = h.runner.run(job.id);
      const second = h.runner.run(job.id);
      assert.equal(first, second);
      assert.equal(h.runner.status(job.id).inFlight, true);
      releases();
      const [a, b] = await Promise.all([first, second]);
      assert.equal(a.job.id, b.job.id);
      assert.equal(calls, 1);
      assert.equal(h.runner.status(job.id).inFlight, false);
    } finally { h.close(); }
  });

  test('reports built-in and injected adapter availability without executing jobs', () => {
    const h = harness({ authorize: async () => true, adapters: { instagram: { profile: async () => [] }, tiktok: async () => [] } });
    try {
      assert.deepEqual(h.runner.status(), {
        inFlight: [],
        availableAdapters: [{ platform: 'instagram', target: 'profile' }, { platform: 'tiktok', target: '*' }],
        builtInTargets: [{ target: 'seed_list', bindingRequired: false }],
        externalBindingRequired: ['accountId', 'deviceId', 'proxyId'],
        authorizationConfigured: true
      });
    } finally { h.close(); }
  });
});
