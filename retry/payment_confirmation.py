"""Observe the captured Paytm completion flow without sending any requests.

Completion is browser evidence of gateway success and TTD's acknowledgement
redirect. It does not independently verify settlement or a darshan receipt.
"""
from __future__ import annotations

from decimal import Decimal
import json
import re
import time
import urllib.parse

TTD = "https://tirupatibalaji.ap.gov.in"
PAYTM = "https://securegw.paytm.in"
STATUS_PATH = "/theia/v1/transactionStatus"
CALLBACK_PATH = "/wlpgpayment/getPaymentResponsePaytm"
MAX_BODY = 65536
MATCH_FIELDS = ("ORDERID", "MID", "TXNID")


def money(value):
    """Use exact, finite rupee values; never accept floats or exponent syntax."""
    if type(value) is int:
        value = str(value)
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{1,12}(?:\.[0-9]{1,2})?", value):
        return None
    amount = Decimal(value)
    return amount if amount > 0 else None


def endpoint(url, origin, path):
    try:
        if (not isinstance(url, str) or len(url) > 16384 or "\\" in url
                or any(ord(c) <= 32 for c in url)):
            return None
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme + "://" + parsed.netloc != origin or parsed.path != path:
            return None
        return parsed
    except ValueError:
        return None


def unique_json(body):
    """Reject duplicate JSON keys rather than silently selecting a status."""
    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise ValueError("Duplicate JSON field")
            result[key] = value
        return result

    return json.loads(body, object_pairs_hook=pairs)


class PaymentCompletion:
    def __init__(self, order_id, amount, on_update=None):
        if not isinstance(order_id, str) or not order_id or money(amount) is None:
            raise ValueError("Payment observation requires the new order and amount.")
        self.order_id, self.amount = order_id, money(amount)
        self.on_update = on_update
        self.gateway = None
        self.callback = None
        self.gateway_checksums = {}
        self.callback_checksums = {}
        self.matched = False
        self.conflict = False
        self.last_snapshot = None
        self.retry_snapshot = None
        self.retry_at = 0.0
        self.save_warning = False

    def valid_transaction(self, txn):
        return (isinstance(txn, dict) and txn.get("ORDERID") == self.order_id
                and txn.get("STATUS") == "TXN_SUCCESS" and txn.get("RESPCODE") == "01"
                and txn.get("CURRENCY") == "INR" and money(txn.get("TXNAMOUNT")) == self.amount
                and all(isinstance(txn.get(k), str) and bool(txn[k])
                        for k in (*MATCH_FIELDS, "CHECKSUMHASH")))

    def identity(self, txn):
        # These values live in memory only, never in saved confirmation metadata.
        return tuple(txn[k] for k in MATCH_FIELDS)

    def acknowledgement(self, location):
        if (not isinstance(location, str) or len(location) > 16384 or "\\" in location
                or any(ord(c) <= 32 for c in location)):
            return False
        parsed = endpoint(urllib.parse.urljoin(TTD + CALLBACK_PATH, location or ""),
                          TTD, "/index.html")
        if parsed is None or parsed.query:
            return False
        parts = urllib.parse.unquote(parsed.fragment).split("/")
        return (len(parts) >= 4 and parts[:2] == ["", "acknowledgement_Srivani_currentday"]
                and parts[2] == self.order_id and money(parts[3]) == self.amount)

    def snapshot(self):
        if self.gateway is None:
            return None
        complete = self.matched and not self.conflict
        state = ("payment_confirmation_conflict" if self.conflict else
                 "payment_completion_observed" if complete else "gateway_success_ttd_unverified")
        return {"state": state, "confirmation": {
            "source": "checkout_browser", "gateway": "Paytm",
            "gateway_status": "TXN_SUCCESS", "response_code": "01",
            "amount": format(self.amount, ".2f"), "currency": "INR",
            "ttd_callback_acknowledged": complete, "receipt_verified": False,
        }}

    def publish(self, *, force=False):
        """Deliver the latest evidence; acknowledge it only after a successful save.

        Returning False from on_update requests a local retry. Existing passive
        listeners returning None are still supported. No HTTP request is retried.
        """
        self.matched = self.matched or (
            self.callback is not None and self.callback == self.gateway
            and bool(self.gateway_checksums.keys() & self.callback_checksums.keys()))
        snapshot = self.snapshot()
        if snapshot is None or snapshot == self.last_snapshot:
            return True
        if not force and snapshot == self.retry_snapshot and time.monotonic() < self.retry_at:
            return False
        try:
            saved = self.on_update is None or self.on_update(self.snapshot()) is not False
        except OSError:
            saved = False
        if saved:
            self.last_snapshot = snapshot
            self.retry_snapshot = None
            self.retry_at = 0.0
            self.save_warning = False
            return True
        self.retry_snapshot = snapshot
        self.retry_at = time.monotonic() + 1.0
        if not self.save_warning:
            print("Could not save payment completion evidence; the existing payment guard is retained. "
                  "The local save will be retried while checkout is open.", flush=True)
            self.save_warning = True
        return False

    def observe(self, url, method, status, request_headers, request_body,
                response_headers, response_body=None):
        """Consume responses already made by checkout; malformed data stays unknown."""
        try:
            self._observe(url, method, status, request_headers, request_body,
                          response_headers, response_body)
        except (ValueError, TypeError, UnicodeError, AttributeError, RecursionError):
            return

    @staticmethod
    def remember(checksums, checksum):
        # The two terminal polls in the capture carry different checksums.
        # Correlate either response, with bounded storage and no downgrade after
        # an already matched handoff. This is not checksum signature validation.
        checksums[checksum] = None
        if len(checksums) > 32:
            del checksums[next(iter(checksums))]

    def _observe(self, url, method, status, request_headers, request_body,
                 response_headers, response_body):
        if method != "POST":
            return
        parsed = endpoint(url, PAYTM, STATUS_PATH)
        if parsed is not None and status == 200 and not parsed.fragment:
            query = urllib.parse.parse_qs(parsed.query, keep_blank_values=True, max_num_fields=10)
            if (len(query.get("orderId", [])) != 1 or query["orderId"][0] != self.order_id
                    or len(query.get("mid", [])) != 1 or not query["mid"][0]):
                return
            if not isinstance(response_body, (str, bytes)) or len(response_body) > MAX_BODY:
                return
            data = unique_json(response_body)
            body = data.get("body") if isinstance(data, dict) else None
            if not isinstance(body, dict) or body.get("isPollingRequired") is not False:
                return
            txn = body.get("txnInfo")
            info = body.get("resultInfo")
            if (not self.valid_transaction(txn) or txn["MID"] != query["mid"][0]
                    or not isinstance(info, dict) or info.get("resultStatus") != "S"
                    or info.get("resultCode") != "01"):
                return
            identity = self.identity(txn)
            if self.gateway is not None and self.gateway != identity:
                self.conflict = True
            else:
                self.gateway = identity
                self.remember(self.gateway_checksums, txn["CHECKSUMHASH"])
            if self.callback is not None and self.callback != identity:
                self.conflict = True
            self.publish()
            return

        parsed = endpoint(url, TTD, CALLBACK_PATH)
        if parsed is None or parsed.query or parsed.fragment or status != 302:
            return
        content_type = request_headers.get("content-type", "").split(";", 1)[0].strip().lower()
        if content_type != "application/x-www-form-urlencoded":
            return
        if not isinstance(request_body, str) or len(request_body) > MAX_BODY:
            return
        fields = urllib.parse.parse_qs(request_body, keep_blank_values=True, max_num_fields=32)
        if any(len(values) != 1 for values in fields.values()):
            return
        txn = {key: values[0] for key, values in fields.items()}
        if not self.valid_transaction(txn) or not self.acknowledgement(response_headers.get("location")):
            return
        identity = self.identity(txn)
        if self.callback is not None and self.callback != identity:
            self.conflict = True
        else:
            self.callback = identity
            self.remember(self.callback_checksums, txn["CHECKSUMHASH"])
        if self.gateway is not None and self.gateway != identity:
            self.conflict = True
        self.publish()

    def finished(self, request):
        """Playwright context-wide hook, including checkout tabs and popups."""
        if (request.method != "POST" or
                (endpoint(request.url, PAYTM, STATUS_PATH) is None
                 and endpoint(request.url, TTD, CALLBACK_PATH) is None)):
            return
        try:
            response = request.response()
            if response is None:
                return
            body = None
            if endpoint(request.url, PAYTM, STATUS_PATH) is not None:
                if response.status != 200:
                    return
                if int(response.headers.get("content-length", "0")) > MAX_BODY:
                    return
                body = response.body()
            self.observe(request.url, request.method, response.status, request.headers,
                         request.post_data, response.headers, body)
        except (ValueError, TypeError, UnicodeError, AttributeError):
            # Bad/unfamiliar evidence cannot promote a payment to success.
            return
        except Exception:
            # A closing browser can make response bytes unavailable. Retain the
            # last observed evidence and the existing booking/payment guards.
            return
