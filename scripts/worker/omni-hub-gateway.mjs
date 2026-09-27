import { createServer, request as httpRequest } from 'node:http';
import { createConnection } from 'node:net';
import { readFileSync } from 'node:fs';
import { createHash, scryptSync, timingSafeEqual } from 'node:crypto';

const listenHost = process.env.OMNI_GATEWAY_HOST || '127.0.0.1';
const listenPort = Number.parseInt(process.env.OMNI_GATEWAY_PORT || '3037', 10);
const originHost = process.env.OMNI_GATEWAY_ORIGIN_HOST || '127.0.0.1';
const originPort = Number.parseInt(process.env.OMNI_GATEWAY_ORIGIN_PORT || '3036', 10);
const authFile = process.env.OMNI_GATEWAY_AUTH_FILE || '/var/lib/omni-hub-gateway/auth.json';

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

function digest(value) {
  return createHash('sha256').update(value).digest();
}

function safeEqual(left, right) {
  return left.length === right.length && timingSafeEqual(left, right);
}

function authorized(header) {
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

function deny(response) {
  response.writeHead(401, {
    'WWW-Authenticate': 'Basic realm="RealOmni", charset="UTF-8"',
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
  if (actor) headers['x-omni-actor'] = actor;
  return headers;
}

const server = createServer((incoming, response) => {
  // Home connectors authenticate with a separate 256-bit machine token at the
  // Owner Room service. They cannot send both that identity and browser Basic
  // auth in the Authorization header, so only this narrow API namespace bypasses
  // the shared operator login. Every other route still requires the gateway.
  if (!connectorEndpoint(incoming.url) && !authorized(incoming.headers.authorization)) {
    deny(response);
    return;
  }

  const upstream = httpRequest({
    host: originHost,
    port: originPort,
    method: incoming.method,
    path: incoming.url,
    headers: proxyHeaders(incoming, auth.username),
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
});

server.on('upgrade', (incoming, socket, head) => {
  if (!connectorEndpoint(incoming.url) && !authorized(incoming.headers.authorization)) {
    socket.end('HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="RealOmni"\r\nConnection: close\r\n\r\n');
    return;
  }

  const upstream = createConnection(originPort, originHost, () => {
    const lines = [`${incoming.method} ${incoming.url} HTTP/${incoming.httpVersion}`];
    const headers = proxyHeaders(incoming);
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
  console.log(`RealOmni authenticated gateway listening on http://${listenHost}:${listenPort}`);
});
