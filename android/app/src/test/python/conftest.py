"""Shared fakes for the adapter tests: Kotlin sink/store/bridge stand-ins and a mock TTD."""
from __future__ import annotations

import json
import threading
from email.utils import formatdate

import pytest

from mini_http import MiniHttp

BOOKING_PATH = "/dms/srivaniCurrentDayDarshanBooking"
PASSWORD = "pw-secret-123"
TOKEN = "tok-adapter-xyz"

CONFIG = {
    "darshan_date": "today",
    "darshan_price_per_person": 500,
    "donation_per_person": 10000,
    "indian_citizenship_declared": True,
    "corpus_split_accepted": True,
    "terms_accepted": True,
    "payment_gateway": "UNION",
    "initiate_payment": False,
    "continue_race_count": 2,
    "continue_timeout_seconds": 5,
    "browser_login": False,
    "booking_parameters": {"slot_id": 31, "slot_name": None, "channel_type_id": 100002, "darshan_type_id": 100077},
    "pilgrims": [{"name": "A", "age": 30, "gender": "M", "id_proof_type": 1015, "id_proof_number": "123456789012"}],
}
SUMMARY = {
    "quotaCount": 5, "quotaReleaseTime": "00:00:01", "slottime": "04:00 PM",
    "minAmount": 10000, "maxAmount": 49999, "darshanAmount": 500, "success": 10, "pending": 0, "released": 20,
}


def json_response(data, status=200, extra=()):
    body = json.dumps(data).encode()
    return status, [("Content-Type", "application/json"), ("Date", formatdate(usegmt=True)), *extra], body


def ttd_handler(booking_response=None, release_time=None):
    def handler(req):
        path = req.path.split("?")[0]
        if path == "/v1/authenticate":
            return json_response({"loginSuccess": True, "userId": "4242"}, extra=[("ttd-auth-token", TOKEN)])
        if path == "/user/getUserContext":
            return json_response({"userId": "4242", "timeOutPeriod": "1200"})
        if path == "/common/getUserDetail/4242":
            return json_response({"userId": "4242", "userFirstName": "A", "userEmail": "a@b.com", "userPhoneMobile": "9999999999"})
        if path == "/common/isDonorFlag":
            return json_response(False)
        if path == "/dms/darshansummarySrivaniCurrentDay":
            return json_response({**SUMMARY, **({"quotaReleaseTime": release_time} if release_time else {})})
        if path == "/eDonation/trustsandsubtrusts":
            return json_response({"trusts": [{"trustId": 23, "activeFlag": 1, "trustName": "SRIVANI Trust"}]})
        if path == "/dms/getnoOfPersons/10000":
            return json_response({"NoOfPersons": "1"})
        if path == "/dms/validateAmount":
            return 200, [("Date", formatdate(usegmt=True))], b""
        if path == "/common/getlinkstatus":
            return json_response({"enabled": True})
        if path == "/common/banks":
            return json_response({"bankList": [{"pgId": 1, "paymentGatewayName": "UNION"}]})
        if path == "/dms/continue":
            return json_response({"message": "SUCCESS", "paymentNonce": "nonce-adapter"})
        if path == BOOKING_PATH:
            if booking_response is not None:
                return booking_response
            return json_response({"orderId": "ORD-AD-1", "darshanBookingPilgrimList": [
                {"piligrimName": "A", "piligrimAge": "30", "piligrimGender": "M", "piligrimIdProofType": 1015, "idProofNumber": "123456789012"}]})
        return json_response({"error": f"unexpected {path}"}, status=404)
    return handler


class FakeSink:
    def __init__(self):
        self.lines: list[str] = []
        self._cond = threading.Condition()

    def onLine(self, line):
        with self._cond:
            self.lines.append(line)
            self._cond.notify_all()

    def wait_for(self, needle, timeout=60):
        with self._cond:
            ok = self._cond.wait_for(lambda: any(needle in ln for ln in self.lines), timeout)
        assert ok, f"never saw {needle!r}: {self.lines[-5:]}"

    @property
    def text(self):
        return "\n".join(self.lines)


class FakeStore:
    """Stand-in for the Kotlin SecureStore session slot."""

    def __init__(self):
        self.value = None
        self.writes = 0

    def readSession(self):
        return self.value

    def writeSession(self, text):
        self.value = text
        self.writes += 1

    def clearSession(self):
        self.value = None
        return True


class FakeBridge:
    def __init__(self, razorpay_result=""):
        self.wlpg_calls = []
        self.razorpay_calls = []
        self.closed = 0
        self.razorpay_result = razorpay_result
        self.events = None
        self.on_open = None  # optional callable(events) run inside openWlpg, e.g. to post evidence

    def openWlpg(self, url, token, nonce, cookies_json, events=None):
        self.wlpg_calls.append((url, token, nonce, cookies_json))
        self.events = events
        if self.on_open is not None:
            self.on_open(events)

    def openRazorpay(self, html, base_url):
        self.razorpay_calls.append((html, base_url))
        return self.razorpay_result

    def close(self):
        self.closed += 1


@pytest.fixture
def ttd(monkeypatch, tmp_path):
    """Start a mock TTD; returns a factory ``start(handler) -> MiniHttp`` and wires the env."""
    started = []

    def start(handler=None):
        server = MiniHttp(handler or ttd_handler()).start()
        started.append(server)
        monkeypatch.setenv("SRIVANI_MOCK_ORIGIN", server.origin)
        return server

    yield start
    for server in started:
        server.stop()


@pytest.fixture
def paths(tmp_path):
    cfg = tmp_path / "srivani-config.json"
    cfg.write_text(json.dumps(CONFIG), encoding="utf-8")
    return {
        "config": str(cfg),
        "session": str(tmp_path / "session-sentinel.json"),
        "attempt": str(tmp_path / "attempt.json"),
        "payment": str(tmp_path / "payment.json"),
        "log_root": str(tmp_path / "logs"),
        "tmp": tmp_path,
    }


def all_text(root) -> str:
    """Concatenated text of every file under ``root`` (to prove secrets are not on disk)."""
    chunks = []
    for path in root.rglob("*"):
        if path.is_file():
            chunks.append(path.read_text(encoding="utf-8", errors="replace"))
    return "\n".join(chunks)
