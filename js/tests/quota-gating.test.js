/**
 * N/A available-quota gating parity: waitForQuota + the prepBeforeRelease N/A
 * branch. Mirrors retry/srivani_booking.py wait_for_quota / prep_before_release.
 *
 *  - waitForQuota returns once quotaCount >= count;
 *  - it throws the window-exceeded BookingError with the FULL verbatim message;
 *  - it throws on a simulated IST calendar-date change;
 *  - prepBeforeRelease's N/A branch calls waitForQuota (it blocks/raises on zero
 *    quota) rather than throwing immediately or falling through to booking.
 *
 * No network: client.call is a plain stub returning scripted quota summaries.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitForQuota, prep_before_release } from '../src/srivaniBooking.js';

/** A client whose call() returns the next scripted quota summary. */
function scriptedClient(quotaSequence) {
  let i = 0;
  return {
    calls: [],
    async call(method, path) {
      this.calls.push([method, path]);
      const q = quotaSequence[Math.min(i, quotaSequence.length - 1)];
      i += 1;
      return { quotaCount: q };
    },
  };
}

// The exact, non-ellipsized window-exceeded message pinned by the design
// (verified against retry/srivani_booking.py).
function windowMessage(window, count) {
  return (
    `Quota did not open within ${window}s (quotaCount stayed below ${count}). ` +
    'Slots appear unavailable/exhausted; no booking submitted.'
  );
}

/**
 * The engine's current IST date, computed exactly as its private istDateString()
 * does (UTC-formatted date of now + 5:30). istDateString is not exported, so we
 * reproduce it; the value is stable within a fast test run.
 */
function engineIstDay() {
  return new Date(Date.now() + 19800 * 1000).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// waitForQuota
// ---------------------------------------------------------------------------

test('waitForQuota returns once quotaCount >= count', async () => {
  const client = scriptedClient([0, 1, 2]); // reaches 2 on the third poll
  const payload = { noOfPersons: 2 };
  const config = { quota_poll_seconds: 5, quota_poll_interval: 0.5 };

  await assert.doesNotReject(
    () => waitForQuota(client, payload, config, engineIstDay()),
    'waitForQuota must return once quota opens'
  );

  // It polled the quota summary endpoint at least once.
  assert.ok(client.calls.some(([, p]) => p === '/dms/darshansummarySrivaniCurrentDay'));
});

test('waitForQuota throws the FULL verbatim window-exceeded BookingError', async () => {
  const client = scriptedClient([0]); // quota never opens
  const payload = { noOfPersons: 3 };
  const window = 0; // deadline is reached immediately after the first poll
  const config = { quota_poll_seconds: window, quota_poll_interval: 0.5 };

  await assert.rejects(
    () => waitForQuota(client, payload, config, engineIstDay()),
    (err) => {
      assert.equal(err.name, 'BookingError');
      assert.equal(err.message, windowMessage(window, 3), 'message must be verbatim, not ellipsized');
      return true;
    }
  );
});

test('waitForQuota throws on a simulated IST calendar-date change', async () => {
  const client = scriptedClient([0]);
  const payload = { noOfPersons: 1 };
  const config = { quota_poll_seconds: 5, quota_poll_interval: 0.5 };
  // A deliberately wrong original day so the first guard check trips.
  const wrongDay = '1999-01-01';

  await assert.rejects(
    () => waitForQuota(client, payload, config, wrongDay),
    (err) => {
      assert.equal(err.name, 'BookingError');
      assert.match(err.message, /calendar date changed/i);
      return true;
    }
  );
});

// ---------------------------------------------------------------------------
// prep_before_release N/A branch
// ---------------------------------------------------------------------------

test('prepBeforeRelease N/A branch calls waitForQuota (blocks/raises on zero quota, not an immediate throw)', async () => {
  // A client that satisfies the pre-quota prep calls, then reports a quota
  // summary with NO quotaReleaseTime (N/A) and quotaCount 0 forever.
  const userId = 'USER-123';
  const client = {
    calls: [],
    async call(method, path) {
      this.calls.push(path);
      if (path === `/common/getUserDetail/${userId}`) return { userId };
      if (path === '/common/isDonorFlag') return {};
      if (path === '/dms/darshansummarySrivaniCurrentDay') {
        // No quotaReleaseTime -> the N/A branch; quota stays 0 so waitForQuota
        // must poll and ultimately raise the window-exceeded error.
        return { quotaCount: 0 };
      }
      return null;
    },
  };
  const payload = { userId, noOfPersons: 2, donationAmount: 1000, darshanAmount: 2000 };
  const config = { quota_poll_seconds: 0, quota_poll_interval: 0.5 };

  await assert.rejects(
    () => prep_before_release(config, client, payload, { useNtp: false }),
    (err) => {
      assert.equal(err.name, 'BookingError');
      // The failure is the waitForQuota window-exceeded message, proving the
      // N/A branch routed through waitForQuota rather than throwing immediately.
      assert.equal(err.message, windowMessage(0, 2));
      return true;
    }
  );

  // It actually reached and polled the quota summary endpoint.
  assert.ok(
    client.calls.includes('/dms/darshansummarySrivaniCurrentDay'),
    'the N/A branch must poll the quota summary'
  );
});
