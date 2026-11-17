/**
 * "Parallel Continue": /dms/continue attempts sent all at once instead of one at
 * a time.
 *
 * Rules pinned here:
 *   - all `count` requests are in flight together (one burst);
 *   - the first SUCCESS wins at once and the others are cancelled on the wire;
 *   - never more than `count` requests, and no second round when all fail;
 *   - "Too many hits" or a dead session cancels the requests still waiting;
 *   - the default (parallel off) is still one at a time.
 * The network is replaced by a stub for Client#_continueAttempt that, like a real
 * request, ends early with reason "aborted" when it is cancelled.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '../src/http.js';

const OK = { success: true, data: { message: 'SUCCESS', paymentNonce: 'nonce-1' } };
const NOT_OPEN = {
  success: false,
  reason: 'no usable nonce',
  status: 403,
  body: '{"message":"Booking opens at 09:03:00 IST. Please try again later."}',
};
const RATE_LIMITED = {
  success: false,
  reason: 'rate-limited (Too many hits)',
  status: 200,
  body: '{"error":"Too many hits.Please try after some time."}',
};
const DEAD_SESSION = { success: false, reason: 'no usable nonce', status: 401, body: '{"message":"Unauthorized"}' };

/**
 * A client whose attempt i answers `plan[i]` after `delays[i]` ms, or ends as
 * "aborted" if it is cancelled first. Records how many were started, how many
 * were in flight together, and which were cancelled.
 */
function scripted(plan, delays = []) {
  const c = new Client('token');
  const seen = { started: 0, inFlight: 0, maxInFlight: 0, cancelled: [] };
  c._continueAttempt = (timeout, signal) => {
    const i = seen.started++;
    seen.inFlight += 1;
    seen.maxInFlight = Math.max(seen.maxInFlight, seen.inFlight);
    return new Promise((resolve) => {
      const finish = (outcome) => {
        seen.inFlight -= 1;
        resolve({ elapsedMs: delays[i] ?? 10, ...outcome });
      };
      const timer = setTimeout(() => finish(plan[Math.min(i, plan.length - 1)]), delays[i] ?? 10);
      if (signal) {
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          seen.cancelled.push(i);
          finish({ success: false, reason: 'aborted', status: null, body: null });
        });
      }
    });
  };
  return { c, seen };
}

test('all attempts are sent at once, and the first success wins', async () => {
  const { c, seen } = scripted([NOT_OPEN, NOT_OPEN, OK, NOT_OPEN], [200, 200, 30, 200]);
  const data = await c.continueNonceRace({ count: 4, perRequestTimeout: 1, parallel: true });
  assert.equal(data.paymentNonce, 'nonce-1');
  assert.equal(seen.started, 4, 'one burst of exactly 4');
  assert.equal(seen.maxInFlight, 4, 'all four were in flight together');
});

test('once one succeeds the slower requests are cancelled, so it returns without waiting for them', async () => {
  const { c, seen } = scripted([NOT_OPEN, OK, NOT_OPEN, NOT_OPEN], [5000, 20, 5000, 5000]);
  const t0 = Date.now();
  const data = await c.continueNonceRace({ count: 4, perRequestTimeout: 30, parallel: true });
  assert.equal(data.paymentNonce, 'nonce-1');
  assert.ok(Date.now() - t0 < 1000, `waited ${Date.now() - t0} ms for requests that should have been cancelled`);
  assert.deepEqual(seen.cancelled.sort(), [0, 2, 3]);
});

test('two successes at nearly the same time: the first is used and the late one is not', async () => {
  const { c } = scripted([OK, { ...OK, data: { message: 'SUCCESS', paymentNonce: 'nonce-late' } }], [10, 10]);
  const data = await c.continueNonceRace({ count: 2, perRequestTimeout: 1, parallel: true });
  assert.equal(data.paymentNonce, 'nonce-1');
});

test('all fail: exactly `count` requests, no second round, and the report lists every attempt in order', async () => {
  const { c, seen } = scripted([NOT_OPEN], [30, 10, 20]);
  await assert.rejects(
    () => c.continueNonceRace({ count: 3, perRequestTimeout: 1, parallel: true }),
    (err) =>
      /All 3 \/dms\/continue attempts failed/.test(err.message) &&
      /attempt 1: HTTP 403/.test(err.message) &&
      /attempt 3: HTTP 403/.test(err.message)
  );
  assert.equal(seen.started, 3, 'no further round');
});

test('"Too many hits" cancels the requests that are still waiting', async () => {
  const { c, seen } = scripted([RATE_LIMITED, NOT_OPEN, NOT_OPEN], [10, 5000, 5000]);
  const t0 = Date.now();
  await assert.rejects(
    () => c.continueNonceRace({ count: 3, perRequestTimeout: 30, parallel: true }),
    (err) => /Too many hits/.test(err.message) && /cancelled: TTD rate limit/.test(err.message)
  );
  assert.ok(Date.now() - t0 < 1000, 'did not wait for the cancelled requests');
  assert.deepEqual(seen.cancelled.sort(), [1, 2]);
});

test('a dead session (401) cancels the requests that are still waiting', async () => {
  const { c, seen } = scripted([DEAD_SESSION, NOT_OPEN, NOT_OPEN], [10, 5000, 5000]);
  await assert.rejects(
    () => c.continueNonceRace({ count: 3, perRequestTimeout: 30, parallel: true }),
    (err) => /cancelled: session rejected/.test(err.message)
  );
  assert.deepEqual(seen.cancelled.sort(), [1, 2]);
});

test('the spacing options are ignored in parallel mode', async () => {
  const { c, seen } = scripted([NOT_OPEN, OK], [10, 10]);
  const far = Date.now() / 1000 + 3600; // a schedule an hour away must not delay anything
  const t0 = Date.now();
  await c.continueNonceRace({
    count: 2,
    perRequestTimeout: 1,
    parallel: true,
    spreadFrom: far,
    spreadTo: far + 10,
    serverNow: () => Date.now() / 1000,
  });
  assert.ok(Date.now() - t0 < 500, 'it waited for a schedule');
  assert.equal(seen.maxInFlight, 2);
});

test('without the option it is still one at a time', async () => {
  const { c, seen } = scripted([NOT_OPEN, NOT_OPEN, OK], [20, 20, 20]);
  const data = await c.continueNonceRace({ count: 5, perRequestTimeout: 1 });
  assert.equal(data.paymentNonce, 'nonce-1');
  assert.equal(seen.maxInFlight, 1, 'requests overlapped without parallel mode');
  assert.equal(seen.started, 3, 'stops at the first success');
});

test('a count of 1 is a single request in either mode', async () => {
  for (const parallel of [false, true]) {
    const c = new Client('token');
    let calls = 0;
    c.call = async () => {
      calls += 1;
      return { message: 'SUCCESS', paymentNonce: 'n' };
    };
    const data = await c.continueNonceRace({ count: 1, parallel });
    assert.equal(data.paymentNonce, 'n');
    assert.equal(calls, 1);
  }
});
