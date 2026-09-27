// Reporting summary endpoint (§28).
//
// Computes every reportable dimension from existing database tables.
// Dimensions whose subsystems are not yet built (incubator, campaigns,
// posting) return null so the UI can show "not yet available" rather
// than fabricating zeros.

export function createReportingService({ db, clock = () => new Date() }) {
  const now = () => clock().toISOString();

  function summary() {
    const stamp = now();

    // --- Inbox workload ---
    const inbox = db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'needs_reply' THEN 1 ELSE 0 END) AS needsReply,
        SUM(CASE WHEN status = 'read' THEN 1 ELSE 0 END) AS read,
        SUM(CASE WHEN archived = 1 THEN 1 ELSE 0 END) AS archived,
        SUM(CASE WHEN priority = 'urgent' THEN 1 ELSE 0 END) AS urgent,
        SUM(CASE WHEN priority = 'high' THEN 1 ELSE 0 END) AS high
      FROM platform_conversations`).get() || {};

    // --- Overdue follow-ups ---
    const followups = db.prepare(`
      SELECT
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status = 'pending' AND due_at < ? THEN 1 ELSE 0 END) AS overdue,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled
      FROM conversation_followups`).get(stamp) || {};

    // --- Lead stages ---
    const leads = db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'new' THEN 1 ELSE 0 END) AS new,
        SUM(CASE WHEN status = 'qualified' THEN 1 ELSE 0 END) AS qualified,
        SUM(CASE WHEN status = 'converted' THEN 1 ELSE 0 END) AS converted,
        SUM(CASE WHEN status = 'not_interested' THEN 1 ELSE 0 END) AS notInterested,
        SUM(CASE WHEN status = 'closed' THEN 1 ELSE 0 END) AS closed
      FROM discovery_leads`).get() || {};

    // --- Operator workload (from audit trail) ---
    const operatorWorkload = db.prepare(`
      SELECT actor, COUNT(*) AS actions
      FROM device_events
      GROUP BY actor
      ORDER BY actions DESC
      LIMIT 20`).all();

    // --- Account and credential health ---
    const accounts = db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'connected' THEN 1 ELSE 0 END) AS connected,
        SUM(CASE WHEN status = 'disconnected' THEN 1 ELSE 0 END) AS disconnected,
        SUM(CASE WHEN status = 'banned' THEN 1 ELSE 0 END) AS banned,
        SUM(CASE WHEN has_credentials = 1 THEN 1 ELSE 0 END) AS withPassword,
        SUM(CASE WHEN has_totp = 1 THEN 1 ELSE 0 END) AS withTotp
      FROM platform_accounts`).get() || {};

    // --- Confirmed session state ---
    const sessions = db.prepare(`
      SELECT
        SUM(CASE WHEN android_session_confirmed = 1 THEN 1 ELSE 0 END) AS confirmed,
        SUM(CASE WHEN json_extract(metadata, '$.loginVerificationRequired') = 1 THEN 1 ELSE 0 END) AS verificationRequired
      FROM platform_accounts`).get() || {};

    // --- Profile recovery state ---
    const profiles = db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'validated' THEN 1 ELSE 0 END) AS validated,
        SUM(CASE WHEN status = 'loaded' THEN 1 ELSE 0 END) AS loaded,
        SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error
      FROM account_profiles`).get() || {};

    // --- Proxy health ---
    const proxies = db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN status = 'dead' THEN 1 ELSE 0 END) AS dead,
        SUM(CASE WHEN status = 'unknown' THEN 1 ELSE 0 END) AS unknown,
        SUM(CASE WHEN last_checked_at IS NOT NULL THEN 1 ELSE 0 END) AS checked,
        SUM(CASE WHEN last_checked_at IS NULL THEN 1 ELSE 0 END) AS neverChecked
      FROM proxies`).get() || {};

    // --- Device utilization ---
    const devices = db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'online' THEN 1 ELSE 0 END) AS online,
        SUM(CASE WHEN status = 'offline' THEN 1 ELSE 0 END) AS offline,
        SUM(CASE WHEN status = 'retired' THEN 1 ELSE 0 END) AS retired
      FROM devices`).get() || {};

    const assignments = db.prepare(`
      SELECT
        SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END) AS active,
        COUNT(*) AS total
      FROM device_assignments`).get() || {};

    // --- Discovery results ---
    const discovery = db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM scrape_jobs) AS jobs,
        (SELECT COUNT(*) FROM scrape_results) AS results,
        (SELECT COUNT(*) FROM discovery_leads) AS leads,
        (SELECT SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) FROM scrape_jobs) AS completedJobs,
        (SELECT SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) FROM scrape_jobs) AS failedJobs
    `).get() || {};

    // --- Template and content usage ---
    const templates = db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END) AS active,
        SUM(COALESCE(use_count, 0)) AS totalUses
      FROM message_templates`).get() || {};

    const contentUsage = db.prepare(`
      SELECT COUNT(*) AS totalUses FROM content_asset_usage`).get() || {};

    // --- Failures and retries ---
    const failures = db.prepare(`
      SELECT
        SUM(CASE WHEN result != 'ok' THEN 1 ELSE 0 END) AS totalFailures,
        SUM(CASE WHEN result != 'ok' AND created_at > datetime('now', '-24 hours') THEN 1 ELSE 0 END) AS last24h
      FROM device_events`).get() || {};

    // --- Audit volume ---
    const audit = db.prepare(`
      SELECT COUNT(*) AS totalEvents FROM device_events`).get() || {};

    // --- Not yet built ---
    const incubator = null;
    const campaigns = null;
    const posting = null;

    return {
      generatedAt: stamp,
      inbox: {
        total: inbox.total || 0, needsReply: inbox.needsReply || 0, read: inbox.read || 0,
        archived: inbox.archived || 0, urgent: inbox.urgent || 0, high: inbox.high || 0
      },
      followups: {
        pending: followups.pending || 0, overdue: followups.overdue || 0,
        completed: followups.completed || 0, cancelled: followups.cancelled || 0
      },
      leads: {
        total: leads.total || 0, new: leads.new || 0, qualified: leads.qualified || 0,
        converted: leads.converted || 0, notInterested: leads.notInterested || 0, closed: leads.closed || 0
      },
      operatorWorkload,
      accounts: {
        total: accounts.total || 0, connected: accounts.connected || 0,
        disconnected: accounts.disconnected || 0, banned: accounts.banned || 0,
        withPassword: accounts.withPassword || 0, withTotp: accounts.withTotp || 0
      },
      sessions: { confirmed: sessions.confirmed || 0, verificationRequired: sessions.verificationRequired || 0 },
      profiles: {
        total: profiles.total || 0, validated: profiles.validated || 0,
        loaded: profiles.loaded || 0, error: profiles.error || 0
      },
      proxies: {
        total: proxies.total || 0, active: proxies.active || 0, dead: proxies.dead || 0,
        unknown: proxies.unknown || 0, checked: proxies.checked || 0, neverChecked: proxies.neverChecked || 0
      },
      devices: {
        total: devices.total || 0, online: devices.online || 0,
        offline: devices.offline || 0, retired: devices.retired || 0,
        activeAssignments: assignments.active || 0, totalAssignments: assignments.total || 0
      },
      discovery: {
        jobs: discovery.jobs || 0, results: discovery.results || 0, leads: discovery.leads || 0,
        completedJobs: discovery.completedJobs || 0, failedJobs: discovery.failedJobs || 0
      },
      templates: { total: templates.total || 0, active: templates.active || 0, totalUses: templates.totalUses || 0 },
      contentUsage: { totalUses: contentUsage.totalUses || 0 },
      failures: { total: failures.totalFailures || 0, last24h: failures.last24h || 0 },
      audit: { totalEvents: audit.totalEvents || 0 },
      incubator, campaigns, posting
    };
  }

  return { summary };
}
