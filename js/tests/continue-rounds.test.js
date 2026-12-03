/**
 * /dms/continue race, same behaviour as the auto-js-user branch:
 *   - one round sends all `count` requests at once; first SUCCESS wins, the
 *     rest are cancelled on the wire;
 *   - a failed round is raced again until `retryDeadline` while the answers are
 *     transient ("booking not open yet" 403, "Too many hits", 502/503/504,
 *     HTTP 401/403, or socket timeout/connect failure);
 *   - a round of only cancelled/neutral attempts is not retried;
 *   - without a deadline there is exactly one round.
 * The network is replaced by a stub for Client#_continueAttempt that, like a
 * real request, ends early with reason "aborted" when it is cancelled.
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
const TIMEOUT = { success: false, reason: 'timeout', status: null, body: null };
const CANCELLED = { success: false, reason: 'aborted', status: null, body: null };

/** Attempt i (counted across rounds) answers plan(i) after delay(i) ms. */
function scripted(plan, delay = () => 10) {
  const c = new Client('token');
  const seen = { started: 0, inFlight: 0, maxInFlight: 0, cancelled: [] };
  c._continueAttempt = (timeout, signal) => {
    const i = seen.started++;
    seen.inFlight += 1;
    seen.maxInFlight = Math.max(seen.maxInFlight, seen.inFlight);
    return new Promise((resolve) => {
      const ms = delay(i);
      const finish = (outcome) => {
        seen.inFlight -= 1;
        resolve({ elapsedMs: ms, ...outcome });
      };
      const timer = setTimeout(() => finish(plan(i)), ms);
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
const now = () => Date.now() / 1000;

test('one round sends all requests at once and the first success wins', async () => {
  const { c, seen } = scripted((i) => (i === 2 ? OK : NOT_OPEN), (i) => (i === 2 ? 30 : 200));
  const data = await c.continueNonceRace({ count: 4, perRequestTimeout: 1 });
  assert.equal(data.paymentNonce, 'nonce-1');
  assert.equal(seen.maxInFlight, 4, 'all four in flight together');
});

test('a success cancels the slower requests', async () => {
  const { c, seen } = scripted((i) => (i === 1 ? OK : NOT_OPEN), (i) => (i === 1 ? 20 : 5000));
  const t0 = Date.now();
  await c.continueNonceRace({ count: 4, perRequestTimeout: 30 });
  assert.ok(Date.now() - t0 < 1000);
  assert.deepEqual(seen.cancelled.sort(), [0, 2, 3]);
});

test('"booking not open yet" is raced again until it opens, before the deadline', async () => {
  // Rounds 1 and 2 (attempts 0-5) are not open; round 3 succeeds.
  const { c, seen } = scripted((i) => (i >= 6 ? OK : NOT_OPEN));
  const data = await c.continueNonceRace({ count: 3, perRequestTimeout: 1, retryDeadline: now() + 5, serverNow: now });
  assert.equal(data.paymentNonce, 'nonce-1');
  assert.ok(seen.started >= 7 && seen.started <= 9, `started ${seen.started}`);
});

test('"Too many hits" is retried after a 500 ms backoff', async () => {
  const { c, seen } = scripted((i) => (i === 0 ? RATE_LIMITED : OK), (i) => (i === 0 ? 5 : 10));
  const t0 = Date.now();
  const data = await c.continueNonceRace({ count: 2, perRequestTimeout: 1, retryDeadline: now() + 5, serverNow: now });
  assert.equal(data.paymentNonce, 'nonce-1');
  assert.ok(Date.now() - t0 >= 500, 'backed off at least 500 ms');
  // Round 1: attempt 1 cancelled by the rate limit. Round 2: attempt 3 cancelled by the winner (2).
  assert.deepEqual(seen.cancelled.sort(), [1, 3]);
});

test('stops at the deadline and reports the last round', async () => {
  const { c } = scripted(() => NOT_OPEN);
  await assert.rejects(
    () => c.continueNonceRace({ count: 2, perRequestTimeout: 1, retryDeadline: now() + 0.5, serverNow: now }),
    (err) => /within the retry window/.test(err.message) && /attempt 1: HTTP 403/.test(err.message)
  );
});

test('HTTP 401 and non-early 403 do not cancel siblings and retry rounds until recovery', async () => {
  const FORBIDDEN = { success: false, reason: 'no usable nonce', status: 403, body: '<html>Forbidden</html>' };
  const { c, seen } = scripted(
    (i) => (i === 0 ? DEAD_SESSION : i === 1 ? FORBIDDEN : i >= 3 ? OK : NOT_OPEN),
    (i) => (i === 0 ? 5 : 20)
  );
  const data = await c.continueNonceRace({ count: 3, perRequestTimeout: 30, retryDeadline: now() + 5, serverNow: now });
  assert.equal(data.paymentNonce, 'nonce-1');
  assert.equal(seen.cancelled.filter((idx) => idx === 1 || idx === 2).length, 0, '401 did not cancel round 1 siblings');
  assert.ok(seen.started >= 4, `retried into round 2 after 401/403 (started ${seen.started})`);
});

test('a round of timeouts is retried until success within the deadline', async () => {
  const { c, seen } = scripted((i) => (i >= 2 ? OK : TIMEOUT));
  const data = await c.continueNonceRace({ count: 2, perRequestTimeout: 1, retryDeadline: now() + 5, serverNow: now });
  assert.equal(data.paymentNonce, 'nonce-1');
  assert.ok(seen.started >= 3, `expected round 2 retry after timeouts (started ${seen.started})`);
});

test('a round of only cancelled/aborted attempts is not retried', async () => {
  const { c, seen } = scripted(() => CANCELLED);
  await assert.rejects(() =>
    c.continueNonceRace({ count: 2, perRequestTimeout: 1, retryDeadline: now() + 5, serverNow: now })
  );
  assert.equal(seen.started, 2);
});

test('sequential mode sends attempts one at a time without overlapping or retry rounds when no deadline', async () => {
  const { c, seen } = scripted((i) => (i === 2 ? OK : NOT_OPEN));
  const data = await c.continueNonceRace({
    count: 4,
    perRequestTimeout: 1,
    parallel: false,
  });
  assert.equal(data.paymentNonce, 'nonce-1');
  assert.equal(seen.maxInFlight, 1, 'sequential mode never overlaps attempts');
  assert.equal(seen.started, 3, 'stopped immediately once attempt 3 succeeded');
});

test('sequential mode retries transient failures past count until retryDeadline', async () => {
  const { c, seen } = scripted((i) => (i >= 3 ? OK : TIMEOUT));
  const data = await c.continueNonceRace({
    count: 2,
    perRequestTimeout: 1,
    retryDeadline: now() + 5,
    serverNow: now,
    parallel: false,
  });
  assert.equal(data.paymentNonce, 'nonce-1');
  assert.equal(seen.maxInFlight, 1, 'sequential retries never overlap attempts');
  assert.equal(seen.started, 4, 'retried past count=2 until attempt 4 succeeded');
});

test('without a deadline there is exactly one round', async () => {
  const { c, seen } = scripted(() => NOT_OPEN);
  await assert.rejects(
    () => c.continueNonceRace({ count: 3, perRequestTimeout: 1 }),
    (err) => /All 3 \/dms\/continue attempts failed/.test(err.message)
  );
  assert.equal(seen.started, 3);
});

test('a count of 1 is a single request per round', async () => {
  const { c, seen } = scripted(() => OK);
  const data = await c.continueNonceRace({ count: 1, perRequestTimeout: 1 });
  assert.equal(data.paymentNonce, 'nonce-1');
  assert.equal(seen.started, 1);
});
