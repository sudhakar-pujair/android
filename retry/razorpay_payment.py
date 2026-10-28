"""Page-driven Razorpay payment path (TTD pgId 15 = HDFC and other non-WLPG banks).

This path does NOT issue any payment POST. The TTD single-page app, running in
the user's own authenticated browser, fires
``POST /wlpgpayment/razorpaymentDetails`` (returns JSON with ``orderid`` +
``keyId``), opens the inline Razorpay overlay, and on success POSTs
``POST /wlpgpayment/getPaymentResponseRazor`` which returns
``{"status": "SUCCESS", "redirectUrl": <Srivani acknowledgement>}``. Python's
only job is to:

  (a) attach over CDP to the user's already-running Chrome (never self-launch,
      never navigate) so the page's in-memory Angular state (the just-created
      ``orderId`` in ``commonDataFactory``) still drives the Razorpay trigger;
  (b) inject the authenticated TTD session headers onto the page's own
      same-origin TTD XHRs only, stripping them from Razorpay/gateway requests;
  (c) observe the page's own ``razorpaymentDetails`` -> overlay ->
      ``getPaymentResponseRazor`` sequence and treat ``status == "SUCCESS"`` with
      a matching acknowledgement ``redirectUrl`` as completion.

An HTTP 200 or the overlay opening is NOT settlement or a darshan receipt.

Design note (why no extraction): ``icici_payment.CheckoutBrowser`` has a narrow,
test-pinned public contract (its exact messages, auth scoping, and tab-opening
behavior). To avoid changing that observable behavior, this module imports the
gateway-agnostic helpers (``session_headers``, ``_debugger_alive``,
``PaymentError``, ``PaymentUncertain``, ``text``) from ``icici_payment`` and
implements its own attach-and-observe lifecycle, which differs from the ICICI
one in that it never navigates and opens no checkout tab.
"""
from __future__ import annotations

from collect_payment_api import capture_browser
from icici_payment import (
    BASE,
    PaymentError,
    PaymentUncertain,
    _debugger_alive,
    payment_fields,
    session_headers,
    text,
)
from payment_confirmation import RazorpayCompletion

# The page issues these; we never POST them ourselves. Kept as named constants
# so the booking layer and tests can reference the exact captured contract.
PAYMENT_PATH = "/wlpgpayment/razorpaymentDetails"
FINALIZE_PATH = "/wlpgpayment/getPaymentResponseRazor"

# The 14-key body the TTD page sends to razorpaymentDetails: payment_fields()
# output plus the booking orderId. Pinned so tests can assert the exact shape.
RAZORPAY_BODY_KEYS = frozenset({
    "amount", "firstName", "lastName", "pgId", "userId", "email", "orderId",
    "currency", "behalf", "modName", "mobileNumber", "address", "trustId",
    "trustName",
})


def razorpay_body(fields, order_id):
    """Build the razorpaymentDetails body from payment_fields() plus orderId.

    This is the body the TTD *page* posts; we assemble it only to validate that
    the live prerequisites produce exactly the captured contract (and for the
    booking layer to record what the page will send). It is never POSTed here.
    """
    if not isinstance(fields, dict):
        raise PaymentError("Razorpay payment fields must be an object.")
    order = text(order_id, "order id")
    body = {**fields, "orderId": order}
    if set(body) != RAZORPAY_BODY_KEYS:
        raise PaymentError("Razorpay body does not match the captured field set.")
    if not isinstance(body.get("pgId"), str) or not body["pgId"].isdigit() or int(body["pgId"]) <= 0:
        raise PaymentError("Razorpay body pgId must be a positive integer string.")
    return body


def _is_ttd(url):
    return isinstance(url, str) and url.startswith(BASE + "/")


class RazorpayCheckoutBrowser:
    """Attach to the user's running Chrome and OBSERVE the page's Razorpay flow.

    Unlike the WLPG/ICICI ``CheckoutBrowser`` this never opens a checkout tab and
    never navigates: the user has already driven the booking in this browser, so
    the page's in-memory state must stay intact. We only inject the TTD session
    auth onto the page's own same-origin XHRs and watch for the finalize signal.

    The user must start their own browser with ``--remote-debugging-port=<port>``
    (default 9333) before booking. If no debugger is reachable, this fails with a
    clear, actionable error rather than self-launching a separate-profile browser.
    """
    def __init__(self, channel=None, *, remote_debugging_port=9333):
        if channel not in (None, "chrome", "msedge"):
            raise PaymentError("payment_browser_channel must be chrome, msedge, or null.")
        self.channel = channel
        self.port = remote_debugging_port
        self.playwright = self.browser = self.context = None
        self._attached = False

    def __enter__(self):
        try:
            from playwright.sync_api import sync_playwright
            self.playwright = sync_playwright().start()
            endpoint = f"http://127.0.0.1:{self.port}"
            if not _debugger_alive(endpoint):
                raise PaymentError(
                    f"No Chrome with remote debugging found on port {self.port}. "
                    "Start your browser with remote debugging before booking, then "
                    "retry. The booking ORDER ALREADY EXISTS; payment has not run - "
                    "do NOT resubmit the booking.\n"
                    "Example (macOS): '/Applications/Google Chrome.app/Contents/MacOS/"
                    f"Google Chrome' --remote-debugging-port={self.port}\n"
                    f"(Linux)   google-chrome --remote-debugging-port={self.port}\n"
                    f"(Windows) chrome.exe --remote-debugging-port={self.port}")
            self.browser = self.playwright.chromium.connect_over_cdp(endpoint)
            self.context = self.browser.contexts[0] if self.browser.contexts else self.browser.new_context()
            self._attached = True
            return self
        except Exception:
            self.__exit__(None, None, None)
            raise PaymentError(
                f"Cannot observe Razorpay checkout. Start your browser with "
                f"--remote-debugging-port={self.port} before booking, then retry. "
                "The booking order already exists; payment initiation has not run. "
                "Do not resubmit the booking."
            ) from None

    def __exit__(self, *_):
        # The user owns their Chrome; never close it or their tabs. Only release
        # the Playwright client (on both the attached and connect-failed paths).
        if self.playwright:
            self.playwright.stop()

    def observe(self, token, nonce, *, order_id, amount, on_update=None):
        """Observe the page-driven Razorpay payment for the given order/amount.

        Issues NO request. Injects the TTD session auth only on same-origin TTD
        requests; strips it from Razorpay/gateway and all other requests. Returns
        the RazorpayCompletion snapshot (or None if nothing was observed).
        """
        auth = session_headers(token, nonce)
        try:
            completion = RazorpayCompletion(order_id, amount, on_update)
        except ValueError:
            raise PaymentError("Missing new order/amount for payment observation.") from None
        capture = capture_browser(self.context)

        def route_request(route):
            request = route.request
            if _is_ttd(request.url):
                # Same-origin TTD XHR (razorpaymentDetails/getPaymentResponseRazor
                # and other authenticated calls): carry the session auth.
                route.continue_(headers={**request.headers, **auth})
            else:
                # Never leak the TTD session to Razorpay/gateway or any other host.
                clean = {k: v for k, v in request.headers.items()
                         if k.lower() not in {"ttd-auth-token", "x-payment-nonce"}}
                route.continue_(headers=clean)

        self.context.route("**/*", route_request)
        self.context.on("requestfinished", completion.finished)
        try:
            print("Attached to your browser. Complete the Razorpay payment in the "
                  "TTD tab where you booked.", flush=True)
            print("Payment completion is observed automatically. Do NOT resubmit the "
                  "booking; the order already exists.", flush=True)
            # Pump events on the user's existing tabs until the browser
            # disconnects or completion is observed. We never created a tab, so
            # we observe whatever pages the context already holds.
            while self.browser.is_connected():
                if completion.snapshot() is not None and completion.snapshot()["state"] == "payment_completion_observed":
                    break
                pages = [p for p in self.context.pages if not p.is_closed()]
                if not pages:
                    break
                try:
                    pages[0].wait_for_timeout(250)
                except Exception:
                    if self.browser.is_connected() and not pages[0].is_closed():
                        raise
                completion.publish()
        except Exception:
            raise PaymentError(
                "Razorpay observation could not continue (browser closed or "
                "detached). Review saved payment evidence and TTD history; do not "
                "rerun booking/payment."
            ) from None
        finally:
            self.context.remove_listener("requestfinished", completion.finished)
            if not completion.publish(force=True):
                print("Payment evidence remains unsaved; the saved payment state may be "
                      "stale. Check the order in TTD history.", flush=True)
            self.context.unroute("**/*", route_request)
            if capture is not None:
                capture.detach(self.context)
        return completion.snapshot()
