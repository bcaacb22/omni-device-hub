// Exercises the real proxy tunnel code against local fake proxies.
//
// Nothing here reaches the internet: a loopback HTTP server stands in for the IP echo
// service, and loopback HTTP-CONNECT and SOCKS5 servers stand in for the proxies.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer, connect } from 'node:net';

import { checkProxyReachability } from '../inventory/proxy-check.mjs';

const listen = (server, host = '127.0.0.1') => new Promise(resolve => {
  server.listen(0, host, () => resolve(server.address().port));
});
const close = server => new Promise(resolve => server.close(resolve));

// ---------------------------------------------------------------- fakes

// Stands in for api.ipify.org: answers with the caller's address as plain text.
function echoServer() {
  return createHttpServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end(request.socket.remoteAddress.replace(/^::ffff:/, ''));
  });
}

function httpConnectProxy({ requireAuth = null, refuse = false } = {}) {
  const log = { connects: [], authHeaders: [] };
  const server = createTcpServer(socket => {
    let buffer = '';
    const onData = chunk => {
      buffer += chunk.toString('latin1');
      if (!buffer.includes('\r\n\r\n')) return;
      // Stop parsing once the request is complete, otherwise the tunnelled GET would
      // be read as a second CONNECT and the handshake would be replayed.
      socket.off('data', onData);
      const head = buffer.slice(0, buffer.indexOf('\r\n\r\n'));
      const target = head.match(/^CONNECT ([^\s:]+):(\d+)/);
      const auth = head.match(/proxy-authorization: basic (\S+)/i)?.[1] || null;
      log.connects.push(target ? `${target[1]}:${target[2]}` : head.split('\r\n')[0]);
      log.authHeaders.push(auth);

      if (refuse) return socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      if (requireAuth) {
        const expected = Buffer.from(requireAuth, 'utf8').toString('base64');
        if (auth !== expected) return socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      }
      const tunnelled = buffer.slice(buffer.indexOf('\r\n\r\n') + 4);
      const upstream = connect({ host: target[1], port: Number(target[2]) }, () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (tunnelled) upstream.write(Buffer.from(tunnelled, 'latin1'));
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
      upstream.on('error', () => socket.destroy());
    };
    socket.on('data', onData);
    socket.on('error', () => { /* the client may hang up first */ });
  });
  return { server, log };
}

function socks5Proxy({ requireAuth = null, failReply = null } = {}) {
  const log = { targets: [], credentials: [] };
  const server = createTcpServer(socket => {
    let stage = 'greeting';
    let buffer = Buffer.alloc(0);
    const onData = chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (stage === 'greeting') {
          if (buffer.length < 2) return;
          const count = buffer[1];
          if (buffer.length < 2 + count) return;
          const methods = [...buffer.subarray(2, 2 + count)];
          buffer = buffer.subarray(2 + count);
          if (requireAuth) {
            if (!methods.includes(0x02)) { socket.end(Buffer.from([0x05, 0xff])); return; }
            socket.write(Buffer.from([0x05, 0x02]));
            stage = 'auth';
          } else {
            socket.write(Buffer.from([0x05, 0x00]));
            stage = 'request';
          }
          continue;
        }
        if (stage === 'auth') {
          if (buffer.length < 2) return;
          const userLength = buffer[1];
          if (buffer.length < 2 + userLength + 1) return;
          const passLength = buffer[2 + userLength];
          if (buffer.length < 3 + userLength + passLength) return;
          const user = buffer.subarray(2, 2 + userLength).toString('utf8');
          const pass = buffer.subarray(3 + userLength, 3 + userLength + passLength).toString('utf8');
          buffer = buffer.subarray(3 + userLength + passLength);
          log.credentials.push(`${user}:${pass}`);
          if (`${user}:${pass}` !== requireAuth) { socket.end(Buffer.from([0x01, 0x01])); return; }
          socket.write(Buffer.from([0x01, 0x00]));
          stage = 'request';
          continue;
        }
        if (stage === 'request') {
          if (buffer.length < 5) return;
          const addressType = buffer[3];
          let host;
          let offset;
          if (addressType === 0x03) {
            const length = buffer[4];
            if (buffer.length < 5 + length + 2) return;
            host = buffer.subarray(5, 5 + length).toString('utf8');
            offset = 5 + length;
          } else if (addressType === 0x01) {
            if (buffer.length < 10) return;
            host = [...buffer.subarray(4, 8)].join('.');
            offset = 8;
          } else { socket.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0])); return; }
          const port = buffer.readUInt16BE(offset);
          buffer = buffer.subarray(offset + 2);
          log.targets.push(`${host}:${port}`);

          if (failReply !== null) {
            socket.end(Buffer.from([0x05, failReply, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            return;
          }
          // Hand the socket over to the tunnel before any further data arrives,
          // otherwise the tunnelled GET would be parsed as another SOCKS request.
          stage = 'tunnel';
          socket.off('data', onData);
          const pending = buffer;
          buffer = Buffer.alloc(0);
          const upstream = connect({ host, port }, () => {
            socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            if (pending.length) upstream.write(pending);
            socket.pipe(upstream);
            upstream.pipe(socket);
          });
          upstream.on('error', () => socket.destroy());
          return;
        }
        return;
      }
    };
    socket.on('data', onData);
    socket.on('error', () => { /* client may hang up */ });
  });
  return { server, log };
}

// ---------------------------------------------------------------- setup

let echo;
let echoPort;
let targetUrl;

before(async () => {
  echo = echoServer();
  echoPort = await listen(echo);
  targetUrl = `http://127.0.0.1:${echoPort}/`;
});

after(async () => { await close(echo); });

// ---------------------------------------------------------------- tests

describe('proxy reachability over HTTP CONNECT', () => {
  test('tunnels, authenticates, and reports the exit IP', async () => {
    const { server, log } = httpConnectProxy({ requireAuth: 'alice:secret1' });
    const port = await listen(server);
    try {
      const result = await checkProxyReachability(
        { protocol: 'http', host: '127.0.0.1', port, username: 'alice', password: 'secret1' },
        { targetUrl, timeout: 8000 }
      );
      assert.equal(result.ok, true, `expected a pass, got: ${result.error}`);
      assert.equal(result.exitIp, '127.0.0.1');
      assert.equal(typeof result.latencyMs, 'number');
      assert.equal(log.connects[0], `127.0.0.1:${echoPort}`);
      assert.equal(log.authHeaders[0], Buffer.from('alice:secret1').toString('base64'));
    } finally { await close(server); }
  });

  test('works without credentials when the proxy is open', async () => {
    const { server, log } = httpConnectProxy();
    const port = await listen(server);
    try {
      const result = await checkProxyReachability(
        { protocol: 'http', host: '127.0.0.1', port, username: '', password: '' },
        { targetUrl, timeout: 8000 }
      );
      assert.equal(result.ok, true, result.error);
      assert.equal(log.authHeaders[0], null, 'no auth header should be sent when there is no username');
    } finally { await close(server); }
  });

  test('reports a rejected password as a 407 without echoing it', async () => {
    const { server } = httpConnectProxy({ requireAuth: 'alice:secret1' });
    const port = await listen(server);
    try {
      const result = await checkProxyReachability(
        { protocol: 'http', host: '127.0.0.1', port, username: 'alice', password: 'wrong-one' },
        { targetUrl, timeout: 8000 }
      );
      assert.equal(result.ok, false);
      assert.match(result.error, /407|credentials/i);
      assert.equal(result.error.includes('wrong-one'), false, 'the error must not contain the password');
    } finally { await close(server); }
  });

  test('reports a refused CONNECT', async () => {
    const { server } = httpConnectProxy({ refuse: true });
    const port = await listen(server);
    try {
      const result = await checkProxyReachability(
        { protocol: 'http', host: '127.0.0.1', port, username: '', password: '' },
        { targetUrl, timeout: 8000 }
      );
      assert.equal(result.ok, false);
      assert.match(result.error, /refused CONNECT \(HTTP 502\)/);
    } finally { await close(server); }
  });

  test('reports an unreachable proxy instead of hanging', async () => {
    // Port 1 on loopback refuses immediately.
    const result = await checkProxyReachability(
      { protocol: 'http', host: '127.0.0.1', port: 1, username: '', password: '' },
      { targetUrl, timeout: 4000 }
    );
    assert.equal(result.ok, false);
    assert.match(result.error, /Cannot reach proxy/);
  });
});

describe('proxy reachability over SOCKS5', () => {
  test('completes the handshake with credentials and reports the exit IP', async () => {
    const { server, log } = socks5Proxy({ requireAuth: 'carol:secret3' });
    const port = await listen(server);
    try {
      const result = await checkProxyReachability(
        { protocol: 'socks5', host: '127.0.0.1', port, username: 'carol', password: 'secret3' },
        { targetUrl, timeout: 8000 }
      );
      assert.equal(result.ok, true, `expected a pass, got: ${result.error}`);
      assert.equal(result.exitIp, '127.0.0.1');
      assert.equal(log.targets[0], `127.0.0.1:${echoPort}`);
      assert.deepEqual(log.credentials, ['carol:secret3']);
    } finally { await close(server); }
  });

  test('completes the handshake on an open SOCKS5 proxy', async () => {
    const { server } = socks5Proxy();
    const port = await listen(server);
    try {
      const result = await checkProxyReachability(
        { protocol: 'socks5', host: '127.0.0.1', port, username: '', password: '' },
        { targetUrl, timeout: 8000 }
      );
      assert.equal(result.ok, true, result.error);
    } finally { await close(server); }
  });

  test('reports rejected SOCKS5 credentials', async () => {
    const { server } = socks5Proxy({ requireAuth: 'carol:secret3' });
    const port = await listen(server);
    try {
      const result = await checkProxyReachability(
        { protocol: 'socks5', host: '127.0.0.1', port, username: 'carol', password: 'nope' },
        { targetUrl, timeout: 8000 }
      );
      assert.equal(result.ok, false);
      assert.match(result.error, /rejected the SOCKS5 credentials/);
      assert.equal(result.error.includes('nope'), false);
    } finally { await close(server); }
  });

  test('translates a SOCKS5 failure code into plain words', async () => {
    const { server } = socks5Proxy({ failReply: 0x05 });
    const port = await listen(server);
    try {
      const result = await checkProxyReachability(
        { protocol: 'socks5', host: '127.0.0.1', port, username: '', password: '' },
        { targetUrl, timeout: 8000 }
      );
      assert.equal(result.ok, false);
      assert.match(result.error, /connection refused/);
    } finally { await close(server); }
  });

  test('says so when a SOCKS5 proxy needs credentials that are not stored', async () => {
    const { server } = socks5Proxy({ requireAuth: 'carol:secret3' });
    const port = await listen(server);
    try {
      const result = await checkProxyReachability(
        { protocol: 'socks5', host: '127.0.0.1', port, username: '', password: '' },
        { targetUrl, timeout: 8000 }
      );
      assert.equal(result.ok, false);
      assert.match(result.error, /rejected every offered SOCKS5 auth method|requires SOCKS5 credentials/);
    } finally { await close(server); }
  });
});

describe('unsupported protocols', () => {
  test('socks4 is reported as unsupported rather than silently passing', async () => {
    const result = await checkProxyReachability(
      { protocol: 'socks4', host: '127.0.0.1', port: 1080, username: '', password: '' },
      { targetUrl, timeout: 4000 }
    );
    assert.equal(result.ok, false);
    assert.match(result.error, /do not support "socks4"|Cannot reach proxy/);
  });
});
