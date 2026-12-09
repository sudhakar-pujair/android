"""Passive browser payment completion observers (Paytm/WLPG and Razorpay).

Port of js/src/paymentConfirmation.js. Issues zero HTTP requests and never retries
payment endpoints:
  - Paytm/WLPG: correlates a terminal POST /theia/v1/transactionStatus
    (STATUS=TXN_SUCCESS, RESPCODE=01, isPollingRequired=false) with the TTD
    POST /wlpgpayment/getPaymentResponsePaytm 302 redirect to
    /index.html#/acknowledgement_Srivani_currentday/{orderId}/{amount}.
  - Razorpay: correlates POST /wlpgpayment/getPaymentResponseRazor (orderId, amount,
    razorpay_order_id) with HTTP 200 {status: "SUCCESS", redirectUrl}.
  - Contradictory valid Paytm identities become payment_confirmation_conflict.
"""

from __future__ import annotations

import json
import re
import sys
import time
from typing import Any, Callable
from urllib.parse import SplitResult, parse_qsl, unquote, urljoin, urlsplit

from . import http as _ttd_http

TTD = "https://tirupatibalaji.ap.gov.in"  # default origin; _ttd() follows the (loopback-only) test override
PAYTM = "https://securegw.paytm.in"
STATUS_PATH = "/theia/v1/transactionStatus"
CALLBACK_PATH = "/wlpgpayment/getPaymentResponsePaytm"
RAZOR_FINALIZE_PATH = "/wlpgpayment/getPaymentResponseRazor"
MAX_BODY = 65536
MATCH_FIELDS = ("ORDERID", "MID", "TXNID")



def _ttd() -> str:
    return _ttd_http.BASE


_MONEY_RE = re.compile(r"^[0-9]{1,12}(?:\.[0-9]{1,2})?$")


def _out(text: str) -> None:
    sys.stdout.write(text)
    sys.stdout.flush()


def money(value: Any) -> str | None:
    """Normalize a positive INR amount to a two-decimal string ('10500.00'), or None."""
    if isinstance(value, bool):
        return None
    if isinstance(value, float):
        s = str(int(value)) if value.is_integer() else repr(value)
    elif isinstance(value, int):
        s = str(value)
    else:
        s = value
    if not isinstance(s, str) or not _MONEY_RE.match(s):
        return None
    num = float(s)
    return f"{num:.2f}" if num > 0 else None


def _origin(parts: SplitResult) -> str:
    host = (parts.hostname or "").lower()
    port = parts.port
    default = {"https": 443, "http": 80}.get(parts.scheme)
    if ":" in host:
        host = f"[{host}]"
    if port is not None and port != default:
        host = f"{host}:{port}"
    return f"{parts.scheme}://{host}"


def _has_bad_chars(value: str) -> bool:
    return "\\" in value or any(ord(c) <= 32 for c in value)


def endpoint_url(url: Any, origin: str, path_str: str) -> SplitResult | None:
    """Validate a URL against an exact origin and pathname."""
    try:
        if not isinstance(url, str) or len(url) > 16384 or _has_bad_chars(url):
            return None
        parts = urlsplit(url)
        if _origin(parts) != origin or parts.path != path_str:
            return None
        return parts
    except ValueError:
        return None


def _reject_duplicates(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for key, value in pairs:
        if key in out:
            raise ValueError("Duplicate JSON field")
        out[key] = value
    return out


def _reject_constant(name: str) -> Any:
    raise ValueError(f"Invalid JSON constant {name}")


def unique_json(body: str | bytes | bytearray) -> Any:
    """Parse JSON while rejecting duplicate object keys at any nesting depth."""
    if isinstance(body, (bytes, bytearray)):
        text = bytes(body).decode("utf-8", errors="replace")
    else:
        text = body
    if not isinstance(text, str):
        raise ValueError("JSON input must be a string or bytes")
    return json.loads(text, object_pairs_hook=_reject_duplicates, parse_constant=_reject_constant)


def valid_transaction(txn: Any, order_id: str, amount: str) -> bool:
    if not isinstance(txn, dict):
        return False
    if txn.get("ORDERID") != order_id:
        return False
    if txn.get("STATUS") != "TXN_SUCCESS":
        return False
    if txn.get("RESPCODE") != "01":
        return False
    if txn.get("CURRENCY") != "INR":
        return False
    if money(txn.get("TXNAMOUNT")) != amount:
        return False
    for field in (*MATCH_FIELDS, "CHECKSUMHASH"):
        value = txn.get(field)
        if not isinstance(value, str) or not value:
            return False
    return True


def _validate_ack_location(location: Any, base_path: str, order_id: str, amount: str) -> bool:
    if not isinstance(location, str) or len(location) > 16384 or _has_bad_chars(location):
        return False
    try:
        resolved = urljoin(_ttd() + base_path, location or "")
    except ValueError:
        return False
    parsed = endpoint_url(resolved, _ttd(), "/index.html")
    if parsed is None or parsed.query:
        return False
    try:
        fragment = unquote(parsed.fragment, errors="strict")
    except UnicodeDecodeError:
        return False
    parts = fragment.split("/")
    if len(parts) < 4:
        return False
    if parts[0] != "" or parts[1] != "acknowledgement_Srivani_currentday":
        return False
    if parts[2] != order_id:
        return False
    return money(parts[3]) == amount


def acknowledgement(location: Any, order_id: str, amount: str) -> bool:
    return _validate_ack_location(location, CALLBACK_PATH, order_id, amount)


def srivani_acknowledgement(location: Any, order_id: str, amount: str) -> bool:
    return _validate_ack_location(location, RAZOR_FINALIZE_PATH, order_id, amount)


def _body_len(value: Any) -> int:
    if isinstance(value, (bytes, bytearray)):
        return len(value)
    return len(str(value).encode("utf-8"))


def _is_text_or_bytes(value: Any) -> bool:
    return bool(value) and isinstance(value, (str, bytes, bytearray))


class _Publisher:
    """Shared save/retry bookkeeping for both observers."""

    on_update: Callable[[dict[str, Any]], Any] | None

    def _init_publish(self, order_id: Any, amount: Any, on_update: Any) -> None:
        normalized = money(amount)
        if not isinstance(order_id, str) or not order_id or normalized is None:
            raise ValueError("Payment observation requires the new order and amount.")
        self.order_id = order_id
        self.amount = normalized
        self.on_update = on_update
        self.matched = False
        self.conflict = False
        self.last_snapshot: str | None = None
        self.retry_snapshot: str | None = None
        self.retry_at = 0.0
        self.save_warning = False

    def snapshot(self) -> dict[str, Any] | None:  # pragma: no cover - overridden
        raise NotImplementedError

    def _publish_snapshot(self, force: bool) -> bool:
        snap = self.snapshot()
        snap_key = None if snap is None else json.dumps(snap, sort_keys=True)
        if snap is None or snap_key == self.last_snapshot:
            return True
        if not force and snap_key == self.retry_snapshot and time.time() * 1000 < self.retry_at:
            return False
        saved = True
        try:
            if self.on_update is not None:
                saved = self.on_update(self.snapshot()) is not False
        except Exception:  # noqa: BLE001
            saved = False
        if saved:
            self.last_snapshot = snap_key
            self.retry_snapshot = None
            self.retry_at = 0.0
            self.save_warning = False
            return True
        self.retry_snapshot = snap_key
        self.retry_at = time.time() * 1000 + 1000
        if not self.save_warning:
            _out(
                "Could not save payment completion evidence; the existing payment guard is retained. "
                "The local save will be retried while checkout is open.\n"
            )
            self.save_warning = True
        return False


class PaymentCompletion(_Publisher):
    """Paytm / WLPG completion observer."""

    def __init__(self, order_id: Any, amount: Any, on_update: Any = None):
        self._init_publish(order_id, amount, on_update)
        self.gateway: tuple[Any, ...] | None = None
        self.callback: tuple[Any, ...] | None = None
        self.gateway_checksums: dict[str, None] = {}
        self.callback_checksums: dict[str, None] = {}

    @property
    def orderId(self) -> str:  # noqa: N802 - mirrors the JS attribute
        return self.order_id

    def snapshot(self) -> dict[str, Any] | None:
        if self.gateway is None:
            return None
        complete = self.matched and not self.conflict
        if self.conflict:
            state = "payment_confirmation_conflict"
        elif complete:
            state = "payment_completion_observed"
        else:
            state = "gateway_success_ttd_unverified"
        return {
            "state": state,
            "confirmation": {
                "source": "checkout_browser",
                "gateway": "Paytm",
                "gateway_status": "TXN_SUCCESS",
                "response_code": "01",
                "amount": self.amount,
                "currency": "INR",
                "ttd_callback_acknowledged": complete,
                "receipt_verified": False,
            },
        }

    @staticmethod
    def _remember(checksums: dict[str, None], checksum: str) -> None:
        checksums[checksum] = None
        if len(checksums) > 32:
            del checksums[next(iter(checksums))]

    @staticmethod
    def _identity(txn: dict[str, Any]) -> tuple[Any, ...]:
        return tuple(txn.get(k) for k in MATCH_FIELDS)

    def publish(self, force: bool = False) -> bool:
        if not self.matched:
            overlap = any(k in self.callback_checksums for k in self.gateway_checksums)
            self.matched = (
                self.callback is not None
                and self.gateway is not None
                and self.callback == self.gateway
                and overlap
            )
        return self._publish_snapshot(force)

    def observe(
        self,
        url: Any,
        method: str,
        status: int,
        request_headers: dict[str, str] | None,
        request_body: Any,
        response_headers: dict[str, str] | None,
        response_body: Any = None,
    ) -> None:
        try:
            self._observe(url, method, status, request_headers or {}, request_body, response_headers or {}, response_body)
        except Exception:  # noqa: BLE001 - malformed evidence stays unpromoted
            pass

    def _observe(self, url, method, status, request_headers, request_body, response_headers, response_body) -> None:
        if method != "POST":
            return

        # 1. Paytm status poll
        paytm = endpoint_url(url, PAYTM, STATUS_PATH)
        if paytm is not None and status == 200 and not paytm.fragment:
            query = parse_qsl(paytm.query, keep_blank_values=True)
            order_ids = [v for k, v in query if k == "orderId"]
            mids = [v for k, v in query if k == "mid"]
            if len(order_ids) != 1 or order_ids[0] != self.order_id or len(mids) != 1 or not mids[0]:
                return
            if not _is_text_or_bytes(response_body) or _body_len(response_body) > MAX_BODY:
                return
            data = unique_json(response_body)
            if not isinstance(data, dict):
                return
            body = data.get("body")
            if not isinstance(body, dict) or body.get("isPollingRequired") is not False:
                return
            txn = body.get("txnInfo")
            info = body.get("resultInfo")
            if (
                not valid_transaction(txn, self.order_id, self.amount)
                or txn.get("MID") != mids[0]
                or not isinstance(info, dict)
                or info.get("resultStatus") != "S"
                or info.get("resultCode") != "01"
            ):
                return
            identity = self._identity(txn)
            if self.gateway is not None and self.gateway != identity:
                self.conflict = True
            else:
                self.gateway = identity
                self._remember(self.gateway_checksums, txn["CHECKSUMHASH"])
            if self.callback is not None and self.callback != identity:
                self.conflict = True
            self.publish()
            return

        # 2. TTD Paytm callback redirect
        ttd = endpoint_url(url, _ttd(), CALLBACK_PATH)
        if ttd is None or ttd.query or ttd.fragment or status != 302:
            return
        content_type = str(request_headers.get("content-type", "")).split(";")[0].strip().lower()
        if content_type != "application/x-www-form-urlencoded":
            return
        if not isinstance(request_body, str) or len(request_body) > MAX_BODY:
            return
        txn_obj: dict[str, str] = {}
        for count, (k, v) in enumerate(parse_qsl(request_body, keep_blank_values=True)):
            if count >= 32 or k in txn_obj:
                return
            txn_obj[k] = v
        location = response_headers.get("location", "")
        if not valid_transaction(txn_obj, self.order_id, self.amount) or not acknowledgement(
            location, self.order_id, self.amount
        ):
            return
        identity = self._identity(txn_obj)
        if self.callback is not None and self.callback != identity:
            self.conflict = True
        else:
            self.callback = identity
            self._remember(self.callback_checksums, txn_obj["CHECKSUMHASH"])
        if self.gateway is not None and self.gateway != identity:
            self.conflict = True
        self.publish()

    async def finished(self, request: Any) -> None:
        """Playwright `requestfinished` handler (Python API: properties, async response())."""
        if request.method != "POST":
            return
        is_paytm = endpoint_url(request.url, PAYTM, STATUS_PATH) is not None
        is_ttd = endpoint_url(request.url, _ttd(), CALLBACK_PATH) is not None
        if not is_paytm and not is_ttd:
            return
        try:
            response = await request.response()
            if response is None:
                return
            response_body = None
            if is_paytm:
                if response.status != 200:
                    return
                if _int_header(response.headers.get("content-length")) > MAX_BODY:
                    return
                response_body = await response.body()
            self.observe(
                request.url,
                request.method,
                response.status,
                request.headers,
                request.post_data,
                response.headers,
                response_body,
            )
        except Exception:  # noqa: BLE001 - ignore closing-browser body errors
            pass


def _int_header(value: Any) -> int:
    try:
        return int(str(value or "0"), 10)
    except ValueError:
        return 0


class RazorpayCompletion(_Publisher):
    """Razorpay completion observer."""

    def __init__(self, order_id: Any, amount: Any, on_update: Any = None):
        self._init_publish(order_id, amount, on_update)

    def snapshot(self) -> dict[str, Any] | None:
        if not self.matched and not self.conflict:
            return None
        return {
            "state": "payment_confirmation_conflict" if self.conflict else "payment_completion_observed",
            "confirmation": {
                "source": "checkout_browser",
                "gateway": "Razorpay",
                "gateway_status": "SUCCESS",
                "response_code": "SUCCESS",
                "amount": self.amount,
                "currency": "INR",
                "ttd_callback_acknowledged": self.matched and not self.conflict,
                "receipt_verified": False,
            },
        }

    def publish(self, force: bool = False) -> bool:
        return self._publish_snapshot(force)

    def observe(self, url: Any, method: str, status: int, request_body: Any, response_body: Any) -> None:
        try:
            self._observe(url, method, status, request_body, response_body)
        except Exception:  # noqa: BLE001
            pass

    def _observe(self, url, method, status, request_body, response_body) -> None:
        if method != "POST" or status != 200:
            return
        parsed = endpoint_url(url, _ttd(), RAZOR_FINALIZE_PATH)
        if parsed is None or parsed.query or parsed.fragment:
            return
        if not _is_text_or_bytes(request_body) or _body_len(request_body) > MAX_BODY:
            return
        request = unique_json(request_body)
        if (
            not isinstance(request, dict)
            or request.get("orderId") != self.order_id
            or money(request.get("amount")) != self.amount
            or not isinstance(request.get("razorpay_order_id"), str)
            or not request.get("razorpay_order_id")
        ):
            return
        if not _is_text_or_bytes(response_body) or _body_len(response_body) > MAX_BODY:
            return
        data = unique_json(response_body)
        if not isinstance(data, dict) or data.get("status") != "SUCCESS":
            return
        if not srivani_acknowledgement(data.get("redirectUrl"), self.order_id, self.amount):
            return
        self.matched = True
        self.publish()

    async def finished(self, request: Any) -> None:
        if request.method != "POST" or endpoint_url(request.url, _ttd(), RAZOR_FINALIZE_PATH) is None:
            return
        try:
            response = await request.response()
            if response is None or response.status != 200:
                return
            if _int_header(response.headers.get("content-length")) > MAX_BODY:
                return
            body = await response.body()
            self.observe(request.url, request.method, response.status, request.post_data, body)
        except Exception:  # noqa: BLE001
            pass


__all__ = [
    "money",
    "endpoint_url",
    "unique_json",
    "valid_transaction",
    "acknowledgement",
    "srivani_acknowledgement",
    "PaymentCompletion",
    "RazorpayCompletion",
]
