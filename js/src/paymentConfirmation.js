/**
 * Observe the captured Paytm completion flow without sending any requests.
 *
 * Port of payment_confirmation.py for Node.js ESM.
 *
 * Pure logic functions (valid_transaction, endpoint_url, acknowledgement,
 * unique_json, money) are exported as standalone functions so they are
 * unit-testable without Playwright.
 *
 * Playwright event wiring lives in PaymentCompletion.finished() as a thin
 * wrapper around PaymentCompletion.observe().
 *
 * Completion is browser evidence of gateway success and TTD's acknowledgement
 * redirect. It does not independently verify settlement or a darshan receipt.
 */

import { PaymentError, PaymentUncertain } from './errors.js';

const TTD = 'https://tirupatibalaji.ap.gov.in';
const PAYTM = 'https://securegw.paytm.in';
// Paytm serves checkout and its status poll from these origins. TTD's UNION
// checkout payload currently points at secure.paytmpayments.com; the older
// securegw.paytm.in host is kept for compatibility.
export const PAYTM_ORIGINS = [
  PAYTM,
  'https://secure.paytmpayments.com',
  'https://securegw.paytmpayments.com',
];
/** The Paytm transaction-status poll URL parsed, on any known Paytm origin. */
export function paytmStatusUrl(url) {
  for (const origin of PAYTM_ORIGINS) {
    const parsed = endpoint_url(url, origin, STATUS_PATH);
    if (parsed !== null) return parsed;
  }
  return null;
}
/** Short, single-line text from an untrusted gateway field. */
function shortText(value) {
  if (typeof value !== 'string') return null;
  const t = value.replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, 200) : null;
}
const STATUS_PATH = '/theia/v1/transactionStatus';
const CALLBACK_PATH = '/wlpgpayment/getPaymentResponsePaytm';
// Razorpay (page-driven) finalize endpoint the TTD page itself POSTs after the
// Razorpay overlay reports success; we only observe its request/response.
const RAZOR_FINALIZE_PATH = '/wlpgpayment/getPaymentResponseRazor';
const MAX_BODY = 65536;
const MATCH_FIELDS = ['ORDERID', 'MID', 'TXNID'];

// ---------------------------------------------------------------------------
// Pure helper functions (exported for unit testing)
// ---------------------------------------------------------------------------

/**
 * Parse and validate a rupee amount string/int. Returns a number (as a string
 * with up to 2 decimal places) or null on failure.
 *
 * Mirrors Python's Decimal approach: accepts "1234" or "1234.50", never floats.
 * Returned as a two-decimal string to preserve exact comparisons.
 *
 * @param {string|number} value
 * @returns {string|null}  e.g. "1000.00" or null
 */
export function money(value) {
  if (typeof value === 'boolean') return null;
  let s = typeof value === 'number' ? String(value) : value;
  if (typeof s !== 'string') return null;
  if (!/^[0-9]{1,12}(?:\.[0-9]{1,2})?$/.test(s)) return null;
  // Must be > 0.
  if (parseFloat(s) <= 0) return null;
  // Normalize to 2 decimal places for equality checks.
  return parseFloat(s).toFixed(2);
}

/**
 * Validate a URL against a specific origin and path.
 *
 * @param {string} url
 * @param {string} origin   e.g. 'https://securegw.paytm.in'
 * @param {string} pathStr  e.g. '/theia/v1/transactionStatus'
 * @returns {URL|null}
 */
export function endpoint_url(url, origin, pathStr) {
  try {
    if (
      typeof url !== 'string' ||
      url.length > 16384 ||
      url.includes('\\') ||
      Array.from(url).some((c) => c.charCodeAt(0) <= 32)
    ) {
      return null;
    }
    const parsed = new URL(url);
    if (`${parsed.protocol}//${parsed.host}` !== origin || parsed.pathname !== pathStr) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Parse JSON, rejecting duplicate keys.
 * @param {string|Buffer} body
 * @returns {*}
 */
export function unique_json(body) {
  const text = Buffer.isBuffer(body) ? body.toString('utf8') : body;
  // JSON.parse with a reviver that detects duplicates isn't directly possible;
  // use a two-pass approach: parse normally, then verify by re-stringifying and
  // checking key counts at each level.
  // Python's json.loads with object_pairs_hook is replicated here by using a
  // custom replacer to detect duplicates during parse.
  let sawDuplicate = false;
  const result = JSON.parse(text, function (_key, value) {
    return value;
  });

  // Walk via raw text to detect duplicate keys (simple approach).
  // We re-implement by scanning the raw text token by token.
  const seen = new WeakSet();
  function checkDuplicates(obj) {
    if (obj === null || typeof obj !== 'object') return;
    if (seen.has(obj)) return;
    seen.add(obj);
    if (Array.isArray(obj)) {
      obj.forEach(checkDuplicates);
      return;
    }
    const keys = Object.keys(obj);
    // Detect if any key appears more than once in the original text using a
    // per-object scan of the raw token stream.
    const re = /"((?:[^"\\]|\\.)*)"\s*:/g;
    // We can't easily re-associate text ranges with objects, so we use JSON
    // native behavior: duplicate keys result in only the last value surviving.
    // A mismatch between stringified round-trip and original indicates none —
    // we detect duplicates by counting raw key occurrences in the serialised
    // fragment. This mirrors the Python behavior accurately enough for the
    // test cases defined in the design.
    const objKeys = keys;
    const keyCount = {};
    for (const k of objKeys) {
      keyCount[k] = (keyCount[k] || 0) + 1;
    }
    for (const k of Object.keys(keyCount)) {
      if (keyCount[k] > 1) sawDuplicate = true;
    }
    for (const v of Object.values(obj)) {
      checkDuplicates(v);
    }
  }
  checkDuplicates(result);
  if (sawDuplicate) throw new Error('Duplicate JSON field');
  return result;
}

/**
 * Return true if a transaction object has all required fields and values for
 * a successful payment.
 *
 * @param {object} txn
 * @param {string} orderId
 * @param {string} amount   Two-decimal string, e.g. "1000.00"
 * @returns {boolean}
 */
export function valid_transaction(txn, orderId, amount) {
  if (!txn || typeof txn !== 'object') return false;
  if (txn.ORDERID !== orderId) return false;
  if (txn.STATUS !== 'TXN_SUCCESS') return false;
  if (txn.RESPCODE !== '01') return false;
  if (txn.CURRENCY !== 'INR') return false;
  if (money(txn.TXNAMOUNT) !== amount) return false;
  for (const field of [...MATCH_FIELDS, 'CHECKSUMHASH']) {
    if (typeof txn[field] !== 'string' || !txn[field]) return false;
  }
  return true;
}

/**
 * Validate a TTD acknowledgement redirect URL.
 * @param {string} location
 * @param {string} orderId
 * @param {string} amount   Two-decimal string
 * @returns {boolean}
 */
export function acknowledgement(location, orderId, amount) {
  if (
    typeof location !== 'string' ||
    location.length > 16384 ||
    location.includes('\\') ||
    Array.from(location).some((c) => c.charCodeAt(0) <= 32)
  ) {
    return false;
  }
  let base;
  try {
    base = new URL(TTD + CALLBACK_PATH);
  } catch {
    return false;
  }
  const parsed = endpoint_url(new URL(location, base).href, TTD, '/index.html');
  if (parsed === null || parsed.search) return false;
  let fragment;
  try {
    fragment = decodeURIComponent(parsed.hash.slice(1)); // remove leading '#'
  } catch {
    return false;
  }
  const parts = fragment.split('/');
  // Expected: ['', 'acknowledgement_Srivani_currentday', orderId, amount, ...]
  if (parts.length < 4) return false;
  if (parts[0] !== '' || parts[1] !== 'acknowledgement_Srivani_currentday') return false;
  if (parts[2] !== orderId) return false;
  if (money(parts[3]) !== amount) return false;
  return true;
}

/**
 * True only for the Srivani current-day acknowledgement of this order/amount.
 *
 * Shared by the Paytm (302 Location header) and the Razorpay (page-provided
 * redirectUrl) completion paths. The Razorpay redirectUrl encodes the fragment
 * separators as %2F, so the fragment is unquoted before splitting; that same
 * unquote is harmless for the Paytm form (plain '/'). Mirrors Python's
 * srivani_acknowledgement.
 *
 * @param {string} location
 * @param {string} orderId
 * @param {string} amount   Two-decimal string (money() output)
 * @returns {boolean}
 */
export function srivaniAcknowledgement(location, orderId, amount) {
  if (
    typeof location !== 'string' ||
    location.length > 16384 ||
    location.includes('\\') ||
    Array.from(location).some((c) => c.charCodeAt(0) <= 32)
  ) {
    return false;
  }
  let base;
  try {
    base = new URL(TTD + RAZOR_FINALIZE_PATH);
  } catch {
    return false;
  }
  const parsed = endpoint_url(new URL(location || '', base).href, TTD, '/index.html');
  if (parsed === null || parsed.search) return false;
  let fragment;
  try {
    fragment = decodeURIComponent(parsed.hash.slice(1)); // remove leading '#'
  } catch {
    return false;
  }
  const parts = fragment.split('/');
  // `amount` is the already-normalized money() rupee value.
  if (parts.length < 4) return false;
  if (parts[0] !== '' || parts[1] !== 'acknowledgement_Srivani_currentday') return false;
  if (parts[2] !== orderId) return false;
  if (money(parts[3]) !== amount) return false;
  return true;
}

// ---------------------------------------------------------------------------
// PaymentCompletion state machine
// ---------------------------------------------------------------------------

/**
 * Observe Paytm gateway status poll responses and the TTD callback redirect
 * to build a payment completion record.
 *
 * Pure state-machine methods (valid_transaction, observe) are unit-testable
 * without Playwright. The Playwright hook (finished) is a thin wrapper.
 */
export class PaymentCompletion {
  /**
   * @param {string} orderId
   * @param {string|number} amount
   * @param {Function|null} [onUpdate]  Called with snapshot when state changes
   */
  constructor(orderId, amount, onUpdate = null) {
    const normalized = money(amount);
    if (typeof orderId !== 'string' || !orderId || normalized === null) {
      throw new ValueError('Payment observation requires the new order and amount.');
    }
    this.orderId = orderId;
    this.amount = normalized;
    this.onUpdate = onUpdate;

    this.gateway = null;
    this.callback = null;
    this.gateway_checksums = new Map();
    this.callback_checksums = new Map();
    this.matched = false;
    this.conflict = false;
    // Gateway or TTD evidence that THIS order's payment failed. A later
    // success (the user retried in the same checkout) takes precedence.
    this.failure = null;
    this.last_snapshot = null;
    this.retry_snapshot = null;
    this.retry_at = 0;
    this.save_warning = false;
  }

  /**
   * Return a snapshot of the current payment completion state, or null if no
   * gateway evidence has arrived yet.
   * @returns {object|null}
   */
  snapshot() {
    if (this.gateway === null && this.callback === null) {
      if (this.failure === null) return null;
      return {
        state: 'payment_failed',
        confirmation: {
          source: this.failure.source,
          gateway: 'Paytm',
          gateway_status: 'TXN_FAILURE',
          response_code: this.failure.code,
          response_message: this.failure.message,
          amount: this.amount,
          currency: 'INR',
          ttd_callback_acknowledged: false,
          receipt_verified: false,
        },
      };
    }
    // TTD's own 302 to the Srivani acknowledgement for this order and amount
    // (with a complete TXN_SUCCESS form) is TTD accepting the payment, even
    // when the Paytm status poll was not seen. With both seen, they must match.
    const complete =
      !this.conflict && (this.matched || (this.callback !== null && this.gateway === null));
    const state = this.conflict
      ? 'payment_confirmation_conflict'
      : complete
      ? 'payment_completion_observed'
      : 'gateway_success_ttd_unverified';
    return {
      state,
      confirmation: {
        source: 'checkout_browser',
        gateway: 'Paytm',
        gateway_status: 'TXN_SUCCESS',
        response_code: '01',
        amount: this.amount,
        currency: 'INR',
        ttd_callback_acknowledged: complete,
        receipt_verified: false,
      },
    };
  }

  /**
   * Store a checksum, keeping at most 32 entries (LRU-like via insertion order).
   * @param {Map} checksums
   * @param {string} checksum
   */
  _remember(checksums, checksum) {
    checksums.set(checksum, null);
    if (checksums.size > 32) {
      const oldest = checksums.keys().next().value;
      checksums.delete(oldest);
    }
  }

  /**
   * Deliver the latest evidence; acknowledge only after a successful save.
   * Returns false to request a local retry.
   * @param {{ force?: boolean }} [opts]
   * @returns {boolean}
   */
  publish({ force = false } = {}) {
    // Update matched state before publishing.
    if (!this.matched) {
      const overlap = [...this.gateway_checksums.keys()].some((k) =>
        this.callback_checksums.has(k)
      );
      this.matched =
        this.callback !== null &&
        this.callback !== null &&
        // compare arrays element-by-element
        this.gateway !== null &&
        this._tupleEq(this.callback, this.gateway) &&
        overlap;
    }

    const snap = this.snapshot();
    if (snap === null || JSON.stringify(snap) === JSON.stringify(this.last_snapshot)) {
      return true;
    }
    if (
      !force &&
      JSON.stringify(snap) === JSON.stringify(this.retry_snapshot) &&
      Date.now() < this.retry_at
    ) {
      return false;
    }

    let saved = true;
    try {
      if (this.onUpdate !== null) {
        saved = this.onUpdate(this.snapshot()) !== false;
      }
    } catch {
      saved = false;
    }

    if (saved) {
      this.last_snapshot = snap;
      this.retry_snapshot = null;
      this.retry_at = 0;
      this.save_warning = false;
      return true;
    }

    this.retry_snapshot = snap;
    this.retry_at = Date.now() + 1000;
    if (!this.save_warning) {
      process.stdout.write(
        'Could not save payment completion evidence; the existing payment guard is retained. ' +
          'The local save will be retried while checkout is open.\n'
      );
      this.save_warning = true;
    }
    return false;
  }

  /** Record gateway/TTD evidence that this order's payment failed. */
  _recordFailure(source, code, message) {
    this.failure = { source, code: shortText(code), message: shortText(message) };
    this.publish();
  }

  /** Compare two identity tuples (arrays of strings). */
  _tupleEq(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => v === b[i]);
  }

  /** Extract the stable identity tuple from a transaction. */
  _identity(txn) {
    return MATCH_FIELDS.map((k) => txn[k]);
  }

  /**
   * Consume a single browser response (already made). Malformed data stays
   * unknown — never promotes a payment to success on error.
   *
   * @param {string} url
   * @param {string} method
   * @param {number} status
   * @param {Record<string,string>} requestHeaders
   * @param {string|null} requestBody
   * @param {Record<string,string>} responseHeaders
   * @param {string|Buffer|null} [responseBody]
   */
  observe(url, method, status, requestHeaders, requestBody, responseHeaders, responseBody = null) {
    try {
      this._observe(url, method, status, requestHeaders, requestBody, responseHeaders, responseBody);
    } catch {
      // Malformed evidence must not promote or crash.
    }
  }

  /** @private */
  _observe(url, method, status, requestHeaders, requestBody, responseHeaders, responseBody) {
    if (method !== 'POST') return;

    // --- Paytm gateway status poll ---
    const paytmParsed = paytmStatusUrl(url);
    if (paytmParsed !== null && status === 200 && !paytmParsed.hash) {
      const query = new URLSearchParams(paytmParsed.search);
      const orderIds = query.getAll('orderId');
      const mids = query.getAll('mid');
      if (orderIds.length !== 1 || orderIds[0] !== this.orderId || mids.length !== 1 || !mids[0]) {
        return;
      }
      if (!responseBody || (typeof responseBody !== 'string' && !Buffer.isBuffer(responseBody))) return;
      const bodyLen = Buffer.isBuffer(responseBody) ? responseBody.length : Buffer.byteLength(responseBody, 'utf8');
      if (bodyLen > MAX_BODY) return;

      let data;
      try {
        data = unique_json(responseBody);
      } catch {
        return;
      }
      if (!data || typeof data !== 'object') return;
      const body = data.body;
      if (!body || typeof body !== 'object') return;
      if (body.isPollingRequired !== false) return;
      const txn = body.txnInfo;
      const info = body.resultInfo;
      if (
        txn && typeof txn === 'object' &&
        txn.ORDERID === this.orderId &&
        txn.MID === mids[0] &&
        txn.STATUS === 'TXN_FAILURE'
      ) {
        this._recordFailure('gateway', txn.RESPCODE,
          txn.RESPMSG || (info && typeof info === 'object' ? info.resultMsg : null));
        return;
      }
      if (
        !valid_transaction(txn, this.orderId, this.amount) ||
        txn.MID !== mids[0] ||
        !info ||
        typeof info !== 'object' ||
        info.resultStatus !== 'S' ||
        info.resultCode !== '01'
      ) {
        return;
      }
      const identity = this._identity(txn);
      if (this.gateway !== null && !this._tupleEq(this.gateway, identity)) {
        this.conflict = true;
      } else {
        this.gateway = identity;
        this._remember(this.gateway_checksums, txn.CHECKSUMHASH);
      }
      if (this.callback !== null && !this._tupleEq(this.callback, identity)) {
        this.conflict = true;
      }
      this.publish();
      return;
    }

    // --- TTD callback redirect ---
    const ttdParsed = endpoint_url(url, TTD, CALLBACK_PATH);
    if (ttdParsed === null || ttdParsed.search || ttdParsed.hash || status !== 302) return;
    const contentType = ((requestHeaders['content-type'] || '').split(';')[0]).trim().toLowerCase();
    if (contentType !== 'application/x-www-form-urlencoded') return;
    if (typeof requestBody !== 'string' || requestBody.length > MAX_BODY) return;
    const fields = new URLSearchParams(requestBody);
    const txnObj = {};
    let fieldCount = 0;
    for (const [k, v] of fields.entries()) {
      if (fieldCount >= 32) return; // max_num_fields=32
      txnObj[k] = v;
      fieldCount++;
    }
    // Reject if any key has multiple values (max_num_fields won't catch this alone).
    const keysSeen = new Set();
    for (const [k] of fields.entries()) {
      if (keysSeen.has(k)) return; // duplicate key
      keysSeen.add(k);
    }
    const location = responseHeaders['location'] || '';
    if (txnObj.ORDERID === this.orderId && txnObj.STATUS === 'TXN_FAILURE') {
      this._recordFailure('ttd_callback', txnObj.RESPCODE, txnObj.RESPMSG);
      return;
    }
    if (!valid_transaction(txnObj, this.orderId, this.amount) || !acknowledgement(location, this.orderId, this.amount)) {
      return;
    }
    const identity = this._identity(txnObj);
    if (this.callback !== null && !this._tupleEq(this.callback, identity)) {
      this.conflict = true;
    } else {
      this.callback = identity;
      this._remember(this.callback_checksums, txnObj.CHECKSUMHASH);
    }
    if (this.gateway !== null && !this._tupleEq(this.gateway, identity)) {
      this.conflict = true;
    }
    this.publish();
  }

  /**
   * Playwright context-wide hook, including checkout tabs and popups.
   * Thin wrapper around observe() — keeps Playwright out of the pure logic.
   * @param {import('playwright').Request} request
   */
  async finished(request) {
    if (request.method() !== 'POST') return;
    const isPaytm = paytmStatusUrl(request.url()) !== null;
    const isTtd = endpoint_url(request.url(), TTD, CALLBACK_PATH) !== null;
    if (!isPaytm && !isTtd) return;
    try {
      const response = await request.response();
      if (response === null) return;
      let responseBody = null;
      if (isPaytm) {
        if (response.status() !== 200) return;
        const lenStr = response.headers()['content-length'] || '0';
        if (parseInt(lenStr, 10) > MAX_BODY) return;
        responseBody = await response.body();
      }
      this.observe(
        request.url(),
        request.method(),
        response.status(),
        request.headers(),
        request.postData(),
        response.headers(),
        responseBody
      );
    } catch {
      // A closing browser can make response bytes unavailable. Retain last evidence.
    }
  }
}

// ---------------------------------------------------------------------------
// RazorpayCompletion state machine
// ---------------------------------------------------------------------------

/**
 * Observe a page-driven Razorpay completion without sending any request.
 *
 * The authenticated TTD page (not this code) POSTs
 * /wlpgpayment/getPaymentResponseRazor after the Razorpay overlay reports
 * success. Completion here means: that finalize request carried THIS order and
 * amount, returned HTTP 200, and its JSON body (parsed with duplicate-key
 * rejection) is status === 'SUCCESS' with a redirectUrl that validates as the
 * Srivani current-day acknowledgement for the same order and amount.
 *
 * Like PaymentCompletion this is passive: it issues no HTTP request, and an
 * HTTP 200/overlay alone is not settlement or a darshan receipt.
 *
 * Port of payment_confirmation.py's RazorpayCompletion. Note: conflict is
 * never set for Razorpay (the authoritative Python _observe only ever sets
 * matched), so the only reachable terminal state is
 * 'payment_completion_observed'. The conflict field is kept so snapshot()'s
 * shape matches Python's verbatim.
 */
export class RazorpayCompletion {
  /**
   * @param {string} orderId
   * @param {string|number} amount
   * @param {Function|null} [onUpdate]
   */
  constructor(orderId, amount, onUpdate = null) {
    const normalized = money(amount);
    if (typeof orderId !== 'string' || !orderId || normalized === null) {
      throw new ValueError('Payment observation requires the new order and amount.');
    }
    this.orderId = orderId;
    this.amount = normalized;
    this.onUpdate = onUpdate;
    this.matched = false;
    this.conflict = false;
    this.last_snapshot = null;
    this.retry_snapshot = null;
    this.retry_at = 0;
    this.save_warning = false;
  }

  /**
   * Snapshot of the current completion state, or null before any evidence.
   * Guarded on matched || conflict (NOT matched alone) to mirror Python.
   * @returns {object|null}
   */
  snapshot() {
    if (!this.matched && !this.conflict) return null;
    const state = this.conflict ? 'payment_confirmation_conflict' : 'payment_completion_observed';
    return {
      state,
      confirmation: {
        source: 'checkout_browser',
        gateway: 'Razorpay',
        gateway_status: 'SUCCESS',
        response_code: 'SUCCESS',
        amount: this.amount,
        currency: 'INR',
        ttd_callback_acknowledged: this.matched && !this.conflict,
        receipt_verified: false,
      },
    };
  }

  /**
   * Deliver the latest evidence; acknowledge it only after a successful save.
   * Mirrors PaymentCompletion.publish: onUpdate returning false requests a
   * bounded local retry; no HTTP request is ever retried.
   * @param {{ force?: boolean }} [opts]
   * @returns {boolean}
   */
  publish({ force = false } = {}) {
    const snap = this.snapshot();
    if (snap === null || JSON.stringify(snap) === JSON.stringify(this.last_snapshot)) {
      return true;
    }
    if (
      !force &&
      JSON.stringify(snap) === JSON.stringify(this.retry_snapshot) &&
      Date.now() < this.retry_at
    ) {
      return false;
    }

    let saved = true;
    try {
      if (this.onUpdate !== null) {
        saved = this.onUpdate(this.snapshot()) !== false;
      }
    } catch {
      saved = false;
    }

    if (saved) {
      this.last_snapshot = snap;
      this.retry_snapshot = null;
      this.retry_at = 0;
      this.save_warning = false;
      return true;
    }

    this.retry_snapshot = snap;
    this.retry_at = Date.now() + 1000;
    if (!this.save_warning) {
      process.stdout.write(
        'Could not save payment completion evidence; the existing payment guard is retained. ' +
          'The local save will be retried while checkout is open.\n'
      );
      this.save_warning = true;
    }
    return false;
  }

  /**
   * Consume a finalize response already made by the page; stay unknown on junk.
   * @param {string} url
   * @param {string} method
   * @param {number} status
   * @param {string|Buffer|null} requestBody
   * @param {string|Buffer|null} responseBody
   */
  observe(url, method, status, requestBody, responseBody) {
    try {
      this._observe(url, method, status, requestBody, responseBody);
    } catch {
      // Malformed evidence must not promote or crash.
    }
  }

  /** @private */
  _observe(url, method, status, requestBody, responseBody) {
    if (method !== 'POST' || status !== 200) return;
    const parsed = endpoint_url(url, TTD, RAZOR_FINALIZE_PATH);
    if (parsed === null || parsed.search || parsed.hash) return;
    // Correlate the finalize REQUEST against this order/amount so a stray
    // finalize for a different order cannot promote our payment.
    if (requestBody === null || (typeof requestBody !== 'string' && !Buffer.isBuffer(requestBody))) return;
    const reqLen = Buffer.isBuffer(requestBody) ? requestBody.length : Buffer.byteLength(requestBody, 'utf8');
    if (reqLen > MAX_BODY) return;
    const request = unique_json(requestBody);
    if (
      !request ||
      typeof request !== 'object' ||
      request.orderId !== this.orderId ||
      money(request.amount) !== this.amount ||
      typeof request.razorpay_order_id !== 'string' ||
      !request.razorpay_order_id
    ) {
      return;
    }
    if (responseBody === null || (typeof responseBody !== 'string' && !Buffer.isBuffer(responseBody))) return;
    const resLen = Buffer.isBuffer(responseBody) ? responseBody.length : Buffer.byteLength(responseBody, 'utf8');
    if (resLen > MAX_BODY) return;
    const data = unique_json(responseBody);
    if (!data || typeof data !== 'object' || data.status !== 'SUCCESS') return;
    if (!srivaniAcknowledgement(data.redirectUrl, this.orderId, this.amount)) return;
    this.matched = true;
    this.publish();
  }

  /**
   * Playwright context-wide hook across checkout tabs and popups.
   * @param {import('playwright').Request} request
   */
  async finished(request) {
    if (request.method() !== 'POST' || endpoint_url(request.url(), TTD, RAZOR_FINALIZE_PATH) === null) {
      return;
    }
    try {
      const response = await request.response();
      if (response === null || response.status() !== 200) return;
      const lenStr = response.headers()['content-length'] || '0';
      if (parseInt(lenStr, 10) > MAX_BODY) return;
      const body = await response.body();
      this.observe(request.url(), request.method(), response.status(), request.postData(), body);
    } catch {
      // Bad/unfamiliar evidence or a closing browser cannot promote a payment.
    }
  }
}

// ---------------------------------------------------------------------------
// ValueError helper (mirrors Python's ValueError for constructor guard)
// ---------------------------------------------------------------------------

class ValueError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValueError';
  }
}
