/**
 * Script-driven Razorpay payment path (TTD pgId 15 = HDFC and other non-WLPG banks).
 *
 * Port of retry/razorpay_payment.py for Node.js ESM.
 *
 * Option B: unlike the WLPG/ICICI path (which POSTs a TTD endpoint that answers
 * with a 302 to an opaque checkout JSP), the Razorpay gateway has no
 * server-issued checkout URL. The TTD single-page app normally assembles the
 * Razorpay Checkout itself from in-memory Angular state. Because the script
 * books over its own authenticated session (not inside the user's SPA), that
 * in-memory state does not exist in the attached browser, so the script must
 * drive the checkout itself:
 *
 *   (a) attach over CDP to the user's already-running Chrome (never self-launch);
 *   (b) POST /wlpgpayment/razorpaymentDetails from Node with the authenticated
 *       TTD session (ttd-auth-token + x-payment-nonce) and the captured 14-key
 *       body, parsing orderid (the Razorpay order_...) and keyId (rzp_live_...)
 *       from the JSON response;
 *   (c) open a NEW tab in the attached context that loads Razorpay's official
 *       checkout.js and calls new Razorpay({...}).open() for exactly that order;
 *   (d) after the user pays, checkout.js calls our handler with
 *       razorpay_payment_id / razorpay_order_id / razorpay_signature; the script
 *       then POSTs /wlpgpayment/getPaymentResponseRazor from Node (same session)
 *       with the captured 16-key body to finalize, treating
 *       {"status":"SUCCESS","redirectUrl":<acknowledgement>} as completion.
 *
 * The TTD session headers are attached ONLY to same-origin
 * tirupatibalaji.ap.gov.in requests (both Node's own POSTs and the page's XHRs
 * via route interception); they are stripped from Razorpay/gateway and every
 * other host.
 *
 * An HTTP 200 or the overlay opening is NOT settlement or a darshan receipt.
 *
 * Design note (why no extraction from iciciPayment.js): iciciPayment.js only
 * exports payment_fields/checkout_url/initiate/CheckoutBrowser; its BASE,
 * session_headers and text are module-private and its CheckoutBrowser
 * self-launches (it is test-pinned). To keep that module untouched, this module
 * re-implements BASE, sessionHeaders and text privately (byte-for-byte equal to
 * iciciPayment.js) and implements its own CDP attach-and-drive lifecycle.
 */

import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';
import { PaymentError, PaymentUncertain } from './errors.js';
import { applyDnsCache } from './dns.js';
import { money, unique_json, RazorpayCompletion } from './paymentConfirmation.js';
// payment_fields is imported for the dispatch site's benefit (re-exported so
// FEAT-002 has a single payment module to import); the body here is assembled
// by razorpayBody from a fields object the caller supplies.
import { payment_fields } from './iciciPayment.js';

// ---------------------------------------------------------------------------
// Private helpers re-implemented from iciciPayment.js (that module stays
// untouched). BASE / sessionHeaders / text are byte-for-byte equal to
// iciciPayment.js's private equivalents.
// ---------------------------------------------------------------------------

const BASE = 'https://tirupatibalaji.ap.gov.in';

/**
 * Validate and return a required non-empty string field.
 * Mirrors iciciPayment.js line 94 (text()).
 * @param {*} value
 * @param {string} field
 * @returns {string}
 */
function text(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new PaymentError(`Missing ${field} for payment.`);
  }
  return value.trim();
}

/**
 * Build session headers for the payment POST.
 * Mirrors iciciPayment.js line 161 (session_headers()).
 * @param {string} token
 * @param {string} nonce
 * @returns {Record<string,string>}
 */
function sessionHeaders(token, nonce) {
  for (const value of [token, nonce]) {
    if (
      typeof value !== 'string' ||
      !value ||
      Array.from(value).some((c) => c.charCodeAt(0) < 32)
    ) {
      throw new PaymentError('Missing or invalid payment session token/nonce.');
    }
  }
  return {
    'ttd-auth-token': token,
    'x-payment-nonce': nonce,
    Origin: BASE,
    Referer: BASE + '/',
  };
}

// Re-export payment_fields so the dispatch site / tests can import the whole
// payment surface from razorpayPayment.js.
export { payment_fields };

// ---------------------------------------------------------------------------
// Pinned contract constants
// ---------------------------------------------------------------------------

/** The script POSTs these itself under Option B. */
export const PAYMENT_PATH = '/wlpgpayment/razorpaymentDetails';
export const FINALIZE_PATH = '/wlpgpayment/getPaymentResponseRazor';

/**
 * The 14-key body the script sends to razorpaymentDetails: payment_fields()
 * output plus the booking orderId. Pinned so tests can assert the exact shape.
 */
export const RAZORPAY_BODY_KEYS = new Set([
  'amount', 'firstName', 'lastName', 'pgId', 'userId', 'email', 'orderId',
  'currency', 'behalf', 'modName', 'mobileNumber', 'address', 'trustId',
  'trustName',
]);

/**
 * The 16-key finalize body for getPaymentResponseRazor: the 14-key body MINUS
 * "userId", PLUS the three razorpay_* handler fields (verbatim from the HAR).
 */
export const FINALIZE_BODY_KEYS = new Set([
  'razorpay_payment_id', 'razorpay_order_id', 'razorpay_signature',
  'amount', 'firstName', 'lastName', 'pgId', 'email', 'orderId',
  'currency', 'behalf', 'modName', 'mobileNumber', 'address', 'trustId',
  'trustName',
]);

/** The in-page binding the Razorpay handler/ondismiss calls back into Node. */
export const RESULT_BINDING = '__ttdRazorpayResult';

/** Razorpay's official hosted checkout bundle; loaded in the tab we create. */
export const CHECKOUT_JS = 'https://checkout.razorpay.com/v1/checkout.js';

// ---------------------------------------------------------------------------
// Pure body builders (no network, no browser)
// ---------------------------------------------------------------------------

/** Compare a plain object's key set against a Set of expected keys. */
function sameKeySet(obj, keySet) {
  const keys = Object.keys(obj);
  if (keys.length !== keySet.size) return false;
  for (const k of keys) {
    if (!keySet.has(k)) return false;
  }
  return true;
}

/**
 * Build the razorpaymentDetails body from payment_fields() plus orderId.
 * Mirrors razorpay_body. Throws PaymentError on key-set mismatch or a non-digit
 * / non-positive pgId.
 * @param {object} fields
 * @param {string} orderId
 * @returns {object}
 */
export function razorpayBody(fields, orderId) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    throw new PaymentError('Razorpay payment fields must be an object.');
  }
  const order = text(orderId, 'order id');
  const body = { ...fields, orderId: order };
  if (!sameKeySet(body, RAZORPAY_BODY_KEYS)) {
    throw new PaymentError('Razorpay body does not match the captured field set.');
  }
  if (
    typeof body.pgId !== 'string' ||
    !/^[0-9]+$/.test(body.pgId) ||
    parseInt(body.pgId, 10) <= 0
  ) {
    throw new PaymentError('Razorpay body pgId must be a positive integer string.');
  }
  return body;
}

/**
 * Build the getPaymentResponseRazor body (16 keys) from the handler values.
 * Shape = the 14-key TTD body MINUS userId, PLUS the three razorpay_* fields.
 * razorpay_order_id MUST equal the orderid razorpaymentDetails returned; amount
 * stays the rupee int from fields. Mirrors finalize_body.
 * @param {object} fields
 * @param {string} orderId
 * @param {string} razorpayOrderId
 * @param {string} razorpayPaymentId
 * @param {string} razorpaySignature
 * @returns {object}
 */
export function finalizeBody(fields, orderId, razorpayOrderId, razorpayPaymentId, razorpaySignature) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    throw new PaymentError('Razorpay payment fields must be an object.');
  }
  const order = text(orderId, 'order id');
  for (const [value, name] of [
    [razorpayOrderId, 'razorpay_order_id'],
    [razorpayPaymentId, 'razorpay_payment_id'],
    [razorpaySignature, 'razorpay_signature'],
  ]) {
    if (
      typeof value !== 'string' ||
      !value ||
      Array.from(value).some((c) => c.charCodeAt(0) < 32)
    ) {
      throw new PaymentError(`Missing or invalid ${name} from the Razorpay handler.`);
    }
  }
  const base = {};
  for (const [k, v] of Object.entries(fields)) {
    if (k !== 'userId') base[k] = v;
  }
  const body = {
    razorpay_payment_id: razorpayPaymentId,
    razorpay_signature: razorpaySignature,
    razorpay_order_id: razorpayOrderId,
    ...base,
    orderId: order,
  };
  if (!sameKeySet(body, FINALIZE_BODY_KEYS)) {
    throw new PaymentError('Razorpay finalize body does not match the captured field set.');
  }
  return body;
}

/**
 * Build the Razorpay Checkout options dict for checkout.js.
 * amount is PAISE (rupees * 100); order_id is the Razorpay orderid from
 * razorpaymentDetails (never the TTD orderId or keyId). Mirrors checkout_options.
 * @param {string} keyId
 * @param {string} orderid
 * @param {object} fields
 * @param {string} ttdOrderId
 * @returns {object}
 */
export function checkoutOptions(keyId, orderid, fields, ttdOrderId) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    throw new PaymentError('Razorpay payment fields must be an object.');
  }
  const key = text(keyId, 'Razorpay key id');
  const order = text(orderid, 'Razorpay order id');
  const rupees = fields.amount;
  if (typeof rupees !== 'number' || !Number.isInteger(rupees) || rupees <= 0) {
    throw new PaymentError('Razorpay amount must be a positive rupee integer.');
  }
  return {
    key,
    order_id: order,
    amount: rupees * 100,
    currency: 'INR',
    name: 'TTD Srivani Darshan',
    description: `Srivani booking ${text(ttdOrderId, 'order id')}`,
    prefill: {
      contact: fields.mobileNumber || '',
      email: fields.email || '',
    },
  };
}

/**
 * Return a minimal HTML document that opens the Razorpay overlay.
 * Loads Razorpay's official checkout.js, embeds options as JSON (safely
 * escaped, never string-concatenated), defines a handler that calls the Node
 * binding with the three razorpay_* fields, a modal.ondismiss that signals user
 * cancellation, and calls new Razorpay(options).open() on load. Mirrors
 * checkout_html.
 * @param {object} options
 * @returns {string}
 */
export function checkoutHtml(options) {
  // JSON.stringify then escape '<', '>' and '&' so the payload cannot break
  // out of the <script> block.
  const payload = JSON.stringify(options)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
  const binding = RESULT_BINDING;
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<title>TTD Srivani Payment</title>' +
    `<script src="${CHECKOUT_JS}"></script></head>` +
    '<body><p>Complete your HDFC/Razorpay payment in this window.</p>' +
    '<script>\n' +
    `var __opts = ${payload};\n` +
    `__opts.handler = function(response){ try { window.${binding}({` +
    'razorpay_payment_id: response.razorpay_payment_id,' +
    'razorpay_order_id: response.razorpay_order_id,' +
    'razorpay_signature: response.razorpay_signature}); } catch (e) {} };\n' +
    '__opts.modal = __opts.modal || {};\n' +
    `__opts.modal.ondismiss = function(){ try { window.${binding}({dismissed: true}); } catch (e) {} };\n` +
    'try { var __rzp = new Razorpay(__opts); __rzp.open(); } catch (e) {}\n' +
    '</script></body></html>'
  );
}

/**
 * Return a plain, unmistakable local result screen for a failed or uncertain
 * Razorpay outcome. Shown in the SAME tab the script opened for checkout when
 * getPaymentResponseRazor did not produce a confirmed SUCCESS (non-SUCCESS,
 * timeout, error, or a redirectUrl that did not validate).
 *
 * The wording is calm and unambiguous: the payment MAY have been captured but
 * the booking is NOT confirmed; do NOT pay again or resubmit; check with TTD /
 * the bank; the TTD orderId is shown. This screen never offers a resubmit and
 * never triggers one. It mirrors the printed caveat: an HTTP 200 or the overlay
 * opening is NOT settlement / not a darshan receipt.
 *
 * @param {string} ttdOrderId
 * @returns {string}
 */
export function resultHtml(ttdOrderId) {
  // HTML-escape the order id so it renders literally (never as markup).
  const order = String(ttdOrderId == null ? '' : ttdOrderId)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<title>TTD Srivani Payment - booking NOT confirmed</title></head>' +
    '<body style="font-family: sans-serif; max-width: 640px; margin: 40px auto; line-height: 1.5;">' +
    '<h1>Booking is NOT confirmed</h1>' +
    '<p>Your payment may have been captured, but TTD did not confirm the ' +
    'Srivani booking. An HTTP 200 or the payment overlay opening is NOT a ' +
    'settlement and is NOT a darshan receipt.</p>' +
    '<p><strong>Do NOT pay again and do NOT resubmit this booking.</strong> ' +
    'Resubmitting could create a duplicate order or a duplicate charge.</p>' +
    '<p>Check the status with TTD (their booking history) and with your bank ' +
    'before taking any further action.</p>' +
    `<p>TTD order id: <strong>${order}</strong></p>` +
    '</body></html>'
  );
}

// ---------------------------------------------------------------------------
// Network helpers (authenticated same-origin TTD POSTs)
// ---------------------------------------------------------------------------

function isTtd(url) {
  return typeof url === 'string' && url.startsWith(BASE + '/');
}

/**
 * One HTTPS POST, no redirect following. Returns { status, headers, body }.
 * Rejects on timeout or connection error. Mirrors the private opener Python
 * builds (NoRedirect); node:https never follows redirects by default.
 * @private
 */
function httpsPost(url, headers, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const options = {
      method: 'POST',
      hostname: parsed.hostname,
      port: parsed.port || 443,
      path: parsed.pathname + parsed.search,
      headers,
    };
    applyDnsCache(options);

    const req = https.request(options, (res) => {
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        total += c.length;
        // Guard against an unexpectedly large response (matches Python's
        // 1_000_001 read cap); keep collecting so we can detect oversize.
        if (total <= 1_000_001) chunks.push(c);
      });
      res.on('end', () => {
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), size: total });
      });
      res.on('error', (err) => reject(err));
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      reject(new Error('timeout'));
    });
    req.on('error', (err) => reject(err));
    req.write(body);
    req.end();
  });
}

/**
 * POST a same-origin TTD endpoint with JSON + the authenticated session.
 * Returns the parsed JSON (duplicate-key rejecting). Refuses any path that is
 * not one of the two Razorpay endpoints so the session headers can never be
 * sent anywhere else. Throws PaymentUncertain on non-200, timeout, oversize or
 * unparseable response; it NEVER retries (the order already exists).
 * Mirrors _ttd_post.
 * @param {string} path
 * @param {string} token
 * @param {string} nonce
 * @param {object} body
 * @param {number} [timeout]  seconds
 * @returns {Promise<object>}
 */
export async function ttdPost(path, token, nonce, body, timeout = 50) {
  if (path !== PAYMENT_PATH && path !== FINALIZE_PATH) {
    throw new PaymentError('Refusing to POST the TTD session to an unexpected path.');
  }
  const url = BASE + path;
  if (!isTtd(url)) {
    throw new PaymentError('Refusing to send the TTD session to a non-TTD host.');
  }
  const headers = {
    ...sessionHeaders(token, nonce),
    'Content-Type': 'application/json',
    Accept: 'application/json, text/plain, */*',
    'Cache-Control': 'no-cache, no-store, max-age=0',
    Pragma: 'no-cache',
  };
  const payload = Buffer.from(JSON.stringify(body), 'utf8');

  let res;
  try {
    res = await httpsPost(url, headers, payload, timeout * 1000);
  } catch {
    throw new PaymentUncertain(
      `Razorpay call to ${path} result is unknown; no retry was made. ` +
        'The booking order already exists; do NOT resubmit the booking. Check TTD history.'
    );
  }

  if (res.status !== 200) {
    throw new PaymentUncertain(
      `Razorpay call to ${path} returned HTTP ${res.status}; no retry was made. ` +
        'The booking order already exists; do NOT resubmit the booking. Check TTD history.'
    );
  }
  if (res.size > 1_000_000) {
    throw new PaymentUncertain(`Unexpectedly large response from ${path}; no retry was made.`);
  }
  try {
    return unique_json(res.body);
  } catch {
    throw new PaymentUncertain(
      `Razorpay call to ${path} returned an unreadable body; no retry was made. ` +
        'Check the order on TTD before taking further action.'
    );
  }
}

/**
 * Issue the razorpaymentDetails POST and return { orderid, keyId }.
 * Both must be non-empty strings; the Razorpay order id is lowercase orderid and
 * the key is camelCase keyId. Never retries. Mirrors post_razorpaymentDetails.
 * @param {string} token
 * @param {string} nonce
 * @param {object} body
 * @param {number} [timeout]
 * @returns {Promise<{orderid:string, keyId:string}>}
 */
export async function postRazorpaymentDetails(token, nonce, body, timeout = 50) {
  const data = await ttdPost(PAYMENT_PATH, token, nonce, body, timeout);
  if (!data || typeof data !== 'object') {
    throw new PaymentUncertain('razorpaymentDetails returned an unexpected shape; no retry was made.');
  }
  const orderid = data.orderid;
  const keyId = data.keyId;
  if (
    typeof orderid !== 'string' || !orderid.trim() ||
    typeof keyId !== 'string' || !keyId.trim()
  ) {
    throw new PaymentUncertain(
      'razorpaymentDetails did not return a usable orderid/keyId; no retry was made. ' +
        'The booking order already exists; do NOT resubmit the booking. Check TTD history.'
    );
  }
  return { orderid: orderid.trim(), keyId: keyId.trim() };
}

/**
 * Issue the getPaymentResponseRazor finalize POST; return the parsed JSON.
 * Treats {"status":"SUCCESS","redirectUrl":...} as the finalize success signal;
 * throws PaymentUncertain on any other status or shape. Never retries. Mirrors
 * post_getPaymentResponseRazor.
 * @param {string} token
 * @param {string} nonce
 * @param {object} body
 * @param {number} [timeout]
 * @returns {Promise<object>}
 */
export async function postGetPaymentResponseRazor(token, nonce, body, timeout = 50) {
  const data = await ttdPost(FINALIZE_PATH, token, nonce, body, timeout);
  if (!data || typeof data !== 'object' || data.status !== 'SUCCESS' || !data.redirectUrl) {
    throw new PaymentUncertain(
      'getPaymentResponseRazor did not report SUCCESS with a redirect; no retry was made. ' +
        'The booking order already exists; do NOT resubmit the booking. Check TTD history.'
    );
  }
  return data;
}

/**
 * Probe the CDP debugger endpoint for liveness (mirror of Python
 * _debugger_alive). GETs http://127.0.0.1:<port>/json/version and returns true
 * on HTTP 200. Uses node:http directly (no new dependency); the endpoint is
 * always plain-HTTP loopback.
 * @param {string} endpoint  e.g. 'http://127.0.0.1:9333'
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
export function debuggerAlive(endpoint, timeoutMs = 2000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    let req;
    try {
      req = http.get(endpoint + '/json/version', (res) => {
        res.resume(); // drain
        done(res.statusCode === 200);
      });
    } catch {
      done(false);
      return;
    }
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      done(false);
    });
    req.on('error', () => done(false));
  });
}

// ---------------------------------------------------------------------------
// RazorpayCheckoutBrowser — CDP attach and DRIVE the Razorpay checkout
// ---------------------------------------------------------------------------

/**
 * Attach to the user's running Chrome and DRIVE the Razorpay checkout.
 *
 * Under Option B this POSTs razorpaymentDetails itself, opens a new tab that
 * loads Razorpay's checkout.js for the order the script just created, and
 * finalizes with getPaymentResponseRazor after the user pays. It never
 * self-launches a browser and never closes the user's tabs.
 *
 * The user must start their own browser with --remote-debugging-port=<port>
 * (default 9333) before booking. If no debugger is reachable, this fails with a
 * clear, actionable error rather than self-launching a separate-profile browser.
 *
 * Port of retry/razorpay_payment.py RazorpayCheckoutBrowser.
 */
export class RazorpayCheckoutBrowser {
  /**
   * @param {string|null} [channel]  'chrome', 'msedge', or null
   * @param {{ remoteDebuggingPort?: number }} [opts]
   */
  constructor(channel = null, { remoteDebuggingPort = 9333 } = {}) {
    if (![null, undefined, 'chrome', 'msedge'].includes(channel)) {
      throw new PaymentError('payment_browser_channel must be chrome, msedge, or null.');
    }
    this.channel = channel ?? null;
    this.port = remoteDebuggingPort;
    this.playwright = null;
    this.browser = null;
    this.context = null;
    this._attached = false;
  }

  /** Attach over CDP to the user's Chrome. Mirrors Python __enter__. */
  async start() {
    try {
      const { chromium } = await import('playwright');
      const endpoint = `http://127.0.0.1:${this.port}`;
      if (!(await debuggerAlive(endpoint))) {
        throw new PaymentError(
          `No Chrome with remote debugging found on port ${this.port}. ` +
            'Start your browser with remote debugging before booking, then ' +
            'retry. The booking ORDER ALREADY EXISTS; payment has not run - ' +
            'do NOT resubmit the booking.\n' +
            "Example (macOS): '/Applications/Google Chrome.app/Contents/MacOS/" +
            `Google Chrome' --remote-debugging-port=${this.port}\n` +
            `(Linux)   google-chrome --remote-debugging-port=${this.port}\n` +
            `(Windows) chrome.exe --remote-debugging-port=${this.port}`
        );
      }
      this.browser = await chromium.connectOverCDP(endpoint);
      const contexts = this.browser.contexts();
      this.context = contexts.length ? contexts[0] : await this.browser.newContext();
      this._attached = true;
      return this;
    } catch (err) {
      // Preserve an actionable PaymentError (e.g. the no-debugger message) as-is.
      await this.close();
      if (err instanceof PaymentError) throw err;
      throw new PaymentError(
        `Cannot open Razorpay checkout. Start your browser with ` +
          `--remote-debugging-port=${this.port} before booking, then retry. ` +
          'The booking order already exists; payment initiation has not run. ' +
          'Do not resubmit the booking.'
      );
    }
  }

  /**
   * Release ONLY the Playwright client; never close the user's Chrome or tabs.
   * Mirrors Python __exit__.
   */
  async close() {
    try {
      if (this.browser) await this.browser.close();
    } catch {
      // best-effort; the user owns their Chrome
    } finally {
      this.browser = null;
      this.context = null;
    }
  }

  /** async-dispose support. */
  async [Symbol.asyncDispose]() {
    await this.close();
  }

  /**
   * Make the already-decided payment verdict VISIBLE in the one page the
   * script opened for checkout. This never decides the verdict: the
   * RazorpayCompletion observer alone does, via the getPaymentResponseRazor
   * validation (HTTP 200, status === 'SUCCESS', and a redirectUrl that
   * validates as the Srivani acknowledgement for this order/amount).
   *
   * On CONFIRMED success (snapshot state === 'payment_completion_observed'
   * AND a redirectUrl was returned) the page is navigated to TTD's own
   * acknowledgement, so the operator sees the real result page the way the
   * WLPG/ICICI path already shows it.
   *
   * Otherwise (failure, timeout, error, or an unpromoted/uncertain outcome) a
   * plain local do-not-resubmit screen is rendered in the same page. This
   * never navigates to an acknowledgement and never triggers or suggests a
   * resubmit. The operator's browser and other tabs are left untouched.
   *
   * Best-effort: a browser that is closing / a page already gone must not turn
   * a surfaced verdict into an exception.
   *
   * @param {object|null} page       the single checkout page (may be null)
   * @param {object|null} snapshot   the completion observer's snapshot
   * @param {string|null} redirectUrl the acknowledgement url finalize returned
   * @param {string} ttdOrderId
   * @private
   */
  async _renderResult(page, snapshot, redirectUrl, ttdOrderId) {
    if (!page || (typeof page.isClosed === 'function' && page.isClosed())) return;
    const confirmed =
      snapshot !== null &&
      snapshot.state === 'payment_completion_observed' &&
      typeof redirectUrl === 'string' &&
      redirectUrl;
    try {
      if (confirmed) {
        // Navigate the SAME tab to TTD's acknowledgement (mirrors ICICI/Union).
        await page.goto(redirectUrl, { waitUntil: 'load', timeout: 45000 });
      } else {
        // Failure/uncertain: show the local do-not-resubmit result screen.
        await page.setContent(resultHtml(ttdOrderId), { waitUntil: 'load', timeout: 45000 });
      }
    } catch {
      // Never let making the result visible throw; the verdict already stands.
    }
  }

  /**
   * Drive the script-initiated Razorpay checkout for this order/amount.
   * Implements the Part 1.5 lifecycle. Returns the RazorpayCompletion snapshot
   * (or null if nothing was observed). Mirrors Python run().
   *
   * @param {string} token
   * @param {string} nonce
   * @param {{ orderId:string, amount:string|number, fields:object,
   *           capture?:object|null, onUpdate?:Function|null }} opts
   * @returns {Promise<object|null>}
   */
  async run(token, nonce, { orderId, amount, fields, capture = null, onUpdate = null } = {}) {
    const auth = sessionHeaders(token, nonce);
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
      throw new PaymentError('Missing Razorpay payment fields for checkout.');
    }
    let completion;
    try {
      completion = new RazorpayCompletion(orderId, amount, onUpdate);
    } catch {
      throw new PaymentError('Missing new order/amount for payment observation.');
    }
    // razorpaymentDetails is the consequential POST; build+validate the 14-key
    // body before any request so a bad body fails before the POST.
    const body = razorpayBody(fields, orderId);

    const context = this.context;

    // Collected from the in-page Razorpay handler via the exposed binding.
    const captured = {};

    const resultBinding = (_source, payload) => {
      // First well-formed payload wins; ignore the dismissal marker and
      // anything malformed so a cancelled overlay cannot finalize.
      if (Object.keys(captured).length || !payload || typeof payload !== 'object' || payload.dismissed) {
        return;
      }
      const pid = payload.razorpay_payment_id;
      const oid = payload.razorpay_order_id;
      const sig = payload.razorpay_signature;
      if ([pid, oid, sig].every((v) => typeof v === 'string' && v)) {
        captured.razorpay_payment_id = pid;
        captured.razorpay_order_id = oid;
        captured.razorpay_signature = sig;
      }
    };

    const routeRequest = async (route) => {
      const request = route.request();
      if (isTtd(request.url())) {
        // Same-origin TTD XHR: carry the session auth.
        await route.continue({ headers: { ...request.headers(), ...auth } });
      } else {
        // Never leak the TTD session to Razorpay/gateway or any other host.
        const clean = {};
        for (const [k, v] of Object.entries(request.headers())) {
          if (!['ttd-auth-token', 'x-payment-nonce'].includes(k.toLowerCase())) {
            clean[k] = v;
          }
        }
        await route.continue({ headers: clean });
      }
    };

    const onFinished = (req) => completion.finished(req);

    await context.route('**/*', routeRequest);
    context.on('requestfinished', onFinished);
    // Wire the per-context API capture Python performs (null when capture is
    // disabled -> captureBrowser returns null, no listeners attached).
    const { captureBrowser } = await import('./collectPaymentApi.js');
    const browserCapture = captureBrowser(context, capture);

    let page = null;
    let finalized = false;
    // The acknowledgement redirect getPaymentResponseRazor returned on SUCCESS.
    // Captured only so a CONFIRMED success (per the completion observer, which
    // alone decides the verdict) can be made visible by navigating the page to
    // TTD's own acknowledgement. It is never the success gate itself.
    let finalizeRedirectUrl = null;
    try {
      // 1) Script issues razorpaymentDetails and parses orderid + keyId.
      const { orderid, keyId } = await postRazorpaymentDetails(token, nonce, body);
      const options = checkoutOptions(keyId, orderid, fields, orderId);

      process.stdout.write(
        'Attached to your browser. Opening the HDFC/Razorpay payment page ' +
          'for the order just created.\n'
      );
      process.stdout.write(
        'Complete the payment in the new tab. An HTTP 200 or the overlay ' +
          'opening is NOT settlement; do NOT resubmit the booking.\n'
      );

      // 2) Open a NEW tab in the attached context and load checkout.js.
      page = await context.newPage();
      await page.exposeBinding(RESULT_BINDING, resultBinding);
      await page.setContent(checkoutHtml(options), { waitUntil: 'load', timeout: 45000 });

      // 3) Pump the browser-connected loop until the handler fires, the page
      // closes, the browser disconnects, or completion is already observed.
      while (this.browser.isConnected()) {
        const snap = completion.snapshot();
        if (snap !== null && snap.state === 'payment_completion_observed') break;
        if (Object.keys(captured).length) break;
        if (page.isClosed()) break;
        try {
          await page.waitForTimeout(250);
        } catch {
          if (this.browser.isConnected() && !page.isClosed()) throw new Error('page error');
        }
        completion.publish();
      }

      // 4) On captured handler values, finalize from Node. The
      // RazorpayCompletion hook promotes completion from the request/response.
      if (Object.keys(captured).length) {
        const finBody = finalizeBody(
          fields,
          orderId,
          captured.razorpay_order_id,
          captured.razorpay_payment_id,
          captured.razorpay_signature
        );
        const finData = await postGetPaymentResponseRazor(token, nonce, finBody);
        finalizeRedirectUrl = finData && typeof finData.redirectUrl === 'string' ? finData.redirectUrl : null;
        finalized = true;
        // Give the completion observer the finalize evidence to promote.
        for (let i = 0; i < 8; i++) {
          completion.publish();
          const snap = completion.snapshot();
          if (snap !== null && snap.state === 'payment_completion_observed') break;
          if (!this.browser.isConnected()) break;
          try {
            await page.waitForTimeout(100);
          } catch {
            break;
          }
        }
      } else {
        process.stdout.write(
          'No Razorpay result was captured (the payment page was closed or ' +
            'dismissed). The order already exists; do NOT resubmit the booking.\n'
        );
      }

      // Make the already-decided verdict VISIBLE in the checkout tab: navigate
      // to TTD's acknowledgement on confirmed success, else show the local
      // do-not-resubmit screen. The observer's snapshot is the sole gate.
      await this._renderResult(page, completion.snapshot(), finalizeRedirectUrl, orderId);
    } catch (err) {
      // The finalize/checkout step failed or was uncertain. Still surface a
      // visible failure screen in the checkout tab (never a navigation to an
      // acknowledgement, never a resubmit) before re-raising, so the operator
      // is not left looking at the bare overlay.
      await this._renderResult(page, null, null, orderId);
      // PaymentError / PaymentUncertain already carry an actionable message
      // (do not resubmit the booking); surface them unchanged.
      if (err instanceof PaymentError) throw err;
      throw new PaymentError(
        'Razorpay checkout could not continue (browser closed or detached). ' +
          'Review saved payment evidence and TTD history; do not rerun ' +
          'booking/payment. The order already exists.'
      );
    } finally {
      try {
        context.off('requestfinished', onFinished);
      } catch {
        // best-effort
      }
      if (finalized && !completion.publish({ force: true })) {
        process.stdout.write(
          'Payment evidence remains unsaved; the saved payment state may be ' +
            'stale. Check the order in TTD history.\n'
        );
      } else {
        completion.publish({ force: true });
      }
      try {
        await context.unroute('**/*', routeRequest);
      } catch {
        // best-effort
      }
      if (browserCapture) browserCapture.detach(context);
      // Never close the user's browser/tabs here.
    }
    return completion.snapshot();
  }
}
