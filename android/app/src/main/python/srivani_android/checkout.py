"""WebView-backed replacements for the engine's CDP checkout browsers.

The engine's payment hand-off does, lazily:

    from .icici_payment import CheckoutBrowser            # WLPG (UNION / ICICI)
    from .razorpay_payment import RazorpayCheckoutBrowser  # HDFC (Razorpay)

``installed(bridge)`` swaps those two module attributes for the classes below
for the duration of a run. Both classes keep the surface the engine uses
(``start``, ``context.add_cookies``, ``open`` / ``run``, ``close``) and call the
Kotlin ``CheckoutBridge`` (a WebView screen) off the event loop.

``bridge`` methods (all blocking, called from an executor thread):

* ``openWlpg(url, token, nonce, cookiesJson, events)``  returns when the user leaves the checkout screen;
  ``events.post(json_text)`` receives the payment evidence the WebView saw (see ``_Evidence``).
* ``openRazorpay(html, baseUrl)``  returns the Razorpay handler result as JSON text
  (``{razorpay_payment_id, razorpay_order_id, razorpay_signature}`` or ``{"dismissed": true}``),
  or an empty string when the screen was closed without a result.
* ``close()``  closes the checkout screen; idempotent.

Tokens and nonces are passed in memory only and never printed.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import sys
from typing import Any, Callable, Iterator, Optional
from urllib.parse import urlsplit

from srivani_booking import http as ttd_http
from srivani_booking import icici_payment, razorpay_payment
from srivani_booking.errors import PaymentError
from srivani_booking.log import ok, step
from srivani_booking.payment_confirmation import (
    CALLBACK_PATH,
    PAYTM,
    STATUS_PATH,
    PaymentCompletion,
    RazorpayCompletion,
)


async def _call_blocking(bridge: Any, fn: Callable[..., Any], *args: Any) -> Any:
    """Run a blocking bridge call in an executor; close the screen if the run is cancelled."""
    loop = asyncio.get_running_loop()
    future = loop.run_in_executor(None, fn, *args)
    try:
        return await future
    except asyncio.CancelledError:
        try:
            bridge.close()
        except Exception:  # noqa: BLE001
            pass
        raise


class _Context:
    """Stand-in for the Playwright browser context: only collects cookies for the WebView."""

    def __init__(self) -> None:
        self.cookies: list[dict[str, Any]] = []

    async def add_cookies(self, items: list[dict[str, Any]]) -> None:
        self.cookies.extend(items)


class _Evidence:
    """Receives the WebView's raw payment evidence and replays it into the engine's ``PaymentCompletion``.

    ``post(text)`` is called from the Kotlin WebView thread; the replay runs on the engine loop. All
    validation (order, amount, identities, checksum overlap, conflicts) stays in the engine. Evidence only
    feeds the observer: it never triggers a TTD call.
    """

    def __init__(self, completion: PaymentCompletion, loop: asyncio.AbstractEventLoop) -> None:
        self._completion = completion
        self._loop = loop
        self._callback_body: Optional[str] = None
        self.closed = False

    def post(self, text: Any) -> None:
        try:
            event = json.loads(str(text))
        except ValueError:
            return
        if not isinstance(event, dict) or self.closed:
            return
        try:
            self._loop.call_soon_threadsafe(self._handle, event)
        except RuntimeError:  # loop already closed
            pass

    def _handle(self, event: dict[str, Any]) -> None:
        try:
            kind = event.get("kind")
            if kind == "paytm":
                body = event.get("body")
                url = event.get("url")
                status = event.get("status")
                if not isinstance(body, str) or not isinstance(url, str) or status != 200:
                    return
                # Always the canonical Paytm origin: a debug mock host never reaches engine validation.
                query = urlsplit(url).query
                self._completion.observe(PAYTM + STATUS_PATH + "?" + query, "POST", 200, {}, None, {}, body)
            elif kind == "callback":
                body = event.get("body")
                if isinstance(body, str):
                    self._callback_body = body
                    return
            elif kind == "ack":
                location = event.get("location")
                if self._callback_body is None or not isinstance(location, str):
                    return
                self._completion.observe(
                    ttd_http.BASE + CALLBACK_PATH,
                    "POST",
                    302,
                    {"content-type": "application/x-www-form-urlencoded"},
                    self._callback_body,
                    {"location": location},
                    None,
                )
            else:
                return
            self._completion.publish()
        except Exception:  # noqa: BLE001 - malformed evidence stays unpromoted
            pass


class AndroidCheckoutBrowser:
    """WLPG (UNION / ICICI) checkout in a WebView."""

    def __init__(self, bridge: Any, channel: Optional[str] = None, remote_debugging_port: int = 9333) -> None:
        self._bridge = bridge
        self.channel = channel
        self.port = remote_debugging_port
        self.browser: Any = None
        self.context: Optional[_Context] = None
        self.page: Any = None

    async def start(self) -> "AndroidCheckoutBrowser":
        if self._bridge is None:
            raise PaymentError("Checkout screen is not available. Do not resubmit the booking.")
        self.context = _Context()
        return self

    async def close(self) -> None:
        self.context = None
        try:
            self._bridge.close()
        except Exception:  # noqa: BLE001
            pass

    async def __aenter__(self) -> "AndroidCheckoutBrowser":
        return self

    async def __aexit__(self, *exc: Any) -> None:
        await self.close()

    async def open(
        self,
        raw_url: str,
        token: str,
        nonce: str,
        ids: Optional[dict[str, Any]] = None,
        on_update: Any = None,
        capture: Any = None,
    ) -> Optional[dict[str, Any]]:
        if self.context is None:
            await self.start()
        url = icici_payment.checkout_url(raw_url)
        icici_payment.session_headers(token, nonce)  # validates token / nonce shape
        step("TTD checkout is opening in the in-app browser.")
        ok("Payment completion is observed automatically. Close the checkout screen when finished.")
        ids = ids or {}
        try:
            completion = PaymentCompletion(ids.get("order_id"), ids.get("amount"), on_update)
        except ValueError:
            raise PaymentError("Missing new order/amount for payment observation.") from None
        evidence = _Evidence(completion, asyncio.get_running_loop())
        cookies = json.dumps(self.context.cookies if self.context else [])
        try:
            await _call_blocking(self._bridge, self._bridge.openWlpg, url, token, nonce, cookies, evidence)
            await asyncio.sleep(0)  # let evidence posted just before the screen closed be replayed
        finally:
            evidence.closed = True
            if not completion.publish(force=True):
                sys.stdout.write(
                    "Payment evidence remains unsaved; the saved payment state may be stale. "
                    "Check the order in TTD history.\n"
                )
                sys.stdout.flush()
        return completion.snapshot()


class AndroidRazorpayBrowser:
    """HDFC (Razorpay) checkout in a WebView; the TTD POSTs stay in Python."""

    def __init__(self, bridge: Any, channel: Optional[str] = None, remote_debugging_port: int = 9333) -> None:
        self._bridge = bridge
        self.channel = channel
        self.port = remote_debugging_port
        self.browser: Any = None
        self.context: Optional[_Context] = None

    async def start(self) -> "AndroidRazorpayBrowser":
        if self._bridge is None:
            raise PaymentError("Checkout screen is not available. Do not resubmit the booking.")
        self.context = _Context()
        return self

    async def close(self) -> None:
        self.context = None
        try:
            self._bridge.close()
        except Exception:  # noqa: BLE001
            pass

    async def __aenter__(self) -> "AndroidRazorpayBrowser":
        return self

    async def __aexit__(self, *exc: Any) -> None:
        await self.close()

    async def run(
        self,
        token: str,
        nonce: str,
        *,
        order_id: str,
        amount: Any,
        fields: dict[str, Any],
        capture: Any = None,
        on_update: Any = None,
        transport: Any = None,
        cookie_jar: Any = None,
        http_client: Any = None,
    ) -> Optional[dict[str, Any]]:
        rz = razorpay_payment
        rz.session_headers(token, nonce)
        if not isinstance(fields, dict):
            raise PaymentError("Missing Razorpay payment fields for checkout.")
        try:
            completion = RazorpayCompletion(order_id, amount, on_update)
        except ValueError:
            raise PaymentError("Missing new order/amount for payment observation.") from None
        body = rz.razorpay_body(fields, order_id)
        net = {"transport": transport, "cookie_jar": cookie_jar, "capture": capture, "http_client": http_client}
        finalized = False
        try:
            details = await rz.post_razorpayment_details(token, nonce, body, 50, **net)
            options = rz.checkout_options(details["keyId"], details["orderid"], fields, order_id)
            sys.stdout.write("Opening the HDFC/Razorpay payment page in the in-app browser for the order just created.\n")
            sys.stdout.write(
                "Complete the payment there. An HTTP 200 or the overlay opening is NOT settlement; "
                "do NOT resubmit the booking.\n"
            )
            sys.stdout.flush()
            raw = await _call_blocking(
                self._bridge, self._bridge.openRazorpay, rz.checkout_html(options), "https://checkout.razorpay.com/"
            )
            payload = _parse_result(raw)
            if payload is not None:
                fin_body = rz.finalize_body(
                    fields,
                    order_id,
                    payload["razorpay_order_id"],
                    payload["razorpay_payment_id"],
                    payload["razorpay_signature"],
                )
                fin_data = await rz.post_get_payment_response_razor(token, nonce, fin_body, 50, **net)
                finalized = True
                completion.observe(
                    ttd_http.BASE + rz.FINALIZE_PATH,
                    "POST",
                    200,
                    json.dumps(fin_body, ensure_ascii=False, separators=(",", ":")),
                    json.dumps(fin_data, ensure_ascii=False, separators=(",", ":")),
                )
            else:
                sys.stdout.write(
                    "No Razorpay result was captured (the payment page was closed or "
                    "dismissed). The order already exists; do NOT resubmit the booking.\n"
                )
                sys.stdout.flush()
        except asyncio.CancelledError:
            raise
        except Exception as err:  # noqa: BLE001
            if isinstance(err, PaymentError):
                raise
            raise PaymentError(
                "Razorpay checkout could not continue. Review saved payment evidence and "
                "TTD history; do not rerun booking/payment. The order already exists."
            ) from None
        finally:
            if finalized and not completion.publish(force=True):
                sys.stdout.write(
                    "Payment evidence remains unsaved; the saved payment state may be "
                    "stale. Check the order in TTD history.\n"
                )
                sys.stdout.flush()
            else:
                completion.publish(force=True)
        return completion.snapshot()


def _parse_result(raw: Any) -> Optional[dict[str, str]]:
    """The Razorpay handler result, only when all three fields are present (same rule as the CDP driver)."""
    if raw is None or not str(raw).strip():
        return None
    try:
        payload = json.loads(str(raw))
    except ValueError:
        return None
    if not isinstance(payload, dict) or payload.get("dismissed"):
        return None
    out: dict[str, str] = {}
    for key in ("razorpay_payment_id", "razorpay_order_id", "razorpay_signature"):
        value = payload.get(key)
        if not isinstance(value, str) or not value:
            return None
        out[key] = value
    return out


@contextlib.contextmanager
def installed(bridge: Any) -> Iterator[None]:
    """Replace the engine's checkout browsers for the duration of a run."""
    saved = (icici_payment.CheckoutBrowser, razorpay_payment.RazorpayCheckoutBrowser)
    icici_payment.CheckoutBrowser = lambda channel=None, port=9333: AndroidCheckoutBrowser(bridge, channel, port)
    razorpay_payment.RazorpayCheckoutBrowser = lambda channel=None, port=9333: AndroidRazorpayBrowser(
        bridge, channel, port
    )
    try:
        yield
    finally:
        icici_payment.CheckoutBrowser, razorpay_payment.RazorpayCheckoutBrowser = saved
