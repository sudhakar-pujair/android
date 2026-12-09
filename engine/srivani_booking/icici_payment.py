"""WLPG payment initiation (UNION pgId=1, ICICI pgId=11) and manual browser checkout.

Port of js/src/iciciPayment.js (flow described in srivani-apis.txt):
  1. payment_fields() validates profile, SRIVANI trust (23), bank pgId and amount during preparation.
  2. initiate() sends one POST /wlpgpayment/iciciPaymentDetails (50 s, no redirects, never retried)
     and validates the HTTP 302 Location (<BASE>/pg/sendWLPGRequest.jsp?payload=...).
  3. CheckoutBrowser attaches to the user's debug Chrome over CDP, opens a tab, confines the
     session headers to the exact checkout GET and passively observes Paytm completion.
"""

from __future__ import annotations

import json
import sys
from typing import Any
from urllib.parse import parse_qsl, urljoin, urlsplit

from . import cdp
from . import http as ttd_http
from .collect_payment_api import capture_browser
from .errors import PaymentError, PaymentUncertain
from .log import ok, step
from .payment_confirmation import PaymentCompletion

PAYMENT_PATH = "/wlpgpayment/iciciPaymentDetails"
CHECKOUT_PATH = "/pg/sendWLPGRequest.jsp"


def _text(value: Any, field: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise PaymentError(f"Missing {field} for payment.")
    return value.strip()


def _s(value: Any) -> str:
    return "null" if value is None else str(value)


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def payment_fields(
    profile: dict[str, Any],
    trusts: Any,
    booking: dict[str, Any],
    config: dict[str, Any],
    bank: dict[str, Any],
) -> dict[str, Any]:
    """Build and validate the 13 base payment fields (all except orderId) before booking."""
    gateway_value = config.get("payment_gateway")
    gateway = _text("ICICI" if gateway_value is None else gateway_value, "payment_gateway").upper()
    pg_id = bank.get("pgId")
    if bank.get("paymentGatewayName") != gateway or not _is_int(pg_id) or pg_id <= 0:
        raise PaymentError("Payment gateway does not match the resolved TTD bank.")
    options = config.get("icici_payment")
    if options is None:
        options = {}
    if not isinstance(options, dict):
        raise PaymentError("icici_payment must be an object.")
    if _s(profile.get("userId")) != _s(booking.get("userId")):
        raise PaymentError("Payment profile does not match the booking account.")
    records = trusts.get("trusts") if isinstance(trusts, dict) else None
    records = records if isinstance(records, list) else []
    trust = next(
        (t for t in records if isinstance(t, dict) and _s(t.get("trustId")) == "23"),
        None,
    )
    if (
        not trust
        or trust.get("activeFlag") != 1
        or "SRIVANI" not in str(trust.get("trustName") or "").upper()
    ):
        raise PaymentError("The live catalog does not contain the active SRIVANI trust (23).")
    amount = booking.get("totalAmount")
    if not _is_int(amount) or amount <= 0:
        raise PaymentError("Invalid booking total for payment.")
    last_name = profile.get("userLastName")
    if last_name is not None and not isinstance(last_name, str):
        raise PaymentError("Unexpected profile last-name type.")
    address = options.get("address")
    address = "" if address is None else address
    if not isinstance(address, str):
        raise PaymentError("icici_payment.address must be a string.")
    user_id = options.get("user_id")
    return {
        "firstName": _text(profile.get("userFirstName"), "profile first name"),
        "lastName": last_name,
        "pgId": str(pg_id),
        "userId": _text("a" if user_id is None else user_id, "icici_payment.user_id"),
        "email": _text(profile.get("userEmail"), "profile email"),
        "amount": amount,
        "currency": "INR",
        "behalf": "",
        "modName": "EDON",
        "mobileNumber": _text(profile.get("userPhoneMobile"), "profile mobile number"),
        "address": address,
        "trustId": "23",
        "trustName": trust.get("trustName"),
    }


def checkout_url(location: Any) -> str:
    """Validate the 302 Location: only <BASE>/pg/sendWLPGRequest.jsp?payload=<non-empty>."""
    try:
        if not isinstance(location, str) or not location or len(location) > 16384:
            raise ValueError("empty or oversized location")
        if any(ord(c) <= 32 for c in location) or "\\" in location:
            raise ValueError("invalid characters")
        resolved = urljoin(ttd_http.BASE + PAYMENT_PATH, location)
        parts = urlsplit(resolved)
        base = urlsplit(ttd_http.BASE)
        if (
            parts.scheme != base.scheme
            or parts.netloc.lower() != base.netloc.lower()
            or parts.path != CHECKOUT_PATH
            or parts.fragment
        ):
            raise ValueError("unexpected origin or path")
        params = parse_qsl(parts.query, keep_blank_values=True)
        if len(params) > 5:
            raise ValueError("too many query parameters")
        keys = {k for k, _ in params}
        if not params or keys != {"payload"}:
            raise ValueError("expected single payload parameter")
        values = [v for k, v in params if k == "payload"]
        if len(values) != 1 or not values[0].strip():
            raise ValueError("invalid payload value")
        return resolved
    except ValueError:
        raise PaymentUncertain("Unexpected checkout redirect; no URL opened. Check the order on TTD.") from None


def session_headers(token: Any, nonce: Any) -> dict[str, str]:
    for value in (token, nonce):
        if not isinstance(value, str) or not value or any(ord(c) < 32 for c in value):
            raise PaymentError("Missing or invalid payment session token/nonce.")
    return {
        "ttd-auth-token": token,
        "x-payment-nonce": nonce,
        "Origin": ttd_http.BASE,
        "Referer": f"{ttd_http.BASE}/",
    }


async def post_once(
    url: str,
    headers: dict[str, str],
    payload: bytes,
    timeout_seconds: float,
    *,
    cookie_jar: Any = None,
    transport: Any = None,
    capture: Any = None,
    http_client: Any = None,
    **extra: Any,
) -> ttd_http.HttpResponse:
    """One POST through the injected transport or an httpx client. Never retried; no redirects."""
    opts = {"cookie_jar": cookie_jar, "capture": capture, **extra}
    timeout_ms = timeout_seconds * 1000
    if transport is not None:
        return await transport.request("POST", url, headers, payload, timeout_ms, opts)
    if http_client is not None:
        return await ttd_http.send_request(http_client, "POST", url, headers, payload, timeout_ms, **opts)
    client = ttd_http.new_http_client()
    try:
        return await ttd_http.send_request(client, "POST", url, headers, payload, timeout_ms, **opts)
    finally:
        await client.aclose()


async def initiate(
    token: str,
    nonce: str,
    body: dict[str, Any],
    timeout: float = 50,
    *,
    cookie_jar: Any = None,
    transport: Any = None,
    capture: Any = None,
    http_client: Any = None,
) -> str:
    """Send one POST /wlpgpayment/iciciPaymentDetails (never retried) and return the 302 checkout URL."""
    session_headers(token, nonce)
    headers = ttd_http.build_api_headers(
        method="POST",
        content_type="application/json",
        token=token,
        nonce=nonce,
        cache_control="no-store",
        include_pragma=False,
    )
    payload = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    url = ttd_http.BASE + PAYMENT_PATH
    jar = cookie_jar if isinstance(cookie_jar, ttd_http.CookieJar) else None
    try:
        res = await post_once(
            url,
            headers,
            payload,
            timeout,
            cookie_jar=jar,
            transport=transport,
            capture=capture,
            http_client=http_client,
        )
    except Exception:  # noqa: BLE001 - any failure leaves the result unknown
        raise PaymentUncertain(
            "Payment initiation result is unknown; no retry was made. Check the order on TTD."
        ) from None
    if res.status == 302:
        return checkout_url(res.headers.get("location") or "")
    raise PaymentUncertain(
        "Payment returned an unexpected response instead of a 302 handoff. "
        "Check TTD before taking further action."
    )


_NO_CHROME = (
    "No Chrome with remote debugging found on port {port}. "
    "Start your browser with remote debugging before booking, then "
    "retry. The booking ORDER ALREADY EXISTS; payment has not run - "
    "do NOT resubmit the booking.\n"
    "Example (macOS): '/Applications/Google Chrome.app/Contents/MacOS/"
    "Google Chrome' --remote-debugging-port={port}\n"
    "(Linux)   google-chrome --remote-debugging-port={port}\n"
    "(Windows) chrome.exe --remote-debugging-port={port}"
)


class CheckoutBrowser:
    """CDP-attached browser helper for WLPG (UNION / ICICI) manual checkout and passive observation."""

    def __init__(self, channel: str | None = None, remote_debugging_port: int = 9333):
        if channel not in (None, "chrome", "msedge"):
            raise PaymentError("payment_browser_channel must be chrome, msedge, or null.")
        self.channel = channel
        self.port = remote_debugging_port
        self.browser: Any = None
        self.context: Any = None
        self.page: Any = None

    async def start(self) -> "CheckoutBrowser":
        try:
            endpoint = f"http://127.0.0.1:{self.port}"
            if not await cdp.debugger_alive(endpoint):
                raise PaymentError(_NO_CHROME.format(port=self.port))
            self.browser = await cdp.connect_over_cdp(endpoint)
            contexts = self.browser.contexts
            self.context = contexts[0] if contexts else await self.browser.new_context()
            self.page = await self.context.new_page()
            return self
        except Exception as err:  # noqa: BLE001
            await self.close()
            if isinstance(err, PaymentError):
                raise
            raise PaymentError(
                "Cannot open the checkout tab. Start your browser with "
                f"--remote-debugging-port={self.port} before booking, then retry. "
                "The booking order already exists; payment initiation has not run. "
                "Do not resubmit the booking."
            ) from None

    async def close(self) -> None:
        browser = self.browser
        self.browser = None
        self.context = None
        self.page = None
        await cdp.close_browser(browser)

    async def __aenter__(self) -> "CheckoutBrowser":
        return self

    async def __aexit__(self, *exc: Any) -> None:
        await self.close()

    async def open(
        self,
        raw_url: str,
        token: str,
        nonce: str,
        ids: dict[str, Any] | None = None,
        on_update: Any = None,
        capture: Any = None,
    ) -> dict[str, Any] | None:
        if self.context is None:
            await self.start()
        url = checkout_url(raw_url)
        step("UNION/ICICI payment checkout URL:")
        ok(url)
        auth = session_headers(token, nonce)
        ids = ids or {}
        order_id = ids.get("order_id")
        amount = ids.get("amount")

        completion = None
        if order_id is not None or amount is not None:
            try:
                completion = PaymentCompletion(order_id, amount, on_update)
            except ValueError:
                raise PaymentError("Missing new order/amount for payment observation.") from None

        errors: list[str] = []
        loaded = False

        async def route_handler(route: Any) -> None:
            nonlocal loaded
            request = route.request
            if request.url == url and request.method == "GET":
                try:
                    response = await route.fetch(headers={**request.headers, **auth}, max_redirects=0)
                    content_type = response.headers.get("content-type", "")
                    if response.status != 200 or "text/html" not in content_type:
                        errors.append("TTD checkout did not return its HTML page.")
                        try:
                            await route.abort()
                        except Exception:  # noqa: BLE001
                            pass
                        return
                    await route.fulfill(response=response)
                    loaded = True
                except Exception:  # noqa: BLE001
                    errors.append("Authenticated checkout could not load; no payment POST was repeated.")
                    try:
                        await route.abort()
                    except Exception:  # noqa: BLE001
                        pass
            else:
                clean = {
                    k: v
                    for k, v in request.headers.items()
                    if k.lower() not in ("ttd-auth-token", "x-payment-nonce")
                }
                try:
                    await route.continue_(headers=clean)
                except Exception:  # noqa: BLE001 - page/context closed mid-flight
                    pass

        await self.context.route("**/*", route_handler)
        on_finished = completion.finished if completion else None
        if on_finished:
            self.context.on("requestfinished", on_finished)
        browser_capture = capture_browser(self.context, capture)

        checkout_pages = [self.page]

        def track_popup(popup: Any) -> None:
            checkout_pages.append(popup)
            popup.on("popup", track_popup)

        self.page.on("popup", track_popup)

        def live_pages() -> list[Any]:
            return [p for p in checkout_pages if not p.is_closed()]

        try:
            await self.page.goto(url, wait_until="domcontentloaded", timeout=45000)
            if errors or not loaded:
                raise PaymentError("Authenticated checkout could not load.")
            step("TTD checkout loaded. Complete payment manually in this browser.")
            if completion:
                ok("Payment completion is observed automatically. Close all checkout tabs when finished.")
            else:
                ok("Close all checkout tabs when finished, then check payment in TTD history.")
            while self.browser.is_connected() and live_pages():
                waiting = live_pages()[0]
                try:
                    await waiting.wait_for_timeout(250)
                except Exception:  # noqa: BLE001
                    if self.browser.is_connected() and waiting in live_pages() and not waiting.is_closed():
                        raise PaymentError("Checkout browser page error.") from None
                if completion:
                    completion.publish()
        except PaymentError:
            raise
        except Exception:  # noqa: BLE001
            raise PaymentError(
                "Checkout browser closed or could not continue. Review saved payment evidence and "
                "TTD history; do not rerun booking/payment to reopen the page."
            ) from None
        finally:
            if on_finished:
                try:
                    self.context.remove_listener("requestfinished", on_finished)
                except Exception:  # noqa: BLE001
                    pass
                if not completion.publish(force=True):
                    sys.stdout.write(
                        "Payment evidence remains unsaved; the saved payment state may be stale. "
                        "Check the order in TTD history.\n"
                    )
                    sys.stdout.flush()
            try:
                await self.context.unroute("**/*", route_handler)
            except Exception:  # noqa: BLE001
                pass
            if browser_capture:
                browser_capture.detach(self.context)

        return completion.snapshot() if completion else None
