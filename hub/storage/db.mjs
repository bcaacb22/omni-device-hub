// SQLite connection + migration runner for the Omni Device Hub inventory.
//
// This module is the only place that knows the storage engine. Everything above it
// talks through hub/inventory/repository.mjs, so moving to unified Postgres later
// means replacing these two files, not the API or the UI.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrations } from './migrations.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));

export const defaultDatabasePath = join(here, '..', 'data', 'omni-inventory.db');

export function resolveDatabasePath(explicit) {
  return explicit || process.env.OMNI_DB_PATH || defaultDatabasePath;
}

export function migrate(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name       TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
  )`);
  const applied = new Set(db.prepare('SELECT name FROM schema_migrations').all().map(row => row.name));
  const record = db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)');
  for (const migration of migrations) {
    if (applied.has(migration.name)) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (migration.sql) db.exec(migration.sql);
      if (typeof migration.after === 'function') migration.after(db);
      record.run(migration.name, new Date().toISOString());
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* the failed statement may have already unwound */ }
      throw new Error(`Migration ${migration.name} failed: ${error.message}`);
    }
  }
  return db;
}

export function openDatabase(explicitPath) {
  const path = resolveDatabasePath(explicitPath);
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  // WAL keeps the UI readable while an import writes. It is a no-op for :memory:.
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  return migrate(db);
}

// All-or-nothing writes. Imports rely on this so an invalid row cannot partially commit.
export function transaction(db, run) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* already unwound */ }
    throw error;
  }
}
