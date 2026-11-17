/**
 * The per-request timing breakdown (src/timing.js + _request in http.js).
 *
 * These tests use a REAL local HTTPS server (self-signed certificate made with
 * openssl) that can be told to answer slowly, so the numbers come from real
 * sockets: connection setup, connection reuse, time to first byte, and a
 * request that is sent but never answered. Nothing is mocked and TTD is never
 * contacted.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { _requestForTest as request, formatTiming } from '../src/http.js';
import { serverDateIst } from '../src/timing.js';

let server;
let port;
let dir;
const agent = new https.Agent({ keepAlive: true, rejectUnauthorized: false });

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timing-'));
  const key = path.join(dir, 'k.pem');
  const crt = path.join(dir, 'c.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt,
    '-days', '1', '-subj', '/CN=localhost',
  ], { stdio: 'ignore' });
  server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(crt) }, (req, res) => {
    const m = /delay=(\d+)/.exec(req.url);
    const delay = m ? Number(m[1]) : 0;
    if (/hang=1/.test(req.url)) return; // accept the request, never reply
    setTimeout(() => {
      res.setHeader('content-type', 'application/json');
      res.setHeader('date', 'Mon, 16 Nov 2026 05:33:06 GMT');
      res.end('{"ok":true}');
    }, delay);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});

after(() => {
  agent.destroy();
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// _request always uses the shared agent and BASE-agnostic URL, so aim at localhost
// by overriding the agent through a tiny wrapper on https.request.
function call(query, timeoutMs = 3000, signal = null) {
  const orig = https.request;
  https.request = (options, cb) => orig({ ...options, agent, rejectUnauthorized: false, servername: 'localhost' }, cb);
  return request('POST', `https://127.0.0.1:${port}/x?${query}`, {}, null, timeoutMs, signal).finally(() => {
    https.request = orig;
  });
}

test('a slow reply shows up as TTD processing time, not connection time', async () => {
  const res = await call('delay=400');
  const t = res.timing;
  assert.equal(res.status, 200);
  assert.ok(t.ttfbMs >= 380, `processing was ${t.ttfbMs} ms, expected about 400`);
  assert.ok(t.ttfbMs < 900, `processing was ${t.ttfbMs} ms`);
  assert.equal(t.stage, 'done');
  assert.ok(t.downloadMs < 100);
  assert.equal(t.serverDate, '11:03:06 IST'); // TTD's own date header, shown in IST
});

test('the first request opens a connection; the next one reuses it', async () => {
  agent.destroy(); // start with no open sockets
  const first = await call('delay=1');
  assert.equal(first.timing.reused, false);
  assert.ok(first.timing.tcpMs >= 0 && first.timing.tlsMs >= 0, 'new connection reports TCP and TLS');
  const second = await call('delay=1');
  assert.equal(second.timing.reused, true, 'the pre-warmed connection should be reused');
  assert.equal(second.timing.tcpMs, null);
  assert.equal(second.timing.tlsMs, null);
});

test('a request that is sent but never answered times out with stage "sent"', async () => {
  const err = await call('hang=1', 400).then(() => null, (e) => e);
  assert.ok(err, 'must reject');
  assert.equal(err.kind, 'timeout');
  assert.equal(err.timing.stage, 'sent', 'it connected and sent, so the wait was TTD never replying');
});

test('formatTiming reads clearly for a reused connection and for a new one', () => {
  assert.equal(
    formatTiming({ reused: true, ttfbMs: 7832, downloadMs: 2, serverDate: '11:03:06 IST', queuedMs: 0 }),
    'reused a pre-warmed connection; TTD processing 7832 ms; download 2 ms; TTD clock 11:03:06 IST'
  );
  assert.equal(
    formatTiming({ reused: false, tcpMs: 41, tlsMs: 63, ttfbMs: 120, downloadMs: 1 }),
    'new connection (TCP 41 ms + TLS 63 ms); TTD processing 120 ms; download 1 ms'
  );
  assert.equal(formatTiming({ queuedMs: 250, reused: true, ttfbMs: 5 }), 'waited 250 ms for a free connection; reused a pre-warmed connection; TTD processing 5 ms');
  // A new connection never "waits for a free connection": that time is socket setup.
  assert.equal(
    formatTiming({ queuedMs: 21, reused: false, tcpMs: 72, tlsMs: 97, ttfbMs: 150 }),
    'new connection (TCP 72 ms + TLS 97 ms); TTD processing 150 ms'
  );
  assert.equal(formatTiming(null), '');
});

test('TTD\'s GMT date header becomes an IST clock time', () => {
  assert.equal(serverDateIst('Mon, 16 Nov 2026 05:33:06 GMT'), '11:03:06 IST');
  assert.equal(serverDateIst('Sat, 14 Nov 2026 18:30:00 GMT'), '00:00:00 IST'); // wraps past midnight
  assert.equal(serverDateIst('not a date'), null);
  assert.equal(serverDateIst(undefined), null);
});

test('cancelling a request that TTD never answers ends it at once as "aborted" (parallel mode relies on this)', async () => {
  const controller = new AbortController();
  const t0 = Date.now();
  setTimeout(() => controller.abort(), 80);
  const err = await call('hang=1', 5000, controller.signal).then(() => null, (e) => e);
  assert.ok(err, 'must reject');
  assert.equal(err.kind, 'aborted');
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms; it should not wait for the 5 s timeout`);
});

test('a request cancelled before it starts is rejected as "aborted" without touching the network', async () => {
  const controller = new AbortController();
  controller.abort();
  const err = await call('delay=1', 5000, controller.signal).then(() => null, (e) => e);
  assert.equal(err && err.kind, 'aborted');
});
