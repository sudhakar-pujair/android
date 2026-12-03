/**
 * TLS/TCP connection pre-warming (keep-alive connection pooling) — engine tests.
 *
 * Port of the Python ConnectionPool / Client.warm_connections / Client.close
 * behaviour into the Node booking engine. Verifies, with NO live network (the
 * node:https layer is mocked, or a loopback HTTPS server is used), that:
 *
 *   (a) every booking-path request goes through ONE shared keep-alive agent;
 *   (b) warmConnections(n) fires n parallel warm-up requests and is best-effort
 *       (a warm failure is swallowed, never thrown/aborts the run);
 *   (c) warmConnections(0) / (<=0) is a no-op returning 0;
 *   (d) Client.close() destroys the shared agent and is idempotent;
 *   (e) the countdown fires warmConnections exactly ONCE at the warm_lead_ms
 *       threshold, and warm_lead_ms=0 or warm_count=0 disables warming;
 *   (f) a real loopback keep-alive agent reuses a pooled socket and an aborted
 *       request does NOT poison the pool (a following request still succeeds).
 *
 * Mirrors retry/srivani_booking.py (ConnectionPool.warm, warm_connections,
 * close, the wait_for_release pool_warmed latch).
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
import { wait_for_release } from '../src/srivaniBooking.js';

const TOKEN = 'test-token-abc123';

/**
 * Mock node:https.request. Records every request's options, and lets each test
 * decide the status per call. `failHosts`/`failAll` make a request reject (as a
 * connect failure) so warming's best-effort path is exercised. Returns the
 * recorder { calls: [options...], count }.
 */
function mockHttps(t, { status = 200, body = 'ok', failAll = false } = {}) {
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
        if (failAll) {
          req.emit('error', Object.assign(new Error('mock connect refused'), { code: 'ECONNREFUSED' }));
          return;
        }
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
// (b) + (c) warmConnections: parallelism, best-effort, no-op
// ---------------------------------------------------------------------------

test('warmConnections(n) fires n parallel warm-up GETs to the benign host root', async (t) => {
  const rec = mockHttps(t, { status: 200, body: 'ok' });
  const client = new Client(TOKEN);
  const added = await client.warmConnections(5);
  assert.equal(added, 5, 'all five warm-ups succeeded');
  assert.equal(rec.count, 5, 'five requests issued');
  for (const opt of rec.calls) {
    assert.equal(opt.method, 'GET', 'warm-up is a GET');
    assert.equal(opt.path, '/', 'warm-up hits the benign host root, not a booking endpoint');
    assert.equal(opt.hostname, 'tirupatibalaji.ap.gov.in', 'connects by hostname (SNI/Host stay correct)');
    assert.equal(opt.agent, bookingAgent, 'warm-up uses the shared agent');
  }
});

test('warmConnections is best-effort: a warm failure is swallowed, never thrown', async (t) => {
  mockHttps(t, { failAll: true });
  const client = new Client(TOKEN);
  let added;
  await assert.doesNotReject(async () => { added = await client.warmConnections(3); });
  assert.equal(added, 0, 'no warm-ups succeeded, but the call resolved');
});

test('warmConnections(0) and negative counts are a no-op returning 0', async (t) => {
  const rec = mockHttps(t, { status: 200 });
  const client = new Client(TOKEN);
  assert.equal(await client.warmConnections(0), 0);
  assert.equal(await client.warmConnections(-5), 0);
  assert.equal(rec.count, 0, 'no requests issued when disabled');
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
// (e) countdown fires warmConnections exactly once at the threshold; 0 disables
// ---------------------------------------------------------------------------

/** HH:MM:SS (IST) `secondsAhead` seconds from now on the server clock. */
function istTimeAhead(secondsAhead) {
  const istMs = Date.now() + 19800 * 1000 + secondsAhead * 1000;
  const d = new Date(istMs);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/** A stub Client that only records warmConnections calls. */
function stubClient() {
  const calls = [];
  return {
    calls,
    async warmConnections(n) { calls.push(n); return n; },
    // wait_for_release calls client.call at 30s remaining; never reached here
    // because the release is only ~2s out, but stub it defensively.
    async call() { return { quotaCount: 0 }; },
  };
}

test('countdown fires warmConnections exactly once at the warm_lead_ms threshold', async () => {
  const client = stubClient();
  const release = istTimeAhead(2); // ~2s ahead
  // warmLeadMs=5000 means the threshold (rem_s <= 5) is already true on entry,
  // so warming fires on the first loop iteration and the latch prevents repeats.
  await wait_for_release(release, 0, null, client, /*leadMs*/ 0, /*warmLeadMs*/ 5000, /*warmCount*/ 4);
  assert.equal(client.calls.length, 1, 'warmConnections fired exactly once');
  assert.equal(client.calls[0], 4, 'fired with warm_count');
});

test('warm_lead_ms=0 disables warming (countdown never warms)', async () => {
  const client = stubClient();
  const release = istTimeAhead(1);
  await wait_for_release(release, 0, null, client, 0, /*warmLeadMs*/ 0, /*warmCount*/ 4);
  assert.equal(client.calls.length, 0, 'no warming when warm_lead_ms=0');
});

test('warm_count=0 disables warming (countdown never warms)', async () => {
  const client = stubClient();
  const release = istTimeAhead(1);
  await wait_for_release(release, 0, null, client, 0, /*warmLeadMs*/ 5000, /*warmCount*/ 0);
  assert.equal(client.calls.length, 0, 'no warming when warm_count=0');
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

  // 1) Pre-open two sockets concurrently -> [conn 1, conn 2] in freeSockets.
  await Promise.all([
    _requestForTest('GET', `https://127.0.0.1:${port}/hold`, {}, null, 3000),
    _requestForTest('GET', `https://127.0.0.1:${port}/hold`, {}, null, 3000),
  ]);
  assert.equal(connSeq, 2, 'warmed two distinct connections');

  // 2) Two sequential HTTP 200 calls must rotate FIFO across both warmed sockets.
  seenConns.length = 0;
  await _requestForTest('POST', `https://127.0.0.1:${port}/continue`, {}, null, 3000);
  await _requestForTest('POST', `https://127.0.0.1:${port}/continue`, {}, null, 3000);
  assert.notEqual(seenConns[0].connId, seenConns[1].connId, 'fifo rotates across warmed sockets');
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
