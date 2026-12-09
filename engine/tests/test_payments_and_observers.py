"""WLPG (UNION/ICICI) & Razorpay (HDFC) payment builders, 302 checkout handoff, CDP checkout browsers,
and passive Paytm/Razorpay completion state machines (ported from js/tests/payments-and-observers.test.js).
Fake Playwright/CDP objects and a loopback server; no real network."""
from __future__ import annotations

import gzip
import json
from types import SimpleNamespace
from urllib.parse import urlencode

import pytest

from srivani_booking.debug import redact_secrets
from srivani_booking.errors import PaymentError, PaymentUncertain
from srivani_booking.http import CookieJar, HttpResponse
from srivani_booking.icici_payment import CheckoutBrowser, checkout_url, initiate, payment_fields
from srivani_booking.payment_confirmation import (
    PaymentCompletion,
    RazorpayCompletion,
    acknowledgement,
    money,
    srivani_acknowledgement,
    unique_json,
)
from srivani_booking.razorpay_payment import (
    CHECKOUT_JS,
    FINALIZE_BODY_KEYS,
    PAYMENT_PATH as RZP_PAYMENT_PATH,
    RAZORPAY_BODY_KEYS,
    RESULT_BINDING,
    RazorpayCheckoutBrowser,
    checkout_html,
    checkout_options,
    finalize_body,
    razorpay_body,
    result_html,
    ttd_post,
)
from srivani_booking.srivani_booking import WLPG_PG_IDS, uses_razorpay

TTD = "https://tirupatibalaji.ap.gov.in"
ORDER_ID = "TTD-ORD-9001"
RUPEES = 10500
AMOUNT = money(RUPEES)


def sample_fields(**overrides):
    base = {
        "amount": RUPEES, "firstName": "ARAVIND", "lastName": "K", "pgId": "15", "userId": "a",
        "email": "pilgrim@example.com", "currency": "INR", "behalf": "", "modName": "EDON",
        "mobileNumber": "9000000000", "address": "", "trustId": "23", "trustName": "SRIVANI TRUST",
    }
    base.update(overrides)
    return base


def test_wlpg_pg_ids_route_1_and_11_to_wlpg_and_15_or_others_to_razorpay():
    assert sorted(WLPG_PG_IDS) == [1, 11]
    assert uses_razorpay({"pgId": 1}) is False
    assert uses_razorpay({"pgId": "11"}) is False
    assert uses_razorpay({"pgId": 15}) is True
    assert uses_razorpay({"pgId": "15"}) is True


class RouteRequest:
    def __init__(self, url, method="GET", headers=None, navigation=False):
        self.url, self.method, self.headers = url, method, headers or {}
        self._nav = navigation

    def is_navigation_request(self):
        return self._nav


class Route:
    def __init__(self, request, fetch_response=None):
        self.request = request
        self.continued = None
        self.aborted = False
        self._fetch = fetch_response

    async def continue_(self, headers=None):
        self.continued = headers

    async def fetch(self, **_kw):
        return self._fetch

    async def abort(self):
        self.aborted = True


async def test_payment_fields_checkout_url_initiate_and_checkout_browser_enforce_wlpg_contracts():
    fields = payment_fields(
        {"userId": "U1", "userFirstName": "Aravind", "userLastName": "K", "userEmail": "a@b.com", "userPhoneMobile": "9000000000"},
        {"trusts": [{"trustId": 23, "activeFlag": 1, "trustName": "SRIVANI TRUST"}]},
        {"userId": "U1", "totalAmount": 10500},
        {"payment_gateway": "UNION"},
        {"pgId": 1, "paymentGatewayName": "UNION"},
    )
    assert fields["pgId"] == "1" and fields["userId"] == "a" and fields["trustId"] == "23"
    assert list(fields) == ["firstName", "lastName", "pgId", "userId", "email", "amount", "currency", "behalf",
                            "modName", "mobileNumber", "address", "trustId", "trustName"]
    with pytest.raises(PaymentError, match="does not match"):
        payment_fields({"userId": "U2"}, {"trusts": []}, {"userId": "U1", "totalAmount": 1}, {"payment_gateway": "UNION"},
                       {"pgId": 1, "paymentGatewayName": "UNION"})

    valid_loc = "https://tirupatibalaji.ap.gov.in/pg/sendWLPGRequest.jsp?payload=encPayload123"
    assert checkout_url(valid_loc) == valid_loc
    for bad in (
        "https://evil.example.com/pg/sendWLPGRequest.jsp?payload=1",
        "https://tirupatibalaji.ap.gov.in/pg/sendWLPGRequest.jsp?payload=",
        "https://tirupatibalaji.ap.gov.in/pg/sendWLPGRequest.jsp?payload=1&x=2",
        "https://tirupatibalaji.ap.gov.in/pg/sendWLPGRequest.jsp?payload=1#frag",
        "", None,
    ):
        with pytest.raises(PaymentUncertain):
            checkout_url(bad)

    calls = []

    class Transport:
        async def request(self, method, url, headers, body, timeout_ms, opts):
            calls.append({"method": method, "url": url, "headers": headers, "body": body, "opts": opts})
            res = HttpResponse(302, {"location": valid_loc, "set-cookie": ["PAY=1; Path=/"]})
            opts["cookie_jar"].update_from_headers(res.headers, "tirupatibalaji.ap.gov.in")
            return res

    jar = CookieJar({"JSESSIONID": "S1"})
    url = await initiate("tok-1", "nonce-1", {**fields, "orderId": ORDER_ID}, 50, cookie_jar=jar, transport=Transport())
    assert url == valid_loc
    assert len(calls) == 1
    assert calls[0]["headers"]["ttd-auth-token"] == "tok-1" and calls[0]["headers"]["x-payment-nonce"] == "nonce-1"
    assert json.loads(calls[0]["body"])["orderId"] == ORDER_ID
    assert jar.to_json()["PAY"] == "1"

    class Failing:
        async def request(self, *a, **k):
            raise OSError("boom")

    with pytest.raises(PaymentUncertain, match="no retry was made"):
        await initiate("tok-1", "nonce-1", {}, 50, transport=Failing())

    class NotRedirect:
        async def request(self, *a, **k):
            return HttpResponse(200, {}, b"{}")

    with pytest.raises(PaymentUncertain, match="302"):
        await initiate("tok-1", "nonce-1", {}, 50, transport=NotRedirect())

    # CheckoutBrowser: no Chrome -> PaymentError; confines session headers to the exact checkout GET
    cb = CheckoutBrowser(None, remote_debugging_port=1)
    with pytest.raises(PaymentError):
        await cb.start()

    state = {"unrouted": False, "route_fn": None, "off_headers": None}

    class Context:
        async def route(self, _glob, fn):
            state["route_fn"] = fn

        async def unroute(self, _glob, fn):
            if fn is state["route_fn"]:
                state["unrouted"] = True

        def on(self, *_a):
            pass

        def remove_listener(self, *_a):
            pass

    class Page:
        def on(self, *_a):
            pass

        def is_closed(self):
            return False

        async def goto(self, *_a, **_k):
            off = Route(RouteRequest("https://securegw.paytm.in/theia/api/v1/fetchMerchantConfig", "POST",
                                     {"ttd-auth-token": "tok-1", "x-payment-nonce": "nonce-1", "accept": "*/*"}))
            await state["route_fn"](off)
            state["off_headers"] = off.continued
            bad = Route(RouteRequest(valid_loc, "GET", {}), SimpleNamespace(status=502, headers={"content-type": "text/html"}))
            await state["route_fn"](bad)
            assert bad.aborted is True

    cb.browser = SimpleNamespace(is_connected=lambda: True, close=lambda: None)
    cb.context = Context()
    cb.page = Page()
    with pytest.raises(PaymentError, match="Authenticated checkout could not load"):
        await cb.open(valid_loc, "tok-1", "nonce-1", {"order_id": ORDER_ID, "amount": RUPEES})
    assert state["unrouted"] is True
    assert "ttd-auth-token" not in state["off_headers"] and "x-payment-nonce" not in state["off_headers"]
    assert state["off_headers"]["accept"] == "*/*"


def test_paytm_payment_completion_promotes_terminal_success_plus_302_callback_and_detects_conflicts():
    with pytest.raises(ValueError, match="Duplicate JSON field"):
        unique_json('{"a":1,"a":2}')
    with pytest.raises(ValueError, match="Duplicate JSON field"):
        unique_json('{"nested":{"x":1,"\\u0078":2}}')

    updates = []
    pc = PaymentCompletion(ORDER_ID, RUPEES, lambda snap: updates.append(snap) or True)
    paytm_url = f"https://securegw.paytm.in/theia/v1/transactionStatus?mid=MID123&orderId={ORDER_ID}"
    txn = {"ORDERID": ORDER_ID, "MID": "MID123", "TXNID": "TXN-001", "STATUS": "TXN_SUCCESS", "RESPCODE": "01",
           "CURRENCY": "INR", "TXNAMOUNT": "10500.00", "CHECKSUMHASH": "CHK-ABC"}

    def status_body(info):
        return json.dumps({"body": {"isPollingRequired": False, "resultInfo": {"resultStatus": "S", "resultCode": "01"}, "txnInfo": info}})

    pc.observe(paytm_url, "POST", 200, {}, None, {}, status_body(txn))
    assert pc.snapshot()["state"] == "gateway_success_ttd_unverified"

    ack = f"{TTD}/index.html#/acknowledgement_Srivani_currentday/{ORDER_ID}/{RUPEES}"
    assert acknowledgement(ack, ORDER_ID, AMOUNT) is True
    assert acknowledgement(f"{TTD}/index.html#/acknowledgement_Srivani_currentday/OTHER/{RUPEES}", ORDER_ID, AMOUNT) is False
    pc.observe(f"{TTD}/wlpgpayment/getPaymentResponsePaytm", "POST", 302,
               {"content-type": "application/x-www-form-urlencoded"}, urlencode(txn), {"location": ack}, None)
    snap = pc.snapshot()
    assert snap["state"] == "payment_completion_observed"
    assert snap["confirmation"]["ttd_callback_acknowledged"] is True
    assert snap["confirmation"]["receipt_verified"] is False

    pc.observe(paytm_url, "POST", 200, {}, None, {}, status_body({**txn, "TXNID": "TXN-CONFLICT-999"}))
    assert pc.snapshot()["state"] == "payment_confirmation_conflict"
    assert len(updates) == 3


def test_completion_observers_reject_malformed_or_mismatched_evidence():
    pc = PaymentCompletion(ORDER_ID, RUPEES)
    pc.observe("https://securegw.paytm.in/theia/v1/transactionStatus?mid=M&orderId=OTHER", "POST", 200, {}, None, {}, "{}")
    pc.observe("https://evil.example/theia/v1/transactionStatus?mid=M&orderId=" + ORDER_ID, "POST", 200, {}, None, {}, "{}")
    pc.observe("not a url", "POST", 200, {}, None, {}, "{not json")
    assert pc.snapshot() is None
    with pytest.raises(ValueError):
        PaymentCompletion("", RUPEES)
    with pytest.raises(ValueError):
        RazorpayCompletion(ORDER_ID, "0")
    assert money(True) is None and money("10500") == "10500.00" and money(0) is None and money("1e3") is None


async def test_razorpay_finished_handler_reads_response_with_playwright_python_api():
    rc = RazorpayCompletion(ORDER_ID, RUPEES)
    encoded = f"{TTD}/index.html#%2Facknowledgement_Srivani_currentday%2F{ORDER_ID}%2F{RUPEES}"
    body = finalize_body(sample_fields(), ORDER_ID, "order_RZP1", "pay_RZP2", "sig_RZP3")

    class Resp:
        status = 200
        headers = {"content-length": "100"}

        async def body(self):
            return json.dumps({"status": "SUCCESS", "redirectUrl": encoded}).encode()

    class Req:
        url = f"{TTD}/wlpgpayment/getPaymentResponseRazor"
        method = "POST"
        headers = {}
        post_data = json.dumps(body)

        async def response(self):
            return Resp()

    await rc.finished(Req())
    assert rc.snapshot()["state"] == "payment_completion_observed"


async def test_razorpay_builders_completion_observer_and_checkout_browser_run(mini_server):
    r_body = razorpay_body(sample_fields(), ORDER_ID)
    assert set(r_body) == RAZORPAY_BODY_KEYS
    f_body = finalize_body(sample_fields(), ORDER_ID, "order_RZP1", "pay_RZP2", "sig_RZP3")
    assert set(f_body) == FINALIZE_BODY_KEYS and "userId" not in f_body
    with pytest.raises(PaymentError):
        razorpay_body(sample_fields(pgId="abc"), ORDER_ID)
    with pytest.raises(PaymentError):
        finalize_body(sample_fields(), ORDER_ID, "o", "p", "")

    opts = checkout_options("rzp_live_1", "order_RZP1", sample_fields(), ORDER_ID)
    assert opts["amount"] == RUPEES * 100
    opts["name"] = "TTD <script> & </script>"
    html = checkout_html(opts)
    assert "\\u003c" in html and CHECKOUT_JS in html and "</script> &" not in html.split("var __opts")[1].split(";\n")[0]
    page = result_html("<b>ORD</b>")
    assert "&lt;b&gt;ORD&lt;/b&gt;" in page and "do not pay again" in page.lower()

    encoded_ack = f"{TTD}/index.html#%2Facknowledgement_Srivani_currentday%2F{ORDER_ID}%2F{RUPEES}"
    assert srivani_acknowledgement(encoded_ack, ORDER_ID, AMOUNT) is True
    rc = RazorpayCompletion(ORDER_ID, RUPEES)
    rc.observe(f"{TTD}/wlpgpayment/getPaymentResponseRazor", "POST", 200, json.dumps(f_body),
               json.dumps({"status": "SUCCESS", "redirectUrl": encoded_ack}))
    assert rc.snapshot()["state"] == "payment_completion_observed"

    # Loopback TTD for ttd_post / run (gzip bodies + Set-Cookie)
    from srivani_booking import http as ttd_http

    posted: dict[str, dict] = {}
    # The mini server replaces the TTD origin (loopback-only override), so acknowledgements use it too.
    finalize_resp: dict = {}

    def handler(req):
        posted[req.path] = {"headers": req.headers, "body": json.loads(req.body) if req.body else None}
        data = {"orderid": "order_RZP1", "keyId": "rzp_live_1"} if req.path == RZP_PAYMENT_PATH else finalize_resp
        return 200, [("Content-Type", "application/json"), ("Content-Encoding", "gzip"), ("Set-Cookie", "RZP=1; Path=/")], \
            gzip.compress(json.dumps(data).encode())

    server = await mini_server(handler)
    mock_ack = f"{server.origin}/index.html#%2Facknowledgement_Srivani_currentday%2F{ORDER_ID}%2F{RUPEES}"
    finalize_resp.update(status="SUCCESS", redirectUrl=mock_ack)
    jar = CookieJar({"JSESSIONID": "J1"})
    init = await ttd_post(RZP_PAYMENT_PATH, "tok-1", "nonce-1", r_body, 30, cookie_jar=jar)
    assert init["orderid"] == "order_RZP1"
    assert jar.to_json()["RZP"] == "1"
    assert posted[RZP_PAYMENT_PATH]["headers"]["ttd-auth-token"] == "tok-1"
    with pytest.raises(PaymentError):
        await ttd_post("/dms/continue", "tok-1", "nonce-1", {}, 30)

    async def run_fake_browser(handler_payload):
        s = {"binding": None, "route": None, "pumps": 0}

        class FakePage:
            def __init__(self):
                self.closed, self.gotos, self.contents, self.set_count = False, [], [], 0

            async def expose_binding(self, name, fn):
                assert name == RESULT_BINDING
                s["binding"] = fn

            async def set_content(self, content, **_k):
                self.set_count += 1
                if self.set_count > 1:
                    self.contents.append(content)

            async def goto(self, u, **_k):
                self.gotos.append(u)

            def is_closed(self):
                return self.closed

            async def wait_for_timeout(self, _ms):
                s["pumps"] += 1
                if s["pumps"] == 1 and s["binding"]:
                    s["binding"]({}, handler_payload)
                elif handler_payload.get("dismissed"):
                    self.closed = True

        fake_page = FakePage()

        class FakeContext:
            def on(self, *_a):
                pass

            def remove_listener(self, *_a):
                pass

            async def route(self, _g, fn):
                s["route"] = fn

            async def unroute(self, *_a):
                pass

            async def new_page(self):
                return fake_page

        driver = RazorpayCheckoutBrowser(None, 9333)
        driver.browser = SimpleNamespace(is_connected=lambda: True)
        driver.context = FakeContext()
        snap = await driver.run("tok-1", "nonce-1", order_id=ORDER_ID, amount=RUPEES, fields=sample_fields(), cookie_jar=jar)
        return snap, fake_page, s["route"]

    good = {"razorpay_payment_id": "pay_RZP2", "razorpay_order_id": "order_RZP1", "razorpay_signature": "sig_RZP3"}
    snap, fake_page, route_fn = await run_fake_browser(good)
    assert snap["state"] == "payment_completion_observed"
    assert fake_page.gotos == [mock_ack] and fake_page.contents == []
    assert posted["/wlpgpayment/getPaymentResponseRazor"]["body"]["razorpay_signature"] == "sig_RZP3"

    same = Route(RouteRequest(f"{ttd_http.BASE}/dms/continue", headers={}))
    await route_fn(same)
    assert same.continued["ttd-auth-token"] == "tok-1"
    off = Route(RouteRequest(CHECKOUT_JS, headers={"ttd-auth-token": "tok-1", "x-payment-nonce": "nonce-1"}))
    await route_fn(off)
    assert "ttd-auth-token" not in off.continued and "x-payment-nonce" not in off.continued

    posted.pop("/wlpgpayment/getPaymentResponseRazor", None)
    snap, fake_page, _ = await run_fake_browser({"dismissed": True})
    assert snap is None and "/wlpgpayment/getPaymentResponseRazor" not in posted

    finalize_resp.update(redirectUrl=f"{ttd_http.BASE}/index.html#/acknowledgement_Srivani_currentday/WRONG-ORDER/{RUPEES}")
    snap, fake_page, _ = await run_fake_browser(good)
    assert snap is None
    assert fake_page.gotos == [] and len(fake_page.contents) == 1 and ORDER_ID in fake_page.contents[0]


def test_razorpay_signature_is_redacted_everywhere_it_could_be_logged():
    body = json.dumps({"razorpay_signature": "sig_SECRET_1", "razorpay_payment_id": "pay_1"})
    assert "sig_SECRET_1" not in redact_secrets(body)
    assert "sig_SECRET_2" not in redact_secrets("razorpay_signature=sig_SECRET_2&razorpay_order_id=o1")
    assert "razorpay_payment_id" in redact_secrets(body)
