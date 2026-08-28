import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const catalogPath = process.env.OMNI_PROFILE_CATALOG || '/tmp/duoplus-migration-catalog.json';
const hub = process.env.OMNI_HUB_URL || 'http://127.0.0.1:3036';
const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
const expectedActiveAccountId = Number(process.env.OMNI_ACTIVE_ACCOUNT_ID || 13);
const expectedActiveDeviceId = Number(process.env.OMNI_ACTIVE_DEVICE_ID || 27);
const expectedActiveProxyId = Number(process.env.OMNI_ACTIVE_PROXY_ID || 50);
const expectedActiveProfile = process.env.OMNI_ACTIVE_PROFILE || 'A2';
const inventory = await fetch(`${hub}/api/inventory`).then(response => {
  if (!response.ok) throw new Error(`Inventory returned HTTP ${response.status}.`);
  return response.json();
});

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

let failures = 0;
const fail = message => { failures++; console.log(`FAILED=${message}`); };

for (const profile of catalog.profiles) {
  if (profile.excluded) {
    console.log(`PROFILE_${profile.sourcePhone}=excluded:${profile.reason}`);
    continue;
  }
  if (!profile.extractDir || !existsSync(profile.extractDir)) {
    fail(`${profile.sourcePhone}:extract_missing`);
    continue;
  }
  const app = join(profile.extractDir, 'app-profiles.tar.gz');
  const identity = join(profile.extractDir, 'device-identity.tar.gz');
  if (await sha256(app) !== profile.appArchiveSha256) fail(`${profile.sourcePhone}:app_checksum`);
  if (await sha256(identity) !== profile.identityArchiveSha256) fail(`${profile.sourcePhone}:identity_checksum`);

  const proxyBinding = profile.proxyBinding || {};
  if (proxyBinding.status === 'unresolved') {
    console.log(`PROFILE_${profile.sourcePhone}=archive_ok;proxy_unresolved`);
  } else {
    const proxy = inventory.proxies.find(item => item.id === proxyBinding.proxyId);
    if (!proxy || proxy.host !== proxyBinding.host || Number(proxy.port) !== Number(proxyBinding.port)) {
      fail(`${profile.sourcePhone}:proxy_binding`);
    } else if (proxyBinding.protocol && proxy.protocol !== proxyBinding.protocol) {
      fail(`${profile.sourcePhone}:proxy_protocol`);
    } else if (proxy.lastCheckResult !== 'ok') {
      fail(`${profile.sourcePhone}:proxy_not_checked`);
    } else {
      console.log(`PROFILE_${profile.sourcePhone}=archive_ok;proxy_${proxy.id}_ok`);
    }
  }

  const username = profile.tiktok?.username;
  const account = inventory.accounts.find(item => item.platform === 'tiktok' && item.username === username);
  if (!account) fail(`${profile.sourcePhone}:account_missing`);
  else if (!account.androidSessionConfirmed) fail(`${profile.sourcePhone}:session_unconfirmed`);
  else console.log(`ACCOUNT_${profile.sourcePhone}=${account.id}:${account.username}:${account.credentialState}`);
}

const active = inventory.assignments.find(item => item.accountId === expectedActiveAccountId && item.deviceId === expectedActiveDeviceId);
if (!active || active.proxyId !== expectedActiveProxyId || active.launchState !== 'READY') fail(`${expectedActiveProfile}:active_assignment`);
else console.log(`ACTIVE_CANARY_ASSIGNMENT=${active.id}:${expectedActiveProfile}:READY`);

console.log(`MIGRATION_FAILURES=${failures}`);
console.log(`MIGRATION_SET_RESULT=${failures ? 'failed' : 'ok'}`);
if (failures) process.exitCode = 1;
