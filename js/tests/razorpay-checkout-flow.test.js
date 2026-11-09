/**
 * Mocked Option B open-checkout + finalize flow for RazorpayCheckoutBrowser.run.
 *
 * Everything is mocked with plain objects: no live tirupatibalaji.ap.gov.in or
 * checkout.razorpay.com calls, no real browser, no chromium.launch /
 * connectOverCDP. The TTD POSTs are intercepted at the node:https layer
 * (t.mock.method(https,'request', ...)) so razorpaymentDetails and
 * getPaymentResponseRazor never touch the network. Playwright context/page/
 * browser are fakes.
 *
 * Covered:
 *   (a) razorpaymentDetails is POSTed with the 14-key body -> {orderid, keyId};
 *   (b) the exposed binding is invoked with the three razorpay_* handler values;
 *   (c) getPaymentResponseRazor is POSTed with the 16-key finalize body;
 *   (d) a {status:SUCCESS, redirectUrl:<valid ack>} finalize request+response
 *       promotes RazorpayCompletion to payment_completion_observed;
 *   (e) a {dismissed:true} payload does NOT finalize;
 *   (f) the TTD session headers are injected only same-origin and stripped on a
 *       Razorpay-host request (route handler exercised with a fake route);
 *   (g) a missing debugger makes start() throw an actionable PaymentError
 *       WITHOUT self-launching;
 *   (h) a fake RunCapture is wired after the observer (four context.on capture
 *       listeners) and detached in finally (context.off for each); capture:null
 *       wires NO capture listeners;
 *   (i) a focused BrowserCapture.detach unit test (idempotent).
 *
 * Mirrors retry/razorpay_payment.py and retry/collect_payment_api.py.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import {
  RazorpayCheckoutBrowser,
  RESULT_BINDING,
  RAZORPAY_BODY_KEYS,
  FINALIZE_BODY_KEYS,
  resultHtml,
} from '../src/razorpayPayment.js';
import { BrowserCapture, captureBrowser } from '../src/collectPaymentApi.js';
import { PaymentError } from '../src/errors.js';

const TTD = 'https://tirupatibalaji.ap.gov.in';
const ORDER_ID = 'TTD-ORDER-0001';
const RUPEES = 1500;
const RZP_ORDER = 'order_RAZORPAY123';
const KEY_ID = 'rzp_live_KEY';
const RZP_PAYMENT = 'pay_RAZORPAY456';
const RZP_SIGNATURE = 'sig_abc123';
const TOKEN = 'ttd-token';
const NONCE = 'payment-nonce';

function makeFields(overrides = {}) {
  return {
    amount: RUPEES,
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

/** The acknowledgement redirect the finalize response returns. */
function ackUrl() {
  return `${TTD}/index.html#/acknowledgement_Srivani_currentday/${ORDER_ID}/${RUPEES}`;
}

/**
 * Install a fake node:https.request that answers the two TTD POST endpoints
 * from memory. Records every POSTed body keyed by path. Returns the recorder.
 */
function mockHttps(t, { finalizeStatus = 200, finalizeBodyJson = null } = {}) {
  const posted = {}; // path -> parsed JSON body
  t.mock.method(https, 'request', (options, cb) => {
    const chunks = [];
    const res = new EventEmitter();
    res.statusCode = 200;
    res.headers = { 'content-type': 'application/json' };

    const req = {
      setTimeout() {},
      on() { return req; },
      write(buf) { chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(buf)); },
      end() {
        // Parse the request body we just "sent".
        const bodyText = Buffer.concat(chunks).toString('utf8');
        try { posted[options.path] = JSON.parse(bodyText); } catch { posted[options.path] = bodyText; }

        let payload;
        if (options.path === '/wlpgpayment/razorpaymentDetails') {
          payload = JSON.stringify({ orderid: RZP_ORDER, keyId: KEY_ID });
        } else if (options.path === '/wlpgpayment/getPaymentResponseRazor') {
          res.statusCode = finalizeStatus;
          payload = finalizeBodyJson !== null
            ? finalizeBodyJson
            : JSON.stringify({ status: 'SUCCESS', redirectUrl: ackUrl() });
        } else {
          payload = '{}';
        }
        // Deliver asynchronously, as a real response would.
        setImmediate(() => {
          cb(res);
          res.emit('data', Buffer.from(payload, 'utf8'));
          res.emit('end');
        });
      },
      destroy() {},
    };
    return req;
  });
  return posted;
}

/** A fake Playwright Request representing the TTD finalize POST. */
function fakeFinalizeRequest(requestBody) {
  const response = {
    status: () => 200,
    headers: () => ({ 'content-length': '64', 'content-type': 'application/json' }),
    body: async () => Buffer.from(JSON.stringify({ status: 'SUCCESS', redirectUrl: ackUrl() }), 'utf8'),
  };
  return {
    method: () => 'POST',
    url: () => TTD + '/wlpgpayment/getPaymentResponseRazor',
    postData: () => requestBody,
    response: async () => response,
  };
}

/**
 * Build a fake Playwright context/page/browser that drives run() through a
 * successful (or dismissed) checkout. `handlerPayload` is what the in-page
 * Razorpay handler hands back to the exposed binding.
 */
function fakeBrowserStack({ handlerPayload }) {
  const listeners = new Map(); // event -> [handlers]
  const offCalls = [];         // [event, handler]
  let binding = null;          // the exposed RESULT_BINDING callback
  let step = 0;

  const page = {
    _closed: false,
    _gotos: [],       // URLs navigated to via page.goto()
    _contents: [],    // HTML set via page.setContent() (after the initial overlay)
    _setContentCount: 0,
    async exposeBinding(name, fn) {
      assert.equal(name, RESULT_BINDING, 'the binding name must be the pinned constant');
      binding = fn;
    },
    async setContent(html) {
      this._setContentCount += 1;
      // The first setContent is the Razorpay overlay; later ones are the
      // local result screen.
      if (this._setContentCount > 1) this._contents.push(html);
    },
    async goto(url) { this._gotos.push(url); },
    isClosed() { return this._closed; },
    async waitForTimeout() {
      step += 1;
      if (step === 1) {
        // The user "pays": the in-page handler calls our binding.
        if (binding) binding({ frame: null }, handlerPayload);
      } else if (step >= 2) {
        // After the finalize POST, surface the finalize request so the
        // RazorpayCompletion requestfinished hook can promote completion.
        const reqBody = JSON.stringify({
          orderId: ORDER_ID,
          amount: RUPEES,
          razorpay_order_id: RZP_ORDER,
          razorpay_payment_id: RZP_PAYMENT,
          razorpay_signature: RZP_SIGNATURE,
        });
        const req = fakeFinalizeRequest(reqBody);
        for (const h of listeners.get('requestfinished') || []) {
          await h(req);
        }
      }
    },
  };

  const context = {
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(handler);
    },
    off(event, handler) {
      offCalls.push([event, handler]);
      const arr = listeners.get(event) || [];
      const i = arr.indexOf(handler);
      if (i >= 0) arr.splice(i, 1);
    },
    async route() {},
    async unroute() {},
    async newPage() { return page; },
    // The code now reuses the first existing tab via context.pages()[0]
    // instead of opening a new page, so the mock must expose it.
    pages() { return [page]; },
  };

  const browser = {
    _connected: true,
    _closeCount: 0,
    isConnected() { return this._connected; },
    async close() { this._closeCount += 1; this._connected = false; },
  };

  return { context, page, browser, listeners, offCalls, getBinding: () => binding };
}

/** Construct a driver with its context/browser pre-attached (skip start()). */
function attachedDriver(stack) {
  const driver = new RazorpayCheckoutBrowser(null, { remoteDebuggingPort: 9333 });
  driver.browser = stack.browser;
  driver.context = stack.context;
  driver._attached = true;
  return driver;
}

// ---------------------------------------------------------------------------
// (a)-(d),(h) happy path
// ---------------------------------------------------------------------------

test('run() POSTs the 14-key body, finalizes with the 16-key body, and promotes completion', async (t) => {
  const posted = mockHttps(t);
  const stack = fakeBrowserStack({
    handlerPayload: {
      razorpay_payment_id: RZP_PAYMENT,
      razorpay_order_id: RZP_ORDER,
      razorpay_signature: RZP_SIGNATURE,
    },
  });
  const driver = attachedDriver(stack);

  // A fake RunCapture: capture_browser must wire four listeners after the
  // observer. BrowserCapture only reads capture.safely; stub it minimally.
  const capture = { safely() { return null; } };

  const snap = await driver.run(TOKEN, NONCE, {
    orderId: ORDER_ID,
    amount: RUPEES,
    fields: makeFields(),
    capture,
  });

  // (a) 14-key razorpaymentDetails body.
  const razBody = posted['/wlpgpayment/razorpaymentDetails'];
  assert.ok(razBody, 'razorpaymentDetails must have been POSTed');
  assert.deepEqual(new Set(Object.keys(razBody)), RAZORPAY_BODY_KEYS, '14-key body');

  // (c) 16-key finalize body with razorpay_order_id = the orderid we returned.
  const finBody = posted['/wlpgpayment/getPaymentResponseRazor'];
  assert.ok(finBody, 'getPaymentResponseRazor must have been POSTed');
  assert.deepEqual(new Set(Object.keys(finBody)), FINALIZE_BODY_KEYS, '16-key body');
  assert.equal(finBody.razorpay_order_id, RZP_ORDER);
  assert.equal('userId' in finBody, false, 'userId dropped in finalize body');

  // (d) completion promoted.
  assert.notEqual(snap, null, 'run() must return a completion snapshot');
  assert.equal(snap.state, 'payment_completion_observed');
  assert.equal(snap.confirmation.gateway, 'Razorpay');

  // (h) the four capture listeners were attached and all detached in finally.
  const captureEvents = ['request', 'response', 'requestfinished', 'requestfailed'];
  for (const ev of captureEvents) {
    assert.ok(
      stack.offCalls.some(([e]) => e === ev),
      `capture listener for '${ev}' must be detached in finally`
    );
  }
});

// ---------------------------------------------------------------------------
// (e) dismissal does not finalize
// ---------------------------------------------------------------------------

test('a {dismissed:true} payload does NOT finalize or promote', async (t) => {
  const posted = mockHttps(t);
  const stack = fakeBrowserStack({ handlerPayload: { dismissed: true } });
  // Replace the page pump: deliver the dismissal to the binding, then close the
  // page so the loop ends. A dismissed overlay never produces a finalize XHR,
  // so no requestfinished event is emitted here.
  let pumps = 0;
  const binding = stack.getBinding;
  stack.page.waitForTimeout = async () => {
    pumps += 1;
    if (pumps === 1) {
      const fn = binding();
      if (fn) fn({ frame: null }, { dismissed: true });
    } else {
      stack.page._closed = true;
    }
  };
  const driver = attachedDriver(stack);

  const snap = await driver.run(TOKEN, NONCE, { orderId: ORDER_ID, amount: RUPEES, fields: makeFields() });

  assert.equal(posted['/wlpgpayment/razorpaymentDetails'] !== undefined, true, 'razorpaymentDetails still runs');
  assert.equal(posted['/wlpgpayment/getPaymentResponseRazor'], undefined, 'finalize must NOT be POSTed after a dismissal');
  assert.equal(snap, null, 'no completion for a dismissed overlay');
});

// ---------------------------------------------------------------------------
// (f) auth-header scoping in the route handler
// ---------------------------------------------------------------------------

test('route handler injects TTD session headers same-origin and strips them off-origin', async (t) => {
  mockHttps(t);
  const stack = fakeBrowserStack({
    handlerPayload: {
      razorpay_payment_id: RZP_PAYMENT,
      razorpay_order_id: RZP_ORDER,
      razorpay_signature: RZP_SIGNATURE,
    },
  });

  // Capture the route handler run() installs.
  let routeHandler = null;
  stack.context.route = async (_glob, handler) => { routeHandler = handler; };

  const driver = attachedDriver(stack);
  // Kick off run() but we only need the route handler registered; let it finish.
  await driver.run(TOKEN, NONCE, { orderId: ORDER_ID, amount: RUPEES, fields: makeFields() });
  assert.ok(routeHandler, 'run() must install a context route handler');

  // Same-origin TTD request: auth headers injected.
  let ttdContinued = null;
  await routeHandler({
    request: () => ({ url: () => TTD + '/dms/continue', headers: () => ({ accept: 'application/json' }) }),
    continue: async (opts) => { ttdContinued = opts; },
  });
  assert.equal(ttdContinued.headers['ttd-auth-token'], TOKEN, 'same-origin: token injected');
  assert.equal(ttdContinued.headers['x-payment-nonce'], NONCE, 'same-origin: nonce injected');

  // Off-origin Razorpay request: auth headers stripped.
  let rzpContinued = null;
  await routeHandler({
    request: () => ({
      url: () => 'https://checkout.razorpay.com/v1/checkout.js',
      headers: () => ({ 'ttd-auth-token': TOKEN, 'x-payment-nonce': NONCE, accept: '*/*' }),
    }),
    continue: async (opts) => { rzpContinued = opts; },
  });
  assert.equal('ttd-auth-token' in rzpContinued.headers, false, 'off-origin: token stripped');
  assert.equal('x-payment-nonce' in rzpContinued.headers, false, 'off-origin: nonce stripped');
  assert.equal(rzpContinued.headers.accept, '*/*', 'off-origin: unrelated headers preserved');
});

// ---------------------------------------------------------------------------
// (g) missing debugger -> actionable PaymentError, never self-launches
// ---------------------------------------------------------------------------

test('start() throws an actionable PaymentError when no debugger is reachable', async () => {
  // Port 1 has no CDP endpoint; debuggerAlive() GET fails fast. start() must
  // throw PaymentError and never fall back to launching a browser.
  const driver = new RazorpayCheckoutBrowser(null, { remoteDebuggingPort: 1 });
  await assert.rejects(
    () => driver.start(),
    (err) => {
      assert.ok(err instanceof PaymentError, 'must be a PaymentError');
      assert.match(err.message, /remote debugging/i);
      assert.match(err.message, /do NOT resubmit|do not resubmit/i);
      return true;
    }
  );
  assert.equal(driver.browser, null, 'no browser was launched/attached');
});

// ---------------------------------------------------------------------------
// (h) capture:null wires NO listeners
// ---------------------------------------------------------------------------

test('capture:null wires no capture listeners (captureBrowser returns null)', async (t) => {
  mockHttps(t);
  const stack = fakeBrowserStack({
    handlerPayload: {
      razorpay_payment_id: RZP_PAYMENT,
      razorpay_order_id: RZP_ORDER,
      razorpay_signature: RZP_SIGNATURE,
    },
  });
  const driver = attachedDriver(stack);

  await driver.run(TOKEN, NONCE, { orderId: ORDER_ID, amount: RUPEES, fields: makeFields(), capture: null });

  // Only the single RazorpayCompletion 'requestfinished' listener should have
  // been registered — none of the four BrowserCapture listeners.
  const requestfinishedCount = (stack.listeners.get('requestfinished') || []).length
    + stack.offCalls.filter(([e]) => e === 'requestfinished').length;
  assert.equal(stack.listeners.has('request'), false, "no capture 'request' listener");
  assert.equal(stack.listeners.has('response'), false, "no capture 'response' listener");
  assert.equal(stack.listeners.has('requestfailed'), false, "no capture 'requestfailed' listener");
  // captureBrowser(context, null) must have returned null -> no detach calls for
  // capture events.
  for (const ev of ['request', 'response', 'requestfailed']) {
    assert.equal(stack.offCalls.some(([e]) => e === ev), false, `no detach for '${ev}'`);
  }
  assert.ok(requestfinishedCount >= 1, 'the completion observer listener is still wired');
});

// ---------------------------------------------------------------------------
// (i) BrowserCapture.detach focused unit test
// ---------------------------------------------------------------------------

test('captureBrowser returns null when capture is falsy, a BrowserCapture otherwise', () => {
  const ctx = { on() {}, off() {} };
  assert.equal(captureBrowser(ctx, null), null, 'null capture -> null');
  assert.ok(captureBrowser(ctx, { safely() {} }) instanceof BrowserCapture, 'truthy capture -> BrowserCapture');
});

// ---------------------------------------------------------------------------
// Visible result: confirmed SUCCESS navigates the checkout tab to TTD's
// acknowledgement (mirrors the ICICI/Union experience).
// ---------------------------------------------------------------------------

test('on confirmed SUCCESS the opened page is navigated to the acknowledgement redirectUrl', async (t) => {
  mockHttps(t);
  const stack = fakeBrowserStack({
    handlerPayload: {
      razorpay_payment_id: RZP_PAYMENT,
      razorpay_order_id: RZP_ORDER,
      razorpay_signature: RZP_SIGNATURE,
    },
  });
  const driver = attachedDriver(stack);

  const snap = await driver.run(TOKEN, NONCE, { orderId: ORDER_ID, amount: RUPEES, fields: makeFields() });

  // Verdict is still decided only by the completion observer.
  assert.equal(snap.state, 'payment_completion_observed', 'observer promoted on SUCCESS');

  // The single checkout tab was navigated to TTD's acknowledgement redirect.
  assert.deepEqual(stack.page._gotos, [ackUrl()], 'navigated once to the acknowledgement redirectUrl');
  // No local failure screen was rendered on success.
  assert.equal(stack.page._contents.length, 0, 'no local result screen on confirmed success');
  // The user's browser/tabs are never closed.
  assert.equal(stack.browser._closeCount, 0, 'the operator browser is never closed');
});

// ---------------------------------------------------------------------------
// Visible result: a non-SUCCESS finalize renders the local do-not-resubmit
// screen with the orderId -- no acknowledgement navigation, no resubmit.
// ---------------------------------------------------------------------------

test('on a non-SUCCESS finalize a local do-not-resubmit screen is shown with the orderId and NO navigation occurs', async (t) => {
  // getPaymentResponseRazor returns a non-SUCCESS body -> postGetPaymentResponseRazor
  // throws PaymentUncertain -> run() must still render the failure screen, then re-raise.
  const posted = mockHttps(t, { finalizeBodyJson: JSON.stringify({ status: 'FAILED' }) });
  const stack = fakeBrowserStack({
    handlerPayload: {
      razorpay_payment_id: RZP_PAYMENT,
      razorpay_order_id: RZP_ORDER,
      razorpay_signature: RZP_SIGNATURE,
    },
  });
  const driver = attachedDriver(stack);

  await assert.rejects(
    () => driver.run(TOKEN, NONCE, { orderId: ORDER_ID, amount: RUPEES, fields: makeFields() }),
    (err) => {
      assert.match(err.message, /do NOT resubmit|do not resubmit/i, 'actionable do-not-resubmit error');
      return true;
    }
  );

  // razorpaymentDetails ran once; finalize was attempted once. No resubmit.
  assert.ok(posted['/wlpgpayment/razorpaymentDetails'], 'razorpaymentDetails POSTed once');
  assert.ok(posted['/wlpgpayment/getPaymentResponseRazor'], 'finalize attempted once');

  // No acknowledgement navigation on a non-SUCCESS outcome.
  assert.deepEqual(stack.page._gotos, [], 'never navigated to an acknowledgement on failure');

  // A local result screen was rendered with the do-not-resubmit messaging and orderId.
  assert.equal(stack.page._contents.length, 1, 'the local result screen was rendered once');
  const screen = stack.page._contents[0];
  assert.match(screen, /NOT confirmed/i, 'states the booking is not confirmed');
  assert.match(screen, /do NOT (pay again|resubmit)|do not resubmit/i, 'do-not-resubmit messaging');
  assert.match(screen, new RegExp(ORDER_ID), 'shows the TTD orderId');

  // The user's browser/tabs are never closed.
  assert.equal(stack.browser._closeCount, 0, 'the operator browser is never closed');
});

// ---------------------------------------------------------------------------
// Visible result: an uncertain/unpromoted outcome (handler captured, finalize
// SUCCESS, but observer never promotes) renders the local screen, not a nav.
// ---------------------------------------------------------------------------

test('an unpromoted (uncertain) outcome renders the local screen and never navigates', async (t) => {
  // Finalize returns SUCCESS + a valid-looking redirectUrl, but the completion
  // observer never sees a matching finalize request (the fake page emits no
  // requestfinished event here), so the snapshot stays null -> uncertain.
  mockHttps(t);
  const stack = fakeBrowserStack({
    handlerPayload: {
      razorpay_payment_id: RZP_PAYMENT,
      razorpay_order_id: RZP_ORDER,
      razorpay_signature: RZP_SIGNATURE,
    },
  });
  // Deliver the handler payload on the first pump, but never emit the finalize
  // requestfinished event (so the observer cannot promote).
  let pumps = 0;
  const getBinding = stack.getBinding;
  stack.page.waitForTimeout = async () => {
    pumps += 1;
    if (pumps === 1) {
      const fn = getBinding();
      if (fn) fn({ frame: null }, {
        razorpay_payment_id: RZP_PAYMENT,
        razorpay_order_id: RZP_ORDER,
        razorpay_signature: RZP_SIGNATURE,
      });
    }
  };
  const driver = attachedDriver(stack);

  const snap = await driver.run(TOKEN, NONCE, { orderId: ORDER_ID, amount: RUPEES, fields: makeFields() });

  // Observer never promoted -> uncertain.
  assert.equal(snap, null, 'observer did not promote -> uncertain');
  // No acknowledgement navigation when the verdict is not a confirmed success.
  assert.deepEqual(stack.page._gotos, [], 'no navigation on an uncertain outcome');
  // Local result screen shown with orderId.
  assert.equal(stack.page._contents.length, 1, 'the local result screen was rendered once');
  assert.match(stack.page._contents[0], new RegExp(ORDER_ID), 'shows the TTD orderId');
  assert.equal(stack.browser._closeCount, 0, 'the operator browser is never closed');
});

// ---------------------------------------------------------------------------
// resultHtml focused unit test: wording + orderId + HTML-escaping.
// ---------------------------------------------------------------------------

test('resultHtml carries the do-not-resubmit wording, the orderId, and escapes it', () => {
  const html = resultHtml(ORDER_ID);
  assert.match(html, /NOT confirmed/i);
  assert.match(html, /do NOT pay again/i);
  assert.match(html, /do NOT resubmit|do not resubmit/i);
  assert.match(html, /NOT a (settlement|darshan)|not a darshan receipt/i);
  assert.match(html, new RegExp(ORDER_ID));
  // It must never offer or trigger a resubmit action.
  assert.doesNotMatch(html, /<form|<button|resubmit now|pay again now/i);
  // HTML special chars in the order id are escaped.
  const escaped = resultHtml('<b>&"x');
  assert.match(escaped, /&lt;b&gt;&amp;&quot;x/);
  assert.doesNotMatch(escaped, /<b>&"x/);
});

test('BrowserCapture.detach removes all four listeners and is idempotent', () => {
  const on = [];
  const off = [];
  const context = {
    on(event, handler) { on.push([event, handler]); },
    off(event, handler) { off.push([event, handler]); },
  };
  const capture = { safely() { return null; } };
  const bc = new BrowserCapture(context, capture);

  // Four listeners registered in the constructor.
  const expected = ['request', 'response', 'requestfinished', 'requestfailed'];
  assert.deepEqual(on.map(([e]) => e).sort(), [...expected].sort(), 'four listeners attached');

  bc.detach(context);
  assert.deepEqual(off.map(([e]) => e).sort(), [...expected].sort(), 'four listeners detached');

  // A second detach is a no-op (no additional off() calls).
  const before = off.length;
  bc.detach(context);
  assert.equal(off.length, before, 'second detach must be a no-op');
});
