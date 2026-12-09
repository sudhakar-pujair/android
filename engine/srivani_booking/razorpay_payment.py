"""Razorpay payment initiation and checkout driver (HDFC pgId=15 and non-WLPG banks).

Port of js/src/razorpayPayment.js. Lifecycle:
  1. Attach over CDP to the user's running debug Chrome (never self-launches).
  2. POST /wlpgpayment/razorpaymentDetails (14-key body) -> {orderid, keyId}. Never retried.
  3. Open a new tab with Razorpay's official checkout.js for that order.
  4. On handler completion POST /wlpgpayment/getPaymentResponseRazor (16-key body, never retried)
     and validate {status: "SUCCESS", redirectUrl} before navigating to the TTD acknowledgement.
razorpay_signature is never logged (debug.redact_secrets covers it) and never placed in a URL.
"""

from __future__ import annotations

import asyncio
import json
import re
import sys
from typing import Any

from . import cdp
from . import http as ttd_http
from .collect_payment_api import capture_browser
from .errors import PaymentError, PaymentUncertain
from .icici_payment import _NO_CHROME, payment_fields, post_once, session_headers
from .payment_confirmation import RazorpayCompletion, unique_json

debugger_alive = cdp.debugger_alive

__all__ = ["payment_fields", "debugger_alive"]

PAYMENT_PATH = "/wlpgpayment/razorpaymentDetails"
FINALIZE_PATH = "/wlpgpayment/getPaymentResponseRazor"

RAZORPAY_BODY_KEYS = frozenset(
    {
        "amount", "firstName", "lastName", "pgId", "userId", "email", "orderId",
        "currency", "behalf", "modName", "mobileNumber", "address", "trustId", "trustName",
    }
)
FINALIZE_BODY_KEYS = frozenset(
    {
        "razorpay_payment_id", "razorpay_order_id", "razorpay_signature",
        "amount", "firstName", "lastName", "pgId", "email", "orderId",
        "currency", "behalf", "modName", "mobileNumber", "address", "trustId", "trustName",
    }
)

RESULT_BINDING = "__ttdRazorpayResult"
CHECKOUT_JS = "https://checkout.razorpay.com/v1/checkout.js"


def _text(value: Any, field: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise PaymentError(f"Missing {field} for payment.")
    return value.strip()


def razorpay_body(fields: Any, order_id: Any) -> dict[str, Any]:
    """Build the 14-key POST /wlpgpayment/razorpaymentDetails body."""
    if not isinstance(fields, dict):
        raise PaymentError("Razorpay payment fields must be an object.")
    order = _text(order_id, "order id")
    body = {**fields, "orderId": order}
    if set(body) != RAZORPAY_BODY_KEYS:
        raise PaymentError("Razorpay body does not match the captured field set.")
    pg_id = body["pgId"]
    if not isinstance(pg_id, str) or not re.fullmatch(r"[0-9]+", pg_id) or int(pg_id) <= 0:
        raise PaymentError("Razorpay body pgId must be a positive integer string.")
    return body


def finalize_body(
    fields: Any,
    order_id: Any,
    razorpay_order_id: Any,
    razorpay_payment_id: Any,
    razorpay_signature: Any,
) -> dict[str, Any]:
    """Build the 16-key POST /wlpgpayment/getPaymentResponseRazor body."""
    if not isinstance(fields, dict):
        raise PaymentError("Razorpay payment fields must be an object.")
    order = _text(order_id, "order id")
    for value, name in (
        (razorpay_order_id, "razorpay_order_id"),
        (razorpay_payment_id, "razorpay_payment_id"),
        (razorpay_signature, "razorpay_signature"),
    ):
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


def checkout_options(key_id: Any, orderid: Any, fields: Any, ttd_order_id: Any) -> dict[str, Any]:
    """Razorpay checkout.js options (amount converted from rupees to paise)."""
    if not isinstance(fields, dict):
        raise PaymentError("Razorpay payment fields must be an object.")
    key = _text(key_id, "Razorpay key id")
    order = _text(orderid, "Razorpay order id")
    rupees = fields.get("amount")
    if not isinstance(rupees, int) or isinstance(rupees, bool) or rupees <= 0:
        raise PaymentError("Razorpay amount must be a positive rupee integer.")
    return {
        "key": key,
        "order_id": order,
        "amount": rupees * 100,
        "currency": "INR",
        "name": "TTD Srivani Darshan",
        "description": f"Srivani booking {_text(ttd_order_id, 'order id')}",
        "prefill": {
            "contact": fields.get("mobileNumber") or "",
            "email": fields.get("email") or "",
        },
    }


def checkout_html(options: dict[str, Any]) -> str:
    """Minimal HTML page that loads Razorpay's official checkout.js and opens the overlay."""
    payload = (
        json.dumps(options, ensure_ascii=False, separators=(",", ":"))
        .replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("&", "\\u0026")
    )
    return (
        '<!doctype html><html><head><meta charset="utf-8">'
        "<title>TTD Srivani Payment</title>"
        f'<script src="{CHECKOUT_JS}"></script></head>'
        "<body><p>Complete your HDFC/Razorpay payment in this window.</p>"
        "<script>\n"
        f"var __opts = {payload};\n"
        f"__opts.handler = function(response){{ try {{ window.{RESULT_BINDING}({{"
        "razorpay_payment_id: response.razorpay_payment_id,"
        "razorpay_order_id: response.razorpay_order_id,"
        "razorpay_signature: response.razorpay_signature}); } catch (e) {} };\n"
        "__opts.modal = __opts.modal || {};\n"
        f"__opts.modal.ondismiss = function(){{ try {{ window.{RESULT_BINDING}({{dismissed: true}}); }} catch (e) {{}} }};\n"
        "try { var __rzp = new Razorpay(__opts); __rzp.open(); } catch (e) {}\n"
        "</script></body></html>"
    )


def result_html(ttd_order_id: Any) -> str:
    """Local 'unconfirmed / do not resubmit' screen shown when Razorpay finalization is not confirmed."""
    order = (
        ("" if ttd_order_id is None else str(ttd_order_id))
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )
    return (
        '<!doctype html><html><head><meta charset="utf-8">'
        "<title>TTD Srivani Payment - booking NOT confirmed</title></head>"
        '<body style="font-family: sans-serif; max-width: 640px; margin: 40px auto; line-height: 1.5;">'
        "<h1>Booking is NOT confirmed</h1>"
        "<p>Your payment may have been captured, but TTD did not confirm the "
        "Srivani booking. An HTTP 200 or the payment overlay opening is NOT a "
        "settlement and is NOT a darshan receipt.</p>"
        "<p><strong>Do NOT pay again and do NOT resubmit this booking.</strong> "
        "Resubmitting could create a duplicate order or a duplicate charge.</p>"
        "<p>Check the status with TTD (their booking history) and with your bank "
        "before taking any further action.</p>"
        f"<p>TTD order id: <strong>{order}</strong></p>"
        "</body></html>"
    )


def _is_ttd(url: Any) -> bool:
    return isinstance(url, str) and url.startswith(f"{ttd_http.BASE}/")


async def ttd_post(
    api_path: str,
    token: str,
    nonce: str,
    body: dict[str, Any],
    timeout: float = 50,
    *,
    transport: Any = None,
    cookie_jar: Any = None,
    capture: Any = None,
    http_client: Any = None,
) -> Any:
    """POST one of the two same-origin Razorpay TTD endpoints without retries."""
    if api_path not in (PAYMENT_PATH, FINALIZE_PATH):
        raise PaymentError("Refusing to POST the TTD session to an unexpected path.")
    url = ttd_http.BASE + api_path
    if not _is_ttd(url):
        raise PaymentError("Refusing to send the TTD session to a non-TTD host.")
    session_headers(token, nonce)

    payload = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    headers = {
        **ttd_http.build_api_headers(method="POST", content_type="application/json", token=token, nonce=nonce),
        "Content-Length": str(len(payload)),
    }
    jar = cookie_jar if isinstance(cookie_jar, ttd_http.CookieJar) else None
    extra = {} if transport is not None else {"max_bytes": 1_000_001}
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
            **extra,
        )
    except Exception:  # noqa: BLE001
        raise PaymentUncertain(
            f"Razorpay call to {api_path} result is unknown; no retry was made. "
            "The booking order already exists; do NOT resubmit the booking. Check TTD history."
        ) from None

    if res.status != 200:
        raise PaymentUncertain(
            f"Razorpay call to {api_path} returned HTTP {res.status}; no retry was made. "
            "The booking order already exists; do NOT resubmit the booking. Check TTD history."
        )
    size = len(res.body) if transport is not None else res.size
    if size > 1_000_000:
        raise PaymentUncertain(f"Unexpectedly large response from {api_path}; no retry was made.")
    try:
        return unique_json(res.body)
    except Exception:  # noqa: BLE001
        raise PaymentUncertain(
            f"Razorpay call to {api_path} returned an unreadable body; no retry was made. "
            "Check the order on TTD before taking further action."
        ) from None


async def post_razorpayment_details(
    token: str, nonce: str, body: dict[str, Any], timeout: float = 50, **opts: Any
) -> dict[str, str]:
    data = await ttd_post(PAYMENT_PATH, token, nonce, body, timeout, **opts)
    if not isinstance(data, dict):
        raise PaymentUncertain("razorpaymentDetails returned an unexpected shape; no retry was made.")
    orderid = data.get("orderid")
    key_id = data.get("keyId")
    if not isinstance(orderid, str) or not orderid.strip() or not isinstance(key_id, str) or not key_id.strip():
        raise PaymentUncertain(
            "razorpaymentDetails did not return a usable orderid/keyId; no retry was made. "
            "The booking order already exists; do NOT resubmit the booking. Check TTD history."
        )
    return {"orderid": orderid.strip(), "keyId": key_id.strip()}


async def post_get_payment_response_razor(
    token: str, nonce: str, body: dict[str, Any], timeout: float = 50, **opts: Any
) -> dict[str, Any]:
    data = await ttd_post(FINALIZE_PATH, token, nonce, body, timeout, **opts)
    if not isinstance(data, dict) or data.get("status") != "SUCCESS" or not data.get("redirectUrl"):
        raise PaymentUncertain(
            "getPaymentResponseRazor did not report SUCCESS with a redirect; no retry was made. "
            "The booking order already exists; do NOT resubmit the booking. Check TTD history."
        )
    return data


class RazorpayCheckoutBrowser:
    """CDP-attached Razorpay checkout driver."""

    def __init__(self, channel: str | None = None, remote_debugging_port: int = 9333):
        if channel not in (None, "chrome", "msedge"):
            raise PaymentError("payment_browser_channel must be chrome, msedge, or null.")
        self.channel = channel
        self.port = remote_debugging_port
        self.browser: Any = None
        self.context: Any = None

    async def start(self) -> "RazorpayCheckoutBrowser":
        try:
            endpoint = f"http://127.0.0.1:{self.port}"
            if not await cdp.debugger_alive(endpoint):
                raise PaymentError(_NO_CHROME.format(port=self.port))
            self.browser = await cdp.connect_over_cdp(endpoint)
            contexts = self.browser.contexts
            self.context = contexts[0] if contexts else await self.browser.new_context()
            return self
        except Exception as err:  # noqa: BLE001
            await self.close()
            if isinstance(err, PaymentError):
                raise
            raise PaymentError(
                "Cannot open Razorpay checkout. Start your browser with "
                f"--remote-debugging-port={self.port} before booking, then retry. "
                "The booking order already exists; payment initiation has not run. "
                "Do not resubmit the booking."
            ) from None

    async def close(self) -> None:
        browser = self.browser
        self.browser = None
        self.context = None
        await cdp.close_browser(browser)

    async def __aenter__(self) -> "RazorpayCheckoutBrowser":
        return self

    async def __aexit__(self, *exc: Any) -> None:
        await self.close()

    async def _render_result(self, page: Any, snapshot: Any, redirect_url: Any, ttd_order_id: Any) -> None:
        if page is None or page.is_closed():
            return
        confirmed = (
            snapshot is not None
            and snapshot.get("state") == "payment_completion_observed"
            and isinstance(redirect_url, str)
            and bool(redirect_url)
        )
        try:
            if confirmed:
                await page.goto(redirect_url, wait_until="load", timeout=45000)
            else:
                await page.set_content(result_html(ttd_order_id), wait_until="load", timeout=45000)
        except Exception:  # noqa: BLE001 - best-effort visual rendering
            pass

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
    ) -> dict[str, Any] | None:
        auth = session_headers(token, nonce)
        if not isinstance(fields, dict):
            raise PaymentError("Missing Razorpay payment fields for checkout.")
        try:
            completion = RazorpayCompletion(order_id, amount, on_update)
        except ValueError:
            raise PaymentError("Missing new order/amount for payment observation.") from None
        body = razorpay_body(fields, order_id)
        context = self.context
        captured: dict[str, str] = {}
        net = {"transport": transport, "cookie_jar": cookie_jar, "capture": capture, "http_client": http_client}

        def result_binding(_source: Any, payload: Any) -> None:
            if captured or not isinstance(payload, dict) or payload.get("dismissed"):
                return
            pid = payload.get("razorpay_payment_id")
            oid = payload.get("razorpay_order_id")
            sig = payload.get("razorpay_signature")
            if all(isinstance(v, str) and v for v in (pid, oid, sig)):
                captured["razorpay_payment_id"] = pid
                captured["razorpay_order_id"] = oid
                captured["razorpay_signature"] = sig

        async def route_request(route: Any) -> None:
            request = route.request
            if _is_ttd(request.url):
                headers = {**request.headers, **auth}
            else:
                headers = {
                    k: v
                    for k, v in request.headers.items()
                    if k.lower() not in ("ttd-auth-token", "x-payment-nonce")
                }
            try:
                await route.continue_(headers=headers)
            except Exception:  # noqa: BLE001 - page/context closed mid-flight
                pass

        await context.route("**/*", route_request)
        context.on("requestfinished", completion.finished)
        browser_capture = capture_browser(context, capture)

        page = None
        finalized = False
        finalize_redirect_url = None
        try:
            details = await post_razorpayment_details(token, nonce, body, 50, **net)
            options = checkout_options(details["keyId"], details["orderid"], fields, order_id)

            sys.stdout.write(
                "Attached to your browser. Opening the HDFC/Razorpay payment page "
                "for the order just created.\n"
            )
            sys.stdout.write(
                "Complete the payment in the new tab. An HTTP 200 or the overlay "
                "opening is NOT settlement; do NOT resubmit the booking.\n"
            )
            sys.stdout.flush()

            page = await context.new_page()
            await page.expose_binding(RESULT_BINDING, result_binding)
            await page.set_content(checkout_html(options), wait_until="load", timeout=45000)

            while self.browser.is_connected():
                snap = completion.snapshot()
                if snap is not None and snap["state"] == "payment_completion_observed":
                    break
                if captured:
                    break
                if page.is_closed():
                    break
                try:
                    await page.wait_for_timeout(250)
                except Exception:  # noqa: BLE001
                    if self.browser.is_connected() and not page.is_closed():
                        raise RuntimeError("page error") from None
                completion.publish()

            if captured:
                fin_body = finalize_body(
                    fields,
                    order_id,
                    captured["razorpay_order_id"],
                    captured["razorpay_payment_id"],
                    captured["razorpay_signature"],
                )
                fin_data = await post_get_payment_response_razor(token, nonce, fin_body, 50, **net)
                redirect = fin_data.get("redirectUrl") if isinstance(fin_data, dict) else None
                finalize_redirect_url = redirect if isinstance(redirect, str) else None
                finalized = True
                completion.observe(
                    ttd_http.BASE + FINALIZE_PATH,
                    "POST",
                    200,
                    json.dumps(fin_body, ensure_ascii=False, separators=(",", ":")),
                    json.dumps(fin_data, ensure_ascii=False, separators=(",", ":")),
                )
                for _ in range(8):
                    completion.publish()
                    snap = completion.snapshot()
                    if snap is not None and snap["state"] == "payment_completion_observed":
                        break
                    if not self.browser.is_connected():
                        break
                    try:
                        await page.wait_for_timeout(100)
                    except Exception:  # noqa: BLE001
                        break
            else:
                sys.stdout.write(
                    "No Razorpay result was captured (the payment page was closed or "
                    "dismissed). The order already exists; do NOT resubmit the booking.\n"
                )
                sys.stdout.flush()

            await self._render_result(page, completion.snapshot(), finalize_redirect_url, order_id)
        except asyncio.CancelledError:
            raise
        except Exception as err:  # noqa: BLE001
            await self._render_result(page, None, None, order_id)
            if isinstance(err, PaymentError):
                raise
            raise PaymentError(
                "Razorpay checkout could not continue (browser closed or detached). "
                "Review saved payment evidence and TTD history; do not rerun "
                "booking/payment. The order already exists."
            ) from None
        finally:
            try:
                context.remove_listener("requestfinished", completion.finished)
            except Exception:  # noqa: BLE001
                pass
            if finalized and not completion.publish(force=True):
                sys.stdout.write(
                    "Payment evidence remains unsaved; the saved payment state may be "
                    "stale. Check the order in TTD history.\n"
                )
                sys.stdout.flush()
            else:
                completion.publish(force=True)
            try:
                await context.unroute("**/*", route_request)
            except Exception:  # noqa: BLE001
                pass
            if browser_capture:
                browser_capture.detach(context)

        return completion.snapshot()
