#!/usr/bin/env node
import { DatabaseSync } from 'node:sqlite';

const path = process.env.OMNI_INVENTORY_DB || '/var/lib/omni-hub/omni-inventory.db';
const db = new DatabaseSync(path);
db.exec('BEGIN IMMEDIATE');
try {
  db.exec(`
    UPDATE account_profiles
       SET status = CASE WHEN status IN ('loaded', 'loading') THEN 'validated' ELSE status END,
           loaded_device_id = NULL,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE loaded_device_id IS NOT NULL;

    UPDATE account_profiles
       SET status = 'loaded',
           loaded_device_id = (
             SELECT device_id FROM device_assignments
              WHERE device_assignments.account_id = account_profiles.account_id
                AND device_assignments.active = 1
                AND device_assignments.device_id IS NOT NULL
              ORDER BY device_assignments.id DESC LIMIT 1
           ),
           last_loaded_at = COALESCE(last_loaded_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
           last_error = NULL,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE EXISTS (
       SELECT 1 FROM device_assignments
        WHERE device_assignments.account_id = account_profiles.account_id
          AND device_assignments.active = 1
          AND device_assignments.device_id IS NOT NULL
     );
  `);
  db.exec('COMMIT');
} catch (error) {
  db.exec('ROLLBACK');
  throw error;
}
const rows = db.prepare(`
  SELECT source_label, status, loaded_device_id
    FROM account_profiles ORDER BY CAST(substr(source_label, 2) AS INTEGER)
`).all();
for (const row of rows) console.log(`PROFILE_${row.source_label}=${row.status}:${row.loaded_device_id || 'stored'}`);
console.log(`PROFILE_REGISTRY_COUNT=${rows.length}`);
console.log('PROFILE_RECONCILE_RESULT=ok');
db.close();
