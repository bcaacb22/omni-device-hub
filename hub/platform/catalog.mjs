const definitions = [
  {
    key: 'tiktok', label: 'TikTok', androidPackage: 'com.zhiliaoapp.musically',
    packageAliases: ['com.ss.android.ugc.trill'], supervisedLogin: true,
    adapters: { conversations: 'not_configured', messaging: 'not_configured', posting: 'not_configured', comments: 'not_configured', discovery: 'not_configured' }
  },
  {
    key: 'instagram', label: 'Instagram', androidPackage: 'com.instagram.android',
    packageAliases: [], supervisedLogin: true,
    adapters: { conversations: 'not_configured', messaging: 'not_configured', posting: 'not_configured', comments: 'not_configured', discovery: 'not_configured' }
  },
  {
    key: 'facebook', label: 'Facebook', androidPackage: 'com.facebook.katana',
    packageAliases: [], supervisedLogin: true,
    adapters: { conversations: 'not_configured', messaging: 'not_configured', posting: 'not_configured', comments: 'not_configured', discovery: 'not_configured' }
  },
  {
    key: 'snapchat', label: 'Snapchat', androidPackage: 'com.snapchat.android',
    packageAliases: [], supervisedLogin: true,
    adapters: { conversations: 'not_configured', messaging: 'not_configured', posting: 'not_configured', comments: 'not_configured', discovery: 'not_configured' }
  },
  {
    key: 'telegram', label: 'Telegram', androidPackage: null,
    packageAliases: [], supervisedLogin: false,
    adapters: { conversations: 'not_configured', messaging: 'not_configured', posting: 'not_applicable', comments: 'not_applicable', discovery: 'not_configured' }
  },
  {
    key: 'discord', label: 'Discord', androidPackage: null,
    packageAliases: [], supervisedLogin: false,
    adapters: { conversations: 'not_configured', messaging: 'not_configured', posting: 'not_applicable', comments: 'not_applicable', discovery: 'not_configured' }
  }
];

export const PLATFORM_CATALOG = Object.freeze(definitions.map(item => Object.freeze({
  ...item,
  packageAliases: Object.freeze([...item.packageAliases]),
  adapters: Object.freeze({ ...item.adapters })
})));

const byKey = new Map(PLATFORM_CATALOG.map(item => [item.key, item]));
const byPackage = new Map();
for (const platform of PLATFORM_CATALOG) {
  if (platform.androidPackage) byPackage.set(platform.androidPackage, platform);
  for (const alias of platform.packageAliases) byPackage.set(alias, platform);
}

export const platformDefinition = key => byKey.get(String(key || '').trim().toLowerCase()) || null;
export const platformForPackage = packageName => byPackage.get(String(packageName || '').trim().toLowerCase()) || null;
export const androidPackageFor = key => platformDefinition(key)?.androidPackage || null;

const ADAPTER_STATES = new Set(['operational', 'not_configured', 'not_applicable']);

export function publicPlatformCatalog({ adapterStates = {} } = {}) {
  return PLATFORM_CATALOG.map(platform => ({
    key: platform.key,
    label: platform.label,
    androidPackage: platform.androidPackage,
    supervisedLogin: platform.supervisedLogin,
    foundations: {
      accountImport: true,
      encryptedCredentials: true,
      assignments: true,
      proxyLockdown: Boolean(platform.androidPackage),
      contentLibrary: true,
      templates: true
    },
    adapters: Object.fromEntries(Object.entries({
      ...platform.adapters,
      ...(adapterStates[platform.key] || {})
    }).map(([capability, state]) => [capability, ADAPTER_STATES.has(state) ? state : 'not_configured']))
  }));
}
