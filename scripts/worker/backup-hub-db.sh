#!/usr/bin/env bash
set -euo pipefail

DB_PATH="${OMNI_DB_PATH:-/var/lib/omni-hub/omni-inventory.db}"
BACKUP_DIR="${OMNI_BACKUP_DIR:-/var/lib/omni-hub/backups}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TARGET="$BACKUP_DIR/omni-inventory-$STAMP.db"

sudo install -d -o omni-hub -g omni-hub -m 0750 "$BACKUP_DIR"
sudo -u omni-hub env OMNI_SOURCE_DB="$DB_PATH" OMNI_TARGET_DB="$TARGET" \
  /usr/local/bin/node --input-type=module <<'NODE'
import { DatabaseSync } from 'node:sqlite';
const source = process.env.OMNI_SOURCE_DB;
const target = process.env.OMNI_TARGET_DB;
if (!source || !target) throw new Error('Backup paths are missing.');
const quote = value => `'${String(value).replaceAll("'", "''")}'`;
const db = new DatabaseSync(source, { readOnly: false });
try {
  const integrity = db.prepare('PRAGMA integrity_check').get()?.integrity_check;
  if (integrity !== 'ok') throw new Error(`Source integrity check failed: ${integrity}`);
  db.exec(`VACUUM INTO ${quote(target)}`);
} finally {
  db.close();
}
const backup = new DatabaseSync(target, { readOnly: true });
try {
  const integrity = backup.prepare('PRAGMA integrity_check').get()?.integrity_check;
  if (integrity !== 'ok') throw new Error(`Backup integrity check failed: ${integrity}`);
  console.log(`BACKUP_INTEGRITY=${integrity}`);
  console.log(`BACKUP_MIGRATIONS=${backup.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get().count}`);
} finally {
  backup.close();
}
NODE

sudo chmod 0640 "$TARGET"
sudo chown omni-hub:omni-hub "$TARGET"
echo "BACKUP_PATH=$TARGET"
echo "BACKUP_BYTES=$(sudo stat -c %s "$TARGET")"
echo "BACKUP_RESULT=ok"
