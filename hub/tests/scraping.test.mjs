import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { createScrapingService } from '../platform/scraping.mjs';
import { openDatabase } from '../storage/db.mjs';

const epoch = Date.parse('2026-09-02T12:00:00.000Z');

function harness() {
  const db = openDatabase(':memory:');
  let tick = 0;
  const clock = () => new Date(epoch + tick++ * 1000);
  const stamp = new Date(epoch).toISOString();

  const accountId = Number(db.prepare(`INSERT INTO platform_accounts
    (platform,username,username_normalized,status,metadata,created_at,updated_at)
    VALUES ('tiktok','scrape_runner','scrape_runner','connected','{}',?,?)`).run(stamp, stamp).lastInsertRowid);
  const instagramAccountId = Number(db.prepare(`INSERT INTO platform_accounts
    (platform,username,username_normalized,status,metadata,created_at,updated_at)
    VALUES ('instagram','ig_runner','ig_runner','connected','{}',?,?)`).run(stamp, stamp).lastInsertRowid);
  const hostId = Number(db.prepare(`INSERT INTO device_hosts
    (provider,name,address,status,metadata,created_at,updated_at)
    VALUES ('redroid','scrape-worker','127.0.0.1','online','{}',?,?)`).run(stamp, stamp).lastInsertRowid);
  const deviceId = Number(db.prepare(`INSERT INTO devices
    (host_id,provider,provider_device_id,display_name,status,metadata,created_at,updated_at)
    VALUES (?,'redroid','scrape-device','Android 15','online','{}',?,?)`).run(hostId, stamp, stamp).lastInsertRowid);
  const retiredDeviceId = Number(db.prepare(`INSERT INTO devices
    (host_id,provider,provider_device_id,display_name,status,metadata,created_at,updated_at)
    VALUES (?,'redroid','retired-device','Retired Android','retired','{}',?,?)`).run(hostId, stamp, stamp).lastInsertRowid);
  const legacyDeviceId = Number(db.prepare(`INSERT INTO devices
    (host_id,provider,provider_device_id,display_name,status,metadata,created_at,updated_at)
    VALUES (?,'ldplayer','legacy-device','Legacy Android','online','{}',?,?)`).run(hostId, stamp, stamp).lastInsertRowid);
  const proxyId = Number(db.prepare(`INSERT INTO proxies
    (protocol,host,port,username,status,metadata,created_at,updated_at)
    VALUES ('socks5','127.0.0.1',1080,'','active','{}',?,?)`).run(stamp, stamp).lastInsertRowid);

  return {
    db,
    accountId,
    instagramAccountId,
    deviceId,
    retiredDeviceId,
    legacyDeviceId,
    proxyId,
    service: createScrapingService({ db, clock })
  };
}

function createJob(h, overrides = {}) {
  return h.service.createJob({
    name: 'Warm lead discovery',
    platform: 'tiktok',
    targetType: 'keyword',
    query: 'home poker',
    accountId: h.accountId,
    deviceId: h.deviceId,
    proxyId: h.proxyId,
    maxResults: 250,
    config: { locale: 'en-US', includeComments: true },
    ...overrides
  }, { actor: 'tim' });
}

describe('platform-neutral discovery scraping', () => {
  test('validates a job and preserves its account, ReDroid, proxy, schedule, and public configuration', () => {
    const h = harness();
    try {
      assert.throws(() => createJob(h, { platform: 'myspace' }), /supported platform/);
      assert.throws(() => createJob(h, { targetType: 'entire_internet' }), /supported scrape target/);
      assert.throws(() => createJob(h, { name: '   ' }), /Name the scrape job/);
      assert.throws(() => createJob(h, { query: '' }), /Enter a profile/);
      assert.throws(() => createJob(h, { maxResults: 0 }), /between 1 and 100,000/);
      assert.throws(() => createJob(h, { maxResults: 100001 }), /between 1 and 100,000/);
      assert.throws(() => createJob(h, { maxResults: 1.5 }), /between 1 and 100,000/);
      assert.throws(() => createJob(h, { accountId: 'not-an-id' }), /positive integer/);
      assert.throws(() => createJob(h, { config: { sessionToken: 'must-not-land-here' } }), /cannot contain secret field/);
      assert.throws(() => createJob(h, { scheduleAt: 'not-a-date' }), /schedule is invalid/);
      assert.throws(() => createJob(h, { platform: 'instagram', accountId: h.accountId }), /account does not match/);
      assert.throws(() => createJob(h, { deviceId: h.retiredDeviceId }), /active ReDroid/);
      assert.throws(() => createJob(h, { deviceId: h.legacyDeviceId }), /active ReDroid/);
      assert.throws(() => createJob(h, { proxyId: 999999 }), /registered proxy/);

      const job = createJob(h, {
        queue: true,
        scheduleAt: '2026-09-03T09:30:00-04:00'
      });
      assert.equal(job.status, 'queued');
      assert.equal(job.platform, 'tiktok');
      assert.equal(job.targetType, 'keyword');
      assert.equal(job.accountId, h.accountId);
      assert.equal(job.deviceId, h.deviceId);
      assert.equal(job.proxyId, h.proxyId);
      assert.equal(job.scheduleAt, '2026-09-03T13:30:00.000Z');
      assert.equal(job.maxResults, 250);
      assert.deepEqual(job.config, { locale: 'en-US', includeComments: true });
      assert.deepEqual(job.progress, {});
      assert.deepEqual(job.counts, { observed: 0, stored: 0, duplicates: 0, rejected: 0 });
      assert.equal(job.actor, 'tim');

      createJob(h, {
        name: 'Instagram profiles', platform: 'instagram', targetType: 'profile', query: '@target',
        accountId: h.instagramAccountId, deviceId: null, proxyId: null
      });
      const filtered = h.service.listJobs({ platform: 'tiktok', status: 'queued' });
      assert.deepEqual(filtered.items.map(item => item.id), [job.id]);
      assert.equal(filtered.counts.queued, 1);
      assert.equal(filtered.counts.draft, 1);
      assert.deepEqual(h.service.getJob(job.id), job);
      assert.throws(() => h.service.getJob('missing-job'), /does not exist/);

      const event = h.db.prepare(`SELECT actor,event_type,result,detail FROM device_events
        WHERE event_type='scrape.job.created' ORDER BY id LIMIT 1`).get();
      assert.equal(event.actor, 'tim');
      assert.equal(event.result, 'ok');
      assert.match(event.detail, new RegExp(`job=${job.id} platform=tiktok target=keyword`));
    } finally { h.db.close(); }
  });

  test('enforces the job state machine and records progress, cursor, timestamps, failures, and audits', () => {
    const h = harness();
    try {
      const job = createJob(h, { queue: true });
      assert.throws(() => h.service.transition(job.id, 'completed'), /cannot move from queued to completed/);
      const running = h.service.transition(job.id, 'running', {
        cursor: 'cursor-1', progress: { page: 1, estimate: 40 }
      }, { actor: 'worker:discovery' });
      assert.equal(running.status, 'running');
      assert.equal(running.cursor, 'cursor-1');
      assert.deepEqual(running.progress, { page: 1, estimate: 40 });
      assert.ok(running.startedAt);
      assert.equal(running.completedAt, null);

      const paused = h.service.transition(job.id, 'paused', { progress: { page: 2 } });
      assert.equal(paused.status, 'paused');
      assert.equal(paused.startedAt, running.startedAt);
      assert.deepEqual(paused.progress, { page: 2 });
      assert.equal(h.service.transition(job.id, 'queued').status, 'queued');
      assert.equal(h.service.transition(job.id, 'running').status, 'running');
      const completed = h.service.transition(job.id, 'completed');
      assert.equal(completed.status, 'completed');
      assert.ok(completed.completedAt);
      assert.throws(() => h.service.transition(job.id, 'running'), /cannot move from completed/);

      const failing = createJob(h, { name: 'Failure path', queue: true });
      const failed = h.service.transition(failing.id, 'failed', { error: 'selector changed upstream' }, { actor: 'worker:discovery' });
      assert.equal(failed.status, 'failed');
      assert.equal(failed.error, 'selector changed upstream');
      assert.ok(failed.completedAt);
      const retry = h.service.transition(failing.id, 'queued');
      assert.equal(retry.status, 'queued');
      assert.equal(retry.error, null);
      assert.equal(retry.completedAt, null);

      const transitions = h.db.prepare(`SELECT actor,detail FROM device_events
        WHERE event_type='scrape.job.state' ORDER BY id`).all();
      assert.equal(transitions.length, 7);
      assert.ok(transitions.some(event => event.actor === 'worker:discovery' && event.detail.includes('queued->running')));
      assert.ok(transitions.some(event => event.detail.includes('running->completed')));
      assert.ok(transitions.some(event => event.detail.includes('queued->failed')));
    } finally { h.db.close(); }
  });

  test('ingests results idempotently, deduplicates globally across jobs, accumulates counters, and closes completed jobs', () => {
    const h = harness();
    try {
      const firstJob = createJob(h);
      const first = h.service.ingestResults(firstJob.id, [
        { resultType: 'profile', externalId: 'profile-001', username: '@AlphaLead', displayName: 'Alpha',
          profileUrl: 'https://www.tiktok.com/@alphalead', metrics: { followers: 12 }, metadata: { source: 'search' } },
        { resultType: 'profile', externalId: 'profile-001', username: 'alphalead', displayName: 'Alpha Updated',
          body: 'Updated biography', metrics: { followers: 13 }, metadata: { source: 'refresh' } },
        { resultType: 'post', sourceUrl: 'https://www.tiktok.com/@alphalead/video/77',
          username: 'AlphaLead', body: 'Poker table tour' },
        { resultType: 'not-real', externalId: 'bad-type' },
        { resultType: 'profile' },
        { resultType: 'profile', externalId: 'secret-bearing', username: 'bad_payload', metadata: { cookie: 'must-not-store' } }
      ], { actor: 'worker:discovery', cursor: 'page-2', progress: { pages: 1 } });

      assert.deepEqual(first.summary, {
        observed: 6, stored: 2, duplicates: 1, rejected: 3, linked: 2,
        errors: [
          { row: 4, error: 'Unknown scrape result type.' },
          { row: 5, error: 'Result requires an external id, source URL, or username.' },
          { row: 6, error: 'Result metadata cannot contain secret field "cookie".' }
        ]
      });
      assert.equal(first.job.status, 'running');
      assert.equal(first.job.cursor, 'page-2');
      assert.deepEqual(first.job.progress, { pages: 1 });
      assert.deepEqual(first.job.counts, { observed: 6, stored: 2, duplicates: 1, rejected: 3 });
      assert.equal(h.db.prepare('SELECT COUNT(*) count FROM scrape_results').get().count, 2);
      assert.equal(h.db.prepare('SELECT COUNT(*) count FROM scrape_job_results').get().count, 2);

      const updated = h.service.listResults({ jobId: firstJob.id, query: 'updated biography' });
      assert.equal(updated.total, 1);
      assert.equal(updated.items[0].username, 'alphalead');
      assert.equal(updated.items[0].displayName, 'Alpha Updated');
      assert.deepEqual(updated.items[0].metrics, { followers: 13 });
      assert.deepEqual(updated.items[0].metadata, { source: 'refresh' });

      const secondJob = createJob(h, { name: 'Second pass', targetType: 'profile', query: '@alphalead' });
      const second = h.service.ingestResults(secondJob.id, [
        { resultType: 'profile', externalId: 'profile-001', username: '@AlphaLead', metadata: { source: 'second-job' } },
        { resultType: 'comment', externalId: 'comment-901', parentExternalId: 'post-77', username: 'BuyerOne',
          body: 'Where can I order?', sourceUrl: 'https://www.tiktok.com/comment/comment-901' }
      ], { complete: true, progress: { pages: 1, done: true } });
      assert.deepEqual(second.summary, { observed: 2, stored: 1, duplicates: 1, rejected: 0, linked: 2, errors: [] });
      assert.equal(second.job.status, 'completed');
      assert.ok(second.job.startedAt);
      assert.ok(second.job.completedAt);
      assert.deepEqual(second.job.counts, { observed: 2, stored: 1, duplicates: 1, rejected: 0 });
      assert.equal(h.db.prepare('SELECT COUNT(*) count FROM scrape_results').get().count, 3);
      assert.equal(h.db.prepare('SELECT COUNT(*) count FROM scrape_job_results').get().count, 4);
      assert.throws(() => h.service.ingestResults(secondJob.id, []), /job is closed/);

      const finalFirst = h.service.ingestResults(firstJob.id, [
        { resultType: 'hashtag', externalId: 'hashtag-poker', body: '#poker', metrics: { views: 9000 } }
      ], { complete: true });
      assert.equal(finalFirst.job.status, 'completed');
      assert.deepEqual(finalFirst.job.counts, { observed: 7, stored: 3, duplicates: 1, rejected: 3 });

      const ingestEvents = h.db.prepare(`SELECT actor,detail FROM device_events
        WHERE event_type='scrape.results.ingested' ORDER BY id`).all();
      assert.equal(ingestEvents.length, 3);
      assert.match(ingestEvents[0].detail, /observed=6 stored=2 duplicates=1 rejected=3/);
    } finally { h.db.close(); }
  });

  test('lists and filters result projections without leaking unrelated jobs or lead state', () => {
    const h = harness();
    try {
      const tiktokJob = createJob(h);
      h.service.ingestResults(tiktokJob.id, [
        { resultType: 'profile', externalId: 'tt-profile', username: '@Target_User', displayName: 'Target Person',
          profileUrl: 'https://www.tiktok.com/@target_user', metadata: { email: 'not-a-secret@example.test' } },
        { resultType: 'comment', externalId: 'tt-comment', username: 'reply_guy', body: 'Interested in the blue item' },
        { resultType: 'post', externalId: 'tt-post', username: 'creator', body: 'Unrelated post' }
      ]);
      const instagramJob = createJob(h, {
        name: 'Instagram discovery', platform: 'instagram', targetType: 'hashtag', query: '#home',
        accountId: h.instagramAccountId
      });
      h.service.ingestResults(instagramJob.id, [
        { resultType: 'profile', externalId: 'ig-profile', username: 'target_user', displayName: 'Instagram Target' }
      ]);

      assert.equal(h.service.listResults().total, 4);
      assert.deepEqual(h.service.listResults({ jobId: tiktokJob.id }).items.map(item => item.platform),
        ['tiktok', 'tiktok', 'tiktok']);
      assert.equal(h.service.listResults({ platform: 'instagram' }).total, 1);
      assert.equal(h.service.listResults({ platform: 'tiktok', resultType: 'profile' }).total, 1);
      assert.equal(h.service.listResults({ query: 'TARGET_USER' }).total, 2);
      assert.equal(h.service.listResults({ query: 'blue item' }).items[0].externalId, 'tt-comment');
      assert.equal(h.service.listResults({ lead: 'yes' }).total, 0);
      assert.equal(h.service.listResults({ lead: 'no' }).total, 4);

      const paged = h.service.listResults({ limit: 2, offset: 1 });
      assert.equal(paged.total, 4);
      assert.equal(paged.items.length, 2);
      assert.equal(paged.limit, 2);
      assert.equal(paged.offset, 1);
      assert.equal(h.service.listResults({ limit: 5000 }).limit, 1000);
      assert.equal(h.service.listResults({ limit: 0, offset: -5 }).limit, 200);
      assert.equal(h.service.listResults({ limit: 0, offset: -5 }).offset, 0);
    } finally { h.db.close(); }
  });

  test('converts a discovery result into one normalized lead, filters the lead queue, and audits the actor', () => {
    const h = harness();
    try {
      const job = createJob(h);
      h.service.ingestResults(job.id, [
        { resultType: 'profile', externalId: 'lead-profile-1', username: '@Lead_One', displayName: 'Lead One' },
        { resultType: 'profile', externalId: 'lead-profile-2', username: 'lead_two', displayName: 'Lead Two' },
        { resultType: 'post', externalId: 'lead-post-3', username: 'lead_three', body: 'Possible buyer' }
      ]);
      const [one, two, three] = ['lead-profile-1', 'lead-profile-2', 'lead-post-3'].map(externalId =>
        h.db.prepare('SELECT id FROM scrape_results WHERE external_id=?').get(externalId));

      assert.throws(() => h.service.convertToLead('missing-result'), /does not exist/);
      assert.throws(() => h.service.convertToLead(three.id, { status: 'maybe', priority: 'normal' }), /status or priority/);
      assert.throws(() => h.service.convertToLead(three.id, { status: 'new', priority: 'critical' }), /status or priority/);
      assert.throws(() => h.service.convertToLead(three.id, { sourceJobId: 'missing-job' }), /source scrape job/);
      assert.throws(() => h.service.convertToLead(three.id, { tags: Array.from({ length: 51 }, (_, i) => `tag-${i}`) }),
        /tags are too large/);

      const converted = h.service.convertToLead(one.id, {
        status: 'reviewing', priority: 'urgent', stageKey: 'needs-reply', assignedOperator: 'casey',
        tags: ['Buyer', ' buyer ', 'Warm'], notes: 'Asked for pricing', sourceJobId: job.id
      }, { actor: 'tim' });
      assert.equal(converted.id, one.id);
      assert.deepEqual(converted.lead, {
        id: converted.lead.id,
        status: 'reviewing',
        priority: 'urgent',
        stageKey: 'needs-reply',
        assignedOperator: 'casey'
      });
      assert.throws(() => h.service.convertToLead(one.id), /already a lead/);
      h.service.convertToLead(two.id, { status: 'qualified', priority: 'low', tags: ['later'] }, { actor: 'casey' });

      const leads = h.service.listLeads();
      assert.equal(leads.length, 2);
      assert.equal(leads[0].priority, 'urgent');
      assert.equal(leads[0].username, '@Lead_One');
      assert.deepEqual(leads[0].tags, ['buyer', 'warm']);
      assert.equal(leads[0].notes, 'Asked for pricing');
      assert.equal(leads[0].sourceJobId, job.id);
      assert.equal(h.service.listLeads({ status: 'qualified' }).length, 1);
      assert.equal(h.service.listLeads({ platform: 'instagram' }).length, 0);
      assert.equal(h.service.listResults({ lead: 'yes' }).total, 2);
      assert.equal(h.service.listResults({ lead: 'no' }).total, 1);

      const summary = h.service.summary();
      assert.equal(summary.results.total, 3);
      assert.equal(summary.leads.total, 2);
      assert.deepEqual(summary.leads.byStatus, { qualified: 1, reviewing: 1 });

      const events = h.db.prepare(`SELECT actor,result,detail FROM device_events
        WHERE event_type='discovery.lead.created' ORDER BY id`).all();
      assert.equal(events.length, 2);
      assert.equal(events[0].actor, 'tim');
      assert.equal(events[0].result, 'ok');
      assert.match(events[0].detail, new RegExp(`result=${one.id} platform=tiktok`));
    } finally { h.db.close(); }
  });
});
