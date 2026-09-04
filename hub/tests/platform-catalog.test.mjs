import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  PLATFORM_CATALOG, androidPackageFor, platformDefinition, platformForPackage, publicPlatformCatalog
} from '../platform/catalog.mjs';

test('the platform catalog owns Android package identity and supervised-login readiness', () => {
  assert.equal(androidPackageFor('tiktok'), 'com.zhiliaoapp.musically');
  assert.equal(androidPackageFor('instagram'), 'com.instagram.android');
  assert.equal(androidPackageFor('facebook'), 'com.facebook.katana');
  assert.equal(androidPackageFor('snapchat'), 'com.snapchat.android');
  assert.equal(platformForPackage('com.ss.android.ugc.trill').key, 'tiktok');
  assert.equal(platformDefinition('facebook').supervisedLogin, true);
  assert.equal(platformDefinition('telegram').supervisedLogin, false);
});

test('public readiness is explicit about prepared foundations and unavailable adapters', () => {
  const publicCatalog = publicPlatformCatalog();
  assert.equal(publicCatalog.length, PLATFORM_CATALOG.length);
  for (const key of ['instagram', 'facebook', 'snapchat']) {
    const platform = publicCatalog.find(item => item.key === key);
    assert.equal(platform.foundations.accountImport, true);
    assert.equal(platform.foundations.encryptedCredentials, true);
    assert.equal(platform.foundations.proxyLockdown, true);
    assert.equal(platform.adapters.messaging, 'not_configured');
    assert.equal(platform.adapters.posting, 'not_configured');
    assert.equal(platform.adapters.comments, 'not_configured');
    assert.equal(platform.adapters.discovery, 'not_configured');
  }
  assert.equal(publicCatalog.find(item => item.key === 'tiktok').adapters.messaging, 'not_configured');
  const live = publicPlatformCatalog({ adapterStates: { tiktok: { conversations: 'operational', messaging: 'operational' } } });
  assert.equal(live.find(item => item.key === 'tiktok').adapters.messaging, 'operational');
  const rejected = publicPlatformCatalog({ adapterStates: { instagram: { messaging: 'pretend-ready' } } });
  assert.equal(rejected.find(item => item.key === 'instagram').adapters.messaging, 'not_configured');
});
