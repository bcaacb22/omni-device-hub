// Schema migrations for the Omni Device Hub inventory store.
//
// Rules for this file:
// - Migrations are append-only. Never edit an applied migration; add a new one.
// - Each entry runs inside its own transaction and is recorded in schema_migrations.
// - SQLite is the first-vertical-slice store. Column names deliberately mirror the
//   unified Postgres schema (db/unified/schema.sql) so this can move later without
//   renaming the API surface.
// - Platform-specific extras belong in the `metadata` JSON columns, matching the
//   "prefer meta over new columns" convention in CHANGE_IMPACT_PLAYBOOK.md.

export const PROVIDERS = ['redroid', 'ldplayer', 'physical', 'duoplus'];
export const PROTOCOLS = ['http', 'https', 'socks4', 'socks5'];
export const PLATFORMS = ['instagram', 'facebook', 'tiktok', 'snapchat', 'telegram', 'discord'];

const list = values => values.map(value => `'${value}'`).join(', ');

export const migrations = [
  {
    name: '001_initial_inventory',
    sql: `
      CREATE TABLE device_hosts (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        provider          TEXT NOT NULL CHECK (provider IN (${list(PROVIDERS)})),
        name              TEXT NOT NULL,
        address           TEXT,
        status            TEXT NOT NULL DEFAULT 'unknown'
                            CHECK (status IN ('unknown', 'online', 'offline', 'degraded')),
        last_heartbeat_at TEXT,
        metadata          TEXT NOT NULL DEFAULT '{}',
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_device_hosts_identity ON device_hosts(provider, name);

      CREATE TABLE devices (
        id                 INTEGER PRIMARY KEY AUTOINCREMENT,
        host_id            INTEGER REFERENCES device_hosts(id) ON DELETE SET NULL,
        provider           TEXT NOT NULL CHECK (provider IN (${list(PROVIDERS)})),
        provider_device_id TEXT NOT NULL,
        adb_serial         TEXT,
        display_name       TEXT,
        android_version    TEXT,
        status             TEXT NOT NULL DEFAULT 'unknown'
                             CHECK (status IN ('unknown', 'online', 'offline', 'unauthorized', 'expired', 'retired')),
        data_path          TEXT,
        metadata           TEXT NOT NULL DEFAULT '{}',
        first_seen_at      TEXT,
        last_seen_at       TEXT,
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_devices_identity ON devices(provider, provider_device_id);
      CREATE UNIQUE INDEX idx_devices_adb_serial ON devices(adb_serial) WHERE adb_serial IS NOT NULL;
      CREATE INDEX idx_devices_host ON devices(host_id);

      CREATE TABLE proxies (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        protocol          TEXT NOT NULL CHECK (protocol IN (${list(PROTOCOLS)})),
        host              TEXT NOT NULL,
        port              INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
        username          TEXT NOT NULL DEFAULT '',
        secret_ref        TEXT,
        secret_cipher     TEXT,
        has_secret        INTEGER NOT NULL DEFAULT 0 CHECK (has_secret IN (0, 1)),
        label             TEXT,
        status            TEXT NOT NULL DEFAULT 'unknown'
                            CHECK (status IN ('unknown', 'active', 'dead', 'disabled')),
        verified_exit_ip  TEXT,
        country           TEXT,
        last_checked_at   TEXT,
        last_check_result TEXT,
        last_check_error  TEXT,
        metadata          TEXT NOT NULL DEFAULT '{}',
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_proxies_identity ON proxies(protocol, host, port, username);

      CREATE TABLE platform_accounts (
        id                  INTEGER PRIMARY KEY AUTOINCREMENT,
        platform            TEXT NOT NULL CHECK (platform IN (${list(PLATFORMS)})),
        username            TEXT NOT NULL,
        username_normalized TEXT NOT NULL,
        display_name        TEXT,
        external_id         TEXT,
        status              TEXT NOT NULL DEFAULT 'unknown'
                              CHECK (status IN ('unknown', 'connected', 'disconnected', 'warming', 'error', 'banned')),
        transport           TEXT,
        last_login_at       TEXT,
        metadata            TEXT NOT NULL DEFAULT '{}',
        created_at          TEXT NOT NULL,
        updated_at          TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_platform_accounts_identity
        ON platform_accounts(platform, username_normalized);

      CREATE TABLE device_assignments (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id  INTEGER NOT NULL REFERENCES platform_accounts(id) ON DELETE CASCADE,
        device_id   INTEGER REFERENCES devices(id) ON DELETE SET NULL,
        proxy_id    INTEGER REFERENCES proxies(id) ON DELETE SET NULL,
        active      INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        notes       TEXT,
        created_by  TEXT,
        released_at TEXT,
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL,
        CHECK (device_id IS NOT NULL OR proxy_id IS NOT NULL)
      );
      -- One live assignment per account, per device, and per proxy. An explicit
      -- operator override releases the previous assignment instead of bypassing this.
      CREATE UNIQUE INDEX idx_assignments_active_account
        ON device_assignments(account_id) WHERE active = 1;
      CREATE UNIQUE INDEX idx_assignments_active_device
        ON device_assignments(device_id) WHERE active = 1 AND device_id IS NOT NULL;
      CREATE UNIQUE INDEX idx_assignments_active_proxy
        ON device_assignments(proxy_id) WHERE active = 1 AND proxy_id IS NOT NULL;

      CREATE TABLE device_events (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        actor      TEXT NOT NULL DEFAULT 'operator',
        device_id  INTEGER REFERENCES devices(id) ON DELETE SET NULL,
        account_id INTEGER REFERENCES platform_accounts(id) ON DELETE SET NULL,
        proxy_id   INTEGER REFERENCES proxies(id) ON DELETE SET NULL,
        event_type TEXT NOT NULL,
        result     TEXT NOT NULL DEFAULT 'ok',
        detail     TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_device_events_created ON device_events(created_at DESC);
      CREATE INDEX idx_device_events_type ON device_events(event_type, created_at DESC);
    `
  },
  {
    name: '002_retire_legacy_providers',
    sql: `
      ALTER TABLE device_assignments ADD COLUMN archived INTEGER NOT NULL DEFAULT 0
        CHECK (archived IN (0, 1));
      CREATE INDEX idx_assignments_archived ON device_assignments(archived);
    `,
    after(db) {
      archiveLegacyInventory(db);
    }
  },
  {
    name: '003_account_credentials',
    sql: `
      ALTER TABLE platform_accounts ADD COLUMN has_credentials INTEGER NOT NULL DEFAULT 0
        CHECK (has_credentials IN (0, 1));
      ALTER TABLE platform_accounts ADD COLUMN credential_ref TEXT;
      ALTER TABLE platform_accounts ADD COLUMN credential_cipher TEXT;
      ALTER TABLE platform_accounts ADD COLUMN has_totp INTEGER NOT NULL DEFAULT 0
        CHECK (has_totp IN (0, 1));
      ALTER TABLE platform_accounts ADD COLUMN totp_ref TEXT;
      ALTER TABLE platform_accounts ADD COLUMN totp_cipher TEXT;
      ALTER TABLE platform_accounts ADD COLUMN credentials_updated_at TEXT;
      ALTER TABLE platform_accounts ADD COLUMN android_session_confirmed INTEGER NOT NULL DEFAULT 0
        CHECK (android_session_confirmed IN (0, 1));
      ALTER TABLE platform_accounts ADD COLUMN android_session_confirmed_at TEXT;
      ALTER TABLE platform_accounts ADD COLUMN login_verification_required INTEGER NOT NULL DEFAULT 0
        CHECK (login_verification_required IN (0, 1));
    `
  },
  {
    name: '004_agnes_conversations',
    sql: `
      CREATE TABLE agnes_conversations (
        id              TEXT PRIMARY KEY,
        selected_serial TEXT,
        title           TEXT NOT NULL,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL
      );

      CREATE TABLE agnes_messages (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL REFERENCES agnes_conversations(id) ON DELETE CASCADE,
        role            TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        content         TEXT NOT NULL,
        created_at      TEXT NOT NULL
      );
      CREATE INDEX idx_agnes_messages_conversation
        ON agnes_messages(conversation_id, id);

      CREATE TABLE agnes_actions (
        id              TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES agnes_conversations(id) ON DELETE CASCADE,
        tool_name       TEXT NOT NULL,
        args_json       TEXT NOT NULL,
        label           TEXT NOT NULL,
        effect          TEXT NOT NULL,
        status          TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'completed', 'failed', 'cancelled')),
        result_json     TEXT,
        expires_at      TEXT NOT NULL,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL
      );
      CREATE INDEX idx_agnes_actions_conversation
        ON agnes_actions(conversation_id, created_at DESC);
    `
  },
  {
    name: '005_platform_workflow_core',
    sql: `
      CREATE TABLE platform_conversations (
        id                    TEXT PRIMARY KEY,
        platform              TEXT NOT NULL CHECK (platform IN (${list(PLATFORMS)})),
        account_id            INTEGER NOT NULL REFERENCES platform_accounts(id) ON DELETE CASCADE,
        external_id           TEXT NOT NULL,
        peer_external_id      TEXT,
        peer_username         TEXT,
        peer_display_name     TEXT,
        peer_avatar_url       TEXT,
        status                TEXT NOT NULL DEFAULT 'read'
                                CHECK (status IN ('unread', 'read', 'needs_reply', 'replied', 'closed')),
        archived              INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
        unread_count          INTEGER NOT NULL DEFAULT 0 CHECK (unread_count >= 0),
        priority              TEXT NOT NULL DEFAULT 'normal'
                                CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
        stage_key             TEXT,
        assigned_operator     TEXT,
        sync_cursor           TEXT,
        last_message_text     TEXT,
        last_message_at       TEXT,
        last_message_direction TEXT CHECK (last_message_direction IN ('inbound', 'outbound')),
        metadata              TEXT NOT NULL DEFAULT '{}',
        created_at            TEXT NOT NULL,
        updated_at            TEXT NOT NULL,
        UNIQUE (account_id, external_id)
      );
      CREATE INDEX idx_platform_conversations_account_activity
        ON platform_conversations(account_id, last_message_at DESC);
      CREATE INDEX idx_platform_conversations_work_queue
        ON platform_conversations(archived, priority, status, last_message_at DESC);

      CREATE TABLE platform_messages (
        id               TEXT PRIMARY KEY,
        conversation_id  TEXT NOT NULL REFERENCES platform_conversations(id) ON DELETE CASCADE,
        account_id       INTEGER NOT NULL REFERENCES platform_accounts(id) ON DELETE CASCADE,
        external_id      TEXT,
        client_action_id TEXT,
        direction        TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
        body             TEXT,
        media_json       TEXT NOT NULL DEFAULT '[]',
        status           TEXT NOT NULL DEFAULT 'observed'
                           CHECK (status IN ('observed', 'draft', 'queued', 'sending', 'sent', 'delivered', 'failed')),
        sent_at          TEXT,
        observed_at      TEXT NOT NULL,
        metadata         TEXT NOT NULL DEFAULT '{}',
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_platform_messages_external_identity
        ON platform_messages(account_id, external_id) WHERE external_id IS NOT NULL;
      CREATE UNIQUE INDEX idx_platform_messages_client_action
        ON platform_messages(client_action_id) WHERE client_action_id IS NOT NULL;
      CREATE INDEX idx_platform_messages_thread
        ON platform_messages(conversation_id, sent_at, created_at);

      CREATE TABLE conversation_notes (
        id              TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES platform_conversations(id) ON DELETE CASCADE,
        actor           TEXT NOT NULL,
        body            TEXT NOT NULL,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL
      );
      CREATE INDEX idx_conversation_notes_thread
        ON conversation_notes(conversation_id, created_at DESC);

      CREATE TABLE conversation_labels (
        conversation_id TEXT NOT NULL REFERENCES platform_conversations(id) ON DELETE CASCADE,
        label           TEXT NOT NULL,
        actor           TEXT NOT NULL,
        created_at      TEXT NOT NULL,
        PRIMARY KEY (conversation_id, label)
      );

      CREATE TABLE workflow_stages (
        id         TEXT PRIMARY KEY,
        platform   TEXT CHECK (platform IS NULL OR platform IN (${list(PLATFORMS)})),
        key        TEXT NOT NULL,
        name       TEXT NOT NULL,
        color      TEXT,
        position   INTEGER NOT NULL DEFAULT 0,
        active     INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_workflow_stages_identity
        ON workflow_stages(COALESCE(platform, ''), key);

      CREATE TABLE platform_action_receipts (
        id                 TEXT PRIMARY KEY,
        action_name        TEXT NOT NULL,
        idempotency_key    TEXT NOT NULL UNIQUE,
        platform           TEXT NOT NULL CHECK (platform IN (${list(PLATFORMS)})),
        actor              TEXT NOT NULL,
        account_id         INTEGER REFERENCES platform_accounts(id) ON DELETE SET NULL,
        device_id          INTEGER REFERENCES devices(id) ON DELETE SET NULL,
        proxy_id           INTEGER REFERENCES proxies(id) ON DELETE SET NULL,
        conversation_id    TEXT REFERENCES platform_conversations(id) ON DELETE SET NULL,
        approval_state     TEXT NOT NULL DEFAULT 'not_required'
                               CHECK (approval_state IN ('not_required', 'pending', 'approved', 'rejected', 'expired')),
        execution_state    TEXT NOT NULL DEFAULT 'queued'
                               CHECK (execution_state IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
        request_json       TEXT NOT NULL DEFAULT '{}',
        result_json        TEXT,
        evidence_json      TEXT,
        failure_code       TEXT,
        failure_detail     TEXT,
        approved_by        TEXT,
        approved_at        TEXT,
        started_at         TEXT,
        completed_at       TEXT,
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL
      );
      CREATE INDEX idx_platform_action_receipts_work_queue
        ON platform_action_receipts(execution_state, created_at);
      CREATE INDEX idx_platform_action_receipts_context
        ON platform_action_receipts(account_id, conversation_id, created_at DESC);
    `
  },
  {
    name: '006_conversation_note_source_identity',
    sql: `
      ALTER TABLE conversation_notes ADD COLUMN source TEXT NOT NULL DEFAULT 'omni';
      ALTER TABLE conversation_notes ADD COLUMN external_id TEXT;
      CREATE UNIQUE INDEX idx_conversation_notes_source_identity
        ON conversation_notes(conversation_id, source, external_id)
        WHERE external_id IS NOT NULL;
    `
  },
  {
    name: '007_message_library_and_followups',
    sql: `
      CREATE TABLE message_templates (
        id          TEXT PRIMARY KEY,
        platform    TEXT CHECK (platform IS NULL OR platform IN (${list(PLATFORMS)})),
        kind        TEXT NOT NULL CHECK (kind IN ('quick', 'stored')),
        name        TEXT NOT NULL,
        body        TEXT NOT NULL,
        shortcut    TEXT,
        scope       TEXT NOT NULL DEFAULT 'team' CHECK (scope IN ('personal', 'team')),
        owner       TEXT,
        active      INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        use_count   INTEGER NOT NULL DEFAULT 0 CHECK (use_count >= 0),
        metadata    TEXT NOT NULL DEFAULT '{}',
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL
      );
      CREATE INDEX idx_message_templates_library
        ON message_templates(active, kind, platform, name);
      CREATE UNIQUE INDEX idx_message_templates_shortcut
        ON message_templates(COALESCE(platform, ''), shortcut)
        WHERE active = 1 AND shortcut IS NOT NULL;

      CREATE TABLE conversation_followups (
        id              TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES platform_conversations(id) ON DELETE CASCADE,
        account_id      INTEGER NOT NULL REFERENCES platform_accounts(id) ON DELETE CASCADE,
        mode            TEXT NOT NULL CHECK (mode IN ('reminder', 'ai_draft', 'approved_template')),
        due_at          TEXT NOT NULL,
        template_id     TEXT REFERENCES message_templates(id) ON DELETE SET NULL,
        note            TEXT,
        status          TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'completed', 'cancelled')),
        stop_on_reply   INTEGER NOT NULL DEFAULT 1 CHECK (stop_on_reply IN (0, 1)),
        actor           TEXT NOT NULL,
        completed_at    TEXT,
        cancelled_at    TEXT,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_conversation_followups_pending
        ON conversation_followups(conversation_id) WHERE status = 'pending';
      CREATE INDEX idx_conversation_followups_queue
        ON conversation_followups(status, due_at);

      INSERT INTO message_templates
        (id, platform, kind, name, body, shortcut, scope, active, created_at, updated_at)
      VALUES
        ('quick-greeting', NULL, 'quick', 'Greeting',
         'Hi! Thanks for reaching out. How can I help?', 'greeting', 'team', 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
        ('quick-follow-up', NULL, 'quick', 'Follow-up',
         'Just checking back in—did you get a chance to review my last message?', 'followup', 'team', 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
        ('quick-acknowledge', NULL, 'quick', 'Acknowledgement',
         'Got it—thank you for the update.', 'thanks', 'team', 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
    `
  }
];

const LEGACY_PROVIDERS = ['duoplus', 'ldplayer', 'physical'];

// Idempotent data migration. Rows are retired/archived in place; nothing is deleted.
export function archiveLegacyInventory(db, timestamp = new Date().toISOString()) {
  const retireDevices = db.prepare(
    `UPDATE devices
        SET status = 'retired', updated_at = ?
      WHERE provider IN ('duoplus', 'ldplayer', 'physical')
        AND status != 'retired'`
  );
  const parkHosts = db.prepare(
    `UPDATE device_hosts
        SET status = 'offline', updated_at = ?
      WHERE provider IN ('duoplus', 'ldplayer', 'physical')`
  );
  const archiveById = db.prepare(
    `UPDATE device_assignments
        SET archived = 1,
            active = 0,
            released_at = COALESCE(released_at, ?),
            updated_at = ?
      WHERE id BETWEEN 1 AND 15
        AND archived = 0`
  );
  const archiveBoundToLegacy = db.prepare(
    `UPDATE device_assignments
        SET archived = 1,
            active = 0,
            released_at = COALESCE(released_at, ?),
            updated_at = ?
      WHERE archived = 0
        AND device_id IN (
          SELECT id FROM devices
           WHERE provider IN ('duoplus', 'ldplayer', 'physical')
              OR status = 'retired'
        )`
  );
  retireDevices.run(timestamp);
  parkHosts.run(timestamp);
  archiveById.run(timestamp, timestamp);
  archiveBoundToLegacy.run(timestamp, timestamp);
  return { timestamp, legacyProviders: LEGACY_PROVIDERS };
}
