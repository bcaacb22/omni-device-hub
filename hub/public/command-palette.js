// Global command palette (§10).
//
// Opens with Ctrl+K / Cmd+K. Lists navigable views, actions, and commands.
// Filters as you type, executes on Enter or click. Shows shortcut hints.
// This is the foundation for the full §10 hotkey system: every command
// registered here is discoverable and executable from the keyboard.

(() => {
  const $ = s => document.querySelector(s);

  const COMMANDS = [
    // Navigation
    { id: 'nav:dashboard', label: 'Go to Dashboard', shortcut: 'G D', section: 'Navigate', action: () => showView('overview') },
    { id: 'nav:messages', label: 'Go to Messages', shortcut: 'G M', section: 'Navigate', action: () => showView('inbox') },
    { id: 'nav:leads', label: 'Go to Leads', shortcut: 'G L', section: 'Navigate', action: () => showView('discovery') },
    { id: 'nav:content', label: 'Go to Content', shortcut: 'G C', section: 'Navigate', action: () => showView('content') },
    { id: 'nav:phones', label: 'Go to Phones', shortcut: 'G P', section: 'Navigate', action: () => showView('devices') },
    { id: 'nav:device-control', label: 'Go to Device Control', shortcut: 'G V', section: 'Navigate', action: () => showView('login') },
    { id: 'nav:accounts', label: 'Go to Accounts', shortcut: 'G A', section: 'Navigate', action: () => showView('accounts') },
    { id: 'nav:proxies', label: 'Go to Proxies', shortcut: 'G X', section: 'Navigate', action: () => showView('proxies') },
    { id: 'nav:activity', label: 'Go to Activity', shortcut: 'G T', section: 'Navigate', action: () => showView('activity') },
    { id: 'nav:reporting', label: 'Go to Reporting', shortcut: 'G R', section: 'Navigate', action: () => showView('reporting') },
    { id: 'nav:ai', label: 'Go to AI', shortcut: 'G I', section: 'Navigate', action: () => showView('integrations') },

    // Actions
    { id: 'action:sync-tiktok', label: 'Sync TikTok conversations', section: 'Actions', action: () => { if (window.loadConversations) window.loadConversations(true); } },
    { id: 'action:sync-messages', label: 'Sync messages (dashboard)', section: 'Actions', action: () => { const btn = $('#syncMessages'); if (btn) btn.click(); } },
    { id: 'action:refresh-inventory', label: 'Refresh operations data', section: 'Actions', action: () => { const btn = $('#refreshInventory'); if (btn) btn.click(); } },
    { id: 'action:refresh-reporting', label: 'Refresh reporting', section: 'Actions', action: () => { if (window.loadReporting) window.loadReporting(); } },
    { id: 'action:open-response-library', label: 'Open response library', section: 'Actions', action: () => { const btn = $('#openResponseLibrary'); if (btn) btn.click(); } },
    { id: 'action:open-followup', label: 'Schedule follow-up', section: 'Actions', action: () => { const btn = $('#openFollowup'); if (btn) btn.click(); } },
    { id: 'action:open-import', label: 'Import accounts or proxies', section: 'Actions', action: () => { const btn = $('#openImport'); if (btn) btn.click(); } },

    // Inbox workflow (only when a conversation is selected)
    { id: 'inbox:mark-read', label: 'Mark conversation read', section: 'Inbox', action: () => { const btn = $('#markRead'); if (btn) btn.click(); } },
    { id: 'inbox:archive', label: 'Archive conversation', section: 'Inbox', action: () => { const btn = $('#archiveConversation'); if (btn) btn.click(); } },
    { id: 'inbox:priority-high', label: 'Set priority: high', section: 'Inbox', action: () => { const sel = $('#prioritySelect'); if (sel) { sel.value = 'high'; sel.dispatchEvent(new Event('change')); } } },
    { id: 'inbox:priority-normal', label: 'Set priority: normal', section: 'Inbox', action: () => { const sel = $('#prioritySelect'); if (sel) { sel.value = 'normal'; sel.dispatchEvent(new Event('change')); } } },
    { id: 'inbox:focus-draft', label: 'Focus draft composer', section: 'Inbox', action: () => { const el = $('#messageDraft'); if (el) el.focus(); } },
  ];

  let palette = null;
  let input = null;
  let list = null;
  let filtered = [];
  let selectedIndex = 0;

  function buildPalette() {
    if (palette) return;
    palette = document.createElement('dialog');
    palette.className = 'commandPalette';
    palette.innerHTML = `
      <div class="commandPaletteInner">
        <input type="text" class="commandPaletteInput" placeholder="Type a command…" autocomplete="off" spellcheck="false" aria-label="Command palette">
        <div class="commandPaletteList" role="listbox"></div>
        <div class="commandPaletteFooter"><span>↑↓ navigate</span><span>↵ execute</span><span>esc close</span></div>
      </div>
    `;
    document.body.appendChild(palette);
    input = palette.querySelector('.commandPaletteInput');
    list = palette.querySelector('.commandPaletteList');

    input.addEventListener('input', () => { filter(input.value); });
    input.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown') { e.preventDefault(); selectedIndex = Math.min(selectedIndex + 1, filtered.length - 1); renderList(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); selectedIndex = Math.max(selectedIndex - 1, 0); renderList(); }
      else if (e.key === 'Enter') { e.preventDefault(); execute(selectedIndex); }
      else if (e.key === 'Escape') { close(); }
    });
    list.addEventListener('click', e => {
      const item = e.target.closest('[data-command-index]');
      if (item) execute(Number(item.dataset.commandIndex));
    });
    palette.addEventListener('click', e => { if (e.target === palette) close(); });
  }

  function filter(query) {
    const q = query.trim().toLowerCase();
    filtered = q ? COMMANDS.filter(cmd => cmd.label.toLowerCase().includes(q) || cmd.id.includes(q)) : COMMANDS;
    selectedIndex = 0;
    renderList();
  }

  function renderList() {
    if (!filtered.length) {
      list.innerHTML = '<div class="commandPaletteEmpty">No matching commands.</div>';
      return;
    }
    let currentSection = '';
    const rows = [];
    filtered.forEach((cmd, i) => {
      if (cmd.section !== currentSection) {
        currentSection = cmd.section;
        rows.push(`<div class="commandPaletteSection">${escapeHtml(cmd.section)}</div>`);
      }
      const selected = i === selectedIndex ? ' selected' : '';
      const shortcut = cmd.shortcut ? `<span class="commandPaletteShortcut">${escapeHtml(cmd.shortcut)}</span>` : '';
      rows.push(`<div class="commandPaletteItem${selected}" data-command-index="${i}" role="option" aria-selected="${i === selectedIndex}">${escapeHtml(cmd.label)}${shortcut}</div>`);
    });
    list.innerHTML = rows.join('');
    const selectedEl = list.querySelector('.selected');
    if (selectedEl) selectedEl.scrollIntoView({ block: 'nearest' });
  }

  function execute(index) {
    const cmd = filtered[index];
    if (!cmd) return;
    close();
    try { cmd.action(); } catch { /* command may not be available in current view */ }
  }

  function open() {
    buildPalette();
    palette.showModal();
    input.value = '';
    filter('');
    input.focus();
  }

  function close() {
    if (palette && palette.open) palette.close();
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // Global keyboard handler
  document.addEventListener('keydown', e => {
    // Ctrl+K / Cmd+K opens palette
    if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
      e.preventDefault();
      open();
      return;
    }
    // G-then-key navigation (only when palette is closed and not in an input)
    if (e.key === 'g' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      e.preventDefault();
      const nextKeyHandler = ev => {
        document.removeEventListener('keydown', nextKeyHandler);
        const map = { d: 'overview', m: 'inbox', l: 'discovery', c: 'content', p: 'devices', v: 'login', a: 'accounts', x: 'proxies', t: 'activity', r: 'reporting', i: 'integrations' };
        const view = map[ev.key.toLowerCase()];
        if (view && typeof showView === 'function') showView(view);
      };
      document.addEventListener('keydown', nextKeyHandler, { once: true });
    }
  });

  window.openCommandPalette = open;
})();
