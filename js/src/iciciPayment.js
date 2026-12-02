/**
 * TTD payment initiation using the selected bank ID and manual browser checkout.
 *
 * Port of icici_payment.py. Uses node:https directly (never fetch).
 * The shared endpoint is capture-verified for ICICI/UNION; other catalog banks
 * use the same contract but their checkout compatibility remains unverified.
 */

import https from 'node:https';
import { URL } from 'node:url';
import { PaymentError, PaymentUncertain } from './errors.js';
import { applyDnsCache } from './dns.js';
import { bookingAgent } from './http.js';
import { isDebug, logRequest, logResponse, logFailure } from './debug.js';
import { PaymentCompletion } from './paymentConfirmation.js';
import { step, ok } from './log.js';
// Reuse the CDP liveness probe from the Razorpay path rather than duplicating
// it. razorpayPayment.js already imports payment_fields from this module; this
// import only pulls the small, side-effect-free debuggerAlive helper and does
// not create a problematic cycle (ESM resolves the already-initialised binding
// lazily at call time inside start()).
import { debuggerAlive } from './razorpayPayment.js';

const BASE = 'https://tirupatibalaji.ap.gov.in';
const PAYMENT_PATH = '/wlpgpayment/iciciPaymentDetails';
const CHECKOUT_PATH = '/pg/sendWLPGRequest.jsp';

// ---------------------------------------------------------------------------
// UPI ID autofill for the Paytm checkout
// ---------------------------------------------------------------------------

/** A plausible UPI ID (VPA): handle@provider. */
export function validUpi(value) {
  return typeof value === 'string' &&
    /^[A-Za-z0-9._-]{2,256}@[A-Za-z][A-Za-z0-9.-]{1,64}$/.test(value.trim());
}

/** UPI ID with the handle masked for logs, e.g. "sa****86@ybl". */
export function maskUpi(value) {
  const [handle, provider] = String(value).split('@');
  if (!provider) return '****';
  const keep = handle.length > 4 ? `${handle.slice(0, 2)}****${handle.slice(-2)}` : '****';
  return `${keep}@${provider}`;
}

// Inputs that take a UPI ID in Paytm's checkout (any frame).
// Paytm's own box first: it drops its placeholder while focused, so the
// placeholder selectors alone miss it then.
const UPI_INPUT_SELECTORS = [
  '#ptm-upi-input',
  'input.ptm-upi-vpa-input',
  'input[name*="vpa" i]',
  'input[id*="vpa" i]',
  'input[placeholder*="UPI ID" i]',
  'input[placeholder*="VPA" i]',
  'input[aria-label*="UPI ID" i]',
  'input[placeholder*="UPI" i]',
];
// Option labels that reveal the UPI ID box, tried only when no box is visible.
const UPI_OPTION_TEXT = /^\s*(enter upi id|pay (using|via|with) upi id|upi id|bhim upi|upi)\s*$/i;

/**
 * Types the UPI ID into Paytm's checkout when its UPI ID box appears. Never
 * presses Pay or Verify: the user confirms the payment. Fills an empty box
 * only, so a value the user typed is kept, and only `maxFills` times (once by
 * default) so it never refills the box after Pay.
 */
export class UpiAutofill {
  // Paytm may redraw its UPI section shortly after it first appears, which
  // replaces the box with an empty one, so an emptied box is filled again (up
  // to `maxFills` times). Once Pay is pressed, stop() is called and the box is
  // never touched again: Paytm clears it on the next screen, and refilling
  // there interrupts the payment.
  //
  // With `autoPay`, once the box has held the UPI ID for `settleMs`, it presses
  // the "Pay Securely ₹<amount>" button once, only if the amount on the button
  // equals this order's amount. The payment still needs approval in the UPI app.
  constructor(vpa, {
    maxFills = 5, autoPay = false, amount = null, settleMs = 1500,
    write = (s) => process.stdout.write(s),
  } = {}) {
    this.vpa = vpa.trim();
    this.maxFills = maxFills;
    this.autoPay = autoPay;
    this.amount = amount == null ? null : Math.round(Number(amount));
    this.settleMs = settleMs;
    this.write = write;
    this.fills = 0;
    this.lastFillAt = 0;
    this.paid = false;
    this.payWarned = false;
    this.stopped = false;
    this.clickedOption = false;
    this.startedAt = Date.now();
    this.busy = false;
    this.lastTry = 0;
  }

  /** Never fill again (the user pressed Pay or the payment has a result). */
  stop() {
    this.stopped = true;
  }

  /** Run one non-blocking attempt at most every 700 ms. */
  tick(pages) {
    if (this.stopped || this.busy || Date.now() - this.lastTry < 700) return;
    this.busy = true;
    this.lastTry = Date.now();
    this.attempt(pages)
      .catch(() => {})
      .finally(() => { this.busy = false; });
  }

  async attempt(pages) {
    for (const page of pages) {
      if (page.isClosed()) continue;
      for (const frame of page.frames()) {
        if (await this._fillIn(frame)) return true;
      }
    }
    // No UPI box yet: after the checkout has had 3 s to render, select the UPI
    // option once so the box appears.
    if (!this.clickedOption && Date.now() - this.startedAt > 3000) {
      for (const page of pages) {
        if (page.isClosed()) continue;
        for (const frame of page.frames()) {
          if (await this._clickUpiOption(frame)) {
            this.clickedOption = true;
            return false;
          }
        }
      }
    }
    return false;
  }

  async _fillIn(frame) {
    // Note clicks on a Pay button ("Pay Securely ₹…") in this frame; once one
    // happens the autofill stops, even if Paytm's request was not seen.
    const payClicked = await frame.evaluate(() => {
      if (!window.__ttdUpiPayWatch) {
        window.__ttdUpiPayWatch = true;
        document.addEventListener('click', (e) => {
          const b = e.target && e.target.closest && e.target.closest('button, [role="button"], a');
          if (b && /\bpay\b/i.test(b.innerText || '')) window.__ttdUpiPayClicked = true;
        }, true);
      }
      return !!window.__ttdUpiPayClicked;
    }).catch(() => false);
    if (payClicked) {
      this.stop();
      return false;
    }
    for (const selector of UPI_INPUT_SELECTORS) {
      for (const input of await frame.$$(selector)) {
        try {
          if (!(await input.isVisible()) || !(await input.isEditable())) continue;
          const value = (await input.inputValue()).trim();
          if (value) {
            // Our UPI ID is in place and has stayed there: press Pay.
            if (value === this.vpa && this.fills > 0 && this.autoPay &&
                Date.now() - this.lastFillAt >= this.settleMs) {
              return this._pressPay(frame);
            }
            if (value === this.vpa && this.fills > 0) return true;
            continue; // a value the user typed is kept
          }
          if (this.stopped || this.fills >= this.maxFills) return false;
          // Type it key by key: Paytm (Preact) only keeps what arrives as key
          // presses; a direct value set is wiped on its next redraw. Paytm
          // redraws on every key and can drop one typed too fast, so type at a
          // human pace and check the result; clear and retype if it differs.
          await input.click({ timeout: 2000 });
          const typed = await this._typeChecked(input);
          this.fills += 1;
          if (typed !== this.vpa) {
            this.write('UPI ID could not be typed correctly in the checkout; type it yourself and press Pay.\n');
            this.stop();
            return true;
          }
          this.lastFillAt = Date.now();
          if (this.fills === 1) {
            this.write(
              this.autoPay
                ? `UPI ID ${maskUpi(this.vpa)} filled in the checkout. Pressing Pay Securely next.\n`
                : `UPI ID ${maskUpi(this.vpa)} filled in the checkout. Check it and press Pay.\n`
            );
          }
          return true;
        } catch {
          // element detached while checking; try the next one
        }
      }
    }
    return false;
  }

  /**
   * Type the UPI ID one key at a time, reading the box after each key. A key
   * Paytm dropped (it redraws while starting up) is typed again; a wrong
   * character is removed with Backspace. The ID is typed once, not retyped
   * from scratch. Returns the final box text.
   */
  async _typeChecked(input) {
    const target = this.vpa;
    let value = '';
    for (let steps = 0; steps < target.length * 4; steps += 1) {
      value = await input.inputValue();
      if (value === target) break;
      if (!target.startsWith(value)) {
        await input.press('End');
        await input.press('Backspace');
      } else {
        await input.press(target[value.length] === ' ' ? 'Space' : target[value.length]);
      }
      await new Promise((r) => setTimeout(r, 35));
    }
    await new Promise((r) => setTimeout(r, 250));
    return (await input.inputValue()).trim();
  }

  /** Empty the box with key presses (Paytm ignores a direct value change). */
  async _clearBox(input) {
    await input.click({ timeout: 2000 });
    await input.press('End');
    for (let i = (await input.inputValue()).length; i > 0; i -= 1) {
      await input.press('Backspace', { delay: 30 });
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  /** Press "Pay Securely ₹<amount>" once, after checking the amount on it. */
  async _pressPay(frame) {
    if (this.paid || this.stopped) return true;
    for (const button of await frame.$$('button, [role="button"]')) {
      try {
        const text = ((await button.innerText()) || '').replace(/\s+/g, ' ').trim();
        if (!/^pay securely\b/i.test(text) || !(await button.isVisible())) continue;
        if (!(await button.isEnabled())) return true; // not ready yet; try again later
        const shown = Number((text.match(/[\d,]+(\.\d+)?/) || [''])[0].replace(/,/g, ''));
        if (this.amount !== null && Math.round(shown) !== this.amount) {
          if (!this.payWarned) {
            this.write(
              `Pay button shows INR ${text.replace(/^pay securely\s*₹?\s*/i, '')}, not INR ${this.amount}; ` +
              'not pressed. Check the amount and press Pay yourself.\n'
            );
            this.payWarned = true;
          }
          this.stop();
          return true;
        }
        this.paid = true;
        this.stop();
        await button.click({ timeout: 2000 });
        this.write(
          `Pressed Pay Securely for INR ${this.amount ?? shown}. ` +
          'Approve the payment in your UPI app.\n'
        );
        return true;
      } catch {
        // button detached or not clickable; try the next one
      }
    }
    return true;
  }

  async _clickUpiOption(frame) {
    const candidates = await frame.$$('li, button, a, label, [role="tab"], [role="button"], div, span');
    for (const el of candidates.slice(0, 2000)) {
      try {
        const text = await el.evaluate((n) => (n.children.length <= 3 ? n.innerText || '' : ''));
        if (!UPI_OPTION_TEXT.test(text) || !(await el.isVisible())) continue;
        await el.click({ timeout: 1000 });
        return true;
      } catch {
        // not clickable; keep looking
      }
    }
    return false;
  }
}

// ---------------------------------------------------------------------------
// payment_fields — ported verbatim from icici_payment.py
// ---------------------------------------------------------------------------

/**
 * Build all payment POST fields except orderId, before booking, from live
 * prerequisites.
 *
 * @param {object} profile   TTD account profile response
 * @param {object} trusts    TTD trust catalog response
 * @param {object} booking   Booking payload (must include userId, totalAmount)
 * @param {object} config    srivani-config.json object
 * @param {object} bank      Resolved bank object { pgId, paymentGatewayName }
 * @returns {object}
 */
export function payment_fields(profile, trusts, booking, config, bank) {
  const gateway = text(config.payment_gateway ?? 'ICICI', 'payment_gateway').toUpperCase();
  const pgId = bank.pgId;
  if (bank.paymentGatewayName !== gateway || typeof pgId !== 'number' || !Number.isInteger(pgId) || pgId <= 0) {
    throw new PaymentError('Payment gateway does not match the resolved TTD bank.');
  }
  const options = config.icici_payment ?? {};
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new PaymentError('icici_payment must be an object.');
  }
  if (String(profile.userId) !== String(booking.userId)) {
    throw new PaymentError('Payment profile does not match the booking account.');
  }
  const records = Array.isArray(trusts?.trusts) ? trusts.trusts : [];
  const trust = records.find(
    (t) => t !== null && typeof t === 'object' && String(t.trustId) === '23'
  );
  if (!trust || trust.activeFlag !== 1 || !String(trust.trustName || '').toUpperCase().includes('SRIVANI')) {
    throw new PaymentError('The live catalog does not contain the active SRIVANI trust (23).');
  }
  const amount = booking.totalAmount;
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new PaymentError('Invalid booking total for payment.');
  }
  const lastName = profile.userLastName ?? null;
  if (lastName !== null && typeof lastName !== 'string') {
    throw new PaymentError('Unexpected profile last-name type.');
  }
  const address = options.address ?? '';
  if (typeof address !== 'string') {
    throw new PaymentError('icici_payment.address must be a string.');
  }
  return {
    firstName: text(profile.userFirstName, 'profile first name'),
    lastName,
    pgId: String(pgId),
    // The captured payment field is literally "a", not the account's ID.
    // Its server-side semantics remain unknown; keep the observed value
    // explicit and overridable rather than substituting a guessed account ID.
    userId: text(options.user_id ?? 'a', 'icici_payment.user_id'),
    email: text(profile.userEmail, 'profile email'),
    amount,
    currency: 'INR',
    behalf: '',
    modName: 'EDON',
    mobileNumber: text(profile.userPhoneMobile, 'profile mobile number'),
    address,
    trustId: '23',
    trustName: trust.trustName,
  };
}

/**
 * Validate and return a required non-empty string field.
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

// ---------------------------------------------------------------------------
// checkout_url
// ---------------------------------------------------------------------------

/**
 * Accept only the precise same-origin handoff observed in the HAR.
 * Control-char threshold here is <= 32 (different from safe_url's < 32).
 *
 * @param {string} location  Value from the 302 Location header
 * @returns {string}         Validated absolute checkout URL
 * @throws {PaymentUncertain}  On any validation failure
 */
export function checkout_url(location) {
  try {
    if (typeof location !== 'string' || !location || location.length > 16384) throw new Error();
    // checkout_url uses <= 32 (not < 32 — these thresholds differ intentionally).
    if (Array.from(location).some((c) => c.charCodeAt(0) <= 32) || location.includes('\\')) {
      throw new Error();
    }
    const base = BASE + PAYMENT_PATH;
    const url = new URL(location, base);
    if (
      url.protocol !== 'https:' ||
      url.hostname !== 'tirupatibalaji.ap.gov.in' ||
      url.pathname !== CHECKOUT_PATH ||
      url.hash
    ) {
      throw new Error();
    }
    // Exactly one 'payload' query param with a non-blank value; max_num_fields=5.
    const params = new URLSearchParams(url.search);
    const keys = [];
    for (const [k] of params.entries()) {
      keys.push(k);
      if (keys.length > 5) throw new Error();
    }
    if (keys.length === 0) throw new Error();
    // Check exactly the key set is {'payload'}.
    const keySet = new Set(keys);
    if (keySet.size !== 1 || !keySet.has('payload')) throw new Error();
    const payloadValues = params.getAll('payload');
    if (payloadValues.length !== 1 || !payloadValues[0].trim()) throw new Error();
    return url.href;
  } catch {
    throw new PaymentUncertain(
      'Unexpected checkout redirect; no URL opened. Check the order on TTD.'
    );
  }
}

// ---------------------------------------------------------------------------
// session_headers
// ---------------------------------------------------------------------------

/**
 * Build session headers for the payment POST.
 * @param {string} token
 * @param {string} nonce
 * @returns {Record<string,string>}
 */
function session_headers(token, nonce) {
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

// ---------------------------------------------------------------------------
// initiate
// ---------------------------------------------------------------------------

/**
 * Make one POST to the payment endpoint; never follow redirects.
 * Returns the validated checkout URL from the 302 Location header.
 *
 * MUST-FIX #3: In Python, urllib.request raises HTTPError on 302 because the
 * default redirect handler raises it when no Location or redirect limit
 * reached; with a NoRedirect opener that disables redirect handling, urllib
 * raises HTTPError on every non-2xx including 302. node:https never raises on
 * 302 — the status is delivered as a normal response — so we need only a
 * single branch (status === 302) rather than the two separate code paths
 * (try-with-response and except-HTTPError) that Python requires.
 *
 * @param {string} token
 * @param {string} nonce
 * @param {object} body    Payment fields object
 * @param {number} [timeout]  Seconds (default 50)
 * @returns {Promise<string>}  Validated checkout URL
 */
export async function initiate(token, nonce, body, timeout = 50) {
  const headers = {
    ...session_headers(token, nonce),
    'Content-Type': 'application/json',
    Accept: 'application/json, text/plain, */*',
    'Cache-Control': 'no-store',
  };

  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  const url = BASE + PAYMENT_PATH;

  let res;
  try {
    res = await _httpsPost(url, headers, payload, timeout * 1000);
  } catch (err) {
    // Connection failure or timeout — the POST outcome is unknown.
    throw new PaymentUncertain(
      'Payment initiation result is unknown; no retry was made. Check the order on TTD.'
    );
  }

  // MUST-FIX #3: Python urllib raises HTTPError on 302 because urllib's default
  // redirect handler raises HTTPError when the redirect limit is exceeded or
  // no redirect handler is installed (NoRedirect returns None). node:https
  // never raises on HTTP status codes; every response — including 302 — is
  // delivered through the normal response callback with res.statusCode. This
  // means we need only ONE branch here (status === 302) rather than the two
  // branches in the Python source (the `with opener.open(...)` path for 2xx
  // and the `except urllib.error.HTTPError` path for 302/other).
  if (res.status === 302) {
    const location = res.headers['location'] || '';
    return checkout_url(location);
  }

  throw new PaymentUncertain(
    'Payment returned an unexpected response instead of a 302 handoff. ' +
      'Check TTD before taking further action.'
  );
}

// ---------------------------------------------------------------------------
// Internal HTTPS helper (no redirect following)
// ---------------------------------------------------------------------------

/**
 * One HTTPS POST, no redirect following. Returns { status, headers, body }.
 * Rejects on timeout or connection error.
 * @private
 */
function _httpsPost(url, headers, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const options = {
      method: 'POST',
      hostname: parsed.hostname,
      port: parsed.port || 443,
      path: parsed.pathname + parsed.search,
      headers,
      // Same keep-alive pool as the booking POST: reuse already-handshaked
      // sockets instead of opening a new TLS connection during checkout.
      agent: bookingAgent,
    };
    applyDnsCache(options);

    const started = Date.now();
    if (isDebug()) {
      logRequest({ method: 'POST', url, connectHost: options.hostname, connectPort: options.port, headers, body });
    }

    const req = https.request(options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const bodyBuf = Buffer.concat(chunks);
        if (isDebug()) {
          logResponse({ method: 'POST', url, status: res.statusCode, headers: res.headers, body: bodyBuf, elapsedMs: Date.now() - started });
        }
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: bodyBuf,
        });
      });
      res.on('error', (err) => {
        if (isDebug()) logFailure({ method: 'POST', url, kind: 'connect', error: err.message, elapsedMs: Date.now() - started });
        reject(err);
      });
    });

    req.on('socket', (socket) => {
      if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      if (isDebug()) logFailure({ method: 'POST', url, kind: 'timeout', elapsedMs: Date.now() - started });
      reject(new Error('timeout'));
    });

    req.on('error', (err) => {
      if (isDebug()) logFailure({ method: 'POST', url, kind: 'connect', error: err.message, elapsedMs: Date.now() - started });
      reject(err);
    });

    req.write(body);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// CheckoutBrowser — Playwright-driven authenticated checkout + observation
// ---------------------------------------------------------------------------

/**
 * Attach to the user's already-running debug Chrome after order creation, open
 * the authenticated TTD checkout in a NEW TAB, and keep it open for manual
 * payment while observing the Paytm gateway poll and the TTD acknowledgement
 * redirect.
 *
 * Mirrors RazorpayCheckoutBrowser's attach lifecycle: it connects over CDP to
 * the user's Chrome (never self-launches a separate window/profile) and reuses
 * the existing context so the checkout appears as a new tab. The user must
 * start their browser with --remote-debugging-port=<port> (default 9333) before
 * booking; if no debugger is reachable, start() fails with a clear, actionable
 * error instead of launching a window.
 *
 * The authenticated GET is confined to the exact TTD checkout URL via
 * route.fetch() with redirects disabled; session headers are never attached to
 * any other request (especially gateway requests).
 *
 * open() resolves with the final PaymentCompletion snapshot (the object that
 * carries state + the confirmation block written to srivani-payment.json),
 * or null when no order/amount was supplied for observation.
 */
export class CheckoutBrowser {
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
    this.page = null;
  }

  /**
   * Attach over CDP to the user's running debug Chrome and open a NEW TAB in
   * the existing context. Mirrors RazorpayCheckoutBrowser.start(): it probes
   * the debugger for liveness, connects (never self-launches), and reuses the
   * first existing context (creating one only if none exists).
   */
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
      this.page = await this.context.newPage();
      return this;
    } catch (err) {
      // Preserve an actionable PaymentError (e.g. the no-debugger message) as-is.
      await this.close();
      if (err instanceof PaymentError) throw err;
      throw new PaymentError(
        `Cannot open the checkout tab. Start your browser with ` +
          `--remote-debugging-port=${this.port} before booking, then retry. ` +
          'The booking order already exists; payment initiation has not run. ' +
          'Do not resubmit the booking.'
      );
    }
  }

  /**
   * Release ONLY the Playwright client; never close the user's Chrome or tabs.
   * We are attached over CDP (we own no browser process), so teardown is
   * best-effort and leaves the payment tab open for manual payment. Mirrors
   * RazorpayCheckoutBrowser.close().
   */
  async close() {
    try {
      if (this.browser) await this.browser.close();
    } catch {
      // best-effort; the user owns their Chrome
    } finally {
      this.browser = null;
      this.context = null;
      this.page = null;
    }
  }

  /** async-dispose support so callers can use `finally { await b.close() }`. */
  async [Symbol.asyncDispose]() {
    await this.close();
  }

  /**
   * Load the authenticated checkout and keep the browser open until the user
   * closes all checkout tabs, observing completion throughout.
   *
   * @param {string} rawUrl   the checkout paymentUrl
   * @param {string} token    ttd-auth-token
   * @param {string} nonce    x-payment-nonce
   * @param {{order_id?:string, amount?:string|number}} [ids]
   * @param {Function|null} [onUpdate]  called with each completion snapshot
   * @returns {Promise<object|null>}  final completion snapshot or null
   */
  async open(rawUrl, token, nonce, ids = {}, onUpdate = null, capture = null) {
    if (!this.context) await this.start();

    const url = checkout_url(rawUrl);
    // Surface the resolved UNION/ICICI (WLPG) checkout URL in the terminal so
    // the user can see/copy it even before the tab finishes loading (or if it
    // fails to load). This is the authenticated sendWLPGRequest.jsp URL the
    // engine opens in the new tab.
    step('UNION/ICICI payment checkout URL:');
    ok(url);
    const auth = session_headers(token, nonce);
    const { order_id = null, amount = null, upi_vpa = null, upi_auto_pay = true } = ids || {};
    let upi = null;
    if (upi_vpa && validUpi(upi_vpa)) {
      upi = new UpiAutofill(upi_vpa, { autoPay: upi_auto_pay !== false, amount });
    } else if (upi_vpa) {
      process.stdout.write('UPI ID in the sheet does not look like name@bank; not filled automatically.\n');
    }

    let completion = null;
    if (order_id !== null || amount !== null) {
      try {
        completion = new PaymentCompletion(order_id, amount, onUpdate);
      } catch {
        throw new PaymentError('Missing new order/amount for payment observation.');
      }
    }

    const errors = [];
    let loaded = false;

    // Route all requests. Only the exact checkout GET gets the session headers,
    // confined via fetch() with redirects disabled so credentials never travel
    // onto a redirect or to a gateway origin.
    await this.context.route('**/*', async (route) => {
      const request = route.request();
      if (request.url() === url && request.method() === 'GET') {
        try {
          const response = await route.fetch({
            headers: { ...request.headers(), ...auth },
            maxRedirects: 0,
          });
          const contentType = response.headers()['content-type'] || '';
          if (response.status() !== 200 || !contentType.includes('text/html')) {
            errors.push('TTD checkout did not return its HTML page.');
            await route.abort();
            return;
          }
          await route.fulfill({ response });
          loaded = true;
        } catch {
          errors.push('Authenticated checkout could not load; no payment POST was repeated.');
          try {
            await route.abort();
          } catch {
            // route may already be handled
          }
        }
      } else {
        // Strip any session headers from every non-checkout request.
        const clean = {};
        for (const [k, v] of Object.entries(request.headers())) {
          if (!['ttd-auth-token', 'x-payment-nonce'].includes(k.toLowerCase())) {
            clean[k] = v;
          }
        }
        await route.continue({ headers: clean });
      }
    });

    const onFinished = completion ? (req) => completion.finished(req) : null;
    if (onFinished) this.context.on('requestfinished', onFinished);
    // Record the checkout's gateway traffic in the run's API capture (null
    // when capture is disabled), so the real payment endpoints are on file.
    const { captureBrowser } = await import('./collectPaymentApi.js');
    const browserCapture = captureBrowser(this.context, capture);
    // Pressing Pay makes Paytm validate the UPI ID and start the transaction;
    // from then on the autofill must leave the box alone.
    const onPaytmRequest = upi
      ? (req) => {
          if (/\/theia\/api\/v\d+\/(vpa\/validate|processTransaction)\b/.test(req.url())) upi.stop();
        }
      : null;
    if (onPaytmRequest) this.context.on('request', onPaytmRequest);

    // We now attach to the user's EXISTING context, which may already hold
    // unrelated tabs, so the pump can no longer wait on this.context.pages().
    // Track only the tabs this checkout owns -- the page we opened plus any
    // popup it spawns (e.g. the gateway window) -- so "pump until pages close"
    // still means "until the user closes the checkout", not "until the user
    // closes their whole browser".
    const checkoutPages = new Set([this.page]);
    const trackPopup = (popup) => {
      checkoutPages.add(popup);
      popup.on('popup', trackPopup);
    };
    this.page.on('popup', trackPopup);
    const livePages = () =>
      [...checkoutPages].filter((p) => !p.isClosed());

    try {
      await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      if (errors.length || !loaded) {
        throw new PaymentError('Authenticated checkout could not load.');
      }
      step('TTD checkout loaded. Complete payment manually in this browser.');
      if (completion) {
        ok('Payment completion is observed automatically. Close all checkout tabs when finished.');
      } else {
        ok('Close all checkout tabs when finished, then check payment in TTD history.');
      }

      // Pump events until the browser disconnects, all checkout tabs close, or
      // the payment has a final result (completed or failed).
      const finalState = () => {
        const snap = completion ? completion.snapshot() : null;
        return snap && ['payment_completion_observed', 'payment_failed'].includes(snap.state)
          ? snap.state
          : null;
      };
      while (this.browser.isConnected() && livePages().length > 0 && !finalState()) {
        const waitingPage = livePages()[0];
        try {
          await waitingPage.waitForTimeout(250);
        } catch {
          // A closing opener page is normal when checkout spawns a popup;
          // keep pumping on remaining pages, but re-raise a real error from a
          // page that is still open.
          if (
            this.browser.isConnected() &&
            livePages().includes(waitingPage) &&
            !waitingPage.isClosed()
          ) {
            throw new PaymentError('Checkout browser page error.');
          }
        }
        if (completion) completion.publish();
        if (upi) upi.tick(livePages());
      }
      if (finalState() === 'payment_completion_observed') {
        process.stdout.write(
          'Payment confirmed; stopped watching the checkout. The tab is left open; close it when done.\n'
        );
      } else if (finalState() === 'payment_failed') {
        process.stdout.write(
          'Payment failed; stopped watching the checkout. The tab is left open; close it when done.\n'
        );
      }
    } catch {
      throw new PaymentError(
        'Checkout browser closed or could not continue. Review saved payment evidence and ' +
          'TTD history; do not rerun booking/payment to reopen the page.'
      );
    } finally {
      if (browserCapture) browserCapture.detach(this.context);
      if (onPaytmRequest) this.context.off('request', onPaytmRequest);
      if (upi) upi.stop();
      if (onFinished) {
        this.context.off('requestfinished', onFinished);
        if (!completion.publish({ force: true })) {
          process.stdout.write(
            'Payment evidence remains unsaved; the saved payment state may be stale. ' +
              'Check the order in TTD history.\n'
          );
        }
      }
    }

    return completion ? completion.snapshot() : null;
  }
}
