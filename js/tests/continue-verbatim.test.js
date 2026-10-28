/**
 * Verbatim /dms/continue failure logging parity (change 2b).
 *
 * _formatContinueFailure must surface each racer's exact TTD HTTP status and
 * raw response body verbatim, must NEVER inject an interpretation such as the
 * word "overloaded", and must label a genuine no-response racer as
 * "NO RESPONSE (<reason>)". Mirrors retry/srivani_booking.py continue_nonce_race.
 *
 * _formatContinueFailure is a module-private formatter; FEAT-003 adds an
 * additive named export so its output contract is unit-testable without a live
 * race. No network.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { _formatContinueFailure } from '../src/http.js';

test('HTTP-body racer outcomes appear verbatim and never say "overloaded"', () => {
  const outcomes = [
    { success: false, reason: 'http 403', status: 403, body: '{"message":"Booking opens at 13:10:00 IST."}', elapsedMs: 120 },
    { success: false, reason: 'http 200', status: 200, body: '{"error":"Too many hits.Please try after some time."}', elapsedMs: 95 },
    { success: false, reason: 'http 500', status: 500, body: 'Internal Server Error', elapsedMs: 210 },
  ];
  const report = _formatContinueFailure(outcomes, 4);

  // Each verbatim body is present.
  assert.ok(report.includes('{"message":"Booking opens at 13:10:00 IST."}'), 'racer 1 body verbatim');
  assert.ok(report.includes('{"error":"Too many hits.Please try after some time."}'), 'racer 2 body verbatim');
  assert.ok(report.includes('Internal Server Error'), 'racer 3 body verbatim');

  // Each real HTTP status is reported.
  assert.ok(/HTTP 403/.test(report));
  assert.ok(/HTTP 200/.test(report));
  assert.ok(/HTTP 500/.test(report));

  // No interpretation/guessing wording.
  assert.equal(/overloaded/i.test(report), false, 'must not say "overloaded"');
});

test('an empty HTTP body is labelled (empty body), not invented', () => {
  const report = _formatContinueFailure(
    [{ success: false, reason: 'http 200', status: 200, body: '', elapsedMs: 10 }],
    4
  );
  assert.ok(report.includes('(empty body)'), 'empty body must be shown as (empty body)');
  assert.equal(/overloaded/i.test(report), false);
});

test('a no-response racer is labelled NO RESPONSE with its reason', () => {
  const outcomes = [
    { success: false, reason: 'timeout', status: null, body: null, elapsedMs: 4000 },
    { success: false, reason: 'connect error', status: undefined, body: null, elapsedMs: null },
  ];
  const report = _formatContinueFailure(outcomes, 4);

  assert.ok(report.includes('NO RESPONSE (timeout)'), 'timeout -> NO RESPONSE (timeout)');
  assert.ok(report.includes('NO RESPONSE (connect error)'), 'connect error -> NO RESPONSE (connect error)');
  assert.equal(/overloaded/i.test(report), false, 'must not say "overloaded"');
});
