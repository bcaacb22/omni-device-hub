(() => {
  'use strict';

  const $ = selector => document.querySelector(selector);
  const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
  const textKinds = new Set(['message', 'caption', 'note']);
  const fileKinds = new Set(['image', 'video', 'document']);
  let items = [];
  let counts = {};
  let loaded = false;

  const api = async (url, options = {}) => {
    const response = await fetch(url, options);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
    return data;
  };

  const jsonRequest = (url, method, body) => api(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });

  const tagsOf = item => Array.isArray(item.tags) ? item.tags : String(item.tags || '').split(',').map(value => value.trim()).filter(Boolean);
  const platformsOf = item => {
    const value = item.platforms ?? item.platform ?? 'all';
    return Array.isArray(value) ? value : String(value).split(',').map(entry => entry.trim()).filter(Boolean);
  };
  const kindOf = item => String(item.kind || item.type || 'note').toLowerCase();
  const approvalOf = item => String(item.approval || item.approvalState || item.status || 'draft').toLowerCase();
  const fileNameOf = item => item.fileName || item.filename || item.originalName || '';
  const sizeOf = item => Number(item.fileSize ?? item.size ?? item.bytes ?? 0);
  const bodyOf = item => item.body || item.text || item.description || '';
  const sourceOf = item => item.sourceNote || item.sourceRightsNote || item.rightsNote || '';

  const formatBytes = bytes => {
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    const units = ['B', 'KB', 'MB', 'GB'];
    const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    const value = bytes / (1024 ** exponent);
    return `${value >= 10 || exponent === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[exponent]}`;
  };

  const relativeTime = value => {
    const time = new Date(value || 0).getTime();
    if (!Number.isFinite(time) || !time) return 'Not recorded';
    const seconds = Math.round((time - Date.now()) / 1000);
    const ranges = [['year', 31536000], ['month', 2592000], ['day', 86400], ['hour', 3600], ['minute', 60]];
    const formatter = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
    for (const [unit, amount] of ranges) if (Math.abs(seconds) >= amount) return formatter.format(Math.round(seconds / amount), unit);
    return formatter.format(seconds, 'second');
  };

  const previewOf = item => {
    const body = bodyOf(item).replace(/\s+/g, ' ').trim();
    if (body) return body.length > 150 ? `${body.slice(0, 147)}…` : body;
    const name = fileNameOf(item);
    return name ? `File · ${name}` : 'No preview available.';
  };

  const showToast = message => {
    const toast = $('#toast');
    if (!toast) return;
    toast.textContent = message;
    toast.classList.add('show');
    window.setTimeout(() => toast.classList.remove('show'), 2800);
  };

  const setStatus = (message, state = '') => {
    const status = $('#contentLibraryStatus');
    if (!status) return;
    status.className = `contentLibraryStatus ${state}`.trim();
    status.innerHTML = `<span>${escapeHtml(message)}</span>${state === 'error' ? '<button id="retryContentLibrary" type="button">Try again</button>' : ''}`;
    $('#retryContentLibrary')?.addEventListener('click', loadLibrary);
  };

  const filteredItems = () => {
    const search = $('#contentLibrarySearch').value.trim().toLowerCase();
    const kind = $('#contentLibraryType').value;
    const platform = $('#contentLibraryPlatform').value;
    const approval = $('#contentLibraryApproval').value;
    return items.filter(item => {
      const haystack = [item.title, item.name, bodyOf(item), fileNameOf(item), ...tagsOf(item)].join(' ').toLowerCase();
      return (!search || haystack.includes(search))
        && (kind === 'all' || kindOf(item) === kind)
        && (platform === 'all' || platformsOf(item).some(value => value === platform || value === 'all'))
        && (approval === 'all' || approvalOf(item) === approval);
    });
  };

  const renderCounts = () => {
    const computed = {
      total: items.length,
      approved: items.filter(item => approvalOf(item) === 'approved').length,
      draft: items.filter(item => approvalOf(item) === 'draft').length,
      files: items.filter(item => fileKinds.has(kindOf(item))).length,
      ...counts
    };
    $('#contentLibraryCount').textContent = `${Number(computed.total ?? items.length)} item${Number(computed.total ?? items.length) === 1 ? '' : 's'}`;
    $('#contentLibraryCounts').innerHTML = `<div><dt>Approved</dt><dd>${escapeHtml(computed.approved ?? 0)}</dd></div><div><dt>Draft</dt><dd>${escapeHtml(computed.draft ?? 0)}</dd></div><div><dt>Files</dt><dd>${escapeHtml(computed.files ?? 0)}</dd></div>`;
  };

  const renderLibrary = () => {
    const visible = filteredItems();
    renderCounts();
    if (!items.length) {
      setStatus('The library is empty. Create a text item or upload the first approved asset.', 'empty');
      $('#contentLibraryGrid').innerHTML = '<div class="contentShelfEmpty"><strong>Build the shared shelf</strong><span>Start with a reusable message, caption, note, image, video, or document.</span><button type="button" data-empty-create>Create text item</button></div>';
      $('[data-empty-create]')?.addEventListener('click', () => openEditor());
      return;
    }
    if (!visible.length) {
      setStatus('No materials match these filters. Clear a filter or search for something else.', 'empty');
      $('#contentLibraryGrid').innerHTML = '';
      return;
    }
    setStatus(`${visible.length} material${visible.length === 1 ? '' : 's'} shown`, 'ready');
    $('#contentLibraryGrid').innerHTML = visible.map(item => {
      const kind = kindOf(item);
      const approval = approvalOf(item);
      const platforms = platformsOf(item);
      const tags = tagsOf(item);
      const fileMeta = fileKinds.has(kind) ? [fileNameOf(item), formatBytes(sizeOf(item))].filter(Boolean).join(' · ') : '';
      return `<button class="contentAssetCard kind-${escapeHtml(kind)}" type="button" data-content-id="${escapeHtml(item.id)}">
        <span class="contentSpine">${escapeHtml(kind)}</span>
        <span class="contentAssetMain"><span class="contentAssetTop"><span class="contentApproval ${escapeHtml(approval)}">${escapeHtml(approval)}</span><span>${escapeHtml(platforms.length ? platforms.join(' · ') : 'all platforms')}</span></span>
        <strong>${escapeHtml(item.title || item.name || 'Untitled material')}</strong><span class="contentPreview">${escapeHtml(previewOf(item))}</span>
        ${tags.length ? `<span class="contentTags">${tags.slice(0, 4).map(tag => `<i>${escapeHtml(tag)}</i>`).join('')}</span>` : ''}
        ${fileMeta ? `<span class="contentFileMeta">${escapeHtml(fileMeta)}</span>` : ''}
        <span class="contentAssetFoot"><span>Updated ${escapeHtml(relativeTime(item.updatedAt || item.createdAt))}</span><b>${Number(item.useCount || item.usageCount || 0)} uses</b></span></span>
      </button>`;
    }).join('');
    document.querySelectorAll('[data-content-id]').forEach(button => button.addEventListener('click', () => openDetail(button.dataset.contentId)));
  };

  async function loadLibrary() {
    setStatus('Loading shared content…', 'loading');
    $('#contentLibraryGrid').innerHTML = '<div class="contentSkeleton"></div><div class="contentSkeleton"></div><div class="contentSkeleton"></div>';
    try {
      const data = await api('/api/content-library');
      items = Array.isArray(data.items) ? data.items : [];
      counts = data.counts || {};
      loaded = true;
      renderLibrary();
    } catch (error) {
      $('#contentLibraryGrid').innerHTML = '';
      setStatus(`Content library unavailable: ${error.message}`, 'error');
    }
  }

  const parseTags = value => String(value || '').split(',').map(tag => tag.trim()).filter(Boolean);
  const itemPayloadFromEditor = () => ({
    title: $('#contentEditorName').value.trim(),
    body: $('#contentEditorBody').value.trim(),
    kind: $('#contentEditorKind').value,
    platform: $('#contentEditorPlatform').value,
    tags: parseTags($('#contentEditorTags').value),
    approval: $('#contentEditorApproval').value,
    sourceNote: $('#contentEditorSource').value.trim(),
    actor: 'operator'
  });

  function openEditor(item = null) {
    const form = $('#contentEditorForm');
    form.reset();
    $('#contentEditorId').value = item?.id || '';
    $('#contentEditorTitle').textContent = item ? 'Edit library item' : 'Create library item';
    $('#contentEditorName').value = item?.title || item?.name || '';
    $('#contentEditorKind').value = textKinds.has(kindOf(item || {})) ? kindOf(item) : 'message';
    $('#contentEditorPlatform').value = platformsOf(item || {})[0] || 'all';
    $('#contentEditorTags').value = tagsOf(item || {}).join(', ');
    $('#contentEditorApproval').value = approvalOf(item || {});
    $('#contentEditorBody').value = bodyOf(item || {});
    $('#contentEditorSource').value = sourceOf(item || {});
    $('#contentEditorFeedback').textContent = '';
    $('#retireContentFromEditor').hidden = !item || approvalOf(item) === 'retired';
    $('#contentEditorDialog').showModal();
    $('#contentEditorName').focus();
  }

  const retireItem = async item => {
    if (!item || !window.confirm(`Retire “${item.title || item.name || 'this item'}”? It will remain in history.`)) return;
    try {
      await jsonRequest(`/api/content-library/items/${encodeURIComponent(item.id)}`, 'DELETE', { actor: 'operator' });
      $('#contentEditorDialog').close();
      $('#contentDetailDialog').close();
      await loadLibrary();
      showToast('Library item retired.');
    } catch (error) {
      const feedback = $('#contentEditorDialog').open ? $('#contentEditorFeedback') : null;
      if (feedback) feedback.textContent = error.message;
      else showToast(error.message);
    }
  };

  function openDetail(id) {
    const item = items.find(candidate => String(candidate.id) === String(id));
    if (!item) return;
    const kind = kindOf(item);
    const approval = approvalOf(item);
    const body = bodyOf(item);
    const fileUrl = `/api/content-library/assets/${encodeURIComponent(item.id)}/content`;
    const preview = kind === 'image' ? `<img class="contentMediaPreview" src="${fileUrl}" alt="${escapeHtml(item.title || fileNameOf(item) || 'Library image')}">`
      : kind === 'video' ? `<video class="contentMediaPreview" src="${fileUrl}" controls preload="metadata"></video>` : '';
    $('#contentDetailBody').innerHTML = `<header class="contentDialogHead"><div><p class="eyebrow">${escapeHtml(kind)} MATERIAL</p><h2>${escapeHtml(item.title || item.name || 'Untitled material')}</h2></div><button type="button" class="ghost" data-close-detail aria-label="Close details">×</button></header>
      ${preview}<div class="contentDetailCopy">${body ? `<p>${escapeHtml(body)}</p>` : `<p class="muted">${escapeHtml(fileNameOf(item) || 'No text preview available.')}</p>`}<dl><div><dt>Approval</dt><dd><span class="contentApproval ${escapeHtml(approval)}">${escapeHtml(approval)}</span></dd></div><div><dt>Platform</dt><dd>${escapeHtml(platformsOf(item).join(', ') || 'All platforms')}</dd></div><div><dt>Tags</dt><dd>${escapeHtml(tagsOf(item).join(', ') || 'None')}</dd></div><div><dt>Updated</dt><dd>${escapeHtml(relativeTime(item.updatedAt || item.createdAt))}</dd></div>${fileKinds.has(kind) ? `<div><dt>File</dt><dd>${escapeHtml([fileNameOf(item), formatBytes(sizeOf(item))].filter(Boolean).join(' · ') || 'Stored asset')}</dd></div>` : ''}${sourceOf(item) ? `<div><dt>Source / rights</dt><dd>${escapeHtml(sourceOf(item))}</dd></div>` : ''}</dl></div>
      <footer class="contentDetailActions"><button type="button" class="danger" data-retire-detail ${approval === 'retired' ? 'hidden' : ''}>Retire asset</button><span></span>${textKinds.has(kind) ? '<button type="button" data-insert-detail>Insert into inbox draft</button>' : `<a class="buttonLink ghost" href="${fileUrl}" download="${escapeHtml(fileNameOf(item) || 'content-asset')}">Download file</a>`}<button type="button" class="primary" data-edit-detail ${!textKinds.has(kind) ? 'hidden' : ''}>Edit metadata</button></footer>`;
    const dialog = $('#contentDetailDialog');
    dialog.showModal();
    $('[data-close-detail]').addEventListener('click', () => dialog.close());
    $('[data-edit-detail]')?.addEventListener('click', () => { dialog.close(); openEditor(item); });
    $('[data-retire-detail]')?.addEventListener('click', () => retireItem(item));
    $('[data-insert-detail]')?.addEventListener('click', () => {
      window.dispatchEvent(new CustomEvent('omni:insert-content-draft', { detail: { id: item.id, body } }));
      dialog.close();
      showToast('Inserted into the inbox draft. Nothing was sent.');
    });
  }

  $('#contentEditorForm')?.addEventListener('submit', async event => {
    event.preventDefault();
    const id = $('#contentEditorId').value;
    const feedback = $('#contentEditorFeedback');
    feedback.textContent = id ? 'Saving changes…' : 'Creating item…';
    try {
      await jsonRequest(id ? `/api/content-library/items/${encodeURIComponent(id)}` : '/api/content-library/items', id ? 'PUT' : 'POST', itemPayloadFromEditor());
      $('#contentEditorDialog').close();
      await loadLibrary();
      showToast(id ? 'Library item updated.' : 'Library item created.');
    } catch (error) { feedback.textContent = error.message; }
  });

  $('#contentUploadForm')?.addEventListener('submit', async event => {
    event.preventDefault();
    const file = $('#contentUploadFile').files[0];
    const feedback = $('#contentUploadFeedback');
    if (!file) { feedback.textContent = 'Choose a file first.'; return; }
    feedback.textContent = 'Uploading asset…';
    try {
      await api('/api/content-library/assets', {
        method: 'POST',
        headers: {
          'content-type': file.type || 'application/octet-stream',
          'x-omni-title': encodeURIComponent($('#contentUploadTitle').value.trim()),
          'x-omni-kind': $('#contentUploadKind').value,
          'x-omni-platform': $('#contentUploadPlatform').value,
          'x-omni-tags': encodeURIComponent(JSON.stringify(parseTags($('#contentUploadTags').value))),
          'x-omni-approval': $('#contentUploadApproval').value,
          'x-omni-source-note': encodeURIComponent($('#contentUploadSource').value.trim()),
          'x-omni-file-name': encodeURIComponent(file.name)
        },
        body: file
      });
      $('#contentUploadDialog').close();
      await loadLibrary();
      showToast('File added to the shared library.');
    } catch (error) { feedback.textContent = error.message; }
  });

  ['contentLibrarySearch', 'contentLibraryType', 'contentLibraryPlatform', 'contentLibraryApproval'].forEach(id => {
    $(`#${id}`)?.addEventListener(id === 'contentLibrarySearch' ? 'input' : 'change', renderLibrary);
  });
  $('#clearContentFilters')?.addEventListener('click', () => {
    $('#contentLibrarySearch').value = '';
    $('#contentLibraryType').value = 'all';
    $('#contentLibraryPlatform').value = 'all';
    $('#contentLibraryApproval').value = 'all';
    renderLibrary();
  });
  $('#createContentItem')?.addEventListener('click', () => openEditor());
  $('#uploadContentAsset')?.addEventListener('click', () => {
    $('#contentUploadForm').reset();
    $('#contentUploadFeedback').textContent = '';
    $('#contentUploadFileMeta').textContent = 'No file selected';
    $('#contentUploadDialog').showModal();
  });
  $('#closeContentEditor')?.addEventListener('click', () => $('#contentEditorDialog').close());
  $('#closeContentUpload')?.addEventListener('click', () => $('#contentUploadDialog').close());
  $('#retireContentFromEditor')?.addEventListener('click', () => retireItem(items.find(item => String(item.id) === $('#contentEditorId').value)));
  $('#contentUploadFile')?.addEventListener('change', event => {
    const file = event.target.files[0];
    $('#contentUploadFileMeta').textContent = file ? `${file.name} · ${formatBytes(file.size)}` : 'No file selected';
    if (file?.type.startsWith('image/')) $('#contentUploadKind').value = 'image';
    else if (file?.type.startsWith('video/')) $('#contentUploadKind').value = 'video';
    else if (file) $('#contentUploadKind').value = 'document';
    if (file && !$('#contentUploadTitle').value) $('#contentUploadTitle').value = file.name.replace(/\.[^.]+$/, '');
  });
  document.querySelector('[data-view="content"]')?.addEventListener('click', () => { if (!loaded) loadLibrary(); });
  if (!document.querySelector('[data-view-panel="content"]')?.hidden) loadLibrary();
})();
