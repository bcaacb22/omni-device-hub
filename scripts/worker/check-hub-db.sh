#!/usr/bin/env bash
# Read-only integrity and content check for the deployed inventory database.
# Runs as the omni-hub service account so file permissions stay unchanged.

set -u

HUB_DATA_DIR=${OMNI_HUB_DATA_DIR:-/var/lib/omni-hub}
DB=${OMNI_DB_PATH:-$HUB_DATA_DIR/omni-inventory.db}
NODE_BIN=${NODE_BIN:-/usr/local/bin/node}

# The path arrives by environment: argv indexing differs when the script is piped in.
sudo -u omni-hub env "OMNI_CHECK_DB=$DB" "$NODE_BIN" - <<'JS'
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(process.env.OMNI_CHECK_DB, { readOnly: true });
const line = (key, value) => console.log(`${key}=${value}`);
const one = sql => db.prepare(sql).get();

line('INTEGRITY_CHECK', one('PRAGMA integrity_check').integrity_check);
line('JOURNAL_MODE', one('PRAGMA journal_mode').journal_mode);
line('DEVICES_TOTAL', one('SELECT COUNT(*) AS c FROM devices').c);
line('ACTIVE_REDROID_DEVICES', one("SELECT COUNT(*) AS c FROM devices WHERE provider = 'redroid' AND status != 'retired'").c);
line('RETIRED_DEVICES', one("SELECT COUNT(*) AS c FROM devices WHERE status = 'retired'").c);
line('ASSIGNMENTS_ACTIVE', one('SELECT COUNT(*) AS c FROM device_assignments WHERE active = 1').c);
line('ASSIGNMENTS_INACTIVE', one('SELECT COUNT(*) AS c FROM device_assignments WHERE active = 0').c);
line('ACCOUNTS_TOTAL', one('SELECT COUNT(*) AS c FROM platform_accounts').c);
line('ACCOUNTS_TIKTOK', one("SELECT COUNT(*) AS c FROM platform_accounts WHERE platform = 'tiktok'").c);
line('ACCOUNTS_INSTAGRAM', one("SELECT COUNT(*) AS c FROM platform_accounts WHERE platform = 'instagram'").c);
line('ACCOUNTS_WITH_CREDENTIALS', one('SELECT COUNT(*) AS c FROM platform_accounts WHERE has_credentials = 1').c);
line('PROXIES_TOTAL', one('SELECT COUNT(*) AS c FROM proxies').c);
line('EVENTS_TOTAL', one('SELECT COUNT(*) AS c FROM device_events').c);
line('LATEST_EVENT_AT', one('SELECT created_at FROM device_events ORDER BY id DESC LIMIT 1')?.created_at ?? 'none');

const pilot = one('SELECT id, account_id, device_id, proxy_id, active FROM device_assignments WHERE id = 16');
line('ASSIGNMENT_16', pilot
  ? `account=${pilot.account_id} device=${pilot.device_id} proxy=${pilot.proxy_id} active=${pilot.active}`
  : 'missing');
const device = one('SELECT provider, adb_serial, status FROM devices WHERE id = 1');
line('DEVICE_1', device ? `provider=${device.provider} serial=${device.adb_serial} status=${device.status}` : 'missing');
line('MIGRATIONS_APPLIED', db.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get().c);
db.close();
JS
echo "DB_CHECK_RESULT=done"
