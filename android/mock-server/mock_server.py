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
  Google Sheets  /spreadsheets/d/<doc>/gviz/tq (Usernames tab CSV), /spreadsheets/d/<doc>/export (pilgrims CSV)
  Apps Script    /apps/usernames?action=list|lock|unlock|booked, /apps/login-details?hostname=..&username=..
  Control        POST /__mock/reset, POST /__mock/config {mode, releaseInSeconds, bookingStatus},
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
            }


def ist_clock(offset_seconds: float) -> str:
    return (datetime.now(IST) + timedelta(seconds=offset_seconds)).strftime("%H:%M:%S")


def ist_at(epoch: float) -> str:
    return datetime.fromtimestamp(epoch, IST).strftime("%H:%M:%S")


def make_handler(st: State):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        server_version = "MockTTD/1"

        def log_message(self, *_args) -> None:  # keep stdout quiet
            pass

        # ---- helpers
        # send_response() already adds the (single) Date header the engine uses for its clock offset.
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
                return self._json(
                    {
                        "quotaCount": 0 if sold_out else 10,
                        "released": 500,
                        "success": 500 if sold_out else 100,
                        "pending": 0,
                        "quotaReleaseTime": ist_clock(-600)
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
                return self._json({"bankList": [{"pgId": 1, "paymentGatewayName": "UNION"}]})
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
                return self._send(302, b"", "text/plain", [("Location", "/pg/sendWLPGRequest.jsp?payload=e2e-payload")])
            if p == "/pg/sendWLPGRequest.jsp":
                with st.lock:
                    st.checkout_hits += 1
                    st.checkout_token_ok = self.headers.get("ttd-auth-token") == TOKEN
                    st.checkout_nonce_ok = self.headers.get("x-payment-nonce") == NONCE
                page = "<html><head><title>Mock WLPG checkout</title></head><body><h1>Mock checkout</h1></body></html>"
                return self._send(200, page.encode(), "text/html; charset=utf-8")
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
                    if "releaseInSeconds" in cfg:
                        st.release_in = float(cfg["releaseInSeconds"])
                        st.release_at = time.time() + st.release_in
                    if "bookingStatus" in cfg:
                        st.booking_status = int(cfg["bookingStatus"])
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
