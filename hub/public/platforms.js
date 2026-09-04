// Read-only platform readiness workspace. The server catalog is authoritative for
// adapter state; the inventory contributes counts only.
(() => {
  'use strict';

  const pick = selector => document.querySelector(selector);
  const escape = value => String(value ?? '').replace(/[&<>"']/g,
    char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const PRIMARY_PLATFORMS = ['tiktok', 'instagram', 'facebook', 'snapchat'];
  const FOUNDATION_LABELS = {
    accountImport: 'Imports', encryptedCredentials: 'Encrypted credentials', assignments: 'Assignments',
    proxyLockdown: 'Proxy lockdown', templates: 'Templates', contentLibrary: 'Content'
  };
  const ADAPTER_LABELS = {
    conversations: 'Conversations', messaging: 'Messaging', posting: 'Posting', comments: 'Comments', discovery: 'Discovery'
  };
  const STATE = {
    operational: { label: 'Operational', tone: 'operational' },
    foundation_ready: { label: 'Foundation ready', tone: 'foundation' },
    not_applicable: { label: 'Not applicable', tone: 'unavailable' },
    not_configured: { label: 'Not configured', tone: 'unavailable' }
  };
  let loaded = false;
  let loading = false;

  const stateBadge = rawState => {
    const item = STATE[rawState] || STATE.not_configured;
    return `<span class="readinessState ${item.tone}"><i aria-hidden="true"></i>${item.label}</span>`;
  };

  function platformCounts(inventory, key) {
    const direct = inventory?.counts?.platforms?.[key] || {};
    const accounts = direct.accounts ?? (inventory?.accounts || []).filter(item =>
      String(item.platform || '').toLowerCase() === key).length;
    const assignments = direct.assignments ?? direct.activeAssignments ?? (inventory?.assignments || []).filter(item =>
      item.active !== false && String(item.accountPlatform || item.platform || '').toLowerCase() === key).length;
    return { accounts, assignments };
  }

  function readinessCard(platform, inventory) {
    const key = String(platform.key || '').toLowerCase();
    const counts = platformCounts(inventory, key);
    const foundationItems = Object.entries(FOUNDATION_LABELS).map(([capability, label]) => {
      const ready = platform.foundations?.[capability] === true;
      return `<li><span>${escape(label)}</span>${stateBadge(ready ? 'foundation_ready' : 'not_applicable')}</li>`;
    }).join('');
    const adapterItems = Object.entries(ADAPTER_LABELS).map(([capability, label]) =>
      `<li><span>${escape(label)}</span>${stateBadge(platform.adapters?.[capability])}</li>`).join('');
    const liveAdapters = Object.values(platform.adapters || {}).filter(value => value === 'operational').length;
    const nextAction = key === 'tiktok'
      ? (liveAdapters ? 'Maintain assignment safety and validate each adapter through its existing accepted workflow.' : 'Validate an assigned APK session, then complete adapter acceptance before use.')
      : 'Add account → create assignment → validate APK and session → complete adapter acceptance.';

    return `<article class="platformCard surface" data-platform="${escape(key)}">
      <header class="platformCardHead"><div><p class="eyebrow">${escape(key.toUpperCase())} CHANNEL</p><h2>${escape(platform.label || key)}</h2></div>${stateBadge(liveAdapters ? 'operational' : 'not_configured')}</header>
      <dl class="platformFacts"><div><dt>Accounts</dt><dd>${escape(counts.accounts)}</dd></div><div><dt>Active assignments</dt><dd>${escape(counts.assignments)}</dd></div><div class="packageFact"><dt>Android package</dt><dd><code>${escape(platform.androidPackage || 'Not applicable')}</code></dd></div><div><dt>Supervised login</dt><dd>${stateBadge(platform.supervisedLogin ? 'foundation_ready' : 'not_applicable')}</dd></div></dl>
      <div class="readinessLadder">
        <section><header><span>01</span><div><b>Shared foundations</b><small>Durable Omni infrastructure</small></div></header><ul>${foundationItems}</ul></section>
        <span class="ladderJoin" aria-hidden="true">→</span>
        <section><header><span>02</span><div><b>Execution adapters</b><small>Platform-specific acceptance</small></div></header><ul>${adapterItems}</ul></section>
      </div>
      <footer class="platformNext"><b>Next action</b><span>${escape(nextAction)}</span></footer>
    </article>`;
  }

  function renderError(message) {
    pick('#platformsGrid').setAttribute('aria-busy', 'false');
    pick('#platformsGrid').innerHTML = `<div class="platformsError surface"><strong>Readiness unavailable</strong><span>${escape(message)}</span><button id="retryPlatforms" class="ghost" type="button">Try again</button></div>`;
    pick('#platformsStatus').className = 'platformsStatus error';
    pick('#platformsStatus').textContent = 'The catalog or inventory could not be read. No capability state is being inferred.';
    pick('#platformsFreshness').className = 'platformsFreshness error';
    pick('#platformsFreshness').textContent = 'Load failed';
    pick('#retryPlatforms').onclick = load;
  }

  async function load() {
    if (loading) return;
    loading = true;
    const button = pick('#refreshPlatforms');
    button.disabled = true;
    button.textContent = 'Refreshing…';
    pick('#platformsGrid').setAttribute('aria-busy', 'true');
    pick('#platformsStatus').className = 'platformsStatus loading';
    pick('#platformsStatus').textContent = 'Reading the server catalog and current inventory…';
    pick('#platformsFreshness').className = 'platformsFreshness loading';
    pick('#platformsFreshness').textContent = 'Loading';
    try {
      const [catalogResponse, inventoryResponse] = await Promise.all([
        fetch('/api/platforms/catalog'), fetch('/api/inventory')
      ]);
      const catalog = await catalogResponse.json().catch(() => ({}));
      const inventory = await inventoryResponse.json().catch(() => ({}));
      if (!catalogResponse.ok) throw new Error(catalog.error || `Catalog request failed (${catalogResponse.status}).`);
      if (!inventoryResponse.ok) throw new Error(inventory.error || `Inventory request failed (${inventoryResponse.status}).`);
      const byKey = new Map((catalog.platforms || []).map(item => [String(item.key || '').toLowerCase(), item]));
      const platforms = PRIMARY_PLATFORMS.map(key => byKey.get(key)).filter(Boolean);
      if (platforms.length !== PRIMARY_PLATFORMS.length) throw new Error('The readiness catalog is incomplete.');
      pick('#platformsGrid').innerHTML = platforms.map(item => readinessCard(item, inventory)).join('');
      pick('#platformsGrid').setAttribute('aria-busy', 'false');
      pick('#platformsStatus').className = 'platformsStatus ready';
      pick('#platformsStatus').textContent = 'Catalog truth and inventory counts are synchronized. This workspace is read-only.';
      pick('#platformsFreshness').className = 'platformsFreshness ready';
      pick('#platformsFreshness').textContent = `Updated ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
      loaded = true;
    } catch (error) {
      renderError(error.message || 'Unknown readiness error.');
    } finally {
      loading = false;
      button.disabled = false;
      button.textContent = 'Refresh readiness';
    }
  }

  pick('#refreshPlatforms').onclick = load;
  window.addEventListener('realomni:platforms-opened', () => { if (!loaded) load(); });
  window.addEventListener('realomni:platforms-refresh', () => { if (loaded || location.hash === '#platforms') load(); });
  if (location.hash === '#platforms') load();
})();
