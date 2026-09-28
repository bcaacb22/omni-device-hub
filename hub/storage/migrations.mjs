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
  },
  {
    name: '008_shared_content_library',
    sql: `
      CREATE TABLE content_assets (
        id              TEXT PRIMARY KEY,
        kind            TEXT NOT NULL CHECK (kind IN
                          ('message', 'caption', 'note', 'hashtag', 'posting_package',
                           'image', 'video', 'document')),
        title           TEXT NOT NULL,
        body            TEXT,
        platform        TEXT CHECK (platform IS NULL OR platform IN (${list(PLATFORMS)})),
        scope           TEXT NOT NULL DEFAULT 'team' CHECK (scope IN ('personal', 'team')),
        owner           TEXT,
        approval_state  TEXT NOT NULL DEFAULT 'draft'
                          CHECK (approval_state IN ('draft', 'approved', 'retired')),
        mime_type       TEXT,
        original_name   TEXT,
        byte_size       INTEGER CHECK (byte_size IS NULL OR byte_size >= 0),
        sha256          TEXT,
        storage_key     TEXT,
        source_note     TEXT,
        active          INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        use_count       INTEGER NOT NULL DEFAULT 0 CHECK (use_count >= 0),
        metadata        TEXT NOT NULL DEFAULT '{}',
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL
      );
      CREATE TABLE content_asset_tags (
        asset_id TEXT NOT NULL REFERENCES content_assets(id) ON DELETE CASCADE,
        tag      TEXT NOT NULL,
        PRIMARY KEY (asset_id, tag)
      );
      CREATE TABLE content_asset_usage (
        id              TEXT PRIMARY KEY,
        asset_id        TEXT NOT NULL REFERENCES content_assets(id) ON DELETE CASCADE,
        actor           TEXT NOT NULL,
        conversation_id TEXT REFERENCES platform_conversations(id) ON DELETE SET NULL,
        account_id      INTEGER REFERENCES platform_accounts(id) ON DELETE SET NULL,
        purpose         TEXT NOT NULL,
        created_at      TEXT NOT NULL
      );
      CREATE INDEX idx_content_assets_library
        ON content_assets(active, approval_state, kind, platform, title);
      CREATE UNIQUE INDEX idx_content_assets_sha256
        ON content_assets(sha256) WHERE active = 1 AND sha256 IS NOT NULL;
      CREATE INDEX idx_content_asset_tags_tag ON content_asset_tags(tag, asset_id);
      CREATE INDEX idx_content_asset_usage_asset ON content_asset_usage(asset_id, created_at DESC);
    `
  },
  {
    name: '009_account_profile_registry',
    sql: `
      CREATE TABLE account_profiles (
        id                      INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id              INTEGER NOT NULL UNIQUE
                                  REFERENCES platform_accounts(id) ON DELETE CASCADE,
        source_label            TEXT NOT NULL UNIQUE,
        source_provider         TEXT NOT NULL DEFAULT 'duoplus',
        source_device_id        TEXT,
        extract_dir             TEXT NOT NULL UNIQUE,
        app_archive_sha256      TEXT NOT NULL,
        identity_archive_sha256 TEXT NOT NULL,
        preferred_proxy_id      INTEGER REFERENCES proxies(id) ON DELETE SET NULL,
        preferred_android       TEXT,
        status                  TEXT NOT NULL DEFAULT 'archived'
                                  CHECK (status IN
                                    ('archived', 'validated', 'loading', 'loaded', 'blocked', 'error')),
        loaded_device_id        INTEGER REFERENCES devices(id) ON DELETE SET NULL,
        last_validated_at       TEXT,
        last_loaded_at          TEXT,
        last_error              TEXT,
        metadata                TEXT NOT NULL DEFAULT '{}',
        created_at              TEXT NOT NULL,
        updated_at              TEXT NOT NULL
      );
      CREATE INDEX idx_account_profiles_status
        ON account_profiles(status, source_label);
      CREATE INDEX idx_account_profiles_loaded_device
        ON account_profiles(loaded_device_id) WHERE loaded_device_id IS NOT NULL;
    `
  },
  {
    name: '010_discovery_scraping',
    sql: `
      CREATE TABLE scrape_jobs (
        id               TEXT PRIMARY KEY,
        name             TEXT NOT NULL,
        platform         TEXT NOT NULL CHECK (platform IN (${list(PLATFORMS)})),
        target_type      TEXT NOT NULL CHECK (target_type IN
                           ('profile', 'keyword', 'hashtag', 'post', 'comments', 'followers', 'following', 'seed_list')),
        query            TEXT NOT NULL,
        account_id       INTEGER REFERENCES platform_accounts(id) ON DELETE SET NULL,
        device_id        INTEGER REFERENCES devices(id) ON DELETE SET NULL,
        proxy_id         INTEGER REFERENCES proxies(id) ON DELETE SET NULL,
        status           TEXT NOT NULL DEFAULT 'draft' CHECK (status IN
                           ('draft', 'queued', 'running', 'paused', 'completed', 'failed', 'cancelled')),
        schedule_at      TEXT,
        cursor           TEXT,
        max_results      INTEGER NOT NULL DEFAULT 100 CHECK (max_results BETWEEN 1 AND 100000),
        observed_count   INTEGER NOT NULL DEFAULT 0 CHECK (observed_count >= 0),
        stored_count     INTEGER NOT NULL DEFAULT 0 CHECK (stored_count >= 0),
        duplicate_count  INTEGER NOT NULL DEFAULT 0 CHECK (duplicate_count >= 0),
        rejected_count   INTEGER NOT NULL DEFAULT 0 CHECK (rejected_count >= 0),
        config_json      TEXT NOT NULL DEFAULT '{}',
        progress_json    TEXT NOT NULL DEFAULT '{}',
        error_detail     TEXT,
        actor            TEXT NOT NULL,
        started_at       TEXT,
        completed_at     TEXT,
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL
      );
      CREATE INDEX idx_scrape_jobs_queue ON scrape_jobs(status, schedule_at, created_at);
      CREATE INDEX idx_scrape_jobs_platform ON scrape_jobs(platform, target_type, created_at DESC);

      CREATE TABLE scrape_results (
        id                 TEXT PRIMARY KEY,
        platform           TEXT NOT NULL CHECK (platform IN (${list(PLATFORMS)})),
        result_type        TEXT NOT NULL CHECK (result_type IN ('profile', 'post', 'comment', 'hashtag', 'sound')),
        external_id        TEXT NOT NULL,
        parent_external_id TEXT,
        username           TEXT,
        username_normalized TEXT,
        display_name       TEXT,
        profile_url        TEXT,
        source_url         TEXT,
        body               TEXT,
        avatar_url         TEXT,
        metrics_json       TEXT NOT NULL DEFAULT '{}',
        metadata_json      TEXT NOT NULL DEFAULT '{}',
        first_seen_at      TEXT NOT NULL,
        last_seen_at       TEXT NOT NULL,
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL,
        UNIQUE(platform, result_type, external_id)
      );
      CREATE INDEX idx_scrape_results_username
        ON scrape_results(platform, username_normalized) WHERE username_normalized IS NOT NULL;
      CREATE INDEX idx_scrape_results_seen ON scrape_results(platform, last_seen_at DESC);

      CREATE TABLE scrape_job_results (
        job_id        TEXT NOT NULL REFERENCES scrape_jobs(id) ON DELETE CASCADE,
        result_id     TEXT NOT NULL REFERENCES scrape_results(id) ON DELETE CASCADE,
        discovered_at TEXT NOT NULL,
        PRIMARY KEY (job_id, result_id)
      );
      CREATE INDEX idx_scrape_job_results_result ON scrape_job_results(result_id, job_id);

      CREATE TABLE discovery_leads (
        id                TEXT PRIMARY KEY,
        result_id         TEXT NOT NULL UNIQUE REFERENCES scrape_results(id) ON DELETE RESTRICT,
        platform          TEXT NOT NULL CHECK (platform IN (${list(PLATFORMS)})),
        username          TEXT,
        display_name      TEXT,
        status            TEXT NOT NULL DEFAULT 'new' CHECK (status IN
                           ('new', 'reviewing', 'qualified', 'suppressed', 'converted')),
        priority          TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
        stage_key         TEXT,
        assigned_operator TEXT,
        tags_json         TEXT NOT NULL DEFAULT '[]',
        notes             TEXT,
        source_job_id     TEXT REFERENCES scrape_jobs(id) ON DELETE SET NULL,
        actor             TEXT NOT NULL,
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL
      );
      CREATE INDEX idx_discovery_leads_queue ON discovery_leads(status, priority, created_at DESC);
      CREATE INDEX idx_discovery_leads_platform ON discovery_leads(platform, username);
    `
  },
  {
    // Campaigns and Automation. Until now every action in Omni was operator- or
    // AI-triggered one at a time, so nothing recurred on its own. This is the
    // scheduling engine: what to run, on which assignment, inside which window,
    // under which per-day limit, plus the run history that proves it happened.
    name: '011_automation_scheduling',
    sql: `
      CREATE TABLE automations (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        name              TEXT NOT NULL,
        -- Bound to an assignment, never to a bare device: that is what keeps an
        -- automation tied to one account, its proxy, and its safety evidence.
        assignment_id     INTEGER NOT NULL REFERENCES device_assignments(id) ON DELETE CASCADE,
        action            TEXT NOT NULL CHECK (action IN
                           ('warmup_scroll', 'warmup_like', 'sync_inbox', 'launch_app')),
        params_json       TEXT NOT NULL DEFAULT '{}',
        -- Cadence and the daylight window it is allowed to run in (UTC minutes
        -- from midnight). A phone that acts at 3am every day does not look human.
        interval_minutes  INTEGER NOT NULL CHECK (interval_minutes >= 5),
        window_start_min  INTEGER NOT NULL DEFAULT 0 CHECK (window_start_min BETWEEN 0 AND 1439),
        window_end_min    INTEGER NOT NULL DEFAULT 1439 CHECK (window_end_min BETWEEN 0 AND 1439),
        max_per_day       INTEGER NOT NULL DEFAULT 24 CHECK (max_per_day > 0),
        status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'cancelled')),
        next_run_at       TEXT,
        last_run_at       TEXT,
        runs_today        INTEGER NOT NULL DEFAULT 0,
        runs_today_date   TEXT,
        created_by        TEXT NOT NULL DEFAULT 'operator',
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL
      );
      CREATE INDEX idx_automations_due ON automations(status, next_run_at);
      CREATE INDEX idx_automations_assignment ON automations(assignment_id);

      CREATE TABLE automation_runs (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        automation_id  INTEGER NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
        started_at     TEXT NOT NULL,
        finished_at    TEXT,
        -- 'skipped' is a first-class outcome: a blocked safety gate or a spent
        -- daily budget is a normal result, not a failure to be retried blindly.
        status         TEXT NOT NULL CHECK (status IN ('running', 'ok', 'failed', 'skipped')),
        detail         TEXT,
        evidence_json  TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX idx_automation_runs_recent ON automation_runs(automation_id, started_at DESC);
    `
  },
  {
    // ADR 001: the Hermes-endpoint agent replaces Agnes as the AI spine.
    // New tables mirror the agnes_* shape so conversation state, pending
    // approval cards, and results persist across restarts in hub SQLite (the
    // Agnes weak point was the key in hub memory only — the endpoint config is
    // re-read at boot instead). Existing Agnes history is carried forward, not
    // dropped: the old tables remain intact as the archive.
    name: '012_agent_runtime',
    sql: `
      CREATE TABLE agent_conversations (
        id              TEXT PRIMARY KEY,
        selected_serial TEXT,
        title           TEXT NOT NULL,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL
      );

      CREATE TABLE agent_messages (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL REFERENCES agent_conversations(id) ON DELETE CASCADE,
        role            TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        content         TEXT NOT NULL,
        created_at      TEXT NOT NULL
      );
      CREATE INDEX idx_agent_messages_conversation
        ON agent_messages(conversation_id, id);

      CREATE TABLE agent_actions (
        id              TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES agent_conversations(id) ON DELETE CASCADE,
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
      CREATE INDEX idx_agent_actions_conversation
        ON agent_actions(conversation_id, created_at DESC);
    `,
    after(db) {
      // Carry Agnes conversation history into the agent tables (idempotent:
      // INSERT OR IGNORE keeps a re-run harmless). Nothing is destroyed.
      db.exec(`
        INSERT OR IGNORE INTO agent_conversations (id, selected_serial, title, created_at, updated_at)
          SELECT id, selected_serial, title, created_at, updated_at FROM agnes_conversations;
        INSERT OR IGNORE INTO agent_messages (conversation_id, role, content, created_at)
          SELECT m.conversation_id, m.role, m.content, m.created_at
            FROM agnes_messages m
           WHERE NOT EXISTS (
             SELECT 1 FROM agent_messages a
              WHERE a.conversation_id = m.conversation_id AND a.role = m.role
                AND a.created_at = m.created_at AND a.content = m.content
           );
        INSERT OR IGNORE INTO agent_actions (id, conversation_id, tool_name, args_json, label, effect, status, result_json, expires_at, created_at, updated_at)
          SELECT id, conversation_id, tool_name, args_json, label, effect, status, result_json, expires_at, created_at, updated_at FROM agnes_actions;
      `);
    }
  },
  {
    // Authority envelope + audit trail for the agent (ADR 001 §5, absorption §11;
    // governance task t_a35552c5). agent_approvals: expiring approval cards
    // gating every agent mutation. agent_audit: EVERY agent action — executed,
    // failed, blocked, denied, expired — with actor, account, platform, device,
    // proxy, result, and evidence. Results are actual contract returns only;
    // blocked rows carry no result by design (results are never invented).
    name: '013_agent_authority',
    sql: `
      CREATE TABLE agent_approvals (
        id           TEXT PRIMARY KEY,
        actor        TEXT NOT NULL,
        method       TEXT NOT NULL,
        path         TEXT NOT NULL,
        args_json    TEXT NOT NULL DEFAULT '{}',
        label        TEXT NOT NULL,
        effect       TEXT NOT NULL,
        status       TEXT NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'consumed')),
        requested_by TEXT NOT NULL,
        decided_by   TEXT,
        decided_at   TEXT,
        used_at      TEXT,
        expires_at   TEXT NOT NULL,
        created_at   TEXT NOT NULL,
        updated_at   TEXT NOT NULL
      );
      CREATE INDEX idx_agent_approvals_status ON agent_approvals(status, created_at DESC);

      CREATE TABLE agent_audit (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        actor         TEXT NOT NULL,
        approval_id   TEXT,
        method        TEXT NOT NULL,
        path          TEXT NOT NULL,
        route_class   TEXT NOT NULL CHECK (route_class IN ('AUTO', 'GATED', 'UNKNOWN')),
        decision      TEXT NOT NULL CHECK (decision IN ('executed', 'failed', 'blocked', 'denied', 'expired')),
        status        INTEGER,
        account_id    INTEGER,
        platform      TEXT,
        device_id     INTEGER,
        proxy_id      INTEGER,
        result_json   TEXT,
        evidence_json TEXT NOT NULL DEFAULT '{}',
        error         TEXT,
        created_at    TEXT NOT NULL
      );
      CREATE INDEX idx_agent_audit_actor ON agent_audit(actor, id DESC);
      CREATE INDEX idx_agent_audit_decision ON agent_audit(decision, id DESC);
      CREATE INDEX idx_agent_audit_created ON agent_audit(created_at DESC);
      CREATE INDEX idx_agent_audit_approval ON agent_audit(approval_id);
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
