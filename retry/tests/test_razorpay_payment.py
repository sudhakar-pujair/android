"""Unit tests for the page-driven Razorpay payment path (HDFC pgId 15, etc.).

No live network and no real payment: the browser, context, and HTTP are all
mocked exactly as in tests/test_icici_payment.py. Attach-safety and auth-scoping
tests inject a fake ``playwright`` module so they run without a real install.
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
        # razorpay_body is exactly payment_fields output plus orderId.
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
        razor.observe.return_value = None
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
                                   wlpg=wlpg, razor=razor, initiate=initiate, saved=saved)

    def test_pgid_1_and_11_use_wlpg_initiate_and_open(self):
        for gateway, pg_id in (("UNION", 1), ("ICICI", 11)):
            with self.subTest(gateway=gateway):
                r = self.dispatch_once(gateway, pg_id)
                r.initiate.assert_called_once()
                r.wlpg.open.assert_called_once()
                r.razor_factory.assert_not_called()
                r.razor.observe.assert_not_called()
                self.assertEqual(r.saved["paymentUrl"], payment.BASE + payment.CHECKOUT_PATH + "?payload=x")

    def test_pgid_15_and_other_use_razorpay_observe(self):
        for gateway, pg_id in (("HDFC", 15), ("NEWBANK", 77)):
            with self.subTest(gateway=gateway):
                r = self.dispatch_once(gateway, pg_id)
                r.razor_factory.assert_called_once()
                r.razor.observe.assert_called_once_with(
                    "session", "nonce", order_id="example", amount=BOOKING["totalAmount"], on_update=ANY)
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
                # Never creates a tab / never navigates.
                user_context.new_page.assert_not_called()
        fake_browser.close.assert_not_called()
        fake_pw.stop.assert_called_once()

    def fake_attached(self, completion_snapshot=None):
        """A RazorpayCheckoutBrowser with its context/browser mocked, context
        already holding one page that is reported closed so observe() exits."""
        browser = rzp.RazorpayCheckoutBrowser()
        page = Mock(is_closed=Mock(return_value=True))
        browser.browser = Mock(is_connected=Mock(return_value=True))
        browser.context = Mock(pages=[page])
        return browser

    def test_auth_scoped_to_ttd_only(self):
        browser = self.fake_attached()
        with patch.object(pc, "RazorpayCompletion") as completion_cls:
            completion = completion_cls.return_value
            completion.snapshot.return_value = None
            completion.publish.return_value = True
            # Capture the route handler installed on the context.
            browser.observe("session", "nonce", order_id=ORDER_ID, amount=21000)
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

    def test_observe_requires_valid_session(self):
        browser = self.fake_attached()
        with self.assertRaises(rzp.PaymentError):
            browser.observe("", "nonce", order_id=ORDER_ID, amount=21000)

    def test_observe_requires_order_and_amount(self):
        browser = self.fake_attached()
        with self.assertRaises(rzp.PaymentError):
            browser.observe("session", "nonce", order_id="", amount=21000)
        with self.assertRaises(rzp.PaymentError):
            browser.observe("session", "nonce", order_id=ORDER_ID, amount=0)


class CompletionObserverTests(unittest.TestCase):
    def finalize_request(self, response_json, request_json=None, status=200,
                         url=pc.TTD + pc.RAZOR_FINALIZE_PATH, method="POST"):
        if request_json is None:
            request_json = {"orderId": ORDER_ID, "amount": 21000,
                            "razorpay_order_id": "order_TtCGc8IN5Yc028",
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
            with patch.object(payment, "initiate") as initiate:
                pay = booking.initiate_payment(Mock(), self._config(), bank,
                                               {"orderId": ORDER_ID}, payfile, "nonce", fields)
            # No WLPG POST issued on the Razorpay path.
            initiate.assert_not_called()
            # The exclusive marker was written and transitioned to ready, no URL.
            saved = json.loads(payfile.read_text())
            self.assertEqual(saved["state"], "checkout_ready_payment_unverified")
            self.assertEqual(saved["orderId"], ORDER_ID)
            self.assertEqual(saved["paymentGatewayName"], "HDFC")
            self.assertNotIn("paymentUrl", saved)
            self.assertNotIn("paymentUrl", pay)
            self.assertEqual(payfile.stat().st_mode & 0o777, 0o600)

    def test_attach_failure_keeps_marker_and_never_resubmits(self):
        fields, bank = razor_fields()
        browser = Mock()
        browser.__enter__ = Mock(side_effect=rzp.PaymentError("Cannot observe Razorpay checkout"))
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
            with self.assertRaisesRegex(booking.BookingError, "Cannot observe Razorpay checkout"):
                booking.submit_once(client, config, BOOKING, attempt, payfile)
            # Booking succeeded; its guard is kept. No payment POST was made and
            # the payment marker is absent (attach failed before initiate).
            self.assertEqual(json.loads(attempt.read_text())["state"], "success")
            initiate.assert_not_called()
            self.assertFalse(payfile.exists())

    def test_observe_error_after_attach_keeps_marker_and_no_post(self):
        fields, bank = razor_fields()
        browser = Mock()
        browser.__enter__ = Mock(return_value=browser)
        browser.__exit__ = Mock(return_value=False)
        browser.observe = Mock(side_effect=rzp.PaymentError("browser detached mid-observe"))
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
            with self.assertRaisesRegex(booking.BookingError, "browser detached mid-observe"):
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
                 patch.object(booking.razorpay_payment, "RazorpayCheckoutBrowser") as factory:
                client = Mock(token="session", timeout=30)
                client.continue_nonce_race = Mock(return_value={"message": "SUCCESS", "paymentNonce": "nonce"})
                client.call.return_value = {"orderId": "example"}
                booking.submit_once(client, {**config_base, flag: False}, BOOKING,
                                    Path(tmp) / "attempt.json", Path(tmp) / "payment.json")
                # The Razorpay path never calls WLPG initiate, and the browser
                # is never attached when either switch is off.
                factory.assert_not_called()
                initiate.assert_not_called()


if __name__ == "__main__":
    unittest.main()
