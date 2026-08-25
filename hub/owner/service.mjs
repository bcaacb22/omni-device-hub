import { randomBytes, createHash, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const SESSION_COOKIE = '__Host-omni_owner';
const ROLES = new Set(['owner', 'emergency']);
const SCOPES = new Set(['view', 'home_lab', 'device_control', 'recovery', 'secrets']);
const CONNECTOR_ACTIONS = new Set(['discover', 'screenshot', 'wake', 'home', 'back', 'reboot']);
const MAX_BODY_BYTES = 256 * 1024;

const nowIso = () => new Date().toISOString();
const sha256 = value => createHash('sha256').update(String(value)).digest('hex');
const token = (bytes = 32) => randomBytes(bytes).toString('base64url');
const parseJson = value => { try { return JSON.parse(value || 'null'); } catch { return null; } };
const safeEqual = (a, b) => {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
};
const normalizeUsername = value => String(value || '').trim().toLowerCase();
const publicUser = row => row ? ({
  id: row.id,
  username: row.username,
  displayName: row.display_name,
  role: row.role,
  scopes: parseJson(row.scopes_json) || [],
  active: Boolean(row.active),
  expiresAt: row.expires_at || null,
  createdAt: row.created_at,
  lastLoginAt: row.last_login_at || null
}) : null;

function derivePassword(password, saltHex) {
  return scryptSync(String(password), Buffer.from(saltHex, 'hex'), 32).toString('hex');
}

function cookieValue(header, name) {
  const cookies = String(header || '').split(';');
  for (const item of cookies) {
    const index = item.indexOf('=');
    if (index < 0) continue;
    if (item.slice(0, index).trim() === name) return decodeURIComponent(item.slice(index + 1).trim());
  }
  return null;
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers
  });
  res.end(JSON.stringify(body));
}

async function readJson(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error('Request is too large.');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createOwnerRoom(options = {}) {
  const dbPath = options.dbPath || process.env.OMNI_OWNER_DB || '/var/lib/omni-owner-room/owner-room.db';
  const bootstrapPath = options.bootstrapPath || process.env.OMNI_OWNER_BOOTSTRAP_FILE || '/var/lib/omni-owner-room/bootstrap.json';
  const secureCookie = options.secureCookie ?? process.env.OMNI_OWNER_COOKIE_SECURE !== '0';
  const sessionMinutes = Math.max(5, Math.min(120, Number(options.sessionMinutes || process.env.OMNI_OWNER_SESSION_MINUTES || 30)));
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS owner_users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('owner','emergency')),
      scopes_json TEXT NOT NULL,
      salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
      expires_at TEXT,
      created_at TEXT NOT NULL,
      last_login_at TEXT
    );
    CREATE TABLE IF NOT EXISTS owner_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES owner_users(id) ON DELETE CASCADE,
      csrf_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      remote_address TEXT
    );
    CREATE TABLE IF NOT EXISTS owner_connectors (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      token_hash TEXT NOT NULL UNIQUE,
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
      created_at TEXT NOT NULL,
      last_seen_at TEXT,
      metadata_json TEXT
    );
    CREATE TABLE IF NOT EXISTS owner_jobs (
      id INTEGER PRIMARY KEY,
      connector_id INTEGER NOT NULL REFERENCES owner_connectors(id),
      actor_user_id INTEGER NOT NULL REFERENCES owner_users(id),
      action TEXT NOT NULL,
      target TEXT,
      request_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('queued','claimed','completed','failed','cancelled')),
      result_json TEXT,
      created_at TEXT NOT NULL,
      claimed_at TEXT,
      completed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS owner_audit (
      id INTEGER PRIMARY KEY,
      actor TEXT NOT NULL,
      event_type TEXT NOT NULL,
      result TEXT NOT NULL,
      detail TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS owner_sessions_expiry ON owner_sessions(expires_at);
    CREATE INDEX IF NOT EXISTS owner_jobs_connector_status ON owner_jobs(connector_id, status, id);
  `);

  const statements = {
    userByName: db.prepare('SELECT * FROM owner_users WHERE username = ?'),
    userById: db.prepare('SELECT * FROM owner_users WHERE id = ?'),
    session: db.prepare(`SELECT s.*, u.username, u.display_name, u.role, u.scopes_json, u.active, u.expires_at AS user_expires_at
      FROM owner_sessions s JOIN owner_users u ON u.id = s.user_id WHERE s.token_hash = ?`),
    connectorByHash: db.prepare('SELECT * FROM owner_connectors WHERE token_hash = ? AND active = 1'),
    audit: db.prepare('INSERT INTO owner_audit (actor,event_type,result,detail,created_at) VALUES (?,?,?,?,?)')
  };

  function audit(actor, eventType, result, detail) {
    statements.audit.run(String(actor || 'unknown'), eventType, result, String(detail || '').slice(0, 500), nowIso());
  }

  function bootstrap() {
    const count = db.prepare("SELECT count(*) AS count FROM owner_users WHERE role='owner'").get().count;
    if (count) return;
    if (!existsSync(bootstrapPath)) throw new Error(`Owner Room is not initialized. Missing ${bootstrapPath}.`);
    const source = JSON.parse(readFileSync(bootstrapPath, 'utf8'));
    const username = normalizeUsername(source.username);
    if (!username || !source.salt || !source.hash) throw new Error('Owner Room bootstrap file is incomplete.');
    db.prepare(`INSERT INTO owner_users
      (username,display_name,role,scopes_json,salt,password_hash,active,created_at)
      VALUES (?,?,?,?,?,?,1,?)`).run(username, String(source.displayName || 'Owner'), 'owner', JSON.stringify([...SCOPES]), source.salt, source.hash, nowIso());
    audit(username, 'owner.bootstrap', 'ok', 'Initial owner identity created.');
  }
  bootstrap();

  const loginAttempts = new Map();
  function allowLogin(remote) {
    const key = remote || 'unknown';
    const cutoff = Date.now() - 15 * 60_000;
    const recent = (loginAttempts.get(key) || []).filter(at => at > cutoff);
    loginAttempts.set(key, recent);
    return recent.length < 8;
  }
  function recordFailedLogin(remote) {
    const key = remote || 'unknown';
    const recent = loginAttempts.get(key) || [];
    recent.push(Date.now());
    loginAttempts.set(key, recent);
  }

  function sessionFor(req) {
    const raw = cookieValue(req.headers.cookie, SESSION_COOKIE);
    if (!raw) return null;
    const row = statements.session.get(sha256(raw));
    if (!row) return null;
    const now = Date.now();
    if (!row.active || Date.parse(row.expires_at) <= now || (row.user_expires_at && Date.parse(row.user_expires_at) <= now)) {
      db.prepare('DELETE FROM owner_sessions WHERE token_hash = ?').run(sha256(raw));
      return null;
    }
    db.prepare('UPDATE owner_sessions SET last_seen_at = ? WHERE token_hash = ?').run(nowIso(), sha256(raw));
    return {
      tokenHash: sha256(raw),
      csrfHash: row.csrf_hash,
      user: { id: row.user_id, username: row.username, displayName: row.display_name, role: row.role, scopes: parseJson(row.scopes_json) || [] }
    };
  }

  function requireSession(req, res, scope = 'view', mutate = false) {
    const session = sessionFor(req);
    if (!session) { send(res, 401, { error: 'Owner Room authentication required.' }); return null; }
    if (session.user.role !== 'owner' && !session.user.scopes.includes(scope)) {
      send(res, 403, { error: `This emergency identity does not have the ${scope} capability.` });
      return null;
    }
    if (mutate && !safeEqual(sha256(req.headers['x-omni-owner-csrf'] || ''), session.csrfHash)) {
      send(res, 403, { error: 'The Owner Room request token is missing or expired.' });
      return null;
    }
    return session;
  }

  function connectorFor(req) {
    const value = String(req.headers['x-omni-connector-token'] || '').trim();
    return value ? statements.connectorByHash.get(sha256(value)) : null;
  }

  async function handle(req, res, path) {
    try {
      db.prepare('DELETE FROM owner_sessions WHERE expires_at <= ?').run(nowIso());
      if (req.method === 'POST' && path === '/api/owner/login') {
        const remote = req.headers['cf-connecting-ip'] || req.socket.remoteAddress || 'unknown';
        if (!allowLogin(remote)) return send(res, 429, { error: 'Too many login attempts. Wait 15 minutes.' });
        const body = await readJson(req);
        const username = normalizeUsername(body.username);
        const user = statements.userByName.get(username);
        const valid = user && user.active && (!user.expires_at || Date.parse(user.expires_at) > Date.now())
          && safeEqual(derivePassword(body.password || '', user.salt), user.password_hash);
        if (!valid) {
          recordFailedLogin(remote);
          audit(username || 'unknown', 'owner.login', 'blocked', 'Invalid or expired credentials.');
          return send(res, 401, { error: 'Invalid or expired Owner Room credentials.' });
        }
        const rawSession = token();
        const csrf = token(24);
        const expiresAt = new Date(Date.now() + sessionMinutes * 60_000).toISOString();
        db.prepare(`INSERT INTO owner_sessions (token_hash,user_id,csrf_hash,created_at,expires_at,last_seen_at,remote_address)
          VALUES (?,?,?,?,?,?,?)`).run(sha256(rawSession), user.id, sha256(csrf), nowIso(), expiresAt, nowIso(), String(remote));
        db.prepare('UPDATE owner_users SET last_login_at = ? WHERE id = ?').run(nowIso(), user.id);
        audit(user.username, 'owner.login', 'ok', `Session issued for ${sessionMinutes} minutes.`);
        const cookie = `${SESSION_COOKIE}=${encodeURIComponent(rawSession)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${sessionMinutes * 60}${secureCookie ? '; Secure' : ''}`;
        return send(res, 200, { user: publicUser(user), csrf, expiresAt }, { 'set-cookie': cookie });
      }

      if (path.startsWith('/api/owner/connector/')) {
        const connector = connectorFor(req);
        if (!connector) return send(res, 401, { error: 'Connector authentication required.' });
        db.prepare('UPDATE owner_connectors SET last_seen_at = ? WHERE id = ?').run(nowIso(), connector.id);
        if (req.method === 'POST' && path === '/api/owner/connector/poll') {
          const body = await readJson(req);
          db.prepare('UPDATE owner_connectors SET metadata_json = ? WHERE id = ?').run(JSON.stringify(body.metadata || {}), connector.id);
          const job = db.prepare("SELECT * FROM owner_jobs WHERE connector_id = ? AND status = 'queued' ORDER BY id LIMIT 1").get(connector.id);
          if (!job) return send(res, 200, { job: null, pollAfterMs: 3000 });
          db.prepare("UPDATE owner_jobs SET status='claimed', claimed_at=? WHERE id=? AND status='queued'").run(nowIso(), job.id);
          audit(`connector:${connector.name}`, 'connector.job.claimed', 'ok', `Job ${job.id} (${job.action}) claimed.`);
          return send(res, 200, { job: { id: job.id, action: job.action, target: job.target, request: parseJson(job.request_json) || {} } });
        }
        const match = path.match(/^\/api\/owner\/connector\/jobs\/(\d+)\/complete$/);
        if (req.method === 'POST' && match) {
          const body = await readJson(req, 16 * 1024 * 1024);
          const job = db.prepare('SELECT * FROM owner_jobs WHERE id=? AND connector_id=?').get(Number(match[1]), connector.id);
          if (!job) return send(res, 404, { error: 'Connector job not found.' });
          const status = body.ok ? 'completed' : 'failed';
          // Keep only the newest screenshot payload. Older rows retain their audit
          // metadata without growing the private database indefinitely.
          if (job.action === 'screenshot') {
            db.prepare("UPDATE owner_jobs SET result_json=? WHERE connector_id=? AND action='screenshot' AND id<>?").run(JSON.stringify({ expired: true }), connector.id, job.id);
          }
          if (status === 'completed' && job.action === 'discover' && Array.isArray(body.result?.devices)) {
            const existing = parseJson(connector.metadata_json) || {};
            db.prepare('UPDATE owner_connectors SET metadata_json=? WHERE id=?').run(JSON.stringify({ ...existing, devices: body.result.devices.slice(0, 100) }), connector.id);
          }
          db.prepare('UPDATE owner_jobs SET status=?, result_json=?, completed_at=? WHERE id=?').run(status, JSON.stringify(body.result || {}), nowIso(), job.id);
          audit(`connector:${connector.name}`, 'connector.job.completed', status === 'completed' ? 'ok' : 'failed', `Job ${job.id} (${job.action}) ${status}.`);
          return send(res, 200, { ok: true });
        }
        return send(res, 404, { error: 'Connector endpoint not found.' });
      }

      if (req.method === 'GET' && path === '/api/owner/session') {
        const session = requireSession(req, res);
        if (!session) return;
        const csrf = token(24);
        db.prepare('UPDATE owner_sessions SET csrf_hash=? WHERE token_hash=?').run(sha256(csrf), session.tokenHash);
        const stored = db.prepare('SELECT expires_at FROM owner_sessions WHERE token_hash=?').get(session.tokenHash);
        return send(res, 200, { user: session.user, csrf, expiresAt: stored?.expires_at || null });
      }
      if (req.method === 'POST' && path === '/api/owner/logout') {
        const session = requireSession(req, res, 'view', true);
        if (!session) return;
        db.prepare('DELETE FROM owner_sessions WHERE token_hash = ?').run(session.tokenHash);
        audit(session.user.username, 'owner.logout', 'ok', 'Session revoked.');
        return send(res, 200, { ok: true }, { 'set-cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureCookie ? '; Secure' : ''}` });
      }
      if (req.method === 'GET' && path === '/api/owner/overview') {
        const session = requireSession(req, res);
        if (!session) return;
        const connectors = db.prepare(`SELECT id,name,active,created_at,last_seen_at,metadata_json FROM owner_connectors ORDER BY name`).all().map(row => ({
          id: row.id, name: row.name, active: Boolean(row.active), createdAt: row.created_at, lastSeenAt: row.last_seen_at,
          online: Boolean(row.last_seen_at && Date.now() - Date.parse(row.last_seen_at) < 20_000), metadata: parseJson(row.metadata_json) || {}
        }));
        const jobs = db.prepare(`SELECT j.id,j.action,j.target,j.status,j.created_at,j.claimed_at,j.completed_at,j.result_json,c.name connector_name,u.username actor
          FROM owner_jobs j JOIN owner_connectors c ON c.id=j.connector_id JOIN owner_users u ON u.id=j.actor_user_id ORDER BY j.id DESC LIMIT 50`).all().map(row => ({
          id: row.id, action: row.action, target: row.target, status: row.status, connectorName: row.connector_name, actor: row.actor,
          createdAt: row.created_at, claimedAt: row.claimed_at, completedAt: row.completed_at, result: parseJson(row.result_json)
        }));
        const users = session.user.role === 'owner' ? db.prepare('SELECT * FROM owner_users ORDER BY id').all().map(publicUser) : [];
        const events = db.prepare('SELECT id,actor,event_type,result,detail,created_at FROM owner_audit ORDER BY id DESC LIMIT 100').all().map(row => ({
          id: row.id, actor: row.actor, eventType: row.event_type, result: row.result, detail: row.detail, createdAt: row.created_at
        }));
        return send(res, 200, { user: session.user, connectors, jobs, users, events, capabilities: [...SCOPES], connectorActions: [...CONNECTOR_ACTIONS] });
      }
      if (req.method === 'POST' && path === '/api/owner/emergency-access') {
        const session = requireSession(req, res, 'view', true);
        if (!session) return;
        if (session.user.role !== 'owner') return send(res, 403, { error: 'Only the owner can issue emergency access.' });
        const body = await readJson(req);
        const username = normalizeUsername(body.username);
        if (!/^[a-z0-9._-]{3,40}$/.test(username)) return send(res, 400, { error: 'Use a 3–40 character emergency username.' });
        const hours = Math.max(1, Math.min(168, Number(body.expiresInHours || 24)));
        const selectedScopes = Array.isArray(body.scopes) ? body.scopes.filter(scope => SCOPES.has(scope)) : ['home_lab', 'device_control', 'recovery'];
        const requestedScopes = [...new Set(['view', ...selectedScopes])];
        const rawPassword = token(18);
        const salt = randomBytes(16).toString('hex');
        const expiresAt = new Date(Date.now() + hours * 3_600_000).toISOString();
        db.prepare(`INSERT INTO owner_users (username,display_name,role,scopes_json,salt,password_hash,active,expires_at,created_at)
          VALUES (?,?,?,?,?,?,1,?,?)`).run(username, String(body.displayName || username).slice(0, 80), 'emergency', JSON.stringify(requestedScopes), salt, derivePassword(rawPassword, salt), expiresAt, nowIso());
        audit(session.user.username, 'emergency.created', 'ok', `Emergency identity ${username} created; expires ${expiresAt}; scopes ${requestedScopes.join(',')}.`);
        return send(res, 201, { username, password: rawPassword, expiresAt, scopes: requestedScopes, shownOnce: true });
      }
      const revokeUser = path.match(/^\/api\/owner\/users\/(\d+)\/revoke$/);
      if (req.method === 'POST' && revokeUser) {
        const session = requireSession(req, res, 'view', true);
        if (!session) return;
        if (session.user.role !== 'owner') return send(res, 403, { error: 'Only the owner can revoke emergency access.' });
        const user = statements.userById.get(Number(revokeUser[1]));
        if (!user || user.role === 'owner') return send(res, 400, { error: 'Only emergency identities can be revoked here.' });
        db.prepare('UPDATE owner_users SET active=0 WHERE id=?').run(user.id);
        db.prepare('DELETE FROM owner_sessions WHERE user_id=?').run(user.id);
        audit(session.user.username, 'emergency.revoked', 'ok', `Emergency identity ${user.username} revoked.`);
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && path === '/api/owner/connectors') {
        const session = requireSession(req, res, 'home_lab', true);
        if (!session) return;
        if (session.user.role !== 'owner') return send(res, 403, { error: 'Only the owner can pair a home connector.' });
        const body = await readJson(req);
        const name = String(body.name || '').trim();
        if (!/^[A-Za-z0-9 ._-]{3,60}$/.test(name)) return send(res, 400, { error: 'Use a 3–60 character connector name.' });
        const rawToken = token();
        db.prepare('INSERT INTO owner_connectors (name,token_hash,active,created_at) VALUES (?,?,1,?)').run(name, sha256(rawToken), nowIso());
        audit(session.user.username, 'connector.created', 'ok', `Connector ${name} paired.`);
        return send(res, 201, { name, token: rawToken, shownOnce: true });
      }
      const revokeConnector = path.match(/^\/api\/owner\/connectors\/(\d+)\/revoke$/);
      if (req.method === 'POST' && revokeConnector) {
        const session = requireSession(req, res, 'home_lab', true);
        if (!session) return;
        if (session.user.role !== 'owner') return send(res, 403, { error: 'Only the owner can revoke a connector.' });
        const connector = db.prepare('SELECT * FROM owner_connectors WHERE id=?').get(Number(revokeConnector[1]));
        if (!connector) return send(res, 404, { error: 'Connector not found.' });
        db.prepare('UPDATE owner_connectors SET active=0 WHERE id=?').run(connector.id);
        db.prepare("UPDATE owner_jobs SET status='cancelled' WHERE connector_id=? AND status IN ('queued','claimed')").run(connector.id);
        audit(session.user.username, 'connector.revoked', 'ok', `Connector ${connector.name} revoked.`);
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && path === '/api/owner/jobs') {
        const session = requireSession(req, res, 'device_control', true);
        if (!session) return;
        const body = await readJson(req);
        const action = String(body.action || '').trim();
        if (!CONNECTOR_ACTIONS.has(action)) return send(res, 400, { error: 'That home-lab action is not approved.' });
        if (action === 'reboot' && String(body.confirmation || '') !== 'REBOOT') return send(res, 400, { error: 'Type REBOOT to authorize a home-device restart.' });
        const connector = db.prepare('SELECT * FROM owner_connectors WHERE id=? AND active=1').get(Number(body.connectorId));
        if (!connector) return send(res, 404, { error: 'Active connector not found.' });
        const target = String(body.target || '').trim().slice(0, 120) || null;
        const result = db.prepare(`INSERT INTO owner_jobs (connector_id,actor_user_id,action,target,request_json,status,created_at)
          VALUES (?,?,?,?,?,'queued',?)`).run(connector.id, session.user.id, action, target, JSON.stringify({}), nowIso());
        audit(session.user.username, 'connector.job.queued', 'ok', `Job ${result.lastInsertRowid} (${action}) queued for ${connector.name}${target ? ` / ${target}` : ''}.`);
        return send(res, 201, { id: Number(result.lastInsertRowid), status: 'queued' });
      }
      return send(res, 404, { error: 'Owner Room endpoint not found.' });
    } catch (error) {
      const message = /UNIQUE constraint/.test(String(error?.message)) ? 'That name is already in use.' : (error?.message || 'Owner Room operation failed.');
      return send(res, 400, { error: message });
    }
  }

  return { handle, db, sessionCookie: SESSION_COOKIE, close: () => db.close() };
}
