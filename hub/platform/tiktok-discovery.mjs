// TikTok discovery adapter for the platform-neutral discovery runner.
//
// The adapter never touches Android itself. It translates a bound discovery job
// into one bounded request for the native TikTok worker (which drives the real
// TikTok app on the assigned ReDroid device through the lockdown-safe ADB
// bridge) and normalizes the worker's evidence into discovery results.
//
// Hard limits live here, not in the UI, so a job cannot ask the device for more
// than one bounded pass. The worker is read-only on the platform: it opens the
// seed profile, opens its follower list, scrolls, and leaves. It must prove that
// the seed's follow state did not change, or the run is rejected.

import { parseSeedList } from './discovery-runner.mjs';

export const DEFAULT_RUN_CAP = 100;      // followers accepted per run
export const DEFAULT_SCROLL_CAP = 25;    // list scrolls per run
export const MAX_RUN_CAP = 500;
export const MAX_SCROLL_CAP = 100;

const HANDLE = /^[a-z0-9._]{2,24}$/;
const normalizeHandle = value => String(value || '').trim().replace(/^@+/, '').toLowerCase();

function boundedInteger(value, fallback, max) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) return fallback;
  return Math.min(number, max);
}

export function seedFromJob(job) {
  const seeds = parseSeedList(job?.query, { maxResults: 2 });
  if (seeds.length !== 1) {
    throw new Error('Follower discovery needs exactly one TikTok profile handle or profile URL as its query.');
  }
  const seed = seeds[0].username;
  if (!HANDLE.test(seed)) throw new Error('That TikTok handle is not valid.');
  return seed;
}

export function normalizeFollowerRows(rows, seed) {
  const seen = new Set([seed]);
  const output = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    const username = normalizeHandle(row.username);
    if (!HANDLE.test(username) || seen.has(username)) continue;
    seen.add(username);
    const displayName = String(row.displayName || '').trim().slice(0, 300) || null;
    output.push({ username, displayName });
  }
  return output;
}

export function createTikTokDiscoveryAdapter({ callWorker, runCap = DEFAULT_RUN_CAP, scrollCap = DEFAULT_SCROLL_CAP } = {}) {
  if (typeof callWorker !== 'function') throw new Error('TikTok discovery requires the native TikTok worker.');
  const maxPerRun = boundedInteger(runCap, DEFAULT_RUN_CAP, MAX_RUN_CAP);
  const maxScrolls = boundedInteger(scrollCap, DEFAULT_SCROLL_CAP, MAX_SCROLL_CAP);

  async function followers({ job, actor = 'operator', limit } = {}) {
    if (!job || job.platform !== 'tiktok') throw new Error('This adapter only serves TikTok jobs.');
    if (job.targetType !== 'followers') throw new Error('This adapter only collects followers.');
    const deviceId = Number(job.deviceId);
    if (!Number.isInteger(deviceId) || deviceId <= 0) throw new Error('Follower discovery requires a bound ReDroid device.');
    const seed = seedFromJob(job);
    const requested = boundedInteger(limit, maxPerRun, maxPerRun);
    const configCap = boundedInteger(job.config?.perRunLimit, requested, requested);
    const bounded = Math.min(requested, configCap, maxPerRun);

    const evidence = await callWorker({
      action: 'followers',
      deviceId,
      seedUsername: seed,
      limit: bounded,
      maxScrolls
    });
    if (!evidence || typeof evidence !== 'object' || !Array.isArray(evidence.followers)) {
      throw new Error('The native TikTok worker did not return a follower list.');
    }
    if (evidence.seedUsername !== seed) throw new Error('The native TikTok worker scraped a different profile than requested.');
    if (evidence.sideEffects !== 'none') throw new Error('The native TikTok worker did not certify a side-effect-free run.');
    if (!evidence.followStateBefore || evidence.followStateBefore !== evidence.followStateAfter) {
      throw new Error(`Follower discovery was rejected: the seed follow state changed (${evidence.followStateBefore || 'unknown'} → ${evidence.followStateAfter || 'unknown'}).`);
    }

    const rows = normalizeFollowerRows(evidence.followers, seed).slice(0, bounded);
    const observedAt = new Date().toISOString();
    const results = rows.map((row, index) => ({
      resultType: 'profile',
      externalId: `profile:${row.username}`,
      username: row.username,
      displayName: row.displayName,
      profileUrl: `https://www.tiktok.com/@${row.username}`,
      sourceUrl: `https://www.tiktok.com/@${seed}`,
      metadata: {
        discoverySource: 'tiktok_followers',
        seedUsername: seed,
        deviceId,
        observedRank: index + 1,
        observedAt,
        actor: String(actor || 'operator').slice(0, 120)
      }
    }));
    const scrolls = Number(evidence.scrolls) || 0;
    const exhausted = evidence.exhausted === true;
    return {
      results,
      cursor: JSON.stringify({ seed, scrolls, exhausted, lastUsername: rows.at(-1)?.username || null }),
      progress: {
        source: 'tiktok_followers',
        seed,
        deviceId,
        requested: bounded,
        rawRows: Array.isArray(evidence.followers) ? evidence.followers.length : 0,
        scrolls,
        screens: Number(evidence.screens) || 0,
        exhausted,
        followState: evidence.followStateAfter,
        sideEffects: 'none',
        screenshotSha256: typeof evidence.screenshotSha256 === 'string' ? evidence.screenshotSha256.slice(0, 64) : null
      }
    };
  }

  return { followers, limits: { maxPerRun, maxScrolls } };
}
