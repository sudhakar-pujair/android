"""Unit tests for the script-driven Razorpay payment path (HDFC pgId 15, etc.).

Option B: the SCRIPT issues razorpaymentDetails, opens Razorpay's checkout.js in
the user's attached Chrome for the order it just created, and POSTs
getPaymentResponseRazor to finalize. No live network and no real payment: the
browser, context, page, and HTTP transport are all mocked exactly as in
tests/test_icici_payment.py. Attach/run tests inject a fake ``playwright`` module
so they run without a real install.
"""
import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace, ModuleType
import unittest
from unittest.mock import ANY, Mock, patch
import urllib.error

import icici_payment as payment
import razorpay_payment as rzp
import payment_confirmation as pc
import srivani_booking as booking

# Placeholder PII that mirrors the captured HAR body's SHAPE (not real data).
PROFILE = {"userId": "123", "userFirstName": "UMA DEVI", "userLastName": None,
           "userEmail": "uma@example.invalid", "userPhoneMobile": "919000000000"}
TRUSTS = {"trusts": [{"trustId": 23, "activeFlag": 1,
                      "trustName": "Sri Venkateswara Aalayala Nirmanam Trust (SRIVANI TRUST)"}]}
BOOKING = {"userId": "123", "totalAmount": 21000, "noOfPersons": "2",
           "donationAmount": 20000, "darshanAmount": 1000}
ORDER_ID = "DNI34262810262128433"
RZP_ORDER = "order_TtCGc8IN5Yc028"
RZP_KEY = "rzp_live_TdPKtWomdfg5BG"
RZP_PAYMENT_ID = "pay_TtCGnujeldek0j"
RZP_SIGNATURE = "3cf7b3340ce77ffe1a2bba73b0a2c1f16bd4c0a7b61ad19b4c002944c42e1ed8"

# A valid Srivani current-day acknowledgement redirectUrl for ORDER_ID/21000,
# in the HAR's URL-encoded (%2F) form.
ACK_URL = ("https://tirupatibalaji.ap.gov.in/index.html#/acknowledgement_Srivani_currentday"
           "%2F" + ORDER_ID + "%2F21000%2F%2CUMA+DEVI%2C%2F28-10-2026%2F10%3A00%3A18%2Fa"
           "%2Fd45e9406-bbe3-45f8-a0db-216cf2684edb%2FSri+Venkateswara+Aalayala+Nirmanam+Trust"
           "+%28SRIVANI+TRUST%29%2Fnull%2F" + ORDER_ID + "%2F20000%2F1000")


def razor_fields(gateway="HDFC", pg_id=15):
    bank = {"paymentGatewayName": gateway, "pgId": pg_id}
    config = {"payment_gateway": gateway}
    return payment.payment_fields(PROFILE, TRUSTS, BOOKING, config, bank), bank


@contextlib.contextmanager
def fake_playwright(fake_pw):
    """Make ``playwright.sync_api.sync_playwright`` importable and patched.

    Injects a throwaway ``playwright`` package into sys.modules so the attach
    code can `from playwright.sync_api import sync_playwright` without a real
    install, then patches that symbol to return ``fake_pw``.
    """
    root = ModuleType("playwright")
    sync_api = ModuleType("playwright.sync_api")
    sync_api.sync_playwright = Mock(return_value=Mock(start=Mock(return_value=fake_pw)))
    root.sync_api = sync_api
    with patch.dict(sys.modules, {"playwright": root, "playwright.sync_api": sync_api}):
        yield sync_api.sync_playwright


class HttpStub:
    """A minimal urllib-style opener returning one JSON body per call.

    Records each Request so tests can assert URL/headers/body without a real
    network. ``opener.open(request)`` yields a context manager whose response
    exposes ``status`` and ``read``.
    """
    def __init__(self, *responses):
        self.responses = list(responses)
        self.requests = []

    def open(self, request, timeout=None):
        self.requests.append(request)
        status, body = self.responses.pop(0)
        if isinstance(status, Exception):
            raise status
        raw = body.encode() if isinstance(body, str) else body
        response = SimpleNamespace(status=status, read=lambda n=None: raw)
        return contextlib.nullcontext(response)


class RazorpayBodyTests(unittest.TestCase):
    def test_body_matches_captured_contract(self):
        fields, _ = razor_fields()
        body = rzp.razorpay_body(fields, ORDER_ID)
        self.assertEqual(set(body), rzp.RAZORPAY_BODY_KEYS)
        self.assertEqual(len(body), 14)
        self.assertEqual(body["pgId"], "15")
        self.assertEqual(body["userId"], "a")
        self.assertEqual(body["amount"], 21000)
        self.assertEqual(body["orderId"], ORDER_ID)
        self.assertEqual(body["currency"], "INR")
        self.assertEqual(body["modName"], "EDON")
        self.assertEqual(body["trustId"], "23")
        self.assertIsNone(body["lastName"])

    def test_body_built_via_payment_fields(self):
        fields, _ = razor_fields()
        self.assertEqual(rzp.razorpay_body(fields, ORDER_ID), {**fields, "orderId": ORDER_ID})

    def test_body_rejects_missing_or_bad_order(self):
        fields, _ = razor_fields()
        for bad in (None, "", "   "):
            with self.subTest(order=bad), self.assertRaises(rzp.PaymentError):
                rzp.razorpay_body(fields, bad)

    def test_body_rejects_unexpected_shape(self):
        fields, _ = razor_fields()
        with self.assertRaises(rzp.PaymentError):
            rzp.razorpay_body({**fields, "extra": "x"}, ORDER_ID)


class FinalizeBodyTests(unittest.TestCase):
    def test_finalize_body_matches_captured_16_key_contract(self):
        fields, _ = razor_fields()
        body = rzp.finalize_body(fields, ORDER_ID, RZP_ORDER, RZP_PAYMENT_ID, RZP_SIGNATURE)
        self.assertEqual(set(body), rzp.FINALIZE_BODY_KEYS)
        self.assertEqual(len(body), 16)
        # 16-key body has NO userId (unlike the 14-key razorpaymentDetails body).
        self.assertNotIn("userId", body)
        self.assertEqual(body["razorpay_payment_id"], RZP_PAYMENT_ID)
        self.assertEqual(body["razorpay_order_id"], RZP_ORDER)
        self.assertEqual(body["razorpay_signature"], RZP_SIGNATURE)
        self.assertEqual(body["orderId"], ORDER_ID)
        # amount stays the rupee int (NOT paise), matching the HAR.
        self.assertEqual(body["amount"], 21000)
        self.assertEqual(body["pgId"], "15")
        self.assertEqual(body["trustId"], "23")

    def test_finalize_body_rejects_missing_razorpay_fields(self):
        fields, _ = razor_fields()
        for bad in (None, "", "  bad\nvalue"):
            with self.subTest(value=bad), self.assertRaises(rzp.PaymentError):
                rzp.finalize_body(fields, ORDER_ID, bad, RZP_PAYMENT_ID, RZP_SIGNATURE)
            with self.subTest(value=bad), self.assertRaises(rzp.PaymentError):
                rzp.finalize_body(fields, ORDER_ID, RZP_ORDER, bad, RZP_SIGNATURE)
            with self.subTest(value=bad), self.assertRaises(rzp.PaymentError):
                rzp.finalize_body(fields, ORDER_ID, RZP_ORDER, RZP_PAYMENT_ID, bad)

    def test_finalize_body_rejects_bad_order(self):
        fields, _ = razor_fields()
        with self.assertRaises(rzp.PaymentError):
            rzp.finalize_body(fields, "", RZP_ORDER, RZP_PAYMENT_ID, RZP_SIGNATURE)


class PostHelperTests(unittest.TestCase):
    def test_razorpaymentDetails_posts_to_ttd_with_session_and_parses(self):
        fields, _ = razor_fields()
        body = rzp.razorpay_body(fields, ORDER_ID)
        resp = json.dumps({"orderid": RZP_ORDER, "keyId": RZP_KEY})
        opener = HttpStub((200, resp))
        orderid, key_id = rzp.post_razorpaymentDetails(opener, "session", "nonce", body)
        self.assertEqual(orderid, RZP_ORDER)   # lowercase orderid per the contract
        self.assertEqual(key_id, RZP_KEY)       # camelCase keyId per the contract
        request = opener.requests[0]
        self.assertEqual(request.full_url, payment.BASE + rzp.PAYMENT_PATH)
        headers = {k.lower(): v for k, v in request.header_items()}
        self.assertEqual(headers["ttd-auth-token"], "session")
        self.assertEqual(headers["x-payment-nonce"], "nonce")
        self.assertEqual(headers["content-type"], "application/json")
        self.assertEqual(json.loads(request.data), body)

    def test_razorpaymentDetails_non_200_is_uncertain_no_retry(self):
        opener = HttpStub((500, "{}"))
        with self.assertRaises(rzp.PaymentUncertain) as caught:
            rzp.post_razorpaymentDetails(opener, "session", "nonce", {})
        self.assertIn("do not resubmit", str(caught.exception).lower())
        self.assertEqual(len(opener.requests), 1)

    def test_razorpaymentDetails_http_error_is_uncertain_no_retry(self):
        err = urllib.error.HTTPError(payment.BASE + rzp.PAYMENT_PATH, 403, "no", {}, io.BytesIO())
        opener = HttpStub((err, ""))
        with self.assertRaises(rzp.PaymentUncertain):
            rzp.post_razorpaymentDetails(opener, "session", "nonce", {})
        self.assertEqual(len(opener.requests), 1)

    def test_razorpaymentDetails_missing_fields_is_uncertain(self):
        for resp in ('{"orderid":"","keyId":"k"}', '{"orderid":"o"}', '{}'):
            with self.subTest(resp=resp):
                opener = HttpStub((200, resp))
                with self.assertRaises(rzp.PaymentUncertain):
                    rzp.post_razorpaymentDetails(opener, "session", "nonce", {})

    def test_razorpaymentDetails_duplicate_keys_is_uncertain(self):
        opener = HttpStub((200, '{"orderid":"a","orderid":"b","keyId":"k"}'))
        with self.assertRaises(rzp.PaymentUncertain):
            rzp.post_razorpaymentDetails(opener, "session", "nonce", {})

    def test_finalize_posts_to_ttd_and_returns_on_success(self):
        fields, _ = razor_fields()
        fin = rzp.finalize_body(fields, ORDER_ID, RZP_ORDER, RZP_PAYMENT_ID, RZP_SIGNATURE)
        resp = json.dumps({"status": "SUCCESS", "redirectUrl": ACK_URL})
        opener = HttpStub((200, resp))
        data = rzp.post_getPaymentResponseRazor(opener, "session", "nonce", fin)
        self.assertEqual(data["status"], "SUCCESS")
        request = opener.requests[0]
        self.assertEqual(request.full_url, payment.BASE + rzp.FINALIZE_PATH)
        headers = {k.lower(): v for k, v in request.header_items()}
        self.assertEqual(headers["ttd-auth-token"], "session")
        self.assertEqual(headers["x-payment-nonce"], "nonce")
        self.assertEqual(set(json.loads(request.data)), rzp.FINALIZE_BODY_KEYS)

    def test_finalize_non_success_is_uncertain_no_retry(self):
        opener = HttpStub((200, json.dumps({"status": "FAILED"})))
        with self.assertRaises(rzp.PaymentUncertain):
            rzp.post_getPaymentResponseRazor(opener, "session", "nonce", {})
        self.assertEqual(len(opener.requests), 1)

    def test_post_helper_refuses_non_endpoint_path(self):
        with self.assertRaises(rzp.PaymentError):
            rzp._ttd_post(HttpStub(), "/other", "session", "nonce", {})


class CheckoutHtmlTests(unittest.TestCase):
    def test_options_use_paise_amount_and_order_from_razorpaymentDetails(self):
        fields, _ = razor_fields()
        options = rzp.checkout_options(RZP_KEY, RZP_ORDER, fields, ORDER_ID)
        self.assertEqual(options["key"], RZP_KEY)
        self.assertEqual(options["order_id"], RZP_ORDER)   # NOT the TTD orderId, NOT keyId
        self.assertEqual(options["amount"], 21000 * 100)    # paise = rupees * 100
        self.assertEqual(options["currency"], "INR")
        self.assertEqual(options["prefill"]["contact"], fields["mobileNumber"])
        self.assertEqual(options["prefill"]["email"], fields["email"])
        self.assertIn(ORDER_ID, options["description"])

    def test_options_reject_bad_amount(self):
        fields, _ = razor_fields()
        with self.assertRaises(rzp.PaymentError):
            rzp.checkout_options(RZP_KEY, RZP_ORDER, {**fields, "amount": 0}, ORDER_ID)

    def test_html_references_checkout_js_open_and_binding(self):
        fields, _ = razor_fields()
        options = rzp.checkout_options(RZP_KEY, RZP_ORDER, fields, ORDER_ID)
        html = rzp.checkout_html(options)
        self.assertIn("checkout.razorpay.com/v1/checkout.js", html)
        self.assertIn(".open(", html)
        self.assertIn(rzp.RESULT_BINDING, html)
        self.assertIn(RZP_ORDER, html)
        # The payload must be JSON-escaped so it cannot break out of <script>.
        self.assertNotIn("</script>", html.split("new Razorpay")[0].rsplit("<script>", 1)[-1])


class DispatchTests(unittest.TestCase):
    def setUp(self):
        self.stdout = io.StringIO()
        cm = contextlib.redirect_stdout(self.stdout)
        cm.__enter__()
        self.addCleanup(cm.__exit__, None, None, None)

    def test_wlpg_pgids_route_to_icici_path(self):
        for pg_id in (1, 11):
            with self.subTest(pg_id=pg_id):
                self.assertFalse(booking.uses_razorpay({"paymentGatewayName": "X", "pgId": pg_id}))

    def test_other_pgids_route_to_razorpay_path(self):
        for pg_id in (2, 15, 77):
            with self.subTest(pg_id=pg_id):
                self.assertTrue(booking.uses_razorpay({"paymentGatewayName": "X", "pgId": pg_id}))

    def dispatch_once(self, gateway, pg_id):
        """Drive submit_once through select_gateway for the given gateway/pgId."""
        config = {key: True for key in ["indian_citizenship_declared",
                                        "corpus_split_accepted", "terms_accepted"]}
        config["payment_gateway"] = gateway
        catalog = {"bankList": [{"paymentGatewayName": gateway, "pgId": pg_id}]}
        bank = booking.select_gateway(config, Mock(call=Mock(return_value=catalog)), announce=False)
        fields = payment.payment_fields(PROFILE, TRUSTS, BOOKING, config, bank)
        client = Mock(token="session", timeout=30)
        client.continue_nonce_race = Mock(return_value={"message": "SUCCESS", "paymentNonce": "nonce"})
        client.call.return_value = {"orderId": "example"}

        wlpg = Mock()
        wlpg.__enter__ = Mock(return_value=wlpg)
        wlpg.__exit__ = Mock(return_value=False)
        wlpg.open.return_value = None
        razor = Mock()
        razor.__enter__ = Mock(return_value=razor)
        razor.__exit__ = Mock(return_value=False)
        razor.run.return_value = None
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(booking, "prep_before_release", return_value=("09:03:00", 0, bank, fields)), \
             patch.object(booking, "wait_for_release"), \
             patch.object(payment, "CheckoutBrowser", return_value=wlpg) as wlpg_factory, \
             patch.object(payment, "initiate", return_value=payment.BASE + payment.CHECKOUT_PATH + "?payload=x") as initiate, \
             patch.object(booking.razorpay_payment, "RazorpayCheckoutBrowser", return_value=razor) as razor_factory:
            attempt, payfile = Path(tmp) / "attempt.json", Path(tmp) / "payment.json"
            booking.submit_once(client, config, BOOKING, attempt, payfile)
            saved = json.loads(payfile.read_text())
            return SimpleNamespace(wlpg_factory=wlpg_factory, razor_factory=razor_factory,
                                   wlpg=wlpg, razor=razor, initiate=initiate, saved=saved,
                                   fields=fields, client=client)

    def test_pgid_1_and_11_use_wlpg_initiate_and_open(self):
        for gateway, pg_id in (("UNION", 1), ("ICICI", 11)):
            with self.subTest(gateway=gateway):
                r = self.dispatch_once(gateway, pg_id)
                r.initiate.assert_called_once()
                r.wlpg.open.assert_called_once()
                r.razor_factory.assert_not_called()
                r.razor.run.assert_not_called()
                self.assertEqual(r.saved["paymentUrl"], payment.BASE + payment.CHECKOUT_PATH + "?payload=x")

    def test_pgid_15_and_other_use_razorpay_run(self):
        for gateway, pg_id in (("HDFC", 15), ("NEWBANK", 77)):
            with self.subTest(gateway=gateway):
                r = self.dispatch_once(gateway, pg_id)
                r.razor_factory.assert_called_once()
                r.razor.run.assert_called_once_with(
                    "session", "nonce", order_id="example", amount=BOOKING["totalAmount"],
                    fields=r.fields, opener=r.client.opener, on_update=ANY)
                r.initiate.assert_not_called()
                r.wlpg_factory.assert_not_called()
                self.assertNotIn("paymentUrl", r.saved)
                self.assertEqual(r.saved["state"], "checkout_ready_payment_unverified")


class AttachSafetyTests(unittest.TestCase):
    def setUp(self):
        self.stdout = io.StringIO()
        cm = contextlib.redirect_stdout(self.stdout)
        cm.__enter__()
        self.addCleanup(cm.__exit__, None, None, None)

    def test_enter_requires_a_live_debugger_and_never_self_launches(self):
        fake_pw = Mock()
        fake_pw.chromium.connect_over_cdp.side_effect = AssertionError("must not attach")
        with fake_playwright(fake_pw), \
             patch.object(rzp, "_debugger_alive", return_value=False) as alive:
            with self.assertRaises(rzp.PaymentError) as caught:
                rzp.RazorpayCheckoutBrowser(remote_debugging_port=9444).__enter__()
        message = str(caught.exception)
        self.assertIn("--remote-debugging-port=9444", message)
        self.assertIn("do not resubmit", message.lower())
        alive.assert_called_once_with("http://127.0.0.1:9444")
        fake_pw.chromium.connect_over_cdp.assert_not_called()
        fake_pw.stop.assert_called_once()

    def test_enter_attaches_over_cdp_and_never_navigates(self):
        user_context = Mock()
        fake_browser = Mock(contexts=[user_context])
        fake_pw = Mock()
        fake_pw.chromium.connect_over_cdp.return_value = fake_browser
        with fake_playwright(fake_pw), patch.object(rzp, "_debugger_alive", return_value=True):
            checkout = rzp.RazorpayCheckoutBrowser(remote_debugging_port=9444)
            with checkout as entered:
                self.assertIs(entered, checkout)
                self.assertTrue(checkout._attached)
                self.assertIs(checkout.context, user_context)
                fake_pw.chromium.connect_over_cdp.assert_called_once_with("http://127.0.0.1:9444")
                # __enter__ never creates a tab / never navigates on attach.
                user_context.new_page.assert_not_called()
        fake_browser.close.assert_not_called()
        fake_pw.stop.assert_called_once()

    def attached_browser(self):
        """A RazorpayCheckoutBrowser with its context/browser/page mocked so that
        run() does one loop pass and exits (the page reports closed)."""
        browser = rzp.RazorpayCheckoutBrowser()
        browser.browser = Mock(is_connected=Mock(return_value=True))
        page = Mock(is_closed=Mock(return_value=True))
        context = Mock()
        context.new_page.return_value = page
        browser.context = context
        browser._page = page
        return browser

    def test_auth_scoped_to_ttd_only(self):
        browser = self.attached_browser()
        fields, _ = razor_fields()
        with patch.object(rzp, "post_razorpaymentDetails", return_value=(RZP_ORDER, RZP_KEY)), \
             patch.object(pc, "RazorpayCompletion") as completion_cls:
            completion = completion_cls.return_value
            completion.snapshot.return_value = None
            completion.publish.return_value = True
            browser.run("session", "nonce", order_id=ORDER_ID, amount=21000,
                        fields=fields, opener=Mock())
            handler = browser.context.route.call_args.args[1]

        ttd = Mock(request=SimpleNamespace(
            url=payment.BASE + "/wlpgpayment/razorpaymentDetails", method="POST",
            headers={"accept": "application/json"}))
        gateway = Mock(request=SimpleNamespace(
            url="https://api.razorpay.com/v1/standard_checkout/payments",
            method="POST",
            headers={"accept": "*/*", "ttd-auth-token": "leak", "x-payment-nonce": "leak"}))
        handler(ttd)
        handler(gateway)
        self.assertEqual(ttd.continue_.call_args.kwargs["headers"]["ttd-auth-token"], "session")
        self.assertEqual(ttd.continue_.call_args.kwargs["headers"]["x-payment-nonce"], "nonce")
        gateway_headers = gateway.continue_.call_args.kwargs["headers"]
        self.assertNotIn("ttd-auth-token", gateway_headers)
        self.assertNotIn("x-payment-nonce", gateway_headers)

    def test_run_requires_valid_session(self):
        browser = self.attached_browser()
        fields, _ = razor_fields()
        with self.assertRaises(rzp.PaymentError):
            browser.run("", "nonce", order_id=ORDER_ID, amount=21000, fields=fields, opener=Mock())

    def test_run_requires_order_and_amount(self):
        browser = self.attached_browser()
        fields, _ = razor_fields()
        with self.assertRaises(rzp.PaymentError):
            browser.run("session", "nonce", order_id="", amount=21000, fields=fields, opener=Mock())
        with self.assertRaises(rzp.PaymentError):
            browser.run("session", "nonce", order_id=ORDER_ID, amount=0, fields=fields, opener=Mock())


class RunDrivesCheckoutTests(unittest.TestCase):
    """Fully-mocked drive of RazorpayCheckout.run: no real browser or network."""
    def setUp(self):
        self.stdout = io.StringIO()
        cm = contextlib.redirect_stdout(self.stdout)
        cm.__enter__()
        self.addCleanup(cm.__exit__, None, None, None)

    def make_browser(self):
        browser = rzp.RazorpayCheckoutBrowser()
        browser.browser = Mock(is_connected=Mock(return_value=True))
        page = Mock(is_closed=Mock(return_value=False))
        context = Mock()
        context.new_page.return_value = page
        browser.context = context
        return browser, context, page

    def test_run_posts_details_opens_tab_and_finalizes(self):
        browser, context, page = self.make_browser()
        fields, _ = razor_fields()
        opener = Mock()

        # The in-page handler fires on the first wait tick by invoking the binding
        # callback registered via page.expose_binding.
        bindings = {}
        page.expose_binding.side_effect = lambda name, cb: bindings.__setitem__(name, cb)

        fired = {"done": False}

        def fire_handler(*a, **k):
            cb = bindings.get(rzp.RESULT_BINDING)
            if cb and not fired["done"]:
                fired["done"] = True
                cb("src", {"razorpay_payment_id": RZP_PAYMENT_ID,
                           "razorpay_order_id": RZP_ORDER,
                           "razorpay_signature": RZP_SIGNATURE})
        page.wait_for_timeout.side_effect = fire_handler

        with patch.object(rzp, "post_razorpaymentDetails", return_value=(RZP_ORDER, RZP_KEY)) as details, \
             patch.object(rzp, "post_getPaymentResponseRazor",
                          return_value={"status": "SUCCESS", "redirectUrl": ACK_URL}) as finalize, \
             patch.object(pc, "RazorpayCompletion") as completion_cls:
            completion = completion_cls.return_value
            # Report completion only after finalize was posted.
            completion.snapshot.side_effect = [None, None,
                                               {"state": "payment_completion_observed",
                                                "confirmation": {}}]
            completion.publish.return_value = True
            browser.run("session", "nonce", order_id=ORDER_ID, amount=21000,
                        fields=fields, opener=opener)

        # razorpaymentDetails was posted once with the 14-key body.
        details.assert_called_once()
        posted_body = details.call_args.args[3]
        self.assertEqual(set(posted_body), rzp.RAZORPAY_BODY_KEYS)
        self.assertEqual(posted_body["orderId"], ORDER_ID)

        # Exactly one tab opened; checkout HTML set (never page.goto to TTD).
        context.new_page.assert_called_once()
        page.set_content.assert_called_once()
        html = page.set_content.call_args.args[0]
        self.assertIn("checkout.razorpay.com/v1/checkout.js", html)
        page.goto.assert_not_called()

        # getPaymentResponseRazor posted once with a 16-key body whose
        # razorpay_order_id == the orderid and orderId/amount match.
        finalize.assert_called_once()
        fin_body = finalize.call_args.args[3]
        self.assertEqual(set(fin_body), rzp.FINALIZE_BODY_KEYS)
        self.assertEqual(fin_body["razorpay_order_id"], RZP_ORDER)
        self.assertEqual(fin_body["orderId"], ORDER_ID)
        self.assertEqual(fin_body["amount"], 21000)

        # The user's browser/tabs are never closed by run().
        browser.browser.close.assert_not_called()
        page.close.assert_not_called()

    def test_run_dismissed_overlay_does_not_finalize(self):
        browser, context, page = self.make_browser()
        fields, _ = razor_fields()

        bindings = {}
        page.expose_binding.side_effect = lambda name, cb: bindings.__setitem__(name, cb)

        fired = {"done": False}

        def fire_dismiss(*a, **k):
            cb = bindings.get(rzp.RESULT_BINDING)
            if cb and not fired["done"]:
                fired["done"] = True
                cb("src", {"dismissed": True})
                page.is_closed.return_value = True   # user closed the tab

        page.wait_for_timeout.side_effect = fire_dismiss

        with patch.object(rzp, "post_razorpaymentDetails", return_value=(RZP_ORDER, RZP_KEY)), \
             patch.object(rzp, "post_getPaymentResponseRazor") as finalize, \
             patch.object(pc, "RazorpayCompletion") as completion_cls:
            completion = completion_cls.return_value
            completion.snapshot.return_value = None
            completion.publish.return_value = True
            browser.run("session", "nonce", order_id=ORDER_ID, amount=21000,
                        fields=fields, opener=Mock())
        # A dismissed overlay never finalizes and never resubmits.
        finalize.assert_not_called()

    def test_run_details_failure_opens_no_tab_and_is_uncertain(self):
        browser, context, page = self.make_browser()
        fields, _ = razor_fields()
        with patch.object(rzp, "post_razorpaymentDetails",
                          side_effect=rzp.PaymentUncertain("no retry; do not resubmit")), \
             patch.object(pc, "RazorpayCompletion") as completion_cls:
            completion = completion_cls.return_value
            completion.snapshot.return_value = None
            completion.publish.return_value = True
            with self.assertRaises(rzp.PaymentUncertain):
                browser.run("session", "nonce", order_id=ORDER_ID, amount=21000,
                            fields=fields, opener=Mock())
        # No checkout tab is opened if razorpaymentDetails failed.
        context.new_page.assert_not_called()


class CompletionObserverTests(unittest.TestCase):
    def finalize_request(self, response_json, request_json=None, status=200,
                         url=pc.TTD + pc.RAZOR_FINALIZE_PATH, method="POST"):
        if request_json is None:
            request_json = {"orderId": ORDER_ID, "amount": 21000,
                            "razorpay_order_id": RZP_ORDER,
                            "razorpay_payment_id": "pay_x", "razorpay_signature": "sig"}
        response = Mock(status=status, headers={"content-length": str(len(json.dumps(response_json)))})
        response.body.return_value = json.dumps(response_json).encode()
        request = Mock(url=url, method=method, headers={}, post_data=json.dumps(request_json))
        request.response.return_value = response
        return request

    def test_success_with_valid_redirect_is_observed(self):
        saved = []
        obs = pc.RazorpayCompletion(ORDER_ID, 21000, on_update=lambda s: saved.append(s))
        obs.finished(self.finalize_request({"status": "SUCCESS", "redirectUrl": ACK_URL}))
        snap = obs.snapshot()
        self.assertEqual(snap["state"], "payment_completion_observed")
        self.assertEqual(snap["confirmation"]["gateway"], "Razorpay")
        self.assertTrue(snap["confirmation"]["ttd_callback_acknowledged"])
        self.assertFalse(snap["confirmation"]["receipt_verified"])
        self.assertEqual(saved[-1]["state"], "payment_completion_observed")

    def test_non_success_status_not_observed(self):
        obs = pc.RazorpayCompletion(ORDER_ID, 21000)
        obs.finished(self.finalize_request({"status": "FAILED", "redirectUrl": ACK_URL}))
        self.assertIsNone(obs.snapshot())

    def test_wrong_order_not_observed(self):
        obs = pc.RazorpayCompletion("DNI-OTHER", 21000)
        obs.finished(self.finalize_request({"status": "SUCCESS", "redirectUrl": ACK_URL}))
        self.assertIsNone(obs.snapshot())

    def test_wrong_amount_not_observed(self):
        obs = pc.RazorpayCompletion(ORDER_ID, 99999)
        obs.finished(self.finalize_request({"status": "SUCCESS", "redirectUrl": ACK_URL}))
        self.assertIsNone(obs.snapshot())

    def test_request_body_order_mismatch_not_observed(self):
        obs = pc.RazorpayCompletion(ORDER_ID, 21000)
        req = {"orderId": "DNI-OTHER", "amount": 21000, "razorpay_order_id": "order_x"}
        obs.finished(self.finalize_request({"status": "SUCCESS", "redirectUrl": ACK_URL}, request_json=req))
        self.assertIsNone(obs.snapshot())

    def test_duplicate_json_keys_ignored(self):
        obs = pc.RazorpayCompletion(ORDER_ID, 21000)
        dup = '{"status":"SUCCESS","status":"SUCCESS","redirectUrl":"' + ACK_URL + '"}'
        response = Mock(status=200, headers={"content-length": str(len(dup))})
        response.body.return_value = dup.encode()
        request = Mock(url=pc.TTD + pc.RAZOR_FINALIZE_PATH, method="POST", headers={},
                       post_data=json.dumps({"orderId": ORDER_ID, "amount": 21000,
                                             "razorpay_order_id": "order_x"}))
        request.response.return_value = response
        obs.finished(request)
        self.assertIsNone(obs.snapshot())

    def test_redirect_for_other_order_not_observed(self):
        obs = pc.RazorpayCompletion(ORDER_ID, 21000)
        other = ACK_URL.replace(ORDER_ID, "DNI-OTHER", 1)
        obs.finished(self.finalize_request({"status": "SUCCESS", "redirectUrl": other}))
        self.assertIsNone(obs.snapshot())

    def test_non_ttd_url_ignored(self):
        obs = pc.RazorpayCompletion(ORDER_ID, 21000)
        obs.finished(self.finalize_request({"status": "SUCCESS", "redirectUrl": ACK_URL},
                                           url="https://evil.example/wlpgpayment/getPaymentResponseRazor"))
        self.assertIsNone(obs.snapshot())


class IdempotencyGuardTests(unittest.TestCase):
    def setUp(self):
        self.stdout = io.StringIO()
        cm = contextlib.redirect_stdout(self.stdout)
        cm.__enter__()
        self.addCleanup(cm.__exit__, None, None, None)

    def _bank(self):
        return {"paymentGatewayName": "HDFC", "pgId": 15}

    def _config(self):
        return {"payment_gateway": "HDFC"}

    def test_initiate_writes_marker_before_attach_and_issues_no_post(self):
        fields, bank = razor_fields()
        with tempfile.TemporaryDirectory() as tmp:
            payfile = Path(tmp) / "payment.json"
            # initiate_payment itself must NOT issue razorpaymentDetails; that is
            # the browser layer's job (after the guard is written).
            with patch.object(payment, "initiate") as initiate, \
                 patch.object(rzp, "post_razorpaymentDetails") as details:
                pay = booking.initiate_payment(Mock(), self._config(), bank,
                                               {"orderId": ORDER_ID}, payfile, "nonce", fields)
            initiate.assert_not_called()
            details.assert_not_called()
            # The exclusive marker was written and transitioned to ready, no URL.
            saved = json.loads(payfile.read_text())
            self.assertEqual(saved["state"], "checkout_ready_payment_unverified")
            self.assertEqual(saved["orderId"], ORDER_ID)
            self.assertEqual(saved["paymentGatewayName"], "HDFC")
            self.assertNotIn("paymentUrl", saved)
            self.assertNotIn("paymentUrl", pay)
            self.assertEqual(payfile.stat().st_mode & 0o777, 0o600)

    def test_marker_written_before_razorpaymentDetails_post(self):
        """The 0600 guard marker must exist on disk BEFORE the script POSTs
        razorpaymentDetails (the consequential act under Option B)."""
        fields, bank = razor_fields()
        captured = {}
        browser = Mock()
        browser.__enter__ = Mock(return_value=browser)
        browser.__exit__ = Mock(return_value=False)

        with tempfile.TemporaryDirectory() as tmp:
            attempt, payfile = Path(tmp) / "attempt.json", Path(tmp) / "payment.json"

            def run_side_effect(*a, **k):
                # By the time run() would POST razorpaymentDetails, the guard
                # marker is already written in the ready state.
                captured["exists"] = payfile.exists()
                captured["state"] = json.loads(payfile.read_text())["state"]
                return None
            browser.run.side_effect = run_side_effect

            client = Mock(token="session", timeout=30)
            client.continue_nonce_race = Mock(return_value={"message": "SUCCESS", "paymentNonce": "nonce"})
            client.call.return_value = {"orderId": "example"}
            config = {key: True for key in ["indian_citizenship_declared",
                                            "corpus_split_accepted", "terms_accepted"]}
            config["payment_gateway"] = "HDFC"
            with patch.object(booking, "prep_before_release", return_value=("09:03:00", 0, bank, fields)), \
                 patch.object(booking, "wait_for_release"), \
                 patch.object(booking.razorpay_payment, "RazorpayCheckoutBrowser", return_value=browser):
                booking.submit_once(client, config, BOOKING, attempt, payfile)
            self.assertTrue(captured["exists"])
            self.assertEqual(captured["state"], "checkout_ready_payment_unverified")

    def test_attach_failure_keeps_marker_and_never_resubmits(self):
        fields, bank = razor_fields()
        browser = Mock()
        browser.__enter__ = Mock(side_effect=rzp.PaymentError("Cannot open Razorpay checkout"))
        browser.__exit__ = Mock(return_value=False)
        client = Mock(token="session", timeout=30)
        client.continue_nonce_race = Mock(return_value={"message": "SUCCESS", "paymentNonce": "nonce"})
        client.call.return_value = {"orderId": "example"}
        config = {key: True for key in ["indian_citizenship_declared",
                                        "corpus_split_accepted", "terms_accepted"]}
        config["payment_gateway"] = "HDFC"
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(booking, "prep_before_release", return_value=("09:03:00", 0, bank, fields)), \
             patch.object(booking, "wait_for_release"), \
             patch.object(payment, "initiate") as initiate, \
             patch.object(booking.razorpay_payment, "RazorpayCheckoutBrowser", return_value=browser):
            attempt, payfile = Path(tmp) / "attempt.json", Path(tmp) / "payment.json"
            with self.assertRaisesRegex(booking.BookingError, "Cannot open Razorpay checkout"):
                booking.submit_once(client, config, BOOKING, attempt, payfile)
            # Booking succeeded; its guard is kept. No payment POST was made and
            # the payment marker is absent (attach failed before initiate).
            self.assertEqual(json.loads(attempt.read_text())["state"], "success")
            initiate.assert_not_called()
            self.assertFalse(payfile.exists())

    def test_run_error_after_attach_keeps_marker_and_no_resubmit(self):
        fields, bank = razor_fields()
        browser = Mock()
        browser.__enter__ = Mock(return_value=browser)
        browser.__exit__ = Mock(return_value=False)
        browser.run = Mock(side_effect=rzp.PaymentUncertain("razorpaymentDetails unknown; do not resubmit"))
        client = Mock(token="session", timeout=30)
        client.continue_nonce_race = Mock(return_value={"message": "SUCCESS", "paymentNonce": "nonce"})
        client.call.return_value = {"orderId": "example"}
        config = {key: True for key in ["indian_citizenship_declared",
                                        "corpus_split_accepted", "terms_accepted"]}
        config["payment_gateway"] = "HDFC"
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(booking, "prep_before_release", return_value=("09:03:00", 0, bank, fields)), \
             patch.object(booking, "wait_for_release"), \
             patch.object(payment, "initiate") as initiate, \
             patch.object(booking.razorpay_payment, "RazorpayCheckoutBrowser", return_value=browser):
            attempt, payfile = Path(tmp) / "attempt.json", Path(tmp) / "payment.json"
            with self.assertRaises(booking.BookingError):
                booking.submit_once(client, config, BOOKING, attempt, payfile)
            initiate.assert_not_called()
            # The exclusive payment marker is retained in the ready state.
            self.assertEqual(json.loads(payfile.read_text())["state"], "checkout_ready_payment_unverified")

    def test_disabled_switches_suppress_browser_on_razorpay_path(self):
        fields, bank = razor_fields()
        config_base = {key: True for key in ["indian_citizenship_declared",
                                             "corpus_split_accepted", "terms_accepted"]}
        config_base["payment_gateway"] = "HDFC"
        for flag in ("open_payment_page", "initiate_payment"):
            with self.subTest(flag=flag), tempfile.TemporaryDirectory() as tmp, \
                 patch.object(booking, "prep_before_release", return_value=("09:03:00", 0, bank, fields)), \
                 patch.object(booking, "wait_for_release"), \
                 patch.object(payment, "initiate") as initiate, \
                 patch.object(rzp, "post_razorpaymentDetails") as details, \
                 patch.object(booking.razorpay_payment, "RazorpayCheckoutBrowser") as factory:
                client = Mock(token="session", timeout=30)
                client.continue_nonce_race = Mock(return_value={"message": "SUCCESS", "paymentNonce": "nonce"})
                client.call.return_value = {"orderId": "example"}
                booking.submit_once(client, {**config_base, flag: False}, BOOKING,
                                    Path(tmp) / "attempt.json", Path(tmp) / "payment.json")
                # The Razorpay path never calls WLPG initiate, the browser is
                # never attached, and no razorpaymentDetails POST is issued when
                # either switch is off.
                factory.assert_not_called()
                initiate.assert_not_called()
                details.assert_not_called()


if __name__ == "__main__":
    unittest.main()
