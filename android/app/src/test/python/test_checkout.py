"""Checkout adapters against a fake Kotlin bridge (no WebView, no real bank)."""
from __future__ import annotations

import asyncio
import gzip
import json

import pytest

from srivani_booking import http as ttd_http
from srivani_booking import icici_payment, razorpay_payment
from srivani_booking.errors import PaymentError
from srivani_booking.http import CookieJar

from srivani_android import checkout, runner
from srivani_android.checkout import AndroidCheckoutBrowser, AndroidRazorpayBrowser

from conftest import FakeBridge
from mini_http import MiniHttp

ORDER_ID = "TTD-ORD-9001"
RUPEES = 10500
FIELDS = {
    "amount": RUPEES, "firstName": "ARAVIND", "lastName": "K", "pgId": "15", "userId": "a",
    "email": "pilgrim@example.com", "currency": "INR", "behalf": "", "modName": "EDON",
    "mobileNumber": "9000000000", "address": "", "trustId": "23", "trustName": "SRIVANI TRUST",
}
GOOD = {"razorpay_payment_id": "pay_RZP2", "razorpay_order_id": "order_RZP1", "razorpay_signature": "sig_RZP3"}


def test_installed_swaps_and_restores_the_engine_classes():
    orig = (icici_payment.CheckoutBrowser, razorpay_payment.RazorpayCheckoutBrowser)
    bridge = FakeBridge()
    with checkout.installed(bridge):
        wl = icici_payment.CheckoutBrowser(None, 9333)
        rz = razorpay_payment.RazorpayCheckoutBrowser("chrome", 9444)
        assert isinstance(wl, AndroidCheckoutBrowser) and isinstance(rz, AndroidRazorpayBrowser)
    assert (icici_payment.CheckoutBrowser, razorpay_payment.RazorpayCheckoutBrowser) == orig


def test_wlpg_open_passes_url_headers_and_cookies_to_the_bridge(monkeypatch):
    monkeypatch.delenv("SRIVANI_MOCK_ORIGIN", raising=False)
    bridge = FakeBridge()

    async def go():
        browser = AndroidCheckoutBrowser(bridge)
        await browser.start()
        await browser.context.add_cookies([{"name": "JSESSIONID", "value": "J1", "domain": ttd_http.TTD_HOST}])
        url = f"{ttd_http.BASE}/pg/sendWLPGRequest.jsp?payload=abc"
        result = await browser.open(url, "tok-1", "nonce-1", {"order_id": ORDER_ID, "amount": RUPEES}, None, None)
        await browser.close()
        return url, result

    url, result = asyncio.run(go())
    assert result is None
    (call,) = bridge.wlpg_calls
    assert call[:3] == (url, "tok-1", "nonce-1")
    assert json.loads(call[3])[0]["name"] == "JSESSIONID"
    assert bridge.closed >= 1


def test_wlpg_open_rejects_a_foreign_checkout_url(monkeypatch):
    monkeypatch.delenv("SRIVANI_MOCK_ORIGIN", raising=False)
    bridge = FakeBridge()

    async def go():
        browser = await AndroidCheckoutBrowser(bridge).start()
        await browser.open("https://evil.example/pg/sendWLPGRequest.jsp?payload=abc", "t", "n", {}, None, None)

    with pytest.raises(PaymentError):
        asyncio.run(go())
    assert bridge.wlpg_calls == []


def test_wlpg_cancel_closes_the_checkout_screen(monkeypatch):
    monkeypatch.delenv("SRIVANI_MOCK_ORIGIN", raising=False)
    import threading

    release = threading.Event()

    class Blocking(FakeBridge):
        def openWlpg(self, *a):
            release.wait(5)

    bridge = Blocking()

    async def go():
        browser = await AndroidCheckoutBrowser(bridge).start()
        task = asyncio.ensure_future(
            browser.open(f"{ttd_http.BASE}/pg/sendWLPGRequest.jsp?payload=abc", "t", "n", {}, None, None)
        )
        await asyncio.sleep(0.2)
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
        release.set()

    asyncio.run(go())
    assert bridge.closed >= 1


@pytest.fixture
def razorpay_server(monkeypatch):
    posted = {}
    finalize = {}

    def handler(req):
        path = req.path.split("?")[0]
        posted[path] = json.loads(req.body) if req.body else None
        data = {"orderid": "order_RZP1", "keyId": "rzp_live_1"} if path == razorpay_payment.PAYMENT_PATH else finalize
        return 200, [("Content-Type", "application/json"), ("Content-Encoding", "gzip")], gzip.compress(json.dumps(data).encode())

    server = MiniHttp(handler).start()
    monkeypatch.setenv("SRIVANI_MOCK_ORIGIN", server.origin)
    ack = f"{server.origin}/index.html#%2Facknowledgement_Srivani_currentday%2F{ORDER_ID}%2F{RUPEES}"
    finalize.update(status="SUCCESS", redirectUrl=ack)
    with runner._mock_origin():
        yield server, posted, finalize
    server.stop()


def run_razorpay(bridge):
    async def go():
        browser = await AndroidRazorpayBrowser(bridge).start()
        try:
            return await browser.run("tok-1", "nonce-1", order_id=ORDER_ID, amount=RUPEES, fields=dict(FIELDS),
                                     cookie_jar=CookieJar({"JSESSIONID": "J1"}))
        finally:
            await browser.close()

    return asyncio.run(go())


def test_razorpay_success_finalizes_once_and_reports_completion(razorpay_server):
    server, posted, _ = razorpay_server
    bridge = FakeBridge(json.dumps(GOOD))
    snap = run_razorpay(bridge)
    assert snap["state"] == "payment_completion_observed"
    assert posted[razorpay_payment.FINALIZE_PATH]["razorpay_signature"] == "sig_RZP3"
    assert server.count(razorpay_payment.FINALIZE_PATH) == 1
    html, base = bridge.razorpay_calls[0]
    assert base == "https://checkout.razorpay.com/" and razorpay_payment.RESULT_BINDING in html and "rzp_live_1" in html
    assert "tok-1" not in html


@pytest.mark.parametrize("raw", ["", json.dumps({"dismissed": True}), json.dumps({"razorpay_payment_id": "p"}), "not json"])
def test_razorpay_without_a_full_result_never_finalizes(razorpay_server, raw, capsys):
    server, posted, _ = razorpay_server
    snap = run_razorpay(FakeBridge(raw))
    assert snap is None
    assert server.count(razorpay_payment.FINALIZE_PATH) == 0
    assert "No Razorpay result was captured" in capsys.readouterr().out


def test_razorpay_wrong_order_acknowledgement_is_not_completion(razorpay_server):
    _, _, finalize = razorpay_server
    finalize["redirectUrl"] = f"{ttd_http.BASE}/index.html#/acknowledgement_Srivani_currentday/WRONG/{RUPEES}"
    assert run_razorpay(FakeBridge(json.dumps(GOOD))) is None


def test_razorpay_details_are_never_retried_on_failure(monkeypatch):
    server = MiniHttp(lambda req: (500, [("Content-Type", "text/plain")], b"boom")).start()
    monkeypatch.setenv("SRIVANI_MOCK_ORIGIN", server.origin)
    try:
        with runner._mock_origin():
            with pytest.raises(Exception):
                run_razorpay(FakeBridge(json.dumps(GOOD)))
        assert server.count(razorpay_payment.PAYMENT_PATH) == 1
    finally:
        server.stop()
