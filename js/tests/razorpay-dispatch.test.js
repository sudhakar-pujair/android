/**
 * Dispatch predicate parity: usesRazorpay / WLPG_PG_IDS.
 *
 * WLPG_PG_IDS must be exactly {1, 11} (UNION + ICICI route to the existing
 * WLPG/ICICI path); every other pgId (incl. 15 = HDFC) routes to the Razorpay
 * Option B path. Mirrors retry/srivani_booking.py WLPG_PG_IDS / uses_razorpay.
 *
 * Note (test shape): usesRazorpay and WLPG_PG_IDS are not part of the engine's
 * original surface; FEAT-003 adds additive, non-behavioural named exports to
 * js/src/srivaniBooking.js so the pure predicate is unit-testable without a
 * live run. No network, no browser.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { usesRazorpay, WLPG_PG_IDS } from '../src/srivaniBooking.js';

test('WLPG_PG_IDS is exactly {1, 11}', () => {
  assert.ok(WLPG_PG_IDS instanceof Set, 'WLPG_PG_IDS must be a Set');
  assert.equal(WLPG_PG_IDS.size, 2, 'WLPG_PG_IDS must contain exactly two ids');
  assert.ok(WLPG_PG_IDS.has(1), 'WLPG_PG_IDS must contain 1 (UNION)');
  assert.ok(WLPG_PG_IDS.has(11), 'WLPG_PG_IDS must contain 11 (ICICI)');
});

test('usesRazorpay returns false for the WLPG ids 1 and 11', () => {
  assert.equal(usesRazorpay({ pgId: 1 }), false, 'pgId 1 (UNION) is WLPG, not Razorpay');
  assert.equal(usesRazorpay({ pgId: 11 }), false, 'pgId 11 (ICICI) is WLPG, not Razorpay');
  // The predicate coerces via integer(); string digits must behave identically.
  assert.equal(usesRazorpay({ pgId: '1' }), false, "pgId '1' coerces to 1 (WLPG)");
  assert.equal(usesRazorpay({ pgId: '11' }), false, "pgId '11' coerces to 11 (WLPG)");
});

test('usesRazorpay returns true for 15 (HDFC) and other non-WLPG ids', () => {
  assert.equal(usesRazorpay({ pgId: 15 }), true, 'pgId 15 (HDFC) routes to Razorpay');
  for (const pgId of [2, 3, 9, 12, 14, 16, 99]) {
    assert.equal(usesRazorpay({ pgId }), true, `pgId ${pgId} routes to Razorpay`);
  }
  assert.equal(usesRazorpay({ pgId: '15' }), true, "pgId '15' coerces to 15 (Razorpay)");
});
