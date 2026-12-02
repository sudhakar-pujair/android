/**
 * Regression tests for resilience, latency, and connection-sharing fixes:
 *  1. wait_for_release does not block on a slow/hung warmConnections() call.
 *  2. Client.call allows /user/getUserContext and /content/Timer.json, retries
 *     transient connect/timeout errors on non-booking calls, respects
 *     opts.noRetry, and NEVER retries the booking POST.
 *  3. iciciPayment.initiate reuses the shared bookingAgent keep-alive pool and
 *     enables TCP_NODELAY (socket.setNoDelay(true)).
 *  4. login() retries both HTTP 502s and transient connection/timeout failures.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { Client, bookingAgent } from '../src/http.js';
import { initiate as iciciInitiate } from '../src/iciciPayment.js';
import { wait_for_release, login } from '../src/srivaniBooking.js';

function istTimeAhead(secondsAhead) {
  const istMs = Date.now() + 19800 * 1000 + secondsAhead * 1000;
  const d = new Date(istMs);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

test('wait_for_release does not block on a hung warmConnections() call', async () => {
  const calls = [];
  const client = {
    warmConnections(n) {
      calls.push(n);
      // Simulate a 10-second hung warm-up socket (never resolves within test window).
      return new Promise((resolve) => setTimeout(() => resolve(0), 10_000));
    },
    async call() { return { quotaCount: 0 }; },
  };
  const release = istTimeAhead(1);
  const t0 = Date.now();
  await wait_for_release(release, 0, null, client, /*leadMs*/ 0, /*warmLeadMs*/ 5000, /*warmCount*/ 4, /*quotaRefresh*/ false);
  const elapsed = Date.now() - t0;
  assert.equal(calls.length, 1, 'warmConnections fired once');
  assert.ok(elapsed < 2500, `countdown returned on time (${elapsed} ms), not blocked by 10s warm-up`);
});

test('Client.call allows /user/getUserContext & /content/Timer.json, retries connect errors, respects opts.noRetry, and NEVER retries booking POST', async (t) => {
  let hits = 0;
  const paths = [];
  t.mock.method(https, 'request', (options, cb) => {
    hits += 1;
    paths.push(options.path);
    const req = new EventEmitter();
    req.setTimeout = () => req;
    req.write = () => {};
    req.destroy = () => {};
    req.end = () => {
      setImmediate(() => {
        if (options.path.startsWith('/user/getUserContext') || options.path.startsWith('/content/Timer.json')) {
          const res = new EventEmitter();
          res.statusCode = 200;
          res.headers = { date: new Date().toUTCString() };
          cb(res);
          res.emit('data', Buffer.from('{"ok":true}'));
          res.emit('end');
          return;
        }
        if (hits < 3) {
          req.emit('error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
          return;
        }
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = { date: new Date().toUTCString() };
        cb(res);
        res.emit('data', Buffer.from('{"quotaCount":4}'));
        res.emit('end');
      });
    };
    return req;
  });

  const c = new Client('tok');
  assert.equal(typeof c.sessionStartedAt, 'number');
  assert.equal(c.sessionTimeoutSec, null);
  c.retryDelayMs = 10; // fast test backoff

  const ctx = await c.call('POST', '/user/getUserContext');
  assert.deepEqual(ctx, { ok: true });
  const timer = await c.call('GET', '/content/Timer.json');
  assert.deepEqual(timer, { ok: true });

  hits = 0;
  const data = await c.call('POST', '/dms/darshansummarySrivaniCurrentDay');
  assert.equal(hits, 3, 'retried twice after transient socket errors');
  assert.equal(data.quotaCount, 4);

  hits = 0;
  await assert.rejects(
    () => c.call('POST', '/dms/darshansummarySrivaniCurrentDay', null, null, { noRetry: true }),
    /API connection\/JSON response failed/
  );
  assert.equal(hits, 1, 'noRetry skips retries on non-booking calls');

  hits = 0;
  await assert.rejects(
    () => c.call('POST', '/dms/srivaniCurrentDayDarshanBooking', { a: 1 }, 'nonce-1'),
    (err) => err.name === 'UncertainResult'
  );
  assert.equal(hits, 1, 'booking POST never retries');
});

test('iciciPayment.initiate reuses shared bookingAgent pool and sets TCP_NODELAY', async (t) => {
  let capturedAgent = null;
  let noDelayArg = null;
  t.mock.method(https, 'request', (options, cb) => {
    capturedAgent = options.agent;
    const req = new EventEmitter();
    req.setTimeout = () => req;
    req.write = () => {};
    req.destroy = () => {};
    req.end = () => {
      req.emit('socket', { setNoDelay: (flag) => { noDelayArg = flag; } });
      setImmediate(() => {
        const res = new EventEmitter();
        res.statusCode = 302;
        res.headers = { location: 'https://tirupatibalaji.ap.gov.in/pg/sendWLPGRequest.jsp?payload=abc' };
        cb(res);
        res.emit('data', Buffer.alloc(0));
        res.emit('end');
      });
    };
    return req;
  });

  const redirect = await iciciInitiate('tok', 'nonce-1', { orderId: 'ORD-1' }, 10);
  assert.equal(capturedAgent, bookingAgent);
  assert.equal(noDelayArg, true);
  assert.match(redirect, /sendWLPGRequest\.jsp/);
});

test('login() retries on HTTP 502 and transient connect failures and succeeds on recovery', async (t) => {
  let authHits = 0;
  t.mock.method(https, 'request', (options, cb) => {
    const req = new EventEmitter();
    req.setTimeout = () => req;
    req.write = () => {};
    req.destroy = () => {};
    req.end = () => {
      setImmediate(() => {
        if (options.path === '/') {
          const res = new EventEmitter();
          res.statusCode = 200;
          res.headers = {};
          cb(res);
          res.emit('data', Buffer.from('<html></html>'));
          res.emit('end');
          return;
        }
        authHits += 1;
        if (authHits === 1) {
          req.emit('error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
          return;
        }
        if (authHits === 2) {
          const res = new EventEmitter();
          res.statusCode = 502;
          res.headers = {};
          cb(res);
          res.emit('data', Buffer.from('<html>502</html>'));
          res.emit('end');
          return;
        }
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = { 'ttd-auth-token': 'tok-ok' };
        cb(res);
        res.emit('data', Buffer.from(JSON.stringify({ loginSuccess: true, userId: '42' })));
        res.emit('end');
      });
    };
    return req;
  });

  const [token, userId] = await login({ username: 'u@example.com', password: 'secret' });
  assert.equal(authHits, 3);
  assert.equal(token, 'tok-ok');
  assert.equal(userId, '42');
});
