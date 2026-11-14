/**
 * /dms/continue is sent ONE REQUEST AT A TIME, at most `count` times, each as
 * soon as the previous reply arrives.
 *
 * Rules pinned here:
 *   - never two requests in flight together;
 *   - stops at the first success;
 *   - exactly `count` attempts when nothing succeeds, then it fails: NO
 *     further rounds, even for "booking not open yet" answers;
 *   - no fixed gap: the next attempt goes out right after the previous reply;
 *   - a dead session stops at once; a rate limit pauses the next attempt.
 * The network is replaced by a stub for Client#_continueAttempt.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '../src/http.js';

const OK = { success: true, data: { message: 'SUCCESS', paymentNonce: 'nonce-1' }, elapsedMs: 5 };
const NOT_OPEN = {
  success: false,
  reason: 'no usable nonce',
  status: 403,
  body: '{"message":"Booking opens at 09:03:00 IST. Please try again later."}',
  elapsedMs: 5,
};
const RATE_LIMITED = {
  success: false,
  reason: 'rate-limited (Too many hits)',
  status: 200,
  body: '{"error":"Too many hits.Please try after some time."}',
  elapsedMs: 5,
};
const DEAD_SESSION = { success: false, reason: 'no usable nonce', status: 401, body: '{"message":"Unauthorized"}', elapsedMs: 5 };

/** A client whose attempts answer from `script` after `takesMs`, recording when each was sent. */
function scripted(script, takesMs = 5) {
  const c = new Client('token');
  const seen = { calls: 0, inFlight: 0, maxInFlight: 0, sentAt: [] };
  c._continueAttempt = async () => {
    const i = seen.calls++;
    seen.sentAt.push(Date.now());
    seen.inFlight += 1;
    seen.maxInFlight = Math.max(seen.maxInFlight, seen.inFlight);
    await new Promise((r) => setTimeout(r, takesMs));
    seen.inFlight -= 1;
    return script[Math.min(i, script.length - 1)];
  };
  return { c, seen };
}

test('attempts are sent strictly one at a time and stop at the first success', async () => {
  const { c, seen } = scripted([NOT_OPEN, NOT_OPEN, NOT_OPEN, OK]);
  const data = await c.continueNonceRace({ count: 10, perRequestTimeout: 1 });
  assert.equal(data.paymentNonce, 'nonce-1');
  assert.equal(seen.maxInFlight, 1, 'two /dms/continue requests were in flight together');
  assert.equal(seen.calls, 4, 'must not send the 6 attempts after the success');
});

test('exactly `count` attempts, then it fails: no second round, even for "booking not open yet"', async () => {
  const { c, seen } = scripted([NOT_OPEN]);
  await assert.rejects(
    () => c.continueNonceRace({ count: 16, perRequestTimeout: 1 }),
    (err) => /All 16 \/dms\/continue attempts failed/.test(err.message) && /attempt 16: HTTP 403/.test(err.message)
  );
  assert.equal(seen.calls, 16, 'must send 16 and not one more');
  assert.equal(seen.maxInFlight, 1);
});

test('the next attempt goes out as soon as the previous reply arrives (no fixed gap)', async () => {
  const { c, seen } = scripted([NOT_OPEN], 40); // each reply takes ~40 ms
  await assert.rejects(() => c.continueNonceRace({ count: 5, perRequestTimeout: 1 }));
  assert.equal(seen.calls, 5);
  assert.equal(seen.maxInFlight, 1);
  const gaps = seen.sentAt.slice(1).map((t, i) => t - seen.sentAt[i]);
  for (const g of gaps) {
    // the gap is the reply time (~40 ms) and nothing more
    assert.ok(g >= 35 && g < 80, `gap between attempts was ${g} ms, expected about the 40 ms reply time`);
  }
});

test('a slow reply just delays the next attempt; it is never sent early or alongside', async () => {
  const { c, seen } = scripted([NOT_OPEN], 120);
  await assert.rejects(() => c.continueNonceRace({ count: 3, perRequestTimeout: 1 }));
  assert.equal(seen.maxInFlight, 1);
  const gaps = seen.sentAt.slice(1).map((t, i) => t - seen.sentAt[i]);
  for (const g of gaps) assert.ok(g >= 115, `next attempt went out ${g} ms after, before the reply came`);
});

test('a dead session (401) stops at once', async () => {
  const { c, seen } = scripted([NOT_OPEN, DEAD_SESSION, OK]);
  await assert.rejects(() => c.continueNonceRace({ count: 10, perRequestTimeout: 1 }));
  assert.equal(seen.calls, 2, 'must not send more attempts after a 401');
});

test('after "Too many hits" the next attempt waits at least 500 ms, and the attempt still counts', async () => {
  const { c, seen } = scripted([RATE_LIMITED, OK]);
  const data = await c.continueNonceRace({ count: 5, perRequestTimeout: 1 });
  assert.equal(data.paymentNonce, 'nonce-1');
  assert.equal(seen.calls, 2);
  assert.ok(seen.sentAt[1] - seen.sentAt[0] >= 480, `second attempt came ${seen.sentAt[1] - seen.sentAt[0]} ms after the rate limit`);
});

test('a rate-limit answer is named in the failure report', async () => {
  const { c } = scripted([RATE_LIMITED]);
  await assert.rejects(
    () => c.continueNonceRace({ count: 2, perRequestTimeout: 1 }),
    (err) => /attempt 1: HTTP 200/.test(err.message) && /Too many hits/.test(err.message)
  );
});

test('count 1 sends a single request', async () => {
  const c = new Client('token');
  let calls = 0;
  c.call = async () => {
    calls += 1;
    return { message: 'SUCCESS', paymentNonce: 'n' };
  };
  const data = await c.continueNonceRace({ count: 1 });
  assert.equal(data.paymentNonce, 'n');
  assert.equal(calls, 1);
});
