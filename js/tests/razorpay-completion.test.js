/**
 * RazorpayCompletion state-machine parity (passive observer; issues no HTTP).
 *
 * Drives observe() directly with synthetic finalize request/response evidence:
 *   - a valid finalize request+response promotes to payment_completion_observed;
 *   - wrong orderId / wrong amount / status != SUCCESS / invalid redirectUrl do
 *     NOT promote;
 *   - a second valid finalize does not regress or spuriously change state.
 * Also covers srivaniAcknowledgement, including the %2F-encoded fragment.
 *
 * There is NO conflict assertion: the authoritative Python RazorpayCompletion
 * never sets self.conflict, so payment_confirmation_conflict is unreachable for
 * Razorpay. No network, no browser. Mirrors retry/payment_confirmation.py.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RazorpayCompletion, srivaniAcknowledgement, money } from '../src/paymentConfirmation.js';

const TTD = 'https://tirupatibalaji.ap.gov.in';
const FINALIZE_URL = TTD + '/wlpgpayment/getPaymentResponseRazor';
const ORDER_ID = 'TTD-ORDER-0001';
const RUPEES = 1500;
const AMOUNT = money(RUPEES); // '1500.00'

/** A plain-'/' acknowledgement redirect for this order+amount. */
function plainAck(orderId = ORDER_ID, rupees = RUPEES) {
  return `${TTD}/index.html#/acknowledgement_Srivani_currentday/${orderId}/${rupees}`;
}

/** The %2F-encoded acknowledgement redirect (as Razorpay's redirectUrl encodes it). */
function encodedAck(orderId = ORDER_ID, rupees = RUPEES) {
  return `${TTD}/index.html#%2Facknowledgement_Srivani_currentday%2F${orderId}%2F${rupees}`;
}

/** The 16-key-ish finalize REQUEST body (only the fields the observer reads). */
function finalizeRequest(overrides = {}) {
  return JSON.stringify({
    orderId: ORDER_ID,
    amount: RUPEES,
    razorpay_order_id: 'order_RAZORPAY123',
    razorpay_payment_id: 'pay_RAZORPAY456',
    razorpay_signature: 'sig_abc',
    ...overrides,
  });
}

/** The finalize RESPONSE body. */
function finalizeResponse(overrides = {}) {
  return JSON.stringify({ status: 'SUCCESS', redirectUrl: plainAck(), ...overrides });
}

// ---------------------------------------------------------------------------
// srivaniAcknowledgement
// ---------------------------------------------------------------------------

test('srivaniAcknowledgement accepts plain and %2F-encoded fragments', () => {
  assert.equal(srivaniAcknowledgement(plainAck(), ORDER_ID, AMOUNT), true, 'plain / form');
  assert.equal(srivaniAcknowledgement(encodedAck(), ORDER_ID, AMOUNT), true, '%2F-encoded form');
});

test('srivaniAcknowledgement rejects a wrong order, wrong amount, or wrong path', () => {
  assert.equal(srivaniAcknowledgement(plainAck('OTHER'), ORDER_ID, AMOUNT), false, 'wrong order');
  assert.equal(srivaniAcknowledgement(plainAck(ORDER_ID, 999), ORDER_ID, AMOUNT), false, 'wrong amount');
  assert.equal(
    srivaniAcknowledgement(`${TTD}/elsewhere.html#/acknowledgement_Srivani_currentday/${ORDER_ID}/${RUPEES}`, ORDER_ID, AMOUNT),
    false,
    'wrong path'
  );
});

// ---------------------------------------------------------------------------
// observe() state machine
// ---------------------------------------------------------------------------

test('a valid finalize request+response promotes to payment_completion_observed', () => {
  const c = new RazorpayCompletion(ORDER_ID, RUPEES);
  assert.equal(c.snapshot(), null, 'no evidence yet -> null snapshot');

  c.observe(FINALIZE_URL, 'POST', 200, finalizeRequest(), finalizeResponse());

  const snap = c.snapshot();
  assert.notEqual(snap, null, 'valid finalize must promote');
  assert.equal(snap.state, 'payment_completion_observed');
  assert.equal(snap.confirmation.gateway, 'Razorpay');
  assert.equal(snap.confirmation.ttd_callback_acknowledged, true);
  assert.equal(snap.confirmation.receipt_verified, false);
  assert.equal(snap.confirmation.amount, AMOUNT);
});

test('the %2F-encoded redirectUrl also promotes', () => {
  const c = new RazorpayCompletion(ORDER_ID, RUPEES);
  c.observe(FINALIZE_URL, 'POST', 200, finalizeRequest(), finalizeResponse({ redirectUrl: encodedAck() }));
  assert.equal(c.snapshot().state, 'payment_completion_observed');
});

test('wrong orderId in the finalize request does NOT promote', () => {
  const c = new RazorpayCompletion(ORDER_ID, RUPEES);
  c.observe(FINALIZE_URL, 'POST', 200, finalizeRequest({ orderId: 'OTHER' }), finalizeResponse());
  assert.equal(c.snapshot(), null, 'mismatched order must not promote');
});

test('wrong amount in the finalize request does NOT promote', () => {
  const c = new RazorpayCompletion(ORDER_ID, RUPEES);
  c.observe(FINALIZE_URL, 'POST', 200, finalizeRequest({ amount: 999 }), finalizeResponse());
  assert.equal(c.snapshot(), null, 'mismatched amount must not promote');
});

test('status != SUCCESS does NOT promote', () => {
  const c = new RazorpayCompletion(ORDER_ID, RUPEES);
  c.observe(FINALIZE_URL, 'POST', 200, finalizeRequest(), finalizeResponse({ status: 'FAILURE' }));
  assert.equal(c.snapshot(), null, 'non-SUCCESS status must not promote');
});

test('an invalid redirectUrl does NOT promote', () => {
  const c = new RazorpayCompletion(ORDER_ID, RUPEES);
  c.observe(FINALIZE_URL, 'POST', 200, finalizeRequest(), finalizeResponse({ redirectUrl: plainAck('OTHER') }));
  assert.equal(c.snapshot(), null, 'ack for a different order must not promote');
});

test('a non-200 finalize response does NOT promote', () => {
  const c = new RazorpayCompletion(ORDER_ID, RUPEES);
  c.observe(FINALIZE_URL, 'POST', 500, finalizeRequest(), finalizeResponse());
  assert.equal(c.snapshot(), null, 'HTTP 500 must not promote');
});

test('a second valid finalize does not regress or spuriously change state', () => {
  const c = new RazorpayCompletion(ORDER_ID, RUPEES);
  c.observe(FINALIZE_URL, 'POST', 200, finalizeRequest(), finalizeResponse());
  const first = c.snapshot();
  assert.equal(first.state, 'payment_completion_observed');

  c.observe(FINALIZE_URL, 'POST', 200, finalizeRequest(), finalizeResponse());
  const second = c.snapshot();
  assert.deepEqual(second, first, 'state must stay payment_completion_observed, unchanged');
  assert.equal(c.conflict, false, 'conflict is never set for Razorpay');
});
