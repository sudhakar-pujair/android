"""TTD payment initiation using the selected bank ID and manual browser checkout.

The shared endpoint is capture-verified for ICICI/UNION; other catalog banks
use the same contract but their checkout compatibility remains unverified.
"""
from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request

from collect_payment_api import capture_browser
from payment_confirmation import PaymentCompletion

BASE = "https://tirupatibalaji.ap.gov.in"
PAYMENT_PATH = "/wlpgpayment/iciciPaymentDetails"
CHECKOUT_PATH = "/pg/sendWLPGRequest.jsp"


class PaymentError(Exception):
    pass


class PaymentUncertain(PaymentError):
    """Payment may have been initialized; never repeat its POST automatically."""


def text(value, field):
    if not isinstance(value, str) or not value.strip():
        raise PaymentError(f"Missing {field} for payment.")
    return value.strip()


def payment_fields(profile, trusts, booking, config, bank):
    """Build all fields except orderId BEFORE booking, from live prerequisites."""
    gateway = text(config.get("payment_gateway", "ICICI"), "payment_gateway").upper()
    pg_id = bank.get("pgId")
    if (bank.get("paymentGatewayName") != gateway or type(pg_id) is not int or pg_id <= 0):
        raise PaymentError("Payment gateway does not match the resolved TTD bank.")
    options = config.get("icici_payment", {})
    if not isinstance(options, dict):
        raise PaymentError("icici_payment must be an object.")
    if str(profile.get("userId")) != str(booking.get("userId")):
        raise PaymentError("Payment profile does not match the booking account.")
    records = trusts.get("trusts", []) if isinstance(trusts, dict) else []
    trust = next((t for t in records if isinstance(t, dict) and str(t.get("trustId")) == "23"), None)
    if not trust or trust.get("activeFlag") != 1 or "SRIVANI" not in str(trust.get("trustName", "")).upper():
        raise PaymentError("The live catalog does not contain the active SRIVANI trust (23).")
    amount = booking.get("totalAmount")
    if type(amount) is not int or amount <= 0:
        raise PaymentError("Invalid booking total for payment.")
    last_name = profile.get("userLastName")
    if last_name is not None and not isinstance(last_name, str):
        raise PaymentError("Unexpected profile last-name type.")
    address = options.get("address", "")
    if not isinstance(address, str):
        raise PaymentError("icici_payment.address must be a string.")
    return {
        "firstName": text(profile.get("userFirstName"), "profile first name"),
        "lastName": last_name,
        "pgId": str(pg_id),
        # The captured payment field is literally "a", not the account's ID.
        # Its server-side semantics remain unknown; keep the observed value
        # explicit and overridable rather than substituting a guessed account ID.
        "userId": text(options.get("user_id", "a"), "icici_payment.user_id"),
        "email": text(profile.get("userEmail"), "profile email"),
        "amount": amount, "currency": "INR", "behalf": "", "modName": "EDON",
        "mobileNumber": text(profile.get("userPhoneMobile"), "profile mobile number"),
        "address": address, "trustId": "23", "trustName": trust["trustName"],
    }


def checkout_url(location):
    """Accept only the precise same-origin handoff observed in the HAR."""
    try:
        if not isinstance(location, str) or not location or len(location) > 16384:
            raise ValueError()
        if any(ord(c) <= 32 for c in location) or "\\" in location:
            raise ValueError()
        url = urllib.parse.urljoin(BASE + PAYMENT_PATH, location)
        parsed = urllib.parse.urlsplit(url)
        params = urllib.parse.parse_qs(parsed.query, keep_blank_values=True, max_num_fields=5)
        if (parsed.scheme != "https" or parsed.netloc != "tirupatibalaji.ap.gov.in"
                or parsed.path != CHECKOUT_PATH or parsed.fragment
                or set(params) != {"payload"} or len(params["payload"]) != 1
                or not params["payload"][0].strip()):
            raise ValueError()
        return url
    except (ValueError, TypeError):
        raise PaymentUncertain("Unexpected checkout redirect; no URL opened. Check the order on TTD.") from None


def session_headers(token, nonce):
    for value in (token, nonce):
        if not isinstance(value, str) or not value or any(ord(c) < 32 for c in value):
            raise PaymentError("Missing or invalid payment session token/nonce.")
    return {"ttd-auth-token": token, "x-payment-nonce": nonce,
            "Origin": BASE, "Referer": BASE + "/"}


def initiate(opener, token, nonce, body, timeout=50):
    """Make one POST using a NoRedirect opener; capture its Location, not JSON."""
    headers = {**session_headers(token, nonce), "Content-Type": "application/json",
               "Accept": "application/json, text/plain, */*", "Cache-Control": "no-store"}
    request = urllib.request.Request(BASE + PAYMENT_PATH, method="POST", headers=headers,
                                     data=json.dumps(body).encode("utf-8"))
    try:
        with opener.open(request, timeout=timeout) as response:
            if response.status == 302:
                return checkout_url(response.headers.get("Location"))
            raise PaymentUncertain("Payment returned an unexpected response instead of a 302 handoff. "
                                   "Check TTD before taking further action.")
    except urllib.error.HTTPError as exc:
        try:
            if exc.code == 302:
                return checkout_url(exc.headers.get("Location"))
            raise PaymentUncertain(f"Payment returned HTTP {exc.code}; no retry was made. Check the order on TTD.") from None
        finally:
            exc.close()
    except (urllib.error.URLError, OSError, TimeoutError):
        raise PaymentUncertain("Payment initiation result is unknown; no retry was made. Check the order on TTD.") from None


def _debugger_alive(endpoint):
    """Return True if a Chrome DevTools endpoint answers on its debugging port."""
    try:
        with urllib.request.urlopen(endpoint + "/json/version", timeout=1) as response:
            return response.status == 200
    except OSError:
        return False


class CheckoutBrowser:
    """Attach to the user's already-running Chrome and open checkout as a tab.

    The user must start their own browser with
    ``--remote-debugging-port=<port>`` (default 9333) before booking. This
    class attaches to that browser over CDP and opens the checkout as a new
    tab in the user's existing window; it never launches or owns a browser or
    profile. If no debugger is reachable on the port, it fails with a clear,
    actionable error rather than self-launching a separate-profile browser.
    """
    def __init__(self, channel=None, *, remote_debugging_port=9333):
        if channel not in (None, "chrome", "msedge"):
            raise PaymentError("payment_browser_channel must be chrome, msedge, or null.")
        self.channel = channel
        self.port = remote_debugging_port
        self.playwright = self.browser = self.context = self.page = None
        self._attached = False

    def __enter__(self):
        try:
            from playwright.sync_api import sync_playwright
            # Attach to the user's already-running Chrome; never self-launch a
            # browser. The new checkout page becomes a tab in that window.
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
            # Attaching to a real Chrome normally yields at least one existing
            # context (the user's window); guard the empty case defensively.
            self.context = self.browser.contexts[0] if self.browser.contexts else self.browser.new_context()
            self.page = None
            self._attached = True
            return self
        except Exception:
            self.__exit__(None, None, None)
            raise PaymentError(
                f"Cannot open checkout. Start your browser with "
                f"--remote-debugging-port={self.port} before booking, then retry. "
                "The booking order already exists; payment initiation has not run. "
                "Do not resubmit the booking."
            ) from None

    def __exit__(self, *_):
        # The user owns their Chrome; never close it or their tabs. Only
        # release the Playwright client on both the attached and non-attached
        # (connect failed before _attached was set) paths.
        if self.playwright:
            self.playwright.stop()

    def open(self, url, token, nonce, *, order_id=None, amount=None, on_update=None):
        url = checkout_url(url)
        auth = session_headers(token, nonce)
        completion = None
        if order_id is not None or amount is not None:
            try:
                completion = PaymentCompletion(order_id, amount, on_update)
            except ValueError:
                raise PaymentError("Missing new order/amount for payment observation.") from None
        errors = []
        loaded = False
        observer = capture_browser(self.context)

        def route_request(route):
            nonlocal loaded
            request = route.request
            if request.url == url and request.method == "GET":
                try:
                    # fetch() with redirects disabled confines credentials to
                    # this exact TTD request. continue_(headers=auth) would carry
                    # headers onto redirects; never use it for authentication.
                    response = route.fetch(headers={**request.headers, **auth},
                                           max_redirects=0, max_retries=0, timeout=30000)
                    try:
                        if observer is not None:
                            observer.capture.safely(observer.handoff, request,
                                                     {**request.headers, **auth}, response)
                        if response.status != 200 or "text/html" not in response.headers.get("content-type", ""):
                            raise PaymentError("TTD checkout did not return its HTML page.")
                        route.fulfill(response=response)
                        loaded = True
                    finally:
                        response.dispose()
                except Exception:
                    errors.append("Authenticated checkout could not load; no payment POST was repeated.")
                    route.abort()
            else:
                # Do not install session headers globally or send them to gateways.
                clean = {k: v for k, v in request.headers.items()
                         if k.lower() not in {"ttd-auth-token", "x-payment-nonce"}}
                route.continue_(headers=clean)

        # Track the checkout page we create plus any popups it spawns, so the
        # observe loop ignores other pre-existing tabs in the shared window but
        # still follows a payment popup after the checkout opener is closed.
        relevant = []

        def track_popup(page):
            relevant.append(page)

        self.context.route("**/*", route_request)
        if completion is not None:
            self.context.on("requestfinished", completion.finished)
        try:
            # Open checkout as a new tab in the same window/context the script
            # attached to; the shared context preserves auth via context.route
            # and adds a tab to the surviving window.
            self.page = self.context.new_page()
            relevant.append(self.page)
            self.page.on("popup", track_popup)
            self.page.goto(url, wait_until="domcontentloaded", timeout=45000)
            if errors or not loaded:
                raise PaymentError("Authenticated checkout could not load.")
            print("TTD checkout loaded. Complete payment manually in this browser.", flush=True)
            if completion is not None:
                print("Payment completion is observed automatically. Close all checkout tabs when finished.", flush=True)
            else:
                print("Close all checkout tabs when finished, then check payment in TTD history.", flush=True)
            # Observe only the checkout page we opened and its popups; ignore
            # any other pre-existing tabs in the shared window. Keep pumping until
            # none of our relevant pages remain open or the browser disconnects.
            while self.browser.is_connected():
                live = [p for p in relevant if not p.is_closed()]
                if not live:
                    break
                waiting_page = live[0]
                try:
                    waiting_page.wait_for_timeout(250)
                except Exception:
                    # Closing the opener is normal when checkout has a popup.
                    # Continue pumping events on a remaining relevant page;
                    # retain real errors from a page that is still open.
                    if (self.browser.is_connected() and not waiting_page.is_closed()):
                        raise
                if completion is not None:
                    completion.publish()
        except Exception:
            raise PaymentError("Checkout browser closed or could not continue. Review saved payment evidence and TTD history; "
                               "do not rerun booking/payment to reopen the page.") from None
        finally:
            if completion is not None:
                self.context.remove_listener("requestfinished", completion.finished)
                if not completion.publish(force=True):
                    print("Payment evidence remains unsaved; the saved payment state may be stale. "
                          "Check the order in TTD history.", flush=True)
            # The context may outlive this run (persistent/attached); remove the
            # per-run route and capture listeners so they do not accumulate.
            self.context.unroute("**/*", route_request)
            if observer is not None:
                observer.detach(self.context)
        return completion.snapshot() if completion is not None else None
