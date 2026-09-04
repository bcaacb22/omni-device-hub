const SECRET_KEY = /(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|session(?:id|_id|key|data)?|credential|totp|2fa|proxy[_-]?(?:pass|password))/i;
const SECRET_TEXT = /(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|totp|2fa)\s*[:=]/i;
const CLOSED_STATES = new Set(['completed', 'cancelled']);

const cleanActor = value => String(value || 'operator').trim().slice(0, 120) || 'operator';

function inspectForSecrets(value, label = 'Input', depth = 0, seen = new Set()) {
  if (depth > 10) throw new Error(`${label} is nested too deeply.`);
  if (value == null || typeof value !== 'object') return;
  if (seen.has(value)) throw new Error(`${label} cannot contain circular data.`);
  seen.add(value);
  if (Array.isArray(value)) {
    for (const entry of value) inspectForSecrets(entry, label, depth + 1, seen);
  } else {
    for (const [key, entry] of Object.entries(value)) {
      if (SECRET_KEY.test(key)) throw new Error(`${label} cannot contain secret field "${key}".`);
      inspectForSecrets(entry, label, depth + 1, seen);
    }
  }
  seen.delete(value);
}

function assertSafeQuery(query) {
  const text = String(query || '');
  if (SECRET_TEXT.test(text) || /:\/\/[^/\s:@]+:[^/@\s]+@/i.test(text)) {
    throw new Error('Discovery queries cannot contain credentials or secret parameters.');
  }
}

function safeError(error) {
  let message = String(error?.message || error || 'Discovery execution failed.').slice(0, 2000);
  message = message
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
    .replace(/((?:password|passwd|secret|token|api[_-]?key|authorization|cookie|totp|2fa)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+:[^/@\s]+@/gi, '$1[redacted]@');
  return message || 'Discovery execution failed.';
}

function normalizeHandle(value) {
  const handle = String(value || '').trim().replace(/^@+/, '').toLowerCase();
  if (!handle || handle.length > 100 || !/^[a-z0-9._-]+$/.test(handle)) return null;
  return handle;
}

function parseSeed(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  let handle = null;
  let sourceUrl = null;
  if (/^https?:\/\//i.test(raw)) {
    let url;
    try { url = new URL(raw); } catch { return null; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) throw new Error('Seed URL cannot contain credentials.');
    for (const key of url.searchParams.keys()) {
      if (SECRET_KEY.test(key)) throw new Error(`Seed URL cannot contain secret parameter "${key}".`);
    }
    const segments = url.pathname.split('/').map(part => decodeURIComponent(part).trim()).filter(Boolean);
    handle = segments.reverse().find(part => part !== 'profile' && part !== 'user' && part !== 'users') || null;
    sourceUrl = `${url.origin}${url.pathname}`;
  } else {
    handle = raw;
  }
  const username = normalizeHandle(handle);
  if (!username) return null;
  return { username, sourceUrl };
}

export function parseSeedList(query, { maxResults = 100000 } = {}) {
  assertSafeQuery(query);
  const limit = Math.max(0, Number(maxResults) || 0);
  const found = new Map();
  for (const value of String(query || '').split(/[\n,;]+/)) {
    const seed = parseSeed(value);
    if (!seed || found.has(seed.username)) continue;
    found.set(seed.username, {
      resultType: 'profile',
      externalId: `profile:${seed.username}`,
      username: seed.username,
      profileUrl: seed.sourceUrl,
      sourceUrl: seed.sourceUrl,
      metadata: { discoverySource: 'seed_list' }
    });
    if (found.size >= limit) break;
  }
  return [...found.values()];
}

function adapterEntries(adapters) {
  const entries = [];
  const source = adapters instanceof Map ? [...adapters.entries()] : Object.entries(adapters || {});
  for (const [key, value] of source) {
    if (typeof value === 'function') {
      const [platform, target = '*'] = String(key).split(':');
      entries.push({ platform, target });
      continue;
    }
    if (!value || typeof value !== 'object') continue;
    if (typeof value.run === 'function') entries.push({ platform: key, target: '*' });
    for (const [target, handler] of Object.entries(value)) {
      if (target !== 'run' && typeof handler === 'function') entries.push({ platform: key, target });
    }
  }
  return entries.sort((a, b) => `${a.platform}:${a.target}`.localeCompare(`${b.platform}:${b.target}`));
}

function findAdapter(adapters, job) {
  const keyed = adapters instanceof Map ? adapters.get(`${job.platform}:${job.targetType}`) : adapters?.[`${job.platform}:${job.targetType}`];
  if (typeof keyed === 'function') return keyed;
  const platform = adapters instanceof Map ? adapters.get(job.platform) : adapters?.[job.platform];
  if (typeof platform === 'function') return platform;
  if (typeof platform?.[job.targetType] === 'function') return platform[job.targetType].bind(platform);
  if (typeof platform?.run === 'function') return platform.run.bind(platform);
  return null;
}

function normalizeAdapterResponse(value) {
  inspectForSecrets(value, 'Adapter response');
  if (Array.isArray(value)) return { results: value, cursor: null, progress: null };
  if (!value || typeof value !== 'object' || !Array.isArray(value.results)) {
    throw new Error('Discovery adapter must return an array or an object with a results array.');
  }
  return {
    results: value.results,
    cursor: value.cursor == null ? null : String(value.cursor).slice(0, 2000),
    progress: value.progress == null ? null : value.progress
  };
}

export function createDiscoveryRunner({ scraping, adapters = {}, authorize = null } = {}) {
  if (!scraping || typeof scraping.getJob !== 'function' || typeof scraping.transition !== 'function' ||
      typeof scraping.ingestResults !== 'function' || typeof scraping.createJob !== 'function') {
    throw new Error('Discovery runner requires a scraping service.');
  }
  const inFlight = new Map();

  function createJob(values, options = {}) {
    inspectForSecrets(values, 'Discovery job');
    assertSafeQuery(values?.query);
    return scraping.createJob(values, options);
  }

  function moveToRunning(jobId, actor) {
    let job = scraping.getJob(jobId);
    if (CLOSED_STATES.has(job.status)) throw new Error(`Discovery job is already ${job.status}.`);
    if (['draft', 'failed', 'paused'].includes(job.status)) job = scraping.transition(job.id, 'queued', {}, { actor });
    if (job.status === 'queued') job = scraping.transition(job.id, 'running', {}, { actor });
    if (job.status !== 'running') throw new Error(`Discovery job cannot execute from ${job.status}.`);
    return job;
  }

  async function execute(jobId, { actor: rawActor = 'operator' } = {}) {
    const actor = cleanActor(rawActor);
    let job;
    try {
      job = moveToRunning(jobId, actor);
      assertSafeQuery(job.query);
      inspectForSecrets(job.config, 'Discovery job config');
      const remaining = Math.max(0, job.maxResults - job.counts.observed);
      let response;
      if (job.targetType === 'seed_list') {
        const results = parseSeedList(job.query, { maxResults: remaining });
        if (!results.length && remaining > 0) throw new Error('Seed list did not contain any valid handles or profile URLs.');
        response = { results, cursor: null, progress: { source: 'seed_list', parsed: results.length } };
      } else {
        if (!job.accountId || !job.deviceId || !job.proxyId) {
          throw new Error('Live discovery requires an account, ReDroid device, and proxy binding.');
        }
        const adapter = findAdapter(adapters, job);
        if (!adapter) throw new Error(`No ${job.platform} adapter is available for ${job.targetType}.`);
        if (typeof authorize !== 'function') throw new Error('Live discovery authorization is not configured.');
        const authorization = await authorize(job, actor);
        if (authorization === false || authorization?.authorized === false || authorization?.ok === false) {
          throw new Error(String(authorization?.reason || 'Live discovery authorization was denied.'));
        }
        response = normalizeAdapterResponse(await adapter({ job, actor, limit: remaining }));
      }
      inspectForSecrets(response, 'Discovery output');
      const allResults = response.results || [];
      const results = allResults.slice(0, remaining);
      const progress = {
        ...(response.progress || {}),
        returned: allResults.length,
        accepted: results.length,
        truncated: Math.max(0, allResults.length - results.length)
      };
      return scraping.ingestResults(job.id, results, {
        actor: `system:discovery:${actor}`,
        cursor: response.cursor,
        progress,
        complete: true
      });
    } catch (error) {
      if (job) {
        const current = scraping.getJob(job.id);
        if (current.status === 'queued' || current.status === 'running') {
          scraping.transition(current.id, 'failed', { error: safeError(error) }, { actor });
        }
      }
      const sanitized = safeError(error);
      const exposed = new Error(sanitized, { cause: error });
      exposed.code = error?.code || 'DISCOVERY_EXECUTION_FAILED';
      throw exposed;
    }
  }

  function run(jobId, options = {}) {
    const id = String(jobId || '').trim();
    if (!id) return Promise.reject(new Error('Choose a discovery job.'));
    if (inFlight.has(id)) return inFlight.get(id);
    const promise = execute(id, options).finally(() => {
      if (inFlight.get(id) === promise) inFlight.delete(id);
    });
    inFlight.set(id, promise);
    return promise;
  }

  async function createAndRun(values, options = {}) {
    const job = createJob(values, options);
    return run(job.id, options);
  }

  function status(jobId = null) {
    const availableAdapters = adapterEntries(adapters);
    if (!jobId) return {
      inFlight: [...inFlight.keys()],
      availableAdapters,
      builtInTargets: [{ target: 'seed_list', bindingRequired: false }],
      externalBindingRequired: ['accountId', 'deviceId', 'proxyId'],
      authorizationConfigured: typeof authorize === 'function'
    };
    const job = scraping.getJob(jobId);
    return {
      job,
      inFlight: inFlight.has(job.id),
      adapterAvailable: job.targetType === 'seed_list' || Boolean(findAdapter(adapters, job)),
      authorizationConfigured: job.targetType === 'seed_list' || typeof authorize === 'function',
      bindingComplete: job.targetType === 'seed_list' || Boolean(job.accountId && job.deviceId && job.proxyId)
    };
  }

  return { createJob, createAndRun, run, status };
}
