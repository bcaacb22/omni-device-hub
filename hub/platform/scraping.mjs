import { createHash, randomUUID } from 'node:crypto';
import { transaction } from '../storage/db.mjs';

const PLATFORMS = new Set(['tiktok', 'instagram', 'facebook', 'snapchat', 'telegram', 'discord']);
const TARGETS = new Set(['profile', 'keyword', 'hashtag', 'post', 'comments', 'followers', 'following', 'seed_list']);
const RESULT_TYPES = new Set(['profile', 'post', 'comment', 'hashtag', 'sound']);
const JOB_STATUSES = new Set(['draft', 'queued', 'running', 'paused', 'completed', 'failed', 'cancelled']);
const LEAD_STATUSES = new Set(['new', 'reviewing', 'qualified', 'suppressed', 'converted']);
const PRIORITIES = new Set(['low', 'normal', 'high', 'urgent']);
const SENSITIVE_KEY = /(?:password|passwd|secret|token|cookie|session(?:id|_id|key|data)?|authorization|credential|totp|2fa|proxy[_-]?pass)/i;
const TRANSITIONS = {
  draft: new Set(['queued', 'cancelled']),
  queued: new Set(['running', 'paused', 'failed', 'cancelled']),
  running: new Set(['paused', 'completed', 'failed', 'cancelled']),
  paused: new Set(['queued', 'running', 'cancelled']),
  failed: new Set(['queued', 'cancelled']),
  completed: new Set(), cancelled: new Set()
};

const cleanText = (value, max = 500) => {
  const text = String(value ?? '').trim();
  if (text.length > max) throw new Error(`Text exceeds ${max} characters.`);
  return text || null;
};
const normalizeUsername = value => String(value || '').trim().replace(/^@+/, '').toLowerCase() || null;
const parseJson = (value, fallback) => { try { return JSON.parse(value || ''); } catch { return fallback; } };
const json = value => JSON.stringify(value && typeof value === 'object' ? value : {});
const jsonArray = value => JSON.stringify(Array.isArray(value) ? value : []);
const stampOf = clock => clock().toISOString();
const cleanStructured = (value, label, maxBytes = 65536) => {
  if (value == null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  const visit = (item, depth = 0) => {
    if (depth > 8) throw new Error(`${label} is nested too deeply.`);
    if (item == null || typeof item === 'boolean' || typeof item === 'number') return item;
    if (typeof item === 'string') return item.slice(0, 10000);
    if (Array.isArray(item)) return item.slice(0, 1000).map(entry => visit(entry, depth + 1));
    if (typeof item !== 'object') return null;
    const output = {};
    for (const [key, entry] of Object.entries(item)) {
      if (SENSITIVE_KEY.test(key)) throw new Error(`${label} cannot contain secret field "${key}".`);
      output[String(key).slice(0, 200)] = visit(entry, depth + 1);
    }
    return output;
  };
  const cleaned = visit(value);
  if (Buffer.byteLength(JSON.stringify(cleaned)) > maxBytes) throw new Error(`${label} is too large.`);
  return cleaned;
};
const optionalId = (value, label) => {
  if (value == null || value === '') return null;
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new Error(`${label} must be a positive integer.`);
  return id;
};
const stableResultId = (platform, type, externalId) => `result-${createHash('sha256')
  .update(`${platform}:${type}:${externalId}`).digest('hex').slice(0, 40)}`;

function publicJob(row) {
  return row ? {
    id: row.id, name: row.name, platform: row.platform, targetType: row.target_type, query: row.query,
    accountId: row.account_id, deviceId: row.device_id, proxyId: row.proxy_id, status: row.status,
    scheduleAt: row.schedule_at, cursor: row.cursor, maxResults: row.max_results,
    counts: { observed: row.observed_count, stored: row.stored_count, duplicates: row.duplicate_count, rejected: row.rejected_count },
    config: parseJson(row.config_json, {}), progress: parseJson(row.progress_json, {}), error: row.error_detail,
    actor: row.actor, startedAt: row.started_at, completedAt: row.completed_at,
    createdAt: row.created_at, updatedAt: row.updated_at
  } : null;
}

function publicResult(row) {
  return row ? {
    id: row.id, platform: row.platform, resultType: row.result_type, externalId: row.external_id,
    parentExternalId: row.parent_external_id, username: row.username, displayName: row.display_name,
    profileUrl: row.profile_url, sourceUrl: row.source_url, body: row.body, avatarUrl: row.avatar_url,
    metrics: parseJson(row.metrics_json, {}), metadata: parseJson(row.metadata_json, {}),
    firstSeenAt: row.first_seen_at, lastSeenAt: row.last_seen_at,
    lead: row.lead_id ? { id: row.lead_id, status: row.lead_status, priority: row.lead_priority,
      stageKey: row.lead_stage_key, assignedOperator: row.lead_assigned_operator } : null
  } : null;
}

export function createScrapingService({ db, clock = () => new Date() }) {
  const findJob = id => db.prepare('SELECT * FROM scrape_jobs WHERE id = ?').get(String(id || ''));
  const requireJob = id => {
    const row = findJob(id);
    if (!row) throw new Error('That scrape job does not exist.');
    return row;
  };

  function createJob(values, { actor = 'operator' } = {}) {
    const platform = String(values.platform || '').trim().toLowerCase();
    const targetType = String(values.targetType || '').trim().toLowerCase();
    const name = cleanText(values.name, 120);
    const query = cleanText(values.query, 1000);
    if (!PLATFORMS.has(platform)) throw new Error('Choose a supported platform.');
    if (!TARGETS.has(targetType)) throw new Error('Choose a supported scrape target.');
    if (!name) throw new Error('Name the scrape job.');
    if (!query) throw new Error('Enter a profile, keyword, hashtag, post, or seed list.');
    const maxResults = Number(values.maxResults ?? 100);
    if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 100000) throw new Error('Maximum results must be between 1 and 100,000.');
    const accountId = optionalId(values.accountId, 'Account id');
    const deviceId = optionalId(values.deviceId, 'Device id');
    const proxyId = optionalId(values.proxyId, 'Proxy id');
    if (accountId) {
      const account = db.prepare('SELECT platform FROM platform_accounts WHERE id = ?').get(accountId);
      if (!account || account.platform !== platform) throw new Error('The execution account does not match this platform.');
    }
    if (deviceId && !db.prepare("SELECT 1 FROM devices WHERE id = ? AND provider = 'redroid' AND status != 'retired'").get(deviceId)) {
      throw new Error('Choose an active ReDroid device.');
    }
    if (proxyId && !db.prepare('SELECT 1 FROM proxies WHERE id = ?').get(proxyId)) throw new Error('Choose a registered proxy.');
    const scheduleAt = values.scheduleAt ? new Date(values.scheduleAt) : null;
    if (scheduleAt && !Number.isFinite(scheduleAt.getTime())) throw new Error('The scrape schedule is invalid.');
    const id = randomUUID();
    const stamp = stampOf(clock);
    db.prepare(`INSERT INTO scrape_jobs
      (id,name,platform,target_type,query,account_id,device_id,proxy_id,status,schedule_at,max_results,
       config_json,progress_json,actor,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, name, platform, targetType, query, accountId, deviceId, proxyId,
        values.queue === true ? 'queued' : 'draft', scheduleAt?.toISOString() || null, maxResults,
        json(cleanStructured(values.config, 'Job config')), '{}', actor, stamp, stamp);
    db.prepare(`INSERT INTO device_events (actor,event_type,result,detail,created_at)
      VALUES (?,'scrape.job.created','ok',?,?)`).run(actor, `job=${id} platform=${platform} target=${targetType}`, stamp);
    return publicJob(findJob(id));
  }

  function listJobs({ platform = null, status = null } = {}) {
    const where = [];
    const params = [];
    if (platform) {
      const normalized = String(platform).toLowerCase();
      if (!PLATFORMS.has(normalized)) throw new Error('Choose a supported platform.');
      where.push('platform = ?'); params.push(normalized);
    }
    if (status) {
      const normalized = String(status).toLowerCase();
      if (!JOB_STATUSES.has(normalized)) throw new Error('Choose a supported scrape job state.');
      where.push('status = ?'); params.push(normalized);
    }
    const rows = db.prepare(`SELECT * FROM scrape_jobs ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY created_at DESC LIMIT 500`).all(...params);
    const counts = db.prepare(`SELECT status, COUNT(*) count FROM scrape_jobs GROUP BY status`).all();
    return { items: rows.map(publicJob), counts: Object.fromEntries(counts.map(row => [row.status, row.count])) };
  }

  function getJob(id) { return publicJob(requireJob(id)); }

  function transition(id, status, values = {}, { actor = 'operator' } = {}) {
    const current = requireJob(id);
    const next = String(status || '').toLowerCase();
    if (!JOB_STATUSES.has(next) || !TRANSITIONS[current.status]?.has(next)) {
      throw new Error(`Scrape job cannot move from ${current.status} to ${next || 'that state'}.`);
    }
    const stamp = stampOf(clock);
    const startedAt = next === 'running' ? (current.started_at || stamp) : current.started_at;
    const completedAt = ['completed', 'failed', 'cancelled'].includes(next) ? stamp : null;
    const error = next === 'failed' ? cleanText(values.error, 2000) : null;
    db.prepare(`UPDATE scrape_jobs SET status=?,cursor=COALESCE(?,cursor),progress_json=?,error_detail=?,
      started_at=?,completed_at=?,updated_at=? WHERE id=?`).run(next, values.cursor ?? null,
        values.progress === undefined ? current.progress_json : json(cleanStructured(values.progress, 'Job progress', 32768)), error,
        startedAt, completedAt, stamp, current.id);
    db.prepare(`INSERT INTO device_events (actor,event_type,result,detail,created_at)
      VALUES (?,'scrape.job.state','ok',?,?)`).run(actor, `job=${current.id} ${current.status}->${next}`, stamp);
    return publicJob(findJob(current.id));
  }

  function cleanResult(source, platform) {
    const resultType = String(source.resultType || 'profile').trim().toLowerCase();
    if (!RESULT_TYPES.has(resultType)) throw new Error('Unknown scrape result type.');
    const username = cleanText(source.username, 200);
    const sourceUrl = cleanText(source.sourceUrl, 2000);
    let externalId = cleanText(source.externalId, 500);
    if (!externalId) {
      const identity = sourceUrl || normalizeUsername(username);
      if (!identity) throw new Error('Result requires an external id, source URL, or username.');
      externalId = `derived-${createHash('sha256').update(`${resultType}:${identity}`).digest('hex').slice(0, 32)}`;
    }
    return {
      platform, resultType, externalId,
      parentExternalId: cleanText(source.parentExternalId, 500), username,
      usernameNormalized: normalizeUsername(username), displayName: cleanText(source.displayName, 300),
      profileUrl: cleanText(source.profileUrl, 2000), sourceUrl, body: cleanText(source.body, 20000),
      avatarUrl: cleanText(source.avatarUrl, 2000),
      metrics: cleanStructured(source.metrics, 'Result metrics'),
      metadata: cleanStructured(source.metadata, 'Result metadata')
    };
  }

  function ingestResults(id, rows, { actor = 'system:scraper', cursor = null, complete = false, progress = null } = {}) {
    const job = requireJob(id);
    if (['completed', 'cancelled'].includes(job.status)) throw new Error('That scrape job is closed.');
    if (!Array.isArray(rows) || rows.length > 10000) throw new Error('Scrape result batch must contain at most 10,000 rows.');
    if (job.observed_count + rows.length > job.max_results) {
      throw new Error(`This batch exceeds the job maximum of ${job.max_results.toLocaleString()} results.`);
    }
    const stamp = stampOf(clock);
    const summary = { observed: rows.length, stored: 0, duplicates: 0, rejected: 0, linked: 0, errors: [] };
    const find = db.prepare('SELECT id FROM scrape_results WHERE platform=? AND result_type=? AND external_id=?');
    const insert = db.prepare(`INSERT INTO scrape_results
      (id,platform,result_type,external_id,parent_external_id,username,username_normalized,display_name,
       profile_url,source_url,body,avatar_url,metrics_json,metadata_json,first_seen_at,last_seen_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const update = db.prepare(`UPDATE scrape_results SET parent_external_id=COALESCE(?,parent_external_id),
      username=COALESCE(?,username),username_normalized=COALESCE(?,username_normalized),
      display_name=COALESCE(?,display_name),profile_url=COALESCE(?,profile_url),source_url=COALESCE(?,source_url),
      body=COALESCE(?,body),avatar_url=COALESCE(?,avatar_url),metrics_json=?,metadata_json=?,last_seen_at=?,updated_at=? WHERE id=?`);
    const link = db.prepare('INSERT OR IGNORE INTO scrape_job_results (job_id,result_id,discovered_at) VALUES (?,?,?)');
    transaction(db, () => {
      for (let index = 0; index < rows.length; index++) {
        try {
          const item = cleanResult(rows[index], job.platform);
          const existing = find.get(item.platform, item.resultType, item.externalId);
          let resultId;
          if (existing) {
            resultId = existing.id;
            update.run(item.parentExternalId, item.username, item.usernameNormalized, item.displayName,
              item.profileUrl, item.sourceUrl, item.body, item.avatarUrl, json(item.metrics), json(item.metadata), stamp, stamp, resultId);
            summary.duplicates += 1;
          } else {
            resultId = stableResultId(item.platform, item.resultType, item.externalId);
            insert.run(resultId, item.platform, item.resultType, item.externalId, item.parentExternalId,
              item.username, item.usernameNormalized, item.displayName, item.profileUrl, item.sourceUrl,
              item.body, item.avatarUrl, json(item.metrics), json(item.metadata), stamp, stamp, stamp, stamp);
            summary.stored += 1;
          }
          if (link.run(job.id, resultId, stamp).changes) summary.linked += 1;
        } catch (error) {
          summary.rejected += 1;
          if (summary.errors.length < 25) summary.errors.push({ row: index + 1, error: error.message });
        }
      }
      const status = complete ? 'completed' : (job.status === 'draft' || job.status === 'queued' ? 'running' : job.status);
      db.prepare(`UPDATE scrape_jobs SET status=?,cursor=?,observed_count=observed_count+?,stored_count=stored_count+?,
        duplicate_count=duplicate_count+?,rejected_count=rejected_count+?,progress_json=?,started_at=COALESCE(started_at,?),
        completed_at=?,updated_at=? WHERE id=?`).run(status, cursor, summary.observed, summary.stored,
          summary.duplicates, summary.rejected,
          progress === null ? job.progress_json : json(cleanStructured(progress, 'Job progress', 32768)), stamp,
          complete ? stamp : null, stamp, job.id);
      db.prepare(`INSERT INTO device_events (actor,event_type,result,detail,created_at)
        VALUES (?,'scrape.results.ingested','ok',?,?)`).run(actor,
          `job=${job.id} observed=${summary.observed} stored=${summary.stored} duplicates=${summary.duplicates} rejected=${summary.rejected}`, stamp);
    });
    return { job: publicJob(findJob(job.id)), summary };
  }

  function listResults({ jobId = null, platform = null, resultType = null, query = null, lead = null, limit = 200, offset = 0 } = {}) {
    const where = [];
    const params = [];
    let join = '';
    if (jobId) { join = 'JOIN scrape_job_results jr ON jr.result_id = r.id'; where.push('jr.job_id = ?'); params.push(String(jobId)); }
    if (platform) { where.push('r.platform = ?'); params.push(String(platform).toLowerCase()); }
    if (resultType) { where.push('r.result_type = ?'); params.push(String(resultType).toLowerCase()); }
    if (query) { where.push(`(LOWER(r.external_id) LIKE ? OR r.username_normalized LIKE ? OR LOWER(r.display_name) LIKE ? OR LOWER(r.body) LIKE ? OR LOWER(r.source_url) LIKE ?)`);
      const like = `%${String(query).trim().toLowerCase()}%`; params.push(like, like, like, like, like); }
    if (lead === 'yes') where.push('l.id IS NOT NULL');
    if (lead === 'no') where.push('l.id IS NULL');
    const cleanLimit = Math.min(1000, Math.max(1, Number(limit) || 200));
    const cleanOffset = Math.max(0, Number(offset) || 0);
    const base = `FROM scrape_results r ${join} LEFT JOIN discovery_leads l ON l.result_id=r.id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;
    const total = db.prepare(`SELECT COUNT(DISTINCT r.id) count ${base}`).get(...params).count;
    const rows = db.prepare(`SELECT DISTINCT r.*,l.id lead_id,l.status lead_status,l.priority lead_priority,
      l.stage_key lead_stage_key,l.assigned_operator lead_assigned_operator ${base}
      ORDER BY r.last_seen_at DESC LIMIT ? OFFSET ?`).all(...params, cleanLimit, cleanOffset);
    return { items: rows.map(publicResult), total, limit: cleanLimit, offset: cleanOffset };
  }

  function convertToLead(resultId, values = {}, { actor = 'operator' } = {}) {
    const result = db.prepare('SELECT * FROM scrape_results WHERE id=?').get(String(resultId || ''));
    if (!result) throw new Error('That scrape result does not exist.');
    const existing = db.prepare('SELECT * FROM discovery_leads WHERE result_id=?').get(result.id);
    if (existing) throw new Error('That discovery is already a lead.');
    const status = String(values.status || 'new').toLowerCase();
    const priority = String(values.priority || 'normal').toLowerCase();
    if (!LEAD_STATUSES.has(status) || !PRIORITIES.has(priority)) throw new Error('Lead status or priority is invalid.');
    const sourceJobId = values.sourceJobId ? String(values.sourceJobId) : null;
    if (sourceJobId && !findJob(sourceJobId)) throw new Error('The source scrape job does not exist.');
    const id = randomUUID();
    const stamp = stampOf(clock);
    const tags = [...new Set((Array.isArray(values.tags) ? values.tags : []).map(value => String(value).trim().toLowerCase()).filter(Boolean))];
    if (tags.length > 50 || tags.some(tag => tag.length > 80)) throw new Error('Lead tags are too large.');
    db.prepare(`INSERT INTO discovery_leads
      (id,result_id,platform,username,display_name,status,priority,stage_key,assigned_operator,tags_json,notes,source_job_id,actor,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, result.id, result.platform, result.username, result.display_name,
        status, priority, cleanText(values.stageKey, 100), cleanText(values.assignedOperator, 100), jsonArray(tags),
        cleanText(values.notes, 4000), sourceJobId, actor, stamp, stamp);
    db.prepare(`INSERT INTO device_events (actor,event_type,result,detail,created_at)
      VALUES (?,'discovery.lead.created','ok',?,?)`).run(actor, `lead=${id} result=${result.id} platform=${result.platform}`, stamp);
    return publicResult(db.prepare(`SELECT r.*,l.id lead_id,l.status lead_status,l.priority lead_priority,
      l.stage_key lead_stage_key,l.assigned_operator lead_assigned_operator
      FROM scrape_results r LEFT JOIN discovery_leads l ON l.result_id=r.id WHERE r.id=?`).get(result.id));
  }

  function listLeads({ status = null, platform = null } = {}) {
    const where = [];
    const params = [];
    if (status) { where.push('l.status=?'); params.push(String(status).toLowerCase()); }
    if (platform) { where.push('l.platform=?'); params.push(String(platform).toLowerCase()); }
    return db.prepare(`SELECT l.*,r.external_id,r.source_url,r.profile_url,r.avatar_url,r.metrics_json
      FROM discovery_leads l JOIN scrape_results r ON r.id=l.result_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY
      CASE l.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,l.created_at DESC LIMIT 1000`)
      .all(...params).map(row => ({ id: row.id, resultId: row.result_id, platform: row.platform,
        username: row.username, displayName: row.display_name, status: row.status, priority: row.priority,
        stageKey: row.stage_key, assignedOperator: row.assigned_operator, tags: parseJson(row.tags_json, []),
        notes: row.notes, sourceJobId: row.source_job_id, sourceUrl: row.source_url, profileUrl: row.profile_url,
        metrics: parseJson(row.metrics_json, {}), createdAt: row.created_at, updatedAt: row.updated_at }));
  }

  function summary() {
    const jobCounts = Object.fromEntries(db.prepare('SELECT status,COUNT(*) count FROM scrape_jobs GROUP BY status')
      .all().map(row => [row.status, row.count]));
    const resultCounts = db.prepare(`SELECT platform,result_type,COUNT(*) count
      FROM scrape_results GROUP BY platform,result_type ORDER BY platform,result_type`).all();
    const leadCounts = Object.fromEntries(db.prepare('SELECT status,COUNT(*) count FROM discovery_leads GROUP BY status')
      .all().map(row => [row.status, row.count]));
    return {
      jobs: jobCounts,
      results: {
        total: resultCounts.reduce((sum, row) => sum + row.count, 0),
        byPlatformAndType: resultCounts.map(row => ({ platform: row.platform, resultType: row.result_type, count: row.count }))
      },
      leads: { total: Object.values(leadCounts).reduce((sum, count) => sum + count, 0), byStatus: leadCounts }
    };
  }

  return { createJob, listJobs, getJob, transition, ingestResults, listResults, convertToLead, listLeads, summary };
}
