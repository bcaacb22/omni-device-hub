import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const KINDS = new Set(['message', 'caption', 'note', 'hashtag', 'posting_package', 'image', 'video', 'document']);
const TEXT_KINDS = new Set(['message', 'caption', 'note', 'hashtag', 'posting_package']);
const FILE_KINDS = new Set(['image', 'video', 'document']);
const PLATFORMS = new Set(['instagram', 'facebook', 'tiktok', 'snapchat', 'telegram', 'discord']);
const APPROVALS = new Set(['draft', 'approved', 'retired']);
const MIME = new Map([
  ['image/png', { ext: '.png', kind: 'image' }], ['image/jpeg', { ext: '.jpg', kind: 'image' }],
  ['image/gif', { ext: '.gif', kind: 'image' }], ['image/webp', { ext: '.webp', kind: 'image' }],
  ['video/mp4', { ext: '.mp4', kind: 'video' }], ['video/webm', { ext: '.webm', kind: 'video' }],
  ['application/pdf', { ext: '.pdf', kind: 'document' }], ['text/plain', { ext: '.txt', kind: 'document' }]
]);

const stamp = clock => clock().toISOString();
const clean = value => String(value ?? '').trim();
const parseTags = value => [...new Set((Array.isArray(value) ? value : clean(value).split(','))
  .map(tag => clean(tag).toLowerCase()).filter(Boolean))].slice(0, 30);
const transaction = (db, work) => { db.exec('BEGIN IMMEDIATE'); try { const result = work(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; } };

function validateMagic(mime, bytes) {
  const ascii = bytes.toString('ascii');
  if (mime === 'image/png') return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (mime === 'image/jpeg') return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mime === 'image/gif') return ascii.startsWith('GIF87a') || ascii.startsWith('GIF89a');
  if (mime === 'image/webp') return ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP';
  if (mime === 'video/mp4') return ascii.slice(4, 8) === 'ftyp';
  if (mime === 'video/webm') return bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  if (mime === 'application/pdf') return ascii.startsWith('%PDF-');
  if (mime === 'text/plain') return !bytes.includes(0);
  return false;
}

export function createContentLibrary({ db, rootDir, clock = () => new Date(), maxUploadBytes = 100 * 1024 * 1024 } = {}) {
  if (!db) throw new Error('Content Library requires a database.');
  if (!rootDir) throw new Error('Content Library requires a storage directory.');

  const tagsFor = id => db.prepare(`SELECT tag FROM content_asset_tags WHERE asset_id = ? ORDER BY tag`).all(id).map(row => row.tag);
  const publicAsset = row => row ? {
    id: row.id, kind: row.kind, title: row.title, body: row.body, platform: row.platform,
    scope: row.scope, owner: row.owner, approvalState: row.approval_state, mimeType: row.mime_type,
    originalName: row.original_name, byteSize: row.byte_size, sha256: row.sha256,
    sourceNote: row.source_note, useCount: row.use_count, tags: tagsFor(row.id),
    hasFile: Boolean(row.storage_key), createdAt: row.created_at, updatedAt: row.updated_at
  } : null;
  const find = id => db.prepare(`SELECT * FROM content_assets WHERE id = ? AND active = 1`).get(clean(id));
  const writeTags = (id, tags) => {
    db.prepare(`DELETE FROM content_asset_tags WHERE asset_id = ?`).run(id);
    const insert = db.prepare(`INSERT INTO content_asset_tags (asset_id, tag) VALUES (?, ?)`);
    for (const tag of parseTags(tags)) insert.run(id, tag);
  };
  const values = (input, current = {}) => {
    const kind = clean(input.kind ?? current.kind).toLowerCase();
    const title = clean(input.title ?? current.title);
    const body = input.body === undefined ? (current.body ?? null) : (clean(input.body) || null);
    const platform = clean(input.platform === undefined ? current.platform : input.platform).toLowerCase() || null;
    const scope = clean(input.scope ?? current.scope ?? 'team').toLowerCase();
    const approvalState = clean(input.approvalState ?? current.approval_state ?? 'draft').toLowerCase();
    const owner = clean(input.owner === undefined ? current.owner : input.owner) || null;
    const sourceNote = clean(input.sourceNote === undefined ? current.source_note : input.sourceNote) || null;
    if (!KINDS.has(kind)) throw new Error('Choose a supported content type.');
    if (!title || title.length > 120) throw new Error('Content title must be between 1 and 120 characters.');
    if (platform && !PLATFORMS.has(platform)) throw new Error('Choose a supported platform.');
    if (!['personal', 'team'].includes(scope)) throw new Error('Content scope must be personal or team.');
    if (!APPROVALS.has(approvalState)) throw new Error('Choose draft, approved, or retired.');
    if (body && body.length > 20_000) throw new Error('Text content is too long.');
    if (current.id && FILE_KINDS.has(current.kind) !== FILE_KINDS.has(kind)) throw new Error('Create a new item to change between text and file content.');
    if (TEXT_KINDS.has(kind) && !body) throw new Error('Text content is required for this type.');
    if (FILE_KINDS.has(kind) && !current.storage_key) throw new Error('Upload a file for this content type.');
    return { kind, title, body, platform, scope, approvalState, owner, sourceNote, tags: parseTags(input.tags ?? tagsFor(current.id || '')) };
  };
  const audit = (actor, type, detail, at) => db.prepare(`INSERT INTO device_events (actor, event_type, result, detail, created_at) VALUES (?, ?, 'ok', ?, ?)`)
    .run(clean(actor) || 'operator', type, detail, at);

  function list({ query = '', kind = '', platform = '', approvalState = '' } = {}) {
    const rows = db.prepare(`SELECT * FROM content_assets WHERE active = 1 ORDER BY updated_at DESC, title`).all();
    const needle = clean(query).toLowerCase();
    const items = rows.map(publicAsset).filter(item => (!kind || item.kind === kind) && (!platform || item.platform === platform) &&
      (!approvalState || item.approvalState === approvalState) && (!needle || [item.title, item.body, item.originalName, ...item.tags].join('\n').toLowerCase().includes(needle)));
    const counts = { total: items.length, approved: items.filter(item => item.approvalState === 'approved').length,
      draft: items.filter(item => item.approvalState === 'draft').length, files: items.filter(item => item.hasFile).length };
    return { items, counts };
  }

  function createText(input, { actor = 'operator' } = {}) {
    const cleaned = values(input);
    if (!TEXT_KINDS.has(cleaned.kind)) throw new Error('Use the upload endpoint for files.');
    const id = randomUUID(); const at = stamp(clock);
    transaction(db, () => {
      db.prepare(`INSERT INTO content_assets (id, kind, title, body, platform, scope, owner, approval_state, source_note, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, cleaned.kind, cleaned.title, cleaned.body, cleaned.platform, cleaned.scope, cleaned.owner, cleaned.approvalState, cleaned.sourceNote, at, at);
      writeTags(id, cleaned.tags); audit(actor, 'content.asset.created', `asset=${id} kind=${cleaned.kind}`, at);
    });
    return publicAsset(find(id));
  }

  function update(id, input, { actor = 'operator' } = {}) {
    const current = find(id); if (!current) throw new Error('That content item does not exist.');
    const cleaned = values(input, current); const at = stamp(clock);
    transaction(db, () => {
      db.prepare(`UPDATE content_assets SET kind=?, title=?, body=?, platform=?, scope=?, owner=?, approval_state=?, source_note=?, updated_at=? WHERE id=?`)
        .run(cleaned.kind, cleaned.title, cleaned.body, cleaned.platform, cleaned.scope, cleaned.owner, cleaned.approvalState, cleaned.sourceNote, at, current.id);
      writeTags(current.id, cleaned.tags); audit(actor, 'content.asset.updated', `asset=${current.id} approval=${cleaned.approvalState}`, at);
    });
    return publicAsset(find(current.id));
  }

  async function upload(readable, metadata, { actor = 'operator', contentLength } = {}) {
    const mime = clean(metadata.mimeType).toLowerCase(); const spec = MIME.get(mime);
    const kind = clean(metadata.kind).toLowerCase();
    const declared = Number(contentLength);
    if (!spec || spec.kind !== kind) throw new Error('File type does not match the selected content type.');
    if (!Number.isSafeInteger(declared) || declared <= 0) throw new Error('A valid Content-Length is required.');
    if (declared > maxUploadBytes) throw new Error(`Upload exceeds the ${Math.floor(maxUploadBytes / 1024 / 1024)} MB limit.`);
    const originalName = clean(metadata.originalName);
    if (!originalName || originalName.length > 255 || /[\\/\0]/.test(originalName)) throw new Error('Choose a valid file name.');
    const cleaned = values({ ...metadata, body: null }, { storage_key: 'pending' });
    const id = randomUUID(); const temp = join(rootDir, `.upload-${id}.tmp`); const storageKey = `${id}${spec.ext}`; const final = join(rootDir, storageKey);
    await mkdir(rootDir, { recursive: true, mode: 0o750 });
    let size = 0; const hash = createHash('sha256');
    const meter = new Transform({ transform(chunk, _encoding, callback) { size += chunk.length; if (size > maxUploadBytes) return callback(new Error('Upload exceeds the configured limit.')); hash.update(chunk); callback(null, chunk); } });
    try {
      await pipeline(readable, meter, createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
      if (size !== declared) throw new Error('Upload length did not match Content-Length.');
      const handle = await open(temp, 'r'); const header = Buffer.alloc(16); const { bytesRead } = await handle.read(header, 0, 16, 0); await handle.close();
      if (!validateMagic(mime, header.subarray(0, bytesRead))) throw new Error('File signature does not match its declared type.');
      const digest = hash.digest('hex');
      if (db.prepare(`SELECT 1 FROM content_assets WHERE sha256 = ? AND active = 1`).get(digest)) throw new Error('That exact file is already in the library.');
      await rename(temp, final); const at = stamp(clock);
      try {
        transaction(db, () => {
          db.prepare(`INSERT INTO content_assets (id, kind, title, platform, scope, owner, approval_state, mime_type, original_name, byte_size, sha256, storage_key, source_note, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, cleaned.kind, cleaned.title, cleaned.platform, cleaned.scope, cleaned.owner, cleaned.approvalState, mime, originalName, size, digest, storageKey, cleaned.sourceNote, at, at);
          writeTags(id, cleaned.tags); audit(actor, 'content.asset.created', `asset=${id} kind=${cleaned.kind} bytes=${size}`, at);
        });
      } catch (error) { await unlink(final).catch(() => {}); throw error; }
      return publicAsset(find(id));
    } catch (error) { await unlink(temp).catch(() => {}); throw error; }
  }

  function deactivate(id, { actor = 'operator' } = {}) {
    const current = find(id); if (!current) throw new Error('That content item does not exist.');
    const at = stamp(clock); db.prepare(`UPDATE content_assets SET active=0, approval_state='retired', updated_at=? WHERE id=?`).run(at, current.id);
    audit(actor, 'content.asset.deactivated', `asset=${current.id}`, at); return { id: current.id, active: false };
  }
  function recordUse(id, { actor = 'operator', conversationId = null, accountId = null, purpose = 'draft_insert' } = {}) {
    const current = find(id); if (!current) throw new Error('That content item does not exist.');
    if (current.approval_state !== 'approved') throw new Error('Only approved content can be used in an operator draft.');
    const at = stamp(clock); transaction(db, () => {
      db.prepare(`UPDATE content_assets SET use_count=use_count+1, updated_at=? WHERE id=?`).run(at, current.id);
      db.prepare(`INSERT INTO content_asset_usage (id, asset_id, actor, conversation_id, account_id, purpose, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(randomUUID(), current.id, clean(actor) || 'operator', conversationId, accountId, clean(purpose) || 'draft_insert', at);
      audit(actor, 'content.asset.used', `asset=${current.id} purpose=${clean(purpose) || 'draft_insert'}`, at);
    }); return publicAsset(find(current.id));
  }
  function file(id) {
    const current = find(id); if (!current?.storage_key || !/^[0-9a-f-]{36}\.[a-z0-9]+$/.test(current.storage_key)) throw new Error('That file is unavailable.');
    return { item: publicAsset(current), path: join(rootDir, current.storage_key), stream: () => createReadStream(join(rootDir, current.storage_key)) };
  }
  return { list, createText, update, upload, deactivate, recordUse, file };
}
