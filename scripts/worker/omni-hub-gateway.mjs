// RealOmni authenticated gateway.
//
// Two credential modes, checked in order:
//   1. Clerk session JWTs (Bearer, or `token` query param on WebSocket
//      upgrades) verified RS256 against the instance JWKS endpoint. When the
//      token is valid the request carries the real user identity to the hub
//      via x-omni-actor, replacing the shared 'operator' attribution.
//   2. The legacy shared Basic-auth account (scrypt hash in auth.json) —
//      kept as fallback and as the only credential for /owner/ (Admin).
//
// Static UI assets are served without credentials so the Clerk sign-in page
// can load for logged-out users. Everything under /api/ (except the public
// /api/auth-config bootstrap route) and /owner/ requires a credential.
//
// Clerk config via environment (all optional; unset = legacy Basic-only):
//   OMNI_CLERK_JWKS_URL          e.g. https://clerk.deadbread.space/.well-known/jwks.json
//   OMNI_CLERK_ISSUER            expected `iss` claim, e.g. https://clerk.deadbread.space
//   OMNI_CLERK_AUDIENCE          expected `aud` claim (usually the publishable key)
import { createServer, request as httpRequest } from 'node:http';
import { createConnection } from 'node:net';
import { readFileSync } from 'node:fs';
import { createHash, createPublicKey, scryptSync, timingSafeEqual, verify as cryptoVerify } from 'node:crypto';

const listenHost = process.env.OMNI_GATEWAY_HOST || '127.0.0.1';
const listenPort = Number.parseInt(process.env.OMNI_GATEWAY_PORT || '3037', 10);
const originHost = process.env.OMNI_GATEWAY_ORIGIN_HOST || '127.0.0.1';
const originPort = Number.parseInt(process.env.OMNI_GATEWAY_ORIGIN_PORT || '3036', 10);
const authFile = process.env.OMNI_GATEWAY_AUTH_FILE || '/var/lib/omni-hub-gateway/auth.json';
const jwksUrl = process.env.OMNI_CLERK_JWKS_URL || '';
const clerkIssuer = process.env.OMNI_CLERK_ISSUER || '';
const clerkAudience = process.env.OMNI_CLERK_AUDIENCE || '';

const auth = JSON.parse(readFileSync(authFile, 'utf8'));
if (!auth.username || !auth.salt || !auth.hash) {
  throw new Error('Gateway authentication file is incomplete.');
}

const expectedHash = Buffer.from(auth.hash, 'hex');
let acceptedHeaderDigest = null;

function connectorEndpoint(url) {
  try { return new URL(url || '/', 'http://gateway.local').pathname.startsWith('/api/owner/connector/'); }
  catch { return false; }
}

function pathname(url) {
  try { return new URL(url || '/', 'http://gateway.local').pathname; }
  catch { return '/'; }
}

function queryParam(url, name) {
  try { return new URL(url || '/', 'http://gateway.local').searchParams.get(name); }
  catch { return null; }
}

// Unauthenticated: the UI shell and its assets (no data; every record lives
// under /api/), plus the auth-config bootstrap the frontend needs before it
// knows whether Clerk is enabled. /owner/ is deliberately NOT public.
function publicStatic(method, url) {
  if (method !== 'GET' && method !== 'HEAD') return false;
  const path = pathname(url);
  if (path === '/' || path === '/index.html' || path === '/api/auth-config') return true;
  if (path.startsWith('/owner')) return false;
  if (path.startsWith('/api/')) return false;
  return true;
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

function safeEqual(left, right) {
  return left.length === right.length && timingSafeEqual(left, right);
}

function basicAuthorized(header) {
  if (typeof header !== 'string' || !header.startsWith('Basic ')) return false;

  const headerDigest = digest(header);
  if (acceptedHeaderDigest && safeEqual(headerDigest, acceptedHeaderDigest)) return true;

  let decoded;
  try {
    decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  } catch {
    return false;
  }

  const separator = decoded.indexOf(':');
  if (separator < 0) return false;
  const username = decoded.slice(0, separator);
  const password = decoded.slice(separator + 1);
  const usernameMatches = safeEqual(Buffer.from(username), Buffer.from(auth.username));
  const passwordHash = scryptSync(password, Buffer.from(auth.salt, 'hex'), expectedHash.length);
  const passwordMatches = safeEqual(passwordHash, expectedHash);

  if (usernameMatches && passwordMatches) {
    acceptedHeaderDigest = headerDigest;
    return true;
  }
  return false;
}

// --- Clerk JWT verification (RS256, JWKS) -----------------------------------
const jwksCache = new Map(); // kid -> KeyObject
let jwksFetchedAt = 0;
let jwksInFlight = null;

async function fetchJwks(force = false) {
  if (!jwksUrl) throw new Error('clerk jwks not configured');
  const age = Date.now() - jwksFetchedAt;
  if (!force && jwksCache.size && age < 10 * 60 * 1000) return;
  if (jwksInFlight) return jwksInFlight;
  jwksInFlight = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const response = await fetch(jwksUrl, { signal: controller.signal });
      clearTimeout(timer);
      if (!response.ok) throw new Error(`jwks http ${response.status}`);
      const body = await response.json();
      for (const key of body.keys || []) {
        if (key.kid && key.kty === 'RSA' && (key.use === 'sig' || !key.use)) {
          jwksCache.set(key.kid, createPublicKey({ key, format: 'jwk' }));
        }
      }
      jwksFetchedAt = Date.now();
    } finally {
      jwksInFlight = null;
    }
  })();
  return jwksInFlight;
}

function b64urlDecode(segment) {
  return Buffer.from(segment.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

// Returns { actor } when the token verifies, or null. Fail-closed on any
// structural or cryptographic problem; errors never leak to the client.
async function clerkActor(token) {
  if (!jwksUrl || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header, payload;
  try {
    header = JSON.parse(b64urlDecode(parts[0]).toString('utf8'));
    payload = JSON.parse(b64urlDecode(parts[1]).toString('utf8'));
  } catch {
    return null;
  }
  if (header.alg !== 'RS256' || !header.kid) return null;
  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp < now - 30) return null;
  if (typeof payload.iat === 'number' && payload.iat > now + 120) return null;
  if (clerkIssuer && payload.iss !== clerkIssuer) return null;
  if (clerkAudience && payload.aud !== clerkAudience) return null;

  try {
    await fetchJwks();
    let key = jwksCache.get(header.kid);
    if (!key) {
      await fetchJwks(true); // unknown kid: rotate once (key rotation)
      key = jwksCache.get(header.kid);
    }
    if (!key) return null;
    const ok = cryptoVerify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, b64urlDecode(parts[2]));
    if (!ok) return null;
  } catch {
    return null;
  }

  const email = typeof payload.email === 'string' && payload.email ? payload.email : null;
  const subject = typeof payload.sub === 'string' && payload.sub ? payload.sub : null;
  const actor = email || (subject ? `clerk:${subject}` : null);
  return actor ? { actor, claims: { sub: subject, email, sid: payload.sid || null } } : null;
}

// Credential check for one request. Order: Clerk Bearer -> Clerk __session
// cookie (the browser sends it automatically; same JWT, so a degraded
// clerk-js getToken() never breaks authenticated calls) -> Basic.
// Returns { actor } or null.
function cookieValue(header, name) {
  if (typeof header !== 'string') return null;
  const match = header.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return match ? decodeURIComponent(match[1]) : null;
}

async function authenticate(incoming) {
  const header = incoming.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    const result = await clerkActor(header.slice(7).trim());
    if (result) return result;
    return null; // a Bearer that fails verification is never downgraded to Basic
  }
  const sessionCookie = cookieValue(incoming.headers.cookie, '__session');
  if (sessionCookie) {
    const result = await clerkActor(sessionCookie);
    if (result) return result;
  }
  if (basicAuthorized(header)) return { actor: auth.username, claims: null };
  return null;
}

function deny(response) {
  response.writeHead(401, {
    // No WWW-Authenticate: that header makes browsers show the native
    // Basic-auth dialog on any 401. Clerk handles sign-in in-page; the shared
    // operator login (Admin/owner paths) uses its own forms.
    'Cache-Control': 'no-store',
    'Content-Type': 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  });
  response.end('Authentication required.\n');
}

function proxyHeaders(incoming, actor) {
  const headers = { ...incoming.headers };
  delete headers.authorization;
  delete headers['proxy-authorization'];
  headers.host = `${originHost}:${originPort}`;
  headers['x-forwarded-host'] = incoming.headers.host || '';
  headers['x-forwarded-proto'] = incoming.headers['cf-visitor'] ? 'https' : 'http';
  // The hub defaults its actor fallback to 'operator'; the gateway always
  // supplies a concrete identity when it authenticated one.
  if (actor) headers['x-omni-actor'] = actor;
  return headers;
}

const server = createServer(async (incoming, response) => {
  // Home connectors authenticate with a separate 256-bit machine token at the
  // Owner Room service. They cannot send both that identity and browser Basic
  // auth in the Authorization header, so only this narrow API namespace bypasses
  // the shared operator login. Every other route still requires the gateway.
  if (!connectorEndpoint(incoming.url) && !publicStatic(incoming.method, incoming.url)) {
    const result = await authenticate(incoming);
    if (!result) { deny(response); return; }
    forwardHttp(incoming, response, result.actor);
    return;
  }
  forwardHttp(incoming, response, null);
});

function forwardHttp(incoming, response, actor) {
  const upstream = httpRequest({
    host: originHost,
    port: originPort,
    method: incoming.method,
    path: incoming.url,
    headers: proxyHeaders(incoming, actor),
  }, upstreamResponse => {
    const headers = { ...upstreamResponse.headers };
    headers['x-content-type-options'] = 'nosniff';
    headers['referrer-policy'] = 'same-origin';
    response.writeHead(upstreamResponse.statusCode || 502, headers);
    upstreamResponse.pipe(response);
  });

  upstream.on('error', error => {
    if (!response.headersSent) {
      response.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    response.end(`RealOmni origin unavailable: ${error.code || 'proxy_error'}\n`);
  });
  incoming.pipe(upstream);
}

server.on('upgrade', async (incoming, socket, head) => {
  let actor = null;
  if (!connectorEndpoint(incoming.url)) {
    // Browsers cannot set headers on WebSocket handshakes: the frontend
    // attaches the Clerk session token as `token` on the upgrade URL.
    const token = queryParam(incoming.url, 'token');
    const result = (await clerkActor(token)) || await authenticate(incoming);
    if (!result) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    actor = result.actor;
  }

  const upstream = createConnection(originPort, originHost, () => {
    const lines = [`${incoming.method} ${incoming.url} HTTP/${incoming.httpVersion}`];
    const headers = proxyHeaders(incoming, actor);
    delete headers.cookie; // never needed upstream for streams; keep it tight
    for (const [name, value] of Object.entries(headers)) {
      if (Array.isArray(value)) {
        for (const item of value) lines.push(`${name}: ${item}`);
      } else if (value !== undefined) {
        lines.push(`${name}: ${value}`);
      }
    }
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head.length) upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  upstream.on('error', () => socket.destroy());
});

server.listen(listenPort, listenHost, () => {
  console.log(`RealOmni authenticated gateway listening on http://${listenHost}:${listenPort} (clerk=${jwksUrl ? 'on' : 'off'})`);
});
