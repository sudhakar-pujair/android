/**
 * Body-shape + options parity for the Razorpay Option B pure builders.
 *
 *  - razorpayBody: exactly the 14 keys (payment_fields output + orderId);
 *    rejects a missing key, an extra key, and a non-digit pgId.
 *  - finalizeBody: exactly the 16 keys (drops userId, adds the three
 *    razorpay_*), razorpay_order_id === the razorpaymentDetails orderid;
 *    rejects missing handler fields.
 *  - checkoutOptions: amount = rupees*100 (paise), order_id = orderid,
 *    key = keyId, currency = 'INR'; rejects a non-positive amount.
 *  - checkoutHtml: JSON-escapes <, >, and &.
 *
 * No network, no browser. Mirrors retry/razorpay_payment.py.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  razorpayBody,
  finalizeBody,
  checkoutOptions,
  checkoutHtml,
  RAZORPAY_BODY_KEYS,
  FINALIZE_BODY_KEYS,
  CHECKOUT_JS,
} from '../src/razorpayPayment.js';
import { PaymentError } from '../src/errors.js';

/**
 * A payment_fields()-shaped object (13 keys; orderId is added by razorpayBody).
 * pgId 15 = HDFC; amount is a rupee integer.
 */
function makeFields(overrides = {}) {
  return {
    amount: 1500,
    firstName: 'ARAVIND',
    lastName: 'K',
    pgId: '15',
    userId: 'a',
    email: 'pilgrim@example.com',
    currency: 'INR',
    behalf: '',
    modName: 'EDON',
    mobileNumber: '9000000000',
    address: '',
    trustId: '23',
    trustName: 'SRIVANI TRUST',
    ...overrides,
  };
}

const ORDER_ID = 'TTD-ORDER-0001';

// ---------------------------------------------------------------------------
// razorpayBody
// ---------------------------------------------------------------------------

test('razorpayBody produces exactly the 14 keys (fields + orderId)', () => {
  const body = razorpayBody(makeFields(), ORDER_ID);
  const keys = Object.keys(body);
  assert.equal(keys.length, 14, 'razorpaymentDetails body must have 14 keys');
  assert.deepEqual(new Set(keys), RAZORPAY_BODY_KEYS, 'key set must equal RAZORPAY_BODY_KEYS');
  assert.equal(body.orderId, ORDER_ID, 'orderId must be the TTD order id');
  assert.equal(body.amount, 1500, 'amount stays the rupee integer');
  assert.equal(body.pgId, '15');
});

test('razorpayBody rejects a missing key', () => {
  const fields = makeFields();
  delete fields.mobileNumber;
  assert.throws(() => razorpayBody(fields, ORDER_ID), PaymentError);
});

test('razorpayBody rejects an extra key', () => {
  const fields = makeFields({ unexpected: 'x' });
  assert.throws(() => razorpayBody(fields, ORDER_ID), PaymentError);
});

test('razorpayBody rejects a non-digit pgId', () => {
  assert.throws(() => razorpayBody(makeFields({ pgId: '15a' }), ORDER_ID), PaymentError);
  assert.throws(() => razorpayBody(makeFields({ pgId: 'HDFC' }), ORDER_ID), PaymentError);
  assert.throws(() => razorpayBody(makeFields({ pgId: '0' }), ORDER_ID), PaymentError);
});

// ---------------------------------------------------------------------------
// finalizeBody
// ---------------------------------------------------------------------------

const RZP_ORDER = 'order_RAZORPAY123';
const RZP_PAYMENT = 'pay_RAZORPAY456';
const RZP_SIGNATURE = 'sig_abc123def456';

test('finalizeBody produces exactly the 16 keys: drops userId, adds the three razorpay_*', () => {
  const body = finalizeBody(makeFields(), ORDER_ID, RZP_ORDER, RZP_PAYMENT, RZP_SIGNATURE);
  const keys = Object.keys(body);
  assert.equal(keys.length, 16, 'finalize body must have 16 keys');
  assert.deepEqual(new Set(keys), FINALIZE_BODY_KEYS, 'key set must equal FINALIZE_BODY_KEYS');
  assert.equal('userId' in body, false, 'userId must be dropped from the finalize body');
  assert.equal(body.razorpay_order_id, RZP_ORDER, 'razorpay_order_id = the razorpaymentDetails orderid');
  assert.equal(body.razorpay_payment_id, RZP_PAYMENT);
  assert.equal(body.razorpay_signature, RZP_SIGNATURE);
  assert.equal(body.orderId, ORDER_ID, 'TTD orderId is preserved');
  assert.equal(body.amount, 1500, 'amount stays the rupee integer');
});

test('finalizeBody rejects missing handler fields', () => {
  assert.throws(() => finalizeBody(makeFields(), ORDER_ID, '', RZP_PAYMENT, RZP_SIGNATURE), PaymentError);
  assert.throws(() => finalizeBody(makeFields(), ORDER_ID, RZP_ORDER, '', RZP_SIGNATURE), PaymentError);
  assert.throws(() => finalizeBody(makeFields(), ORDER_ID, RZP_ORDER, RZP_PAYMENT, ''), PaymentError);
  assert.throws(() => finalizeBody(makeFields(), ORDER_ID, RZP_ORDER, RZP_PAYMENT, null), PaymentError);
});

// ---------------------------------------------------------------------------
// checkoutOptions
// ---------------------------------------------------------------------------

test('checkoutOptions converts rupees to paise and pins key/order_id/currency', () => {
  const opts = checkoutOptions('rzp_live_KEY', RZP_ORDER, makeFields({ amount: 1500 }), ORDER_ID);
  assert.equal(opts.amount, 1500 * 100, 'amount must be paise (rupees * 100)');
  assert.equal(opts.order_id, RZP_ORDER, 'order_id must be the razorpaymentDetails orderid');
  assert.equal(opts.key, 'rzp_live_KEY', 'key must be the keyId');
  assert.equal(opts.currency, 'INR');
});

test('checkoutOptions rejects a non-positive amount', () => {
  assert.throws(() => checkoutOptions('rzp_live_KEY', RZP_ORDER, makeFields({ amount: 0 }), ORDER_ID), PaymentError);
  assert.throws(() => checkoutOptions('rzp_live_KEY', RZP_ORDER, makeFields({ amount: -5 }), ORDER_ID), PaymentError);
  assert.throws(() => checkoutOptions('rzp_live_KEY', RZP_ORDER, makeFields({ amount: 10.5 }), ORDER_ID), PaymentError);
});

// ---------------------------------------------------------------------------
// checkoutHtml
// ---------------------------------------------------------------------------

test('checkoutHtml JSON-escapes <, >, and & in the embedded options', () => {
  const opts = checkoutOptions('rzp_live_KEY', RZP_ORDER, makeFields(), ORDER_ID);
  // Inject characters that must never break out of the <script> block.
  opts.name = 'TTD <script> & </x>';
  const html = checkoutHtml(opts);

  // The escaped unicode sequences are present...
  assert.ok(html.includes('\\u003c'), 'must contain the escaped <');
  assert.ok(html.includes('\\u003e'), 'must contain the escaped >');
  assert.ok(html.includes('\\u0026'), 'must contain the escaped &');

  // ...and the raw injected payload must NOT appear verbatim in the embedded
  // JSON (it would allow a </script> break-out). We only inspect the embedded
  // options payload, not the static <script src=...> tag.
  const payloadStart = html.indexOf('var __opts = ');
  const payloadEnd = html.indexOf('__opts.handler');
  const payload = html.slice(payloadStart, payloadEnd);
  assert.equal(payload.includes('<script>'), false, 'embedded JSON must not contain a literal <script>');
  assert.equal(payload.includes('</x>'), false, 'embedded JSON must not contain a literal </x>');

  // Sanity: the official checkout bundle is referenced.
  assert.ok(html.includes(CHECKOUT_JS), 'must load the official checkout.js');
});
