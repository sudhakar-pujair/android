#!/usr/bin/env python3
"""Loopback-only mock of TTD, Google Sheets and the two Apps Script web apps (stdlib only).

    python3 android/mock-server/mock_server.py --port 18765

Modelled on the mock in engine/tests/test_cli_contract.py and engine/tests/e2e/run_e2e.mjs.
It binds to 127.0.0.1 only. The emulator reaches it through `adb reverse tcp:PORT tcp:PORT`
and the app (debug build) is pointed at it with SRIVANI_MOCK_ORIGIN. Nothing here talks to
the internet.

Served paths
  TTD            /v1/authenticate /user/getUserContext /common/getUserDetail/<id> /common/isDonorFlag
                 /dms/darshansummarySrivaniCurrentDay /eDonation/trustsandsubtrusts /dms/getnoOfPersons/<n>
                 /dms/validateAmount /common/getlinkstatus /common/banks /dms/continue
                 /dms/srivaniCurrentDayDarshanBooking (counted) /wlpgpayment/iciciPaymentDetails (302)
                 /pg/sendWLPGRequest.jsp (checkout page; records the ttd-auth-token / x-payment-nonce headers)
  Payment flows  paymentOutcome 'success' | 'failure' makes the checkout page POST /theia/v1/transactionStatus (Paytm
                 status poll) and then submit the callback form to /wlpgpayment/getPaymentResponsePaytm (302 to
                 /index.html#/acknowledgement_Srivani_currentday/<order>/<amount> or #/payment-failed); 'none' (default)
                 keeps the plain checkout page. gateway 'HDFC' lists pgId 15 and serves /wlpgpayment/razorpaymentDetails and
                 /wlpgpayment/getPaymentResponseRazor (the real Razorpay checkout.js cannot load offline).
  Google Sheets  /spreadsheets/d/<doc>/gviz/tq (Usernames tab CSV), /spreadsheets/d/<doc>/export (pilgrims CSV)
  Apps Script    /apps/usernames?action=list|lock|unlock|booked, /apps/login-details?hostname=..&username=..
  Control        POST /__mock/reset, POST /__mock/config {mode, releaseInSeconds, bookingStatus, paymentOutcome, gateway},
                 GET /__mock/state

The state endpoint exposes counters and booleans only, never the password or the token.
"""
from __future__ import annotations

import argparse
import json
import threading
import time
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

TOKEN = "e2e-token-0123456789"
NONCE = "nonce-e2e-1"
IST = timezone(timedelta(hours=5, minutes=30))


class State:
    def __init__(self, username: str, password: str, doc: str) -> None:
        self.username = username
        self.password = password
        self.doc = doc
        self.lock = threading.Lock()
        self.reset()

    def reset(self) -> None:
        with self.lock:
            self.mode = "open"  # "soldout" or "open"
            self.release_in = 8  # quotaReleaseTime = request time + this, until /__mock/config pins it
            self.release_at: float | None = None  # absolute epoch, set by releaseInSeconds
            # Seconds added to the clock of the Date header and the sold-out release time (soldout mode only).
            self.clock_shift = 0.0
            self.booking_status = 200
            self.hits: list[str] = []
            self.counts: dict[str, int] = {}
            self.auth_password_ok = False
            self.checkout_token_ok = False
            self.checkout_nonce_ok = False
            self.checkout_hits = 0
            self.locked: set[str] = set()
            self.lock_calls: list[str] = []
            self.unlock_calls: list[str] = []
            self.booked_calls: list[str] = []
            self.login_details: list[dict] = []
            self.sheet_requests = 0
            self.payment_outcome = "none"  # "success", "failure" or "none"
            self.gateway = "UNION"  # "UNION" or "HDFC"
            self.amount = 10500  # the amount the engine sent to the payment-details endpoint

    def hit(self, key: str) -> None:
        with self.lock:
            self.hits.append(key)
            self.counts[key] = self.counts.get(key, 0) + 1

    def snapshot(self) -> dict:
        with self.lock:
            return {
                "mode": self.mode,
                "hits": list(self.hits),
                "counts": dict(self.counts),
                "bookingPosts": self.counts.get("POST /dms/srivaniCurrentDayDarshanBooking", 0),
                "continuePosts": self.counts.get("POST /dms/continue", 0),
                "authPasswordOk": self.auth_password_ok,
                "checkoutHits": self.checkout_hits,
                "checkoutTokenOk": self.checkout_token_ok,
                "checkoutNonceOk": self.checkout_nonce_ok,
                "lockCalls": list(self.lock_calls),
                "unlockCalls": list(self.unlock_calls),
                "bookedCalls": list(self.booked_calls),
                "loginDetails": list(self.login_details),
                "sheetRequests": self.sheet_requests,
                "paymentOutcome": self.payment_outcome,
                "gateway": self.gateway,
                "amount": self.amount,
                "statusPolls": self.counts.get("POST /theia/v1/transactionStatus", 0),
                "callbackPosts": self.counts.get("POST /wlpgpayment/getPaymentResponsePaytm", 0),
                "razorpayDetailsPosts": self.counts.get("POST /wlpgpayment/razorpaymentDetails", 0),
                "razorpayFinalizePosts": self.counts.get("POST /wlpgpayment/getPaymentResponseRazor", 0),
            }


CHECKSUM = "chk-E2E-CHECKSUM-0001"
PAYTM_MID = "MID-E2E"
PAYTM_TXNID = "TXN-E2E-1"
ORDER_ID = "ORD-E2E-1"
def txn_fields(outcome: str, amount: int) -> dict:
    ok = outcome == "success"
    return {
        "ORDERID": ORDER_ID, "MID": PAYTM_MID, "TXNID": PAYTM_TXNID,
        "STATUS": "TXN_SUCCESS" if ok else "TXN_FAILURE", "RESPCODE": "01" if ok else "227", "CURRENCY": "INR",
        "TXNAMOUNT": f"{float(amount):.2f}", "CHECKSUMHASH": CHECKSUM,
    }
def ack_path(amount: int) -> str:
    return f"/index.html#/acknowledgement_Srivani_currentday/{ORDER_ID}/{amount}"
def posted_amount(body: bytes, default: int) -> int:
    try:
        value = json.loads(body or b"{}").get("amount")
        return int(value) if isinstance(value, (int, float, str)) and int(value) > 0 else default
    except (ValueError, TypeError, AttributeError):
        return default
def checkout_page(outcome: str, amount: int) -> str:
    if outcome not in ("success", "failure"):
        return "<html><head><title>Mock WLPG checkout</title></head><body><h1>Mock checkout</h1></body></html>"
    fields = "".join(f'<input type="hidden" name="{k}" value="{v}">' for k, v in txn_fields(outcome, amount).items())
    return (
        "<html><head><title>Mock WLPG checkout</title></head><body><h1>Mock Paytm checkout</h1>"
        f'<form id="cb" method="post" action="/wlpgpayment/getPaymentResponsePaytm">{fields}</form>'
        "<script>setTimeout(function(){var x=new XMLHttpRequest();"
        f"x.open('POST','/theia/v1/transactionStatus?mid={PAYTM_MID}&orderId={ORDER_ID}');"
        "x.setRequestHeader('Content-Type','application/json');"
        "x.onload=function(){setTimeout(function(){document.getElementById('cb').submit();},300);};"
        "x.send('{}');},1500);</script></body></html>"
    )
def ist_clock(offset_seconds: float) -> str:
    return (datetime.now(IST) + timedelta(seconds=offset_seconds)).strftime("%H:%M:%S")


def ist_at(epoch: float) -> str:
    return datetime.fromtimestamp(epoch, IST).strftime("%H:%M:%S")


def soldout_clock_shift() -> float:
    """Seconds to push the mock's clock to 12:05 IST when it is earlier in the IST day, else 0.

    With quota 0 and a passed release the engine polls until ``quota_wait_until`` (12:00 IST by
    default) before it books. Real sold-out days are seen after that cutoff; shifting the Date header
    (the engine's server clock) past it makes the sold-out scenario independent of the time of day.
    """
    now = datetime.now(IST)
    target = now.replace(hour=12, minute=5, second=0, microsecond=0)
    return max(0.0, (target - now).total_seconds())


def make_handler(st: State):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        server_version = "MockTTD/1"

        def log_message(self, *_args) -> None:  # keep stdout quiet
            pass

        # ---- helpers
        # send_response() already adds the (single) Date header the engine uses for its clock offset.
        def date_time_string(self, timestamp=None) -> str:
            if timestamp is None:
                timestamp = time.time() + st.clock_shift
            return super().date_time_string(timestamp)
        def _send(self, status: int, body: bytes, ctype: str, extra=()) -> None:
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            for k, v in extra:
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)

        def _json(self, data, status: int = 200, extra=()) -> None:
            self._send(status, json.dumps(data).encode(), "application/json", extra)

        def _body(self) -> bytes:
            n = int(self.headers.get("Content-Length") or 0)
            return self.rfile.read(n) if n else b""

        def do_GET(self) -> None:  # noqa: N802
            self._dispatch("GET")

        def do_POST(self) -> None:  # noqa: N802
            self._dispatch("POST")

        def _dispatch(self, method: str) -> None:
            parts = urlsplit(self.path)
            p = parts.path
            q = {k: v[0] for k, v in parse_qs(parts.query).items()}
            body = self._body()
            if p.startswith("/__mock/"):
                return self._control(method, p, body)
            st.hit(f"{method} {p}")
            if p.endswith("/gviz/tq"):
                with st.lock:
                    st.sheet_requests += 1
                text = f"Username,Password\n{st.username},{st.password}\n"
                return self._send(200, text.encode(), "text/csv")
            if p.endswith("/export"):
                with st.lock:
                    st.sheet_requests += 1
                text = "Name,Age,Gender,ID Proof Type,ID Proof Number\nE2E Pilgrim,30,M,Aadhaar,123456789012\nUPI ID,e2e@okbank\n"
                return self._send(200, text.encode(), "text/csv")
            if p == "/apps/usernames":
                return self._apps_usernames(q)
            if p == "/apps/login-details":
                row = {k: v for k, v in q.items() if k != "password"}
                row["passwordPresent"] = bool(q.get("password"))
                row["passwordOk"] = q.get("password") == st.password
                with st.lock:
                    st.login_details.append(row)
                return self._json({"ok": True})
            return self._ttd(method, p, body)

        # ---- Apps Script
        def _apps_usernames(self, q: dict) -> None:
            action = q.get("action", "")
            name = q.get("username", "")
            with st.lock:
                if action == "list":
                    rows = [
                        {"username": st.username, "password": st.password, "attempts": 0, "bookedCount": 0}
                    ]
                    return self._json({"ok": True, "usernames": [r for r in rows if r["username"] not in st.locked]})
                if action == "lock":
                    st.lock_calls.append(name)
                    if name in st.locked:
                        return self._json({"ok": False, "error": "already_locked"})
                    st.locked.add(name)
                    return self._json({"ok": True})
                if action == "unlock":
                    st.unlock_calls.append(name)
                    st.locked.discard(name)
                    return self._json({"ok": True})
                if action == "booked":
                    st.booked_calls.append(name)
                    st.locked.discard(name)
                    return self._json({"ok": True})
            return self._json({"ok": False, "error": "unknown action"})

        # ---- TTD
        def _ttd(self, method: str, p: str, body: bytes) -> None:
            if p == "/v1/authenticate":
                ok = st.password.encode() in body
                with st.lock:
                    st.auth_password_ok = ok
                if not ok:
                    return self._json({"loginSuccess": False}, 401)
                return self._json({"loginSuccess": True, "userId": "U1"}, 200, [("ttd-auth-token", TOKEN)])
            if p == "/user/getUserContext":
                return self._json({"userId": "U1", "timeOutPeriod": "30"})
            if p == "/common/getUserDetail/U1":
                return self._json(
                    {
                        "userId": "U1", "userFirstName": "E2E", "userEmail": st.username,
                        "userPhoneMobile": "9999999999",
                    }
                )
            if p == "/common/isDonorFlag":
                return self._json(False)
            if p == "/dms/darshansummarySrivaniCurrentDay":
                with st.lock:
                    sold_out, release_in, release_at = st.mode == "soldout", st.release_in, st.release_at
                    shift = st.clock_shift
                return self._json(
                    {
                        "quotaCount": 0 if sold_out else 10,
                        "released": 500,
                        "success": 500 if sold_out else 100,
                        "pending": 0,
                        "quotaReleaseTime": ist_clock(shift - 600)
                        if sold_out
                        else (ist_at(release_at) if release_at else ist_clock(release_in)),
                        "slottime": "04:00 PM",
                        "minAmount": 10000,
                        "maxAmount": 49999,
                        "darshanAmount": 500,
                    }
                )
            if p == "/eDonation/trustsandsubtrusts":
                return self._json({"trusts": [{"trustId": 23, "activeFlag": 1, "trustName": "SRIVANI Trust"}]})
            if p.startswith("/dms/getnoOfPersons/"):
                return self._json({"NoOfPersons": "1"})
            if p == "/dms/validateAmount":
                return self._send(200, b"", "application/json")
            if p == "/common/getlinkstatus":
                return self._json({"enabled": True})
            if p == "/common/banks":
                with st.lock:
                    bank = {"pgId": 15, "paymentGatewayName": "HDFC"} if st.gateway == "HDFC" else {"pgId": 1, "paymentGatewayName": "UNION"}
                return self._json({"bankList": [bank]})
            if p == "/dms/continue":
                return self._json({"message": "SUCCESS", "paymentNonce": NONCE})
            if p == "/dms/srivaniCurrentDayDarshanBooking":
                with st.lock:
                    status, sold_out = st.booking_status, st.mode == "soldout"
                if sold_out:  # what TTD does when the quota is gone: a rejection, no orderId
                    return self._json({"message": "FAILED", "errorMessage": "Quota exceeded"})
                if status != 200:
                    return self._send(status, b"Internal error", "text/plain")
                return self._json(
                    {
                        "orderId": "ORD-E2E-1",
                        "darshanBookingPilgrimList": [
                            {
                                "piligrimName": "E2E Pilgrim", "piligrimAge": "30", "piligrimGender": "M",
                                "piligrimIdProofType": 1015, "idProofNumber": "123456789012",
                            }
                        ],
                    }
                )
            if p == "/wlpgpayment/iciciPaymentDetails":
                with st.lock:
                    st.amount = posted_amount(body, st.amount)
                return self._send(302, b"", "text/plain", [("Location", "/pg/sendWLPGRequest.jsp?payload=e2e-payload")])
            if p == "/pg/sendWLPGRequest.jsp":
                with st.lock:
                    st.checkout_hits += 1
                    st.checkout_token_ok = self.headers.get("ttd-auth-token") == TOKEN
                    st.checkout_nonce_ok = self.headers.get("x-payment-nonce") == NONCE
                    outcome, amount = st.payment_outcome, st.amount
                return self._send(200, checkout_page(outcome, amount).encode(), "text/html; charset=utf-8")
            if p == "/theia/v1/transactionStatus" and method == "POST":
                with st.lock:
                    outcome, amount = st.payment_outcome, st.amount
                ok = outcome == "success"
                txn = txn_fields(outcome, amount)
                return self._json(
                    {
                        "body": {
                            "isPollingRequired": False,
                            "txnInfo": txn,
                            "resultInfo": {"resultStatus": "S" if ok else "F", "resultCode": "01" if ok else "227"},
                        }
                    }
                )
            if p == "/wlpgpayment/getPaymentResponsePaytm" and method == "POST":
                with st.lock:
                    outcome, amount = st.payment_outcome, st.amount
                target = ack_path(amount) if outcome == "success" else "/index.html#/payment-failed"
                return self._send(302, b"", "text/plain", [("Location", target)])
            if p == "/index.html":
                return self._send(200, b"<html><body>Mock TTD page</body></html>", "text/html; charset=utf-8")
            if p == "/wlpgpayment/razorpaymentDetails" and method == "POST":
                with st.lock:
                    st.amount = posted_amount(body, st.amount)
                return self._json({"orderid": "order_E2E", "keyId": "rzp_test_E2E"})
            if p == "/wlpgpayment/getPaymentResponseRazor" and method == "POST":
                with st.lock:
                    amount = posted_amount(body, st.amount)
                return self._json({"status": "SUCCESS", "redirectUrl": ack_path(amount)})
            return self._json({"error": f"mock: unhandled {method} {p}"}, 404)

        # ---- control
        def _control(self, method: str, p: str, body: bytes) -> None:
            if p == "/__mock/reset" and method == "POST":
                st.reset()
                return self._json({"ok": True})
            if p == "/__mock/config" and method == "POST":
                cfg = json.loads(body or b"{}")
                with st.lock:
                    if "mode" in cfg:
                        st.mode = cfg["mode"]
                        st.clock_shift = soldout_clock_shift() if st.mode == "soldout" else 0.0
                    if "releaseInSeconds" in cfg:
                        st.release_in = float(cfg["releaseInSeconds"])
                        st.release_at = time.time() + st.release_in
                    if "bookingStatus" in cfg:
                        st.booking_status = int(cfg["bookingStatus"])
                    if "paymentOutcome" in cfg:
                        if cfg["paymentOutcome"] not in ("success", "failure", "none"):
                            return self._json({"error": "paymentOutcome must be success, failure or none"}, 400)
                        st.payment_outcome = cfg["paymentOutcome"]
                    if "gateway" in cfg:
                        if cfg["gateway"] not in ("UNION", "HDFC"):
                            return self._json({"error": "gateway must be UNION or HDFC"}, 400)
                        st.gateway = cfg["gateway"]
                return self._json({"ok": True})
            if p == "/__mock/state" and method == "GET":
                return self._json(st.snapshot())
            return self._json({"error": "unknown control path"}, 404)

    return Handler


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", type=int, default=18765)
    ap.add_argument("--username", default="e2e.user@example.com")
    ap.add_argument("--password", default="e2e-secret-pw")
    ap.add_argument("--doc", default="E2EDOC")
    args = ap.parse_args()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(State(args.username, args.password, args.doc)))
    server.daemon_threads = True
    print(f"MOCK_READY 127.0.0.1:{server.server_address[1]}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
