import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { openDatabase } from '../storage/db.mjs';
import { createContentLibrary } from '../platform/content-library.mjs';

const at = '2026-08-28T15:00:00.000Z';

async function harness(options = {}) {
  const rootDir = await mkdtemp(join(tmpdir(), 'omni-content-'));
  const db = openDatabase(':memory:');
  const service = createContentLibrary({ db, rootDir, clock: () => new Date(at), ...options });
  return { db, rootDir, service, close: async () => { db.close(); await rm(rootDir, { recursive: true, force: true }); } };
}

const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from('test-payload')]);

describe('platform-neutral Content Library', () => {
  test('creates, filters, updates, uses, audits, and retires approved text content', async () => {
    const h = await harness();
    try {
      const created = h.service.createText({ kind: 'message', title: 'Warm reply', body: 'Hello {{name}}',
        platform: 'tiktok', tags: ['Lead', 'Warm'], approvalState: 'draft' }, { actor: 'tim' });
      assert.deepEqual(created.tags, ['lead', 'warm']);
      assert.equal(h.service.list({ query: 'warm', platform: 'tiktok' }).items.length, 1);
      assert.throws(() => h.service.recordUse(created.id), /Only approved/);
      const approved = h.service.update(created.id, { approvalState: 'approved', tags: ['lead'] }, { actor: 'tim' });
      assert.equal(approved.approvalState, 'approved');
      assert.equal(h.service.recordUse(created.id, { actor: 'tim', purpose: 'draft_insert' }).useCount, 1);
      assert.deepEqual(h.service.deactivate(created.id, { actor: 'tim' }), { id: created.id, active: false });
      assert.equal(h.service.list().items.length, 0);
      assert.equal(h.db.prepare(`SELECT COUNT(*) AS count FROM device_events WHERE event_type LIKE 'content.asset.%'`).get().count, 4);
    } finally { await h.close(); }
  });

  test('streams a signature-checked file, hides storage paths, rejects duplicates, and retires safely', async () => {
    const h = await harness();
    try {
      const metadata = { kind: 'image', title: 'Approved hero', platform: 'instagram', tags: ['campaign'],
        approvalState: 'approved', originalName: 'hero.png', mimeType: 'image/png' };
      const item = await h.service.upload(Readable.from(png), metadata, { actor: 'tim', contentLength: png.length });
      assert.equal(item.hasFile, true);
      assert.equal(item.byteSize, png.length);
      assert.equal('storageKey' in item || 'path' in item, false);
      assert.equal((await readdir(h.rootDir)).length, 1);
      const file = h.service.file(item.id);
      assert.equal(file.item.id, item.id);
      assert.equal(file.path.startsWith(h.rootDir), true);
      await assert.rejects(() => h.service.upload(Readable.from(png), { ...metadata, title: 'Duplicate' },
        { contentLength: png.length }), /already in the library/);
      assert.deepEqual(await readdir(h.rootDir), [file.path.split(/[\\/]/).at(-1)]);
      h.service.deactivate(item.id);
      assert.throws(() => h.service.file(item.id), /unavailable/);
    } finally { await h.close(); }
  });

  test('rejects path traversal, false MIME signatures, and oversized uploads without orphan files', async () => {
    const h = await harness({ maxUploadBytes: 24 });
    try {
      await assert.rejects(() => h.service.upload(Readable.from(png), {
        kind: 'image', title: 'Bad name', originalName: '../bad.png', mimeType: 'image/png'
      }, { contentLength: png.length }), /valid file name/);
      const fake = Buffer.from('not a png payload');
      await assert.rejects(() => h.service.upload(Readable.from(fake), {
        kind: 'image', title: 'False signature', originalName: 'fake.png', mimeType: 'image/png'
      }, { contentLength: fake.length }), /signature/);
      await assert.rejects(() => h.service.upload(Readable.from(Buffer.alloc(25)), {
        kind: 'document', title: 'Too large', originalName: 'large.txt', mimeType: 'text/plain'
      }, { contentLength: 25 }), /exceeds/);
      assert.deepEqual(await readdir(h.rootDir), []);
      assert.equal(h.service.list().items.length, 0);
    } finally { await h.close(); }
  });
});
