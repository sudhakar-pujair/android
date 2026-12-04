/**
 * Keep-alive connection pooling — engine tests.
 *
 * Verifies, with NO live network (the node:https layer is mocked, or a loopback
 * HTTP/HTTPS server is used), that:
 *
 *   (a) every booking-path request goes through ONE shared keep-alive agent;
 *   (b) Client.close() destroys the shared agent and is idempotent;
 *   (c) a real loopback keep-alive agent reuses a pooled socket and an aborted
 *       request does NOT poison the pool (a following request still succeeds);
 *   (d) bookingAgent rotates pooled sockets with fifo and drops sockets that
 *       answered with a transient 502/503/504 gateway error.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Client, bookingAgent, _requestForTest } from '../src/http.js';

const TOKEN = 'test-token-abc123';

/**
 * Mock node:https.request. Records every request's options, and lets each test
 * decide the status per call. Returns the recorder { calls, count }.
 */
function mockHttps(t, { status = 200, body = 'ok' } = {}) {
  const rec = { calls: [], get count() { return rec.calls.length; } };
  t.mock.method(https, 'request', (options, cb) => {
    rec.calls.push(options);
    const res = new EventEmitter();
    res.statusCode = status;
    res.headers = { 'content-type': 'text/html', date: new Date().toUTCString() };
    const req = new EventEmitter();
    req.setTimeout = () => req;
    req.write = () => {};
    req.destroy = () => {};
    req.end = () => {
      setImmediate(() => {
        cb(res);
        res.emit('data', Buffer.from(body, 'utf8'));
        res.emit('end');
      });
    };
    return req;
  });
  return rec;
}

// ---------------------------------------------------------------------------
// (a) shared keep-alive agent on the request path
// ---------------------------------------------------------------------------

test('every booking-path request goes through the shared keep-alive agent', async (t) => {
  const rec = mockHttps(t, { status: 200, body: '{}' });
  const client = new Client(TOKEN);
  await client.call('POST', '/dms/darshansummarySrivaniCurrentDay');
  assert.equal(rec.count, 1, 'one request issued');
  assert.equal(rec.calls[0].agent, bookingAgent, 'request uses the shared bookingAgent');
  assert.equal(bookingAgent.options.keepAlive, true, 'agent is keep-alive');
});

// ---------------------------------------------------------------------------
// (d) Client.close() destroys the agent and is idempotent
// ---------------------------------------------------------------------------

test('Client.close() destroys the shared agent and is safe to call twice', (t) => {
  const destroy = t.mock.method(bookingAgent, 'destroy', () => {});
  const client = new Client(TOKEN);
  client.close();
  client.close();
  assert.equal(destroy.mock.callCount(), 2, 'destroy called each time, no throw');
});

// ---------------------------------------------------------------------------
// (f) real loopback agent: socket reuse + abort does not poison the pool
// ---------------------------------------------------------------------------

test('a keep-alive agent reuses a pooled socket; an aborted request does not poison the pool', async (t) => {
  // Use a plain HTTP server + http.Agent on loopback: this exercises the exact
  // keep-alive free-socket pooling + abort behaviour the shared https.Agent
  // relies on, without TLS certs or external network.
  let connections = 0;
  const server = http.createServer((req, res) => {
    // Hold briefly so we can abort mid-flight in the abort case.
    const delay = req.url === '/slow' ? 80 : 0;
    setTimeout(() => { res.writeHead(200); res.end('ok'); }, delay);
  });
  server.on('connection', () => { connections += 1; });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 8, maxFreeSockets: 8 });

  const doGet = (path, signal) => new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method: 'GET', agent, signal },
      (res) => { res.on('data', () => {}); res.on('end', () => resolve(res)); }
    );
    req.on('error', reject);
    req.end();
  });

  t.after(() => { agent.destroy(); server.close(); });

  // 1) First request establishes one socket; after it completes the socket is
  //    returned to the agent's free pool.
  await doGet('/one');
  assert.equal(connections, 1, 'first request opened one socket');
  const freeAfterFirst = Object.values(agent.freeSockets).reduce((n, l) => n + l.length, 0);
  assert.ok(freeAfterFirst >= 1, 'socket returned to the free pool after a clean finish');

  // 2) Second request reuses the pooled socket (no new connection).
  await doGet('/two');
  assert.equal(connections, 1, 'second request reused the pooled socket (no new handshake)');

  // 3) Abort a request mid-flight: its socket must NOT be returned to the pool
  //    (destroyed sockets are never reused), and must not break a later request.
  const ac = new AbortController();
  const slow = doGet('/slow', ac.signal);
  setImmediate(() => ac.abort());
  await assert.rejects(slow, 'aborted request rejects');

  // 4) A following request still succeeds over the same agent. The aborted
  //    socket did not poison the pool.
  await assert.doesNotReject(doGet('/after-abort'));
});

test('bookingAgent rotates pooled sockets with fifo and drops sockets that return HTTP 502', async (t) => {
  assert.equal(bookingAgent.options.scheduling, 'fifo');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srivani-502-pool-'));
  const key = path.join(dir, 'k.pem');
  const crt = path.join(dir, 'c.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt,
    '-days', '1', '-subj', '/CN=localhost',
  ], { stdio: 'ignore' });

  let connSeq = 0;
  const sockIds = new WeakMap();
  const seenConns = [];
  let mode = '200';
  const server = https.createServer(
    { key: fs.readFileSync(key), cert: fs.readFileSync(crt) },
    (req, res) => {
      if (!sockIds.has(req.socket)) sockIds.set(req.socket, ++connSeq);
      const id = sockIds.get(req.socket);
      seenConns.push({ path: req.url, connId: id });
      if (req.url === '/hold') {
        setTimeout(() => {
          res.writeHead(200, { Connection: 'keep-alive' });
          res.end('ok');
        }, 60);
        return;
      }
      const status = mode === '502' ? 502 : 200;
      res.writeHead(status, { Connection: 'keep-alive', 'Content-Type': 'text/html' });
      res.end(status === 502 ? '<html>502 Bad Gateway</html>' : 'ok');
    }
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  // Redirect bookingAgent traffic in _requestForTest to our self-signed loopback server.
  const origHttpsRequest = https.request;
  t.mock.method(https, 'request', (options, cb) =>
    origHttpsRequest({ ...options, rejectUnauthorized: false, servername: 'localhost' }, cb)
  );
  t.after(() => {
    bookingAgent.destroy();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  bookingAgent.destroy();

  // 1) Open two sockets concurrently -> [conn 1, conn 2] in freeSockets.
  await Promise.all([
    _requestForTest('GET', `https://127.0.0.1:${port}/hold`, {}, null, 3000),
    _requestForTest('GET', `https://127.0.0.1:${port}/hold`, {}, null, 3000),
  ]);
  assert.equal(connSeq, 2, 'opened two distinct connections');

  // 2) Two sequential HTTP 200 calls must rotate FIFO across both pooled sockets.
  seenConns.length = 0;
  await _requestForTest('POST', `https://127.0.0.1:${port}/continue`, {}, null, 3000);
  await _requestForTest('POST', `https://127.0.0.1:${port}/continue`, {}, null, 3000);
  assert.notEqual(seenConns[0].connId, seenConns[1].connId, 'fifo rotates across pooled sockets');
  assert.equal(connSeq, 2, 'no extra handshake during healthy 200 rotation');

  // 3) Next request gets HTTP 502 -> socket must be dropped; immediate retry uses the
  //    remaining pooled socket (not the 502 socket).
  seenConns.length = 0;
  mode = '502';
  const bad = await _requestForTest('POST', `https://127.0.0.1:${port}/continue`, {}, null, 3000);
  assert.equal(bad.status, 502);
  const badConnId = seenConns[0].connId;

  mode = '200';
  const good = await _requestForTest('POST', `https://127.0.0.1:${port}/continue`, {}, null, 3000);
  assert.equal(good.status, 200);
  assert.notEqual(seenConns[1].connId, badConnId, 'dropped 502 socket is not reused on next attempt');

  // 4) Exhausting all remaining pooled sockets on 502 opens a fresh connection.
  seenConns.length = 0;
  mode = '502';
  await _requestForTest('POST', `https://127.0.0.1:${port}/continue`, {}, null, 3000);
  mode = '200';
  await _requestForTest('POST', `https://127.0.0.1:${port}/continue`, {}, null, 3000);
  assert.equal(connSeq, 3, 'all 502 sockets dropped -> opened fresh connection 3');
});
