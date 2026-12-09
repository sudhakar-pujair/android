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
            browser.open(f"{ttd_http.BASE}/pg/sendWLPGRequest.jsp?payload=abc", "t", "n",
                         {"order_id": ORDER_ID, "amount": RUPEES}, None, None)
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


# ---- WLPG payment evidence -> the engine's PaymentCompletion

import threading
from urllib.parse import urlencode

AMOUNT = "10500.00"
MID, TXNID, CHECKSUM = "MID-1", "TXN-77", "chk-SECRET-1"


def txn(**over):
    base = {"ORDERID": ORDER_ID, "MID": MID, "TXNID": TXNID, "STATUS": "TXN_SUCCESS", "RESPCODE": "01",
            "CURRENCY": "INR", "TXNAMOUNT": AMOUNT, "CHECKSUMHASH": CHECKSUM}
    base.update(over)
    return base


def poll_event(t=None, order=ORDER_ID, mid=MID, result=("S", "01"), status=200, host="https://securegw.paytm.in"):
    t = t or txn()
    body = {"body": {"isPollingRequired": False, "txnInfo": t,
                     "resultInfo": {"resultStatus": result[0], "resultCode": result[1]}}}
    url = f"{host}/theia/v1/transactionStatus?{urlencode({'mid': mid, 'orderId': order})}"
    return json.dumps({"kind": "paytm", "url": url, "status": status, "body": json.dumps(body)})


def callback_event(t=None):
    return json.dumps({"kind": "callback", "url": f"{ttd_http.BASE}/wlpgpayment/getPaymentResponsePaytm",
                       "body": urlencode(t or txn())})


def ack_event(order=ORDER_ID, amount=RUPEES):
    return json.dumps({"kind": "ack",
                       "location": f"{ttd_http.BASE}/index.html#/acknowledgement_Srivani_currentday/{order}/{amount}"})


def run_wlpg(events, ids=None, capsys=None):
    """Open the checkout with a bridge that posts ``events`` from another thread; return the on_update states."""
    states = []

    def post_all(sink):
        def go():
            for text in events:
                sink.post(text)
        t = threading.Thread(target=go)
        t.start()
        t.join()

    bridge = FakeBridge()
    bridge.on_open = post_all

    async def go():
        browser = await AndroidCheckoutBrowser(bridge).start()
        url = f"{ttd_http.BASE}/pg/sendWLPGRequest.jsp?payload=abc"
        ids_ = {"order_id": ORDER_ID, "amount": RUPEES} if ids is None else ids
        try:
            return await browser.open(url, "tok-1", "nonce-1", ids_, lambda obs: states.append(obs["state"]) or True, None)
        finally:
            await browser.close()

    return asyncio.run(go()), states


@pytest.fixture(autouse=False)
def no_mock(monkeypatch):
    monkeypatch.delenv("SRIVANI_MOCK_ORIGIN", raising=False)


def test_wlpg_valid_poll_callback_and_ack_report_completion(no_mock, capsys):
    snap, states = run_wlpg([poll_event(), callback_event(), ack_event()])
    assert snap["state"] == "payment_completion_observed"
    assert states[-1] == "payment_completion_observed"
    out = capsys.readouterr().out
    assert CHECKSUM not in out and "tok-1" not in out and "nonce-1" not in out
    assert "Payment completion is observed automatically" in out


def test_wlpg_evidence_order_does_not_matter(no_mock):
    snap, _ = run_wlpg([callback_event(), ack_event(), poll_event()])
    assert snap["state"] == "payment_completion_observed"


def test_wlpg_poll_from_a_mock_host_is_treated_as_paytm(no_mock):
    snap, _ = run_wlpg([poll_event(host="http://127.0.0.1:18765"), callback_event(), ack_event()])
    assert snap["state"] == "payment_completion_observed"


def test_wlpg_failed_payment_is_never_observed(no_mock):
    failed = txn(STATUS="TXN_FAILURE", RESPCODE="227")
    snap, states = run_wlpg([poll_event(failed, result=("F", "227")), callback_event(failed), ack_event()])
    assert snap is None and states == []


def test_wlpg_failure_redirect_is_never_observed(no_mock):
    failed = txn(STATUS="TXN_FAILURE", RESPCODE="227")
    bad_ack = json.dumps({"kind": "ack", "location": f"{ttd_http.BASE}/index.html#/payment-failed"})
    snap, states = run_wlpg([callback_event(failed), bad_ack])
    assert snap is None and states == []


def test_wlpg_gateway_success_without_callback_is_only_unverified(no_mock):
    snap, states = run_wlpg([poll_event()])
    assert snap["state"] == "gateway_success_ttd_unverified"
    assert "payment_completion_observed" not in states


def test_wlpg_ack_without_callback_body_is_ignored(no_mock):
    snap, states = run_wlpg([poll_event(), ack_event()])
    assert snap["state"] == "gateway_success_ttd_unverified"
    assert "payment_completion_observed" not in states


@pytest.mark.parametrize("events", [
    [poll_event(order="OTHER"), callback_event(txn(ORDERID="OTHER")), ack_event(order="OTHER")],
    [poll_event(txn(TXNAMOUNT="1.00")), callback_event(txn(TXNAMOUNT="1.00")), ack_event(amount=1)],
    [poll_event(), callback_event(), ack_event(amount=1)],
    [poll_event(txn(MID="OTHER"), mid="OTHER"), callback_event(), ack_event()],
    [poll_event(txn(TXNID="OTHER")), callback_event(), ack_event()],
    [poll_event(), callback_event(txn(CHECKSUMHASH="different")), ack_event()],
], ids=["order", "amount", "ack-amount", "mid", "txnid", "checksum"])
def test_wlpg_wrong_identity_evidence_is_never_observed(no_mock, events):
    snap, states = run_wlpg(events)
    assert "payment_completion_observed" not in states
    assert snap is None or snap["state"] in ("payment_confirmation_conflict", "gateway_success_ttd_unverified")


def test_wlpg_malformed_events_are_ignored(no_mock):
    junk = ["not json", "[]", "null", json.dumps({"kind": "paytm", "url": 5, "status": 200, "body": 1}),
            json.dumps({"kind": "unknown"}), json.dumps({"kind": "ack", "location": None})]
    snap, states = run_wlpg(junk + [poll_event(), callback_event(), ack_event()])
    assert snap["state"] == "payment_completion_observed"


def test_wlpg_missing_ids_raise_a_payment_error(no_mock):
    with pytest.raises(PaymentError, match="Missing new order/amount"):
        run_wlpg([], ids={})
