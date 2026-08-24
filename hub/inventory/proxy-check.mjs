// Proxy health check: confirms the proxy actually forwards traffic and reports the
// exit IP the outside world sees.
//
// Written directly on node:net + node:tls because the hub has no dependencies and
// Node's fetch cannot route through a proxy without one. Supports HTTP CONNECT and
// SOCKS5. The password is passed in as an argument, used once, and never logged.

import { connect as netConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

const DEFAULT_TARGET = process.env.OMNI_PROXY_CHECK_URL || 'https://api.ipify.org/';
const DEFAULT_TIMEOUT = Number(process.env.OMNI_PROXY_CHECK_TIMEOUT || 15000);
const IP_PATTERN = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}|[0-9a-f:]+)$/i;
const MAX_RESPONSE = 65536;

// ---------------------------------------------------------------- stream reading

// One persistent listener per stream, feeding a buffer that callers draw from.
// Handshakes leave bytes behind, and re-attaching listeners or using unshift() to
// hand those bytes on does not reliably re-deliver them, so the buffer is shared.
function createReader(stream) {
  let buffer = Buffer.alloc(0);
  let ended = false;
  let failure = null;
  let pending = null;

  const settle = () => {
    if (!pending) return;
    const request = pending;

    if (request.mode === 'exact' && buffer.length >= request.length) {
      const value = buffer.subarray(0, request.length);
      buffer = buffer.subarray(request.length);
      pending = null;
      clearTimeout(request.timer);
      return request.resolve(value);
    }
    if (request.mode === 'marker') {
      const index = buffer.indexOf(request.marker);
      if (index !== -1) {
        const head = buffer.subarray(0, index);
        buffer = buffer.subarray(index + request.marker.length);
        pending = null;
        clearTimeout(request.timer);
        return request.resolve(head);
      }
      if (buffer.length > MAX_RESPONSE) {
        pending = null;
        clearTimeout(request.timer);
        return request.reject(new Error(`${request.label} failed: the response header was too large.`));
      }
    }
    if (request.mode === 'all' && ended) {
      const value = buffer;
      buffer = Buffer.alloc(0);
      pending = null;
      clearTimeout(request.timer);
      return request.resolve(value);
    }

    if (failure) {
      pending = null;
      clearTimeout(request.timer);
      return request.reject(new Error(`${request.label} failed (${failure.message}).`));
    }
    if (ended && request.mode !== 'all') {
      pending = null;
      clearTimeout(request.timer);
      return request.reject(new Error(`${request.label} failed: the connection closed early.`));
    }
  };

  const onData = chunk => { buffer = Buffer.concat([buffer, chunk]); settle(); };
  const onEnd = () => { ended = true; settle(); };
  const onError = error => { failure = error; settle(); };

  stream.on('data', onData);
  stream.on('end', onEnd);
  stream.on('error', onError);

  const wait = request => new Promise((resolve, reject) => {
    if (pending) return reject(new Error('Only one read may be in flight at a time.'));
    pending = {
      ...request,
      resolve,
      reject,
      timer: setTimeout(() => {
        pending = null;
        reject(new Error(`${request.label} timed out after ${request.timeout}ms.`));
      }, request.timeout)
    };
    settle();
  });

  return {
    readExact: (length, timeout, label) => wait({ mode: 'exact', length, timeout, label }),
    readUntil: (marker, timeout, label) => wait({ mode: 'marker', marker: Buffer.from(marker, 'latin1'), timeout, label }),
    readAll: (timeout, label) => wait({ mode: 'all', timeout, label }),
    buffered: () => buffer,
    detach() {
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
      return buffer;
    }
  };
}

function openTcp(host, port, timeout) {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host, port });
    // A plain timer, not socket.setTimeout, so later reads cannot inherit this handler.
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Cannot reach proxy ${host}:${port} (timed out after ${timeout}ms).`));
    }, timeout);
    socket.once('connect', () => { clearTimeout(timer); resolve(socket); });
    socket.once('error', error => {
      clearTimeout(timer);
      reject(new Error(`Cannot reach proxy ${host}:${port} (${error.message}).`));
    });
  });
}

// ---------------------------------------------------------------- HTTP CONNECT

async function httpConnect(socket, reader, { username, password }, targetHost, targetPort, timeout) {
  const lines = [
    `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
    `Host: ${targetHost}:${targetPort}`,
    'Proxy-Connection: keep-alive'
  ];
  if (username) {
    const token = Buffer.from(`${username}:${password || ''}`, 'utf8').toString('base64');
    lines.push(`Proxy-Authorization: Basic ${token}`);
  }
  socket.write(`${lines.join('\r\n')}\r\n\r\n`);

  const head = (await reader.readUntil('\r\n\r\n', timeout, 'Proxy CONNECT')).toString('latin1');
  const status = Number(head.match(/^HTTP\/\d(?:\.\d)? (\d{3})/)?.[1] || 0);
  if (status === 200) return;
  if (status === 407) throw new Error('Proxy rejected the credentials (407).');
  throw new Error(`Proxy refused CONNECT (HTTP ${status || 'unreadable'}).`);
}

// ---------------------------------------------------------------- SOCKS5

async function socks5Connect(socket, reader, { username, password }, targetHost, targetPort, timeout) {
  socket.write(username ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
  const greeting = await reader.readExact(2, timeout, 'SOCKS5 greeting');
  if (greeting[0] !== 0x05) throw new Error('Proxy did not answer as SOCKS5.');
  if (greeting[1] === 0xff) throw new Error('Proxy rejected every offered SOCKS5 auth method.');

  if (greeting[1] === 0x02) {
    if (!username) throw new Error('Proxy requires SOCKS5 credentials but none are stored.');
    const user = Buffer.from(username, 'utf8');
    const pass = Buffer.from(password || '', 'utf8');
    socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
    const auth = await reader.readExact(2, timeout, 'SOCKS5 authentication');
    if (auth[1] !== 0x00) throw new Error('Proxy rejected the SOCKS5 credentials.');
  } else if (greeting[1] !== 0x00) {
    throw new Error(`Proxy asked for unsupported SOCKS5 auth method 0x${greeting[1].toString(16)}.`);
  }

  const host = Buffer.from(targetHost, 'utf8');
  socket.write(Buffer.concat([
    Buffer.from([0x05, 0x01, 0x00, 0x03, host.length]), host,
    Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff])
  ]));

  const reply = await reader.readExact(4, timeout, 'SOCKS5 connect');
  if (reply[1] !== 0x00) {
    const reasons = {
      0x01: 'general failure', 0x02: 'connection not allowed', 0x03: 'network unreachable',
      0x04: 'host unreachable', 0x05: 'connection refused', 0x06: 'TTL expired',
      0x07: 'command not supported', 0x08: 'address type not supported'
    };
    throw new Error(`Proxy refused the SOCKS5 connection (${reasons[reply[1]] || `code 0x${reply[1].toString(16)}`}).`);
  }
  // Drain the bound address so the tunnel starts clean.
  if (reply[3] === 0x01) await reader.readExact(6, timeout, 'SOCKS5 bound address');
  else if (reply[3] === 0x04) await reader.readExact(18, timeout, 'SOCKS5 bound address');
  else if (reply[3] === 0x03) {
    const length = await reader.readExact(1, timeout, 'SOCKS5 bound address');
    await reader.readExact(length[0] + 2, timeout, 'SOCKS5 bound address');
  } else {
    throw new Error(`Proxy returned an unreadable SOCKS5 address type 0x${reply[3].toString(16)}.`);
  }
}

// ---------------------------------------------------------------- HTTP response

function decodeChunked(body) {
  let rest = body;
  const parts = [];
  for (;;) {
    const separator = rest.indexOf('\r\n');
    if (separator === -1) break;
    const size = parseInt(rest.subarray(0, separator).toString('latin1').split(';')[0].trim(), 16);
    if (!Number.isFinite(size)) break;
    if (size === 0) break;
    const start = separator + 2;
    parts.push(rest.subarray(start, start + size));
    rest = rest.subarray(start + size + 2);
  }
  return Buffer.concat(parts);
}

async function readHttpBody(stream, reader, host, path, timeout) {
  stream.write([
    `GET ${path} HTTP/1.1`,
    `Host: ${host}`,
    'User-Agent: omni-device-hub/1.0',
    'Accept: text/plain',
    'Connection: close',
    '', ''
  ].join('\r\n'));

  const head = (await reader.readUntil('\r\n\r\n', timeout, 'Reading the exit IP')).toString('latin1');
  const status = Number(head.match(/^HTTP\/\d(?:\.\d)? (\d{3})/)?.[1] || 0);
  if (status !== 200) throw new Error(`The IP echo service answered HTTP ${status || 'unreadable'}.`);

  const raw = await reader.readAll(timeout, 'Reading the exit IP');
  const body = /transfer-encoding:\s*chunked/i.test(head) ? decodeChunked(raw) : raw;
  return body.toString('utf8').trim();
}

// ---------------------------------------------------------------- entry point

/**
 * Opens a tunnel through the proxy and reports the observed exit IP.
 * `password` is used only to build the auth frame and is never logged or returned.
 */
export async function checkProxyReachability(proxy, options = {}) {
  const timeout = options.timeout || DEFAULT_TIMEOUT;
  const target = new URL(options.targetUrl || DEFAULT_TARGET);
  const targetPort = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
  const startedAt = Date.now();
  let socket = null;

  try {
    if (!['http', 'https', 'socks5'].includes(proxy.protocol)) {
      throw new Error(`Health checks do not support "${proxy.protocol}" proxies yet.`);
    }

    socket = await openTcp(proxy.host, proxy.port, timeout);
    const credentials = { username: proxy.username || '', password: proxy.password || '' };
    let reader = createReader(socket);

    if (proxy.protocol === 'socks5') {
      await socks5Connect(socket, reader, credentials, target.hostname, targetPort, timeout);
    } else {
      await httpConnect(socket, reader, credentials, target.hostname, targetPort, timeout);
    }

    let stream = socket;
    if (target.protocol === 'https:') {
      // TLS needs the raw socket, so hand back anything already buffered first.
      const leftover = reader.detach();
      if (leftover.length) socket.unshift(leftover);
      stream = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`TLS handshake through the proxy timed out after ${timeout}ms.`)), timeout);
        const tls = tlsConnect({ socket, servername: target.hostname }, () => { clearTimeout(timer); resolve(tls); });
        tls.once('error', error => { clearTimeout(timer); reject(new Error(`TLS through the proxy failed (${error.message}).`)); });
      });
      reader = createReader(stream);
    }

    const body = await readHttpBody(stream, reader, target.hostname, `${target.pathname || '/'}${target.search || ''}`, timeout);
    const exitIp = body.split(/\s+/)[0] || '';
    if (!IP_PATTERN.test(exitIp)) {
      return { ok: false, latencyMs: Date.now() - startedAt, error: 'The proxy answered but did not return an IP address.' };
    }
    return { ok: true, exitIp, latencyMs: Date.now() - startedAt };
  } catch (error) {
    return { ok: false, latencyMs: Date.now() - startedAt, error: error.message || 'Proxy check failed.' };
  } finally {
    try { socket?.destroy(); } catch { /* already closed */ }
  }
}
