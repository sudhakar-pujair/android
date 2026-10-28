"""Script-driven Razorpay payment path (TTD pgId 15 = HDFC and other non-WLPG banks).

Option B: unlike the WLPG/ICICI path (which POSTs a TTD endpoint that answers with
a 302 to an opaque checkout JSP), the Razorpay gateway has no server-issued
checkout URL. The TTD single-page app normally assembles the Razorpay Checkout
itself from in-memory Angular state. Because the script books over its own
authenticated session (not inside the user's SPA), that in-memory state does not
exist in the attached browser, so the script must drive the checkout itself:

  (a) attach over CDP to the user's already-running Chrome (never self-launch);
  (b) POST ``/wlpgpayment/razorpaymentDetails`` from Python with the authenticated
      TTD session (``ttd-auth-token`` + ``x-payment-nonce``) and the captured
      14-key body, parsing ``orderid`` (the Razorpay ``order_...``) and ``keyId``
      (``rzp_live_...``) from the JSON response;
  (c) open a NEW tab in the attached context that loads Razorpay's official
      ``checkout.js`` and calls ``new Razorpay({...}).open()`` for exactly that
      order, so the HDFC/Razorpay payment page appears in the user's browser;
  (d) after the user pays, ``checkout.js`` calls our handler with
      ``razorpay_payment_id``/``razorpay_order_id``/``razorpay_signature``; the
      script then POSTs ``/wlpgpayment/getPaymentResponseRazor`` from Python (same
      session) with the captured 16-key body to finalize, treating
      ``{"status": "SUCCESS", "redirectUrl": <acknowledgement>}`` as completion.

The TTD session headers are attached ONLY to same-origin tirupatibalaji.ap.gov.in
requests (both Python's own POSTs and the page's XHRs via route interception);
they are stripped from Razorpay/gateway and every other host.

An HTTP 200 or the overlay opening is NOT settlement or a darshan receipt.

Design note (why no extraction): ``icici_payment.CheckoutBrowser`` has a narrow,
test-pinned public contract (its exact messages, auth scoping, and tab-opening
behavior). To avoid changing that observable behavior, this module imports the
gateway-agnostic helpers (``session_headers``, ``_debugger_alive``,
``PaymentError``, ``PaymentUncertain``, ``text``) from ``icici_payment`` and
implements its own attach-and-drive lifecycle.
"""
from __future__ import annotations

import json
import urllib.error
import urllib.request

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
from payment_confirmation import RazorpayCompletion, unique_json

# The script POSTs these itself under Option B. Kept as named constants so the
# booking layer and tests can reference the exact captured contract.
PAYMENT_PATH = "/wlpgpayment/razorpaymentDetails"
FINALIZE_PATH = "/wlpgpayment/getPaymentResponseRazor"

# The 14-key body the script sends to razorpaymentDetails: payment_fields()
# output plus the booking orderId. Pinned so tests can assert the exact shape.
RAZORPAY_BODY_KEYS = frozenset({
    "amount", "firstName", "lastName", "pgId", "userId", "email", "orderId",
    "currency", "behalf", "modName", "mobileNumber", "address", "trustId",
    "trustName",
})

# The 16-key finalize body for getPaymentResponseRazor: the 14-key body MINUS
# "userId", PLUS the three razorpay_* handler fields (verbatim from the HAR).
FINALIZE_BODY_KEYS = frozenset({
    "razorpay_payment_id", "razorpay_order_id", "razorpay_signature",
    "amount", "firstName", "lastName", "pgId", "email", "orderId",
    "currency", "behalf", "modName", "mobileNumber", "address", "trustId",
    "trustName",
})

# The in-page binding the Razorpay handler/ondismiss calls back into Python.
RESULT_BINDING = "__ttdRazorpayResult"

# Razorpay's official hosted checkout bundle; loaded in the tab we create.
CHECKOUT_JS = "https://checkout.razorpay.com/v1/checkout.js"


def razorpay_body(fields, order_id):
    """Build the razorpaymentDetails body from payment_fields() plus orderId.

    This is the body the SCRIPT posts to razorpaymentDetails under Option B. We
    assemble and validate it against the captured 14-key contract here; the POST
    itself is issued by ``post_razorpaymentDetails`` with the TTD session.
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


def finalize_body(fields, order_id, razorpay_order_id, razorpay_payment_id, razorpay_signature):
    """Build the getPaymentResponseRazor body (16 keys) from the handler values.

    Shape = the 14-key TTD body MINUS ``userId``, PLUS the three ``razorpay_*``
    fields. ``razorpay_order_id`` MUST equal the ``orderid`` razorpaymentDetails
    returned; ``amount`` stays the rupee int from ``fields`` (matching the HAR).
    """
    if not isinstance(fields, dict):
        raise PaymentError("Razorpay payment fields must be an object.")
    order = text(order_id, "order id")
    for value, name in ((razorpay_order_id, "razorpay_order_id"),
                        (razorpay_payment_id, "razorpay_payment_id"),
                        (razorpay_signature, "razorpay_signature")):
        if not isinstance(value, str) or not value or any(ord(c) < 32 for c in value):
            raise PaymentError(f"Missing or invalid {name} from the Razorpay handler.")
    base = {k: v for k, v in fields.items() if k != "userId"}
    body = {
        "razorpay_payment_id": razorpay_payment_id,
        "razorpay_signature": razorpay_signature,
        "razorpay_order_id": razorpay_order_id,
        **base,
        "orderId": order,
    }
    if set(body) != FINALIZE_BODY_KEYS:
        raise PaymentError("Razorpay finalize body does not match the captured field set.")
    return body


def _is_ttd(url):
    return isinstance(url, str) and url.startswith(BASE + "/")


def _ttd_post(opener, path, token, nonce, body, timeout=50):
    """POST a same-origin TTD endpoint with JSON + the authenticated session.

    Returns the parsed JSON (duplicate-key rejecting). Refuses any path that is
    not one of the two Razorpay endpoints so the session headers can never be
    sent anywhere else. Raises PaymentUncertain on non-200, timeout, oversize or
    unparseable response; it never retries (the order already exists).
    """
    if path not in (PAYMENT_PATH, FINALIZE_PATH):
        raise PaymentError("Refusing to POST the TTD session to an unexpected path.")
    url = BASE + path
    if not _is_ttd(url):
        raise PaymentError("Refusing to send the TTD session to a non-TTD host.")
    headers = {**session_headers(token, nonce), "Content-Type": "application/json",
               "Accept": "application/json, text/plain, */*",
               "Cache-Control": "no-cache, no-store, max-age=0", "Pragma": "no-cache"}
    request = urllib.request.Request(url, method="POST", headers=headers,
                                     data=json.dumps(body).encode("utf-8"))
    try:
        with opener.open(request, timeout=timeout) as response:
            if response.status != 200:
                raise PaymentUncertain(
                    f"Razorpay call to {path} returned HTTP {response.status}; no retry was made. "
                    "The booking order already exists; do NOT resubmit the booking. Check TTD history.")
            raw = response.read(1_000_001)
            if len(raw) > 1_000_000:
                raise PaymentUncertain(f"Unexpectedly large response from {path}; no retry was made.")
    except urllib.error.HTTPError as exc:
        try:
            raise PaymentUncertain(
                f"Razorpay call to {path} returned HTTP {exc.code}; no retry was made. "
                "The booking order already exists; do NOT resubmit the booking. Check TTD history.") from None
        finally:
            exc.close()
    except (urllib.error.URLError, OSError, TimeoutError):
        raise PaymentUncertain(
            f"Razorpay call to {path} result is unknown; no retry was made. "
            "The booking order already exists; do NOT resubmit the booking. Check TTD history.") from None
    try:
        return unique_json(raw)
    except (ValueError, TypeError, UnicodeError):
        raise PaymentUncertain(
            f"Razorpay call to {path} returned an unreadable body; no retry was made. "
            "Check the order on TTD before taking further action.") from None


def post_razorpaymentDetails(opener, token, nonce, body, timeout=50):
    """Issue the razorpaymentDetails POST and return ``(orderid, key_id)``.

    Both must be non-empty strings or the response is unusable; the Razorpay
    order id is lowercase ``orderid`` and the key is camelCase ``keyId`` (per the
    captured contract). Never retries.
    """
    data = _ttd_post(opener, PAYMENT_PATH, token, nonce, body, timeout)
    if not isinstance(data, dict):
        raise PaymentUncertain("razorpaymentDetails returned an unexpected shape; no retry was made.")
    order_id = data.get("orderid")
    key_id = data.get("keyId")
    if (not isinstance(order_id, str) or not order_id.strip()
            or not isinstance(key_id, str) or not key_id.strip()):
        raise PaymentUncertain(
            "razorpaymentDetails did not return a usable orderid/keyId; no retry was made. "
            "The booking order already exists; do NOT resubmit the booking. Check TTD history.")
    return order_id.strip(), key_id.strip()


def post_getPaymentResponseRazor(opener, token, nonce, body, timeout=50):
    """Issue the getPaymentResponseRazor finalize POST; return the parsed JSON.

    Treats ``{"status": "SUCCESS", "redirectUrl": ...}`` as the finalize success
    signal; raises PaymentUncertain on any other status or shape. Never retries.
    The RazorpayCompletion observer independently validates the redirectUrl.
    """
    data = _ttd_post(opener, FINALIZE_PATH, token, nonce, body, timeout)
    if not isinstance(data, dict) or data.get("status") != "SUCCESS" or not data.get("redirectUrl"):
        raise PaymentUncertain(
            "getPaymentResponseRazor did not report SUCCESS with a redirect; no retry was made. "
            "The booking order already exists; do NOT resubmit the booking. Check TTD history.")
    return data


def checkout_options(key_id, orderid, fields, ttd_order_id):
    """Build the Razorpay Checkout options dict for ``checkout.js``.

    ``amount`` is PAISE (rupees * 100) to match the value Razorpay binds to the
    order server-side; ``order_id`` is the Razorpay ``orderid`` from
    razorpaymentDetails (never the TTD orderId or keyId). Prefill is cosmetic and
    passed as-is from payment_fields (no fabricated ``+``).
    """
    if not isinstance(fields, dict):
        raise PaymentError("Razorpay payment fields must be an object.")
    key = text(key_id, "Razorpay key id")
    order = text(orderid, "Razorpay order id")
    rupees = fields.get("amount")
    if type(rupees) is not int or rupees <= 0:
        raise PaymentError("Razorpay amount must be a positive rupee integer.")
    return {
        "key": key,
        "order_id": order,
        "amount": rupees * 100,
        "currency": "INR",
        "name": "TTD Srivani Darshan",
        "description": f"Srivani booking {text(ttd_order_id, 'order id')}",
        "prefill": {
            "contact": fields.get("mobileNumber", ""),
            "email": fields.get("email", ""),
        },
    }


def checkout_html(options):
    """Return a minimal HTML document that opens the Razorpay overlay.

    Loads Razorpay's official ``checkout.js``, embeds ``options`` as JSON (safely
    escaped, never string-concatenated), defines a ``handler`` that calls the
    Python binding with the three ``razorpay_*`` fields, a ``modal.ondismiss``
    that signals user cancellation, and calls ``new Razorpay(options).open()`` on
    load. Loaded via ``page.set_content`` (no TTD navigation), so no SPA state is
    required.
    """
    # json.dumps with these flags is safe to embed inside a <script> block:
    # it escapes '<', '>' and '&' so the payload cannot break out of the tag.
    payload = json.dumps(options, ensure_ascii=True).replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")
    binding = RESULT_BINDING
    return (
        "<!doctype html><html><head><meta charset=\"utf-8\">"
        "<title>TTD Srivani Payment</title>"
        f"<script src=\"{CHECKOUT_JS}\"></script></head>"
        "<body><p>Complete your HDFC/Razorpay payment in this window.</p>"
        "<script>\n"
        f"var __opts = {payload};\n"
        f"__opts.handler = function(response){{ try {{ window.{binding}({{"
        "razorpay_payment_id: response.razorpay_payment_id,"
        "razorpay_order_id: response.razorpay_order_id,"
        "razorpay_signature: response.razorpay_signature}); } catch (e) {} };\n"
        "__opts.modal = __opts.modal || {};\n"
        f"__opts.modal.ondismiss = function(){{ try {{ window.{binding}({{dismissed: true}}); }} catch (e) {{}} }};\n"
        "try { var __rzp = new Razorpay(__opts); __rzp.open(); } catch (e) {}\n"
        "</script></body></html>"
    )


class RazorpayCheckoutBrowser:
    """Attach to the user's running Chrome and DRIVE the Razorpay checkout.

    Under Option B this POSTs razorpaymentDetails itself, opens a new tab that
    loads Razorpay's checkout.js for the order the script just created, and
    finalizes with getPaymentResponseRazor after the user pays. It never
    self-launches a browser and never closes the user's tabs.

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
                f"Cannot open Razorpay checkout. Start your browser with "
                f"--remote-debugging-port={self.port} before booking, then retry. "
                "The booking order already exists; payment initiation has not run. "
                "Do not resubmit the booking."
            ) from None

    def __exit__(self, *_):
        # The user owns their Chrome; never close it or their tabs. Only release
        # the Playwright client (on both the attached and connect-failed paths).
        if self.playwright:
            self.playwright.stop()

    def run(self, token, nonce, *, order_id, amount, fields, opener=None, on_update=None):
        """Drive the script-initiated Razorpay checkout for this order/amount.

        Sequence: POST razorpaymentDetails (from Python) -> open a tab with
        checkout.js for the returned Razorpay order -> capture the handler values
        via a page binding -> POST getPaymentResponseRazor (from Python) to
        finalize. Injects the TTD session auth only on same-origin TTD requests
        and strips it everywhere else. Returns the RazorpayCompletion snapshot.
        """
        auth = session_headers(token, nonce)
        if not isinstance(fields, dict):
            raise PaymentError("Missing Razorpay payment fields for checkout.")
        try:
            completion = RazorpayCompletion(order_id, amount, on_update)
        except ValueError:
            raise PaymentError("Missing new order/amount for payment observation.") from None
        # razorpaymentDetails is now the consequential POST; the body matches the
        # captured 14-key contract. Build it (and validate) before any request.
        body = razorpay_body(fields, order_id)
        # The same NoRedirect opener the booking client uses; never follow a
        # redirect that could carry the session token off-origin.
        if opener is None:
            opener = urllib.request.build_opener(_NoRedirect())
        capture = capture_browser(self.context)

        # Collected from the in-page Razorpay handler via the exposed binding.
        captured = {}

        def result_binding(source, payload):
            # First well-formed payload wins; ignore the dismissal marker and
            # anything malformed so a cancelled overlay cannot finalize.
            if captured or not isinstance(payload, dict) or payload.get("dismissed"):
                return
            pid = payload.get("razorpay_payment_id")
            oid = payload.get("razorpay_order_id")
            sig = payload.get("razorpay_signature")
            if all(isinstance(v, str) and v for v in (pid, oid, sig)):
                captured.update(razorpay_payment_id=pid, razorpay_order_id=oid,
                                razorpay_signature=sig)

        def route_request(route):
            request = route.request
            if _is_ttd(request.url):
                # Same-origin TTD XHR: carry the session auth.
                route.continue_(headers={**request.headers, **auth})
            else:
                # Never leak the TTD session to Razorpay/gateway or any other host.
                clean = {k: v for k, v in request.headers.items()
                         if k.lower() not in {"ttd-auth-token", "x-payment-nonce"}}
                route.continue_(headers=clean)

        self.context.route("**/*", route_request)
        self.context.on("requestfinished", completion.finished)
        page = None
        finalized = False
        try:
            # 1) Script issues razorpaymentDetails and parses orderid + keyId.
            orderid, key_id = post_razorpaymentDetails(opener, token, nonce, body)
            options = checkout_options(key_id, orderid, fields, order_id)

            print("Attached to your browser. Opening the HDFC/Razorpay payment page "
                  "for the order just created.", flush=True)
            print("Complete the payment in the new tab. An HTTP 200 or the overlay "
                  "opening is NOT settlement; do NOT resubmit the booking.", flush=True)

            # 2) Open a NEW tab in the attached context and load checkout.js.
            page = self.context.new_page()
            page.expose_binding(RESULT_BINDING, result_binding)
            page.set_content(checkout_html(options), wait_until="load", timeout=45000)

            # 3) Pump the browser-connected loop until the handler fires, the page
            # closes, the browser disconnects, or completion is already observed.
            while self.browser.is_connected():
                snap = completion.snapshot()
                if snap is not None and snap["state"] == "payment_completion_observed":
                    break
                if captured:
                    break
                if page.is_closed():
                    break
                try:
                    page.wait_for_timeout(250)
                except Exception:
                    if self.browser.is_connected() and not page.is_closed():
                        raise
                completion.publish()

            # 4) On captured handler values, finalize from Python. The
            # RazorpayCompletion hook promotes completion from the request/response.
            if captured:
                fin_body = finalize_body(fields, order_id, captured["razorpay_order_id"],
                                         captured["razorpay_payment_id"], captured["razorpay_signature"])
                post_getPaymentResponseRazor(opener, token, nonce, fin_body)
                finalized = True
                # Give the completion observer the finalize evidence to promote.
                for _ in range(8):
                    completion.publish()
                    snap = completion.snapshot()
                    if snap is not None and snap["state"] == "payment_completion_observed":
                        break
                    if not self.browser.is_connected():
                        break
                    try:
                        page.wait_for_timeout(100)
                    except Exception:
                        break
            else:
                print("No Razorpay result was captured (the payment page was closed or "
                      "dismissed). The order already exists; do NOT resubmit the booking.", flush=True)
        except PaymentError:
            # PaymentError / PaymentUncertain already carry an actionable message
            # (do not resubmit the booking); surface them unchanged.
            raise
        except Exception:
            raise PaymentError(
                "Razorpay checkout could not continue (browser closed or detached). "
                "Review saved payment evidence and TTD history; do not rerun "
                "booking/payment. The order already exists."
            ) from None
        finally:
            self.context.remove_listener("requestfinished", completion.finished)
            if finalized and not completion.publish(force=True):
                print("Payment evidence remains unsaved; the saved payment state may be "
                      "stale. Check the order in TTD history.", flush=True)
            else:
                completion.publish(force=True)
            self.context.unroute("**/*", route_request)
            if capture is not None:
                capture.detach(self.context)
        return completion.snapshot()


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # Never forward the TTD session token to a redirect target.
        return None
