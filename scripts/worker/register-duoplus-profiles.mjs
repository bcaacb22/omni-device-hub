#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

const API = process.env.OMNI_HUB_URL || 'http://127.0.0.1:3036';
const ROOT = '/srv/redroid/duoplus-extracts';
const definitions = [
  ['A1', 'Qg56Y', 14, 'rocketlegend123', true],
  ['A2', 'kZC51', 50, 'cardforlife6', true],
  ['A4', 'TAngT', 28, 'funnypokerguy', true],
  ['A5', 'ErOlw', 55, 'card4life38', true],
  ['A6', 'awIpn', 2, 'funnyguy2483', true],
  ['A7', 'KF9CY', 9, 'cardguylife', true],
  ['A8', 'N5hao', 58, 'funny4life8', true],
  ['A9', '1afFy', 6, 'futuremillionairepkr', true],
  ['A10', 'qXvJn', 5, 'satisfyingasmr202', false],
  ['A11', '2B3qe', 15, 'catturd', false],
  ['A13', 'u7pUO', 43, 'puntp0ker', false],
  ['A14', 'CLrzx', 44, 'shuttheflopup', false],
  ['A15', '58DwQ', 45, 'perfenov.fm51', false],
  ['A16', 't10Kp', 46, 'card4life5', false],
  ['A17', 'A0qcJ', 47, 'card4life3', false],
  ['A19', 'j6d29', 49, 'card4life32', false],
  ['A20', 'wViWj', 51, 'gameguy37', false],
  ['A21', 'xnU5U', 52, 'gameguy217', false]
];

const normalize = value => String(value || '').trim().replace(/^@/, '').toLowerCase();
const digest = file => new Promise((resolve, reject) => {
  const hash = createHash('sha256');
  createReadStream(file).on('error', reject).on('data', chunk => hash.update(chunk)).on('end', () => resolve(hash.digest('hex')));
});
const request = async (path, body) => {
  const response = await fetch(`${API}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${path}: ${result.error || response.status}`);
  return result;
};

const inventory = await request('/api/inventory');
let created = 0;
let updated = 0;
for (const [label, sourceId, proxyId, username, sessionConfirmed] of definitions) {
  const sourceRoot = join(ROOT, `${label}-${sourceId}`);
  if (!existsSync(sourceRoot)) throw new Error(`${label}: archive directory is missing.`);
  const stamps = readdirSync(sourceRoot).filter(name => /^20\d{6}T\d{6}Z$/.test(name)).sort();
  if (stamps.length !== 1) throw new Error(`${label}: expected one extraction, found ${stamps.length}.`);
  const extractDir = join(sourceRoot, stamps[0]).replaceAll('\\', '/');
  const appFile = join(extractDir, 'app-profiles.tar.gz');
  const identityFile = join(extractDir, 'device-identity.tar.gz');
  if (!statSync(appFile).size || !statSync(identityFile).size) throw new Error(`${label}: an archive is empty.`);
  const sums = readFileSync(join(extractDir, 'SHA256SUMS'), 'utf8');
  const expected = Object.fromEntries(sums.trim().split(/\r?\n/).map(line => {
    const match = line.match(/^([a-f0-9]{64})\s+\.\/(.+)$/);
    return match ? [match[2], match[1]] : [];
  }).filter(row => row.length));
  const [appHash, identityHash] = await Promise.all([digest(appFile), digest(identityFile)]);
  if (appHash !== expected[basename(appFile)] || identityHash !== expected[basename(identityFile)]) {
    throw new Error(`${label}: archive checksum verification failed.`);
  }
  const packageDump = readFileSync(join(extractDir, 'package-com.zhiliaoapp.musically.txt'), 'utf8');
  const versionCode = Number(packageDump.match(/\bversionCode=(\d+)/)?.[1]);
  if (!Number.isInteger(versionCode) || versionCode < 1) throw new Error(`${label}: TikTok versionCode is missing.`);
  const candidates = inventory.accounts.filter(account => account.externalId === label);
  const account = candidates.find(candidate => normalize(candidate.username) === normalize(username))
    || inventory.accounts.find(candidate => normalize(candidate.username) === normalize(username));
  if (!account) throw new Error(`${label}: account ${username} is not in Omni.`);
  const proxy = inventory.proxies.find(candidate => candidate.id === proxyId);
  if (!proxy?.hasSecret) throw new Error(`${label}: proxy ${proxyId} is missing or has no stored secret.`);
  const response = await request('/api/inventory/profiles/register', {
    accountId: account.id,
    sourceLabel: label,
    sourceDeviceId: sourceId,
    extractDir,
    appArchiveSha256: appHash,
    identityArchiveSha256: identityHash,
    preferredProxyId: proxyId,
    preferredAndroid: '15',
    validated: true,
    metadata: {
      tiktokVersionCode: versionCode,
      sessionValidation: sessionConfirmed ? 'confirmed' : 'pending_runtime_validation',
      archiveValidation: 'sha256_verified',
      source: 'one_time_duoplus_extraction'
    }
  });
  response.created ? created++ : updated++;
  console.log(`PROFILE_${label}=account:${account.id} proxy:${proxyId} status:${response.profile.status}`);
}
console.log(`PROFILES_CREATED=${created}`);
console.log(`PROFILES_UPDATED=${updated}`);
console.log(`PROFILE_REGISTRATION_RESULT=ok`);
