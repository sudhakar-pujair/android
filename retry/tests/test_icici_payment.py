import contextlib
from datetime import datetime
import io
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import ANY, Mock, patch
import urllib.error

import icici_payment as payment
import srivani_booking as booking

URL = payment.BASE + payment.CHECKOUT_PATH + "?payload=example%2Bopaque%3D"
PROFILE = {"userId": "123", "userFirstName": "Test", "userLastName": None,
           "userEmail": "test@example.invalid", "userPhoneMobile": "0000000000"}
TRUSTS = {"trusts": [{"trustId": 23, "activeFlag": 1, "trustName": "SRIVANI TRUST"}]}
BOOKING = {"userId": "123", "totalAmount": 21000, "noOfPersons": "2",
           "donationAmount": 20000, "darshanAmount": 1000}
BANK = {"paymentGatewayName": "ICICI", "pgId": 11}


class PaymentTests(unittest.TestCase):
    def setUp(self):
        self.stdout = io.StringIO()
        cm = contextlib.redirect_stdout(self.stdout)
        cm.__enter__()
        self.addCleanup(cm.__exit__, None, None, None)

    def fields(self):
        return payment.payment_fields(PROFILE, TRUSTS, BOOKING, {}, BANK)

    def test_gateway_resolves_every_catalog_bank_case_insensitively(self):
        catalog = {"bankList": [{"paymentGatewayName": name, "pgId": pg_id}
                   for name, pg_id in (("UNION", 1), ("AB", 2), ("FEDERAL", 6),
                                       ("ICICI", 11), ("HDFC", 15), ("NEWBANK", 77))]}
        for entry in catalog["bankList"]:
            with self.subTest(bank=entry["paymentGatewayName"]):
                client = Mock(call=Mock(return_value=catalog))
                config = {"payment_gateway": " " + entry["paymentGatewayName"].lower() + " "}
                bank = booking.select_gateway(config, client)
                self.assertEqual(bank, entry)
                fields = payment.payment_fields(PROFILE, TRUSTS, BOOKING, config, bank)
                self.assertEqual(fields["pgId"], str(entry["pgId"]))
                client.call.assert_called_once_with("GET", "/common/banks")

    def test_gateway_uses_live_id_and_never_falls_back(self):
        client = Mock(call=Mock(return_value={"bankList": [{"paymentGatewayName": "UNION", "pgId": "91"}]}))
        self.assertEqual(booking.select_gateway({"payment_gateway": "UNION"}, client)["pgId"], 91)
        with self.assertRaisesRegex(booking.BookingError, "Available banks: UNION"):
            booking.select_gateway({"payment_gateway": "ICICI"}, client)

    def test_invalid_or_ambiguous_catalog_stops(self):
        for catalog in ({}, {"bankList": []}, {"bankList": "bad"},
                        {"bankList": [BANK, BANK]},
                        *({"bankList": [{**BANK, "pgId": value}]} for value in (None, True, 0, -1, "bad", 1.5))):
            with self.subTest(catalog=catalog), self.assertRaises(booking.BookingError):
                booking.select_gateway({}, Mock(call=Mock(return_value=catalog)))

    def test_prep_resolves_bank_once_before_continue(self):
        responses = {
            "/common/getUserDetail/123": PROFILE,
            "/common/isDonorFlag": {},
            "/dms/darshansummarySrivaniCurrentDay": {"quotaCount": 10, "minAmount": 10000,
                "maxAmount": 49999, "darshanAmount": 500, "quotaReleaseTime": "09:03:00"},
            "/eDonation/trustsandsubtrusts": TRUSTS,
            "/dms/getnoOfPersons/20000": {"NoOfPersons": 2},
            "/dms/validateAmount": None,
            "/common/getlinkstatus": {},
            "/common/banks": {"bankList": [{"paymentGatewayName": "FEDERAL", "pgId": 6}]},
        }
        for quota in (0, 1, 10):
            for legacy_gate in (False, True):
                with self.subTest(quota=quota, legacy_gate=legacy_gate):
                    responses["/dms/darshansummarySrivaniCurrentDay"]["quotaCount"] = quota
                    config = {"payment_gateway": "FEDERAL", "validate_quota_count": legacy_gate}
                    client = Mock(clock_offset=0)
                    client.call.side_effect = lambda method, path, *args: responses[path]
                    release, offset, bank, fields = booking.prep_before_release(
                        client, config, BOOKING, use_ntp=False)
                    self.assertEqual(release, "09:03:00")
                    self.assertEqual(fields["pgId"], "6")
                    self.assertEqual(bank["paymentGatewayName"], "FEDERAL")
                    self.assertEqual(client.call.call_count, 8)
                    client.call.assert_called_with("GET", "/common/banks")
                    self.assertFalse(any(c.args[1] in ("/dms/continue", booking.BOOKING_PATH) for c in client.call.call_args_list))

                    client.call.reset_mock()
                    with patch.object(booking, "now_ist", return_value=datetime(2026, 10, 8, 10)):
                        self.assertEqual(booking.check_live(client, config, BOOKING), bank)
                    self.assertEqual(client.call.call_count, 5)
                    self.assertFalse(any(c.args[1] in ("/dms/continue", booking.BOOKING_PATH) for c in client.call.call_args_list))
        self.assertNotIn("quotaCount=", self.stdout.getvalue())

    def test_live_profile_maps_to_captured_schema(self):
        fields = self.fields()
        self.assertEqual(fields, {
            "firstName": "Test", "lastName": None, "pgId": "11", "userId": "a",
            "email": "test@example.invalid", "amount": 21000, "currency": "INR",
            "behalf": "", "modName": "EDON", "mobileNumber": "0000000000",
            "address": "", "trustId": "23", "trustName": "SRIVANI TRUST"})
        override = payment.payment_fields(PROFILE, TRUSTS, BOOKING,
                                         {"icici_payment": {"user_id": "verified-value", "address": "test"}}, BANK)
        self.assertEqual(override["userId"], "verified-value")
        self.assertNotIn("orderId", fields)

    def test_incomplete_or_mismatched_prerequisites_stop(self):
        for profile, trusts, body in [({**PROFILE, "userEmail": None}, TRUSTS, BOOKING),
                                     ({**PROFILE, "userId": "other"}, TRUSTS, BOOKING),
                                     (PROFILE, {"trusts": []}, BOOKING),
                                     (PROFILE, TRUSTS, {**BOOKING, "totalAmount": True})]:
            with self.subTest(profile_keys=list(profile)), self.assertRaises(payment.PaymentError):
                payment.payment_fields(profile, trusts, body, {}, BANK)

    def test_payment_post_headers_payload_and_302(self):
        opener = Mock()
        opener.open.side_effect = urllib.error.HTTPError(payment.BASE + payment.PAYMENT_PATH,
                                                        302, "Found", {"Location": URL}, io.BytesIO())
        body = {**self.fields(), "orderId": "example-order"}
        self.assertEqual(payment.initiate(opener, "session", "nonce", body), URL)
        request = opener.open.call_args.args[0]
        headers = {k.lower(): v for k, v in request.header_items()}
        self.assertEqual(headers["ttd-auth-token"], "session")
        self.assertEqual(headers["x-payment-nonce"], "nonce")
        self.assertEqual(json.loads(request.data), body)
        self.assertEqual(request.method, "POST")
        self.assertEqual(request.full_url, payment.BASE + payment.PAYMENT_PATH)
        self.assertEqual(opener.open.call_count, 1)

    def test_mismatched_gateway_fields_stop_before_payment(self):
        union = {"paymentGatewayName": "UNION", "pgId": 1}
        with tempfile.TemporaryDirectory() as tmp, patch.object(payment, "initiate") as initiate:
            path = Path(tmp) / "payment.json"
            with self.assertRaises(booking.BookingError):
                booking.initiate_payment(Mock(), {}, union, {"orderId": "example"}, path, "nonce", self.fields())
            initiate.assert_not_called()
            self.assertFalse(path.exists())

    def test_redirect_validation_preserves_payload(self):
        self.assertEqual(payment.checkout_url(payment.CHECKOUT_PATH + "?payload=example%2Bopaque%3D"), URL)
        invalid = [None, "", "https://evil.example/pg/sendWLPGRequest.jsp?payload=secret",
                   payment.BASE + "/other?payload=secret", URL + "#fragment",
                   URL.replace("https:", "http:"), URL + "&payload=second",
                   URL + "&next=https://evil.example", URL.replace("?payload=example%2Bopaque%3D", "?payload="),
                   URL.replace("https://", "https://user@"), URL + "\n",
                   "//evil.example/pg/sendWLPGRequest.jsp?payload=secret"]
        for value in invalid:
            with self.subTest(value=value), self.assertRaises(payment.PaymentUncertain) as caught:
                payment.checkout_url(value)
            self.assertNotIn("secret", str(caught.exception))

    def test_http_errors_and_timeouts_are_not_retried(self):
        for error in [TimeoutError(), urllib.error.URLError("secret-session"),
                      urllib.error.HTTPError(payment.BASE, 404, "missing", {}, io.BytesIO())]:
            opener = Mock()
            opener.open.side_effect = error
            with self.assertRaises(payment.PaymentUncertain) as caught:
                payment.initiate(opener, "session", "nonce", self.fields())
            self.assertEqual(opener.open.call_count, 1)
            self.assertNotIn("secret-session", str(caught.exception))

    def test_unexpected_json_response_is_uncertain(self):
        opener = Mock()
        opener.open.return_value.__enter__ = Mock(return_value=SimpleNamespace(status=200))
        opener.open.return_value.__exit__ = Mock(return_value=False)
        with self.assertRaises(payment.PaymentUncertain):
            payment.initiate(opener, "session", "nonce", self.fields())

    def test_outcome_accepts_order_only_and_blocks_conflicts(self):
        for body, state in [({"orderId": "example"}, "success"), ({}, "unknown"),
                            ({"message": "SUCCESS"}, "unknown"),
                            ({"orderId": "example", "error": "error"}, "unknown"),
                            ({"message": "FAILED"}, "failed"),
                            ({"errorMessage": "rejected"}, "failed")]:
            self.assertEqual(booking.booking_outcome(body), state)

    def test_guard_survives_atomic_write_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "marker.json"
            booking.create_private_json(path, {"state": "unknown"})
            with patch.object(booking.os, "replace", side_effect=OSError()):
                with self.assertRaises(OSError):
                    booking.replace_private_json(path, {"state": "success"})
            self.assertEqual(json.loads(path.read_text())["state"], "unknown")
            self.assertEqual(list(Path(tmp).iterdir()), [path])

    def test_full_submission_uses_same_nonce_and_preserves_payment_guard(self):
        self.exercise_full_submission("ICICI")

    def test_union_submission_uses_union_payload_and_payment_guard(self):
        self.exercise_full_submission("UNION")

    def test_hdfc_selection_reaches_payment_with_resolved_id(self):
        # HDFC (pgId 15) must route to the page-driven Razorpay path: it never
        # calls icici_payment.initiate and never opens a WLPG checkout URL. The
        # razorpaymentDetails body the page will send is built via payment_fields
        # and carries the resolved pgId "15".
        import razorpay_payment
        config = {key: True for key in ["indian_citizenship_declared", "corpus_split_accepted", "terms_accepted"]}
        config["payment_gateway"] = "HDFC"
        bank = booking.select_gateway(config, Mock(call=Mock(return_value={"bankList": [
            {"paymentGatewayName": "HDFC", "pgId": 15}]})), announce=False)
        self.assertTrue(booking.uses_razorpay(bank))
        fields = payment.payment_fields(PROFILE, TRUSTS, BOOKING, config, bank)
        self.assertEqual(fields["pgId"], "15")
        body = razorpay_payment.razorpay_body(fields, "DNI example")
        self.assertEqual(body["pgId"], "15")
        self.assertEqual(body["orderId"], "DNI example")

        client = Mock(token="session", timeout=30)
        client.continue_nonce_race = Mock(return_value={"message": "SUCCESS", "paymentNonce": "nonce"})
        client.call.return_value = {"orderId": "example"}
        browser = Mock()
        browser.__enter__ = Mock(return_value=browser)
        browser.__exit__ = Mock(return_value=False)
        browser.run.return_value = None
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(booking, "prep_before_release", return_value=("09:03:00", 0, bank, fields)), \
             patch.object(booking, "wait_for_release"), \
             patch.object(payment, "CheckoutBrowser") as wlpg_browser, \
             patch.object(payment, "initiate") as initiate, \
             patch.object(booking.razorpay_payment, "RazorpayCheckoutBrowser", return_value=browser) as factory:
            attempt, payfile = Path(tmp) / "attempt.json", Path(tmp) / "payment.json"
            booking.submit_once(client, config, BOOKING, attempt, payfile)
            # Razorpay path (Option B): WLPG browser and initiate() are never used.
            wlpg_browser.assert_not_called()
            initiate.assert_not_called()
            factory.assert_called_once()
            browser.run.assert_called_once_with(
                "session", "nonce", order_id="example", amount=BOOKING["totalAmount"],
                fields=fields, opener=client.opener, on_update=ANY)
            saved = json.loads(payfile.read_text())
            self.assertEqual(saved["paymentGatewayName"], "HDFC")
            self.assertEqual(saved["state"], "checkout_ready_payment_unverified")
            # No opaque WLPG checkout URL is issued for the Razorpay path.
            self.assertNotIn("paymentUrl", saved)
            self.assertNotIn("example%2Bopaque", self.stdout.getvalue())

    def test_completion_is_saved_before_checkout_returns(self):
        self.exercise_full_submission("UNION", {
            "state": "payment_completion_observed", "confirmation": {
                "gateway_status": "TXN_SUCCESS", "ttd_callback_acknowledged": True,
                "receipt_verified": False}})

    def test_partial_success_keeps_payment_guard(self):
        self.exercise_full_submission("UNION", {
            "state": "gateway_success_ttd_unverified", "confirmation": {
                "gateway_status": "TXN_SUCCESS", "ttd_callback_acknowledged": False,
                "receipt_verified": False}})

    def test_browser_error_after_success_preserves_observed_evidence(self):
        self.exercise_full_submission("UNION", {
            "state": "payment_completion_observed", "confirmation": {
                "gateway_status": "TXN_SUCCESS", "ttd_callback_acknowledged": True,
                "receipt_verified": False}}, error_after_update=True)

    def test_observation_save_failure_keeps_existing_private_guard(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "payment.json"
            pay = {"state": "checkout_ready_payment_unverified", "orderId": "example"}
            booking.create_private_json(path, pay)
            observation = {"state": "payment_completion_observed", "confirmation": {"receipt_verified": False}}
            with patch.object(booking, "replace_private_json", side_effect=OSError()):
                self.assertFalse(booking.save_payment_observation(path, pay, observation))
            self.assertEqual(json.loads(path.read_text())["state"], "checkout_ready_payment_unverified")
            self.assertEqual(pay["state"], "checkout_ready_payment_unverified")
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            # A retry of the save (storage now available) promotes the guard to
            # the observed state in place, without ever losing the guard.
            self.assertTrue(booking.save_payment_observation(path, pay, observation))
            self.assertEqual(json.loads(path.read_text())["state"], "payment_completion_observed")
            self.assertEqual(pay["state"], "payment_completion_observed")

    def exercise_full_submission(self, gateway, observation=None, error_after_update=False):
        config = {key: True for key in ["indian_citizenship_declared", "corpus_split_accepted", "terms_accepted"]}
        config["payment_gateway"] = gateway
        bank = booking.select_gateway(config, Mock(call=Mock(return_value={"bankList": [
            {"paymentGatewayName": gateway, "pgId": {"ICICI": 11, "UNION": 1, "HDFC": 15}[gateway]}]})), announce=False)
        fields = payment.payment_fields(PROFILE, TRUSTS, BOOKING, config, bank)
        client = Mock(token="session", timeout=30)
        # Production now mints the nonce via continue_nonce_race() and then
        # issues a single booking POST via client.call(...). Drive that split
        # flow: the race returns SUCCESS + nonce, and the one client.call is the
        # booking POST.
        client.continue_nonce_race = Mock(return_value={"message": "SUCCESS", "paymentNonce": "nonce"})
        client.call.return_value = {"orderId": "example"}
        browser = Mock()
        browser.__enter__ = Mock(return_value=browser)
        browser.__exit__ = Mock(return_value=False)
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(booking, "prep_before_release", return_value=("09:03:00", 0, bank, fields)), \
             patch.object(booking, "wait_for_release"), \
             patch.object(payment, "CheckoutBrowser", return_value=browser), \
             patch.object(payment, "initiate", return_value=URL) as initiate:
            attempt, payfile = Path(tmp) / "attempt.json", Path(tmp) / "payment.json"

            def launch():
                client.continue_nonce_race.assert_called_once()
                # Two client.call()s precede checkout: the release-time quota
                # snapshot and the single booking POST (the nonce itself is
                # minted via continue_nonce_race, not client.call).
                self.assertEqual(client.call.call_count, 2)
                self.assertEqual(client.call.call_args.args[1], booking.BOOKING_PATH)
                self.assertEqual(json.loads(attempt.read_text())["state"], "success")
                initiate.assert_not_called()
                return browser

            browser.__enter__.side_effect = launch

            def do_initiate(*args):
                browser.__enter__.assert_called_once()
                self.assertEqual(json.loads(payfile.read_text())["state"], "payment_initiation_may_have_been_sent")
                return URL
            initiate.side_effect = do_initiate

            def do_open(*args, **kwargs):
                self.assertEqual(kwargs["order_id"], "example")
                self.assertEqual(kwargs["amount"], BOOKING["totalAmount"])
                if observation is not None:
                    kwargs["on_update"](observation)
                    saved = json.loads(payfile.read_text())
                    self.assertEqual(saved["state"], observation["state"])
                    self.assertEqual(saved["confirmation"], observation["confirmation"])
                    self.assertEqual(saved["paymentUrl"], URL)
                    self.assertIn("updated_at", saved)
                if error_after_update:
                    raise payment.PaymentError("fixture browser error after completion")
            browser.open.side_effect = do_open
            if error_after_update:
                with self.assertRaisesRegex(booking.BookingError, "fixture browser error"):
                    booking.submit_once(client, config, BOOKING, attempt, payfile)
            else:
                booking.submit_once(client, config, BOOKING, attempt, payfile)
            self.assertEqual(client.call.call_args.kwargs["nonce"], "nonce")
            self.assertEqual(initiate.call_args.args[2], "nonce")
            self.assertEqual(initiate.call_args.args[3]["orderId"], "example")
            self.assertEqual(len(initiate.call_args.args[3]), 14)
            self.assertEqual(initiate.call_args.args[3]["pgId"], str(bank["pgId"]))
            browser.open.assert_called_once_with(URL, "session", "nonce", order_id="example",
                                                 amount=BOOKING["totalAmount"], on_update=ANY)
            self.assertEqual(initiate.call_count, 1)
            self.assertNotIn("example%2Bopaque", self.stdout.getvalue())
            expected_state = observation["state"] if observation else "checkout_ready_payment_unverified"
            # A payment_completion_observed run reaches a terminal state and
            # archives the active markers to log/ during the run itself. All
            # other states leave the active payment marker in place for a later
            # reconciling run to archive.
            terminal = expected_state == "payment_completion_observed" and not error_after_update
            if terminal:
                self.assertFalse(payfile.exists())
                self.assertFalse(attempt.exists())
                archived_payment = list((Path(tmp) / "log").glob("*payment-*.json"))
                self.assertEqual(len(archived_payment), 1)
                saved = json.loads(archived_payment[0].read_text())
                self.assertEqual(saved["paymentGatewayName"], gateway)
                self.assertEqual(saved["state"], expected_state)
                self.assertEqual(archived_payment[0].stat().st_mode & 0o777, 0o600)
                return
            self.assertEqual(json.loads(payfile.read_text())["paymentGatewayName"], gateway)
            self.assertEqual(json.loads(payfile.read_text())["state"], expected_state)
            self.assertEqual(payfile.stat().st_mode & 0o777, 0o600)
            prior_attempt = attempt.read_bytes()
            prior_payment = payfile.read_bytes()
            with patch.object(booking, "_submit_once", return_value=None) as new_booking:
                booking.submit_once(client, config, BOOKING, attempt, payfile)
                new_booking.assert_called_once()
            self.assertFalse(attempt.exists())
            self.assertFalse(payfile.exists())
            self.assertEqual([path.read_bytes() for path in (Path(tmp) / "log").glob("*attempt-*.json")], [prior_attempt])
            self.assertEqual([path.read_bytes() for path in (Path(tmp) / "log").glob("*payment-*.json")], [prior_payment])

    def test_failed_unknown_or_timed_out_booking_never_launches_browser(self):
        config = {key: True for key in ["indian_citizenship_declared", "corpus_split_accepted", "terms_accepted"]}
        cases = [({"message": "FAILED"}, "failed"), ({}, "unknown"),
                 (booking.UncertainResult("booking timed out"), None)]
        for response, state in cases:
            with self.subTest(state=state), tempfile.TemporaryDirectory() as tmp, \
                 patch.object(booking, "prep_before_release", return_value=("09:03:00", 0, BANK, self.fields())), \
                 patch.object(booking, "wait_for_release"), \
                 patch.object(payment, "CheckoutBrowser") as browser, \
                 patch.object(payment, "initiate") as initiate:
                client = Mock(token="session", timeout=30)
                client.continue_nonce_race = Mock(return_value={"message": "SUCCESS", "paymentNonce": "nonce"})

                # The release-time quota snapshot always succeeds; only the
                # booking POST yields the failed/unknown/timed-out outcome.
                def call(method, path, *args, **kwargs):
                    if path == booking.BOOKING_PATH:
                        if isinstance(response, booking.UncertainResult):
                            raise response
                        return response
                    return {"quotaCount": 10}
                client.call.side_effect = call
                attempt, payfile = Path(tmp) / "attempt.json", Path(tmp) / "payment.json"
                with self.assertRaises(booking.BookingError):
                    booking.submit_once(client, config, BOOKING, attempt, payfile)
                browser.assert_not_called()
                initiate.assert_not_called()
                self.assertFalse(payfile.exists())
                # A confirmed "failed" outcome is archived to log/ during the
                # run (terminal); "unknown"/timed-out keep the active guard.
                if state == "failed":
                    self.assertFalse(attempt.exists())
                    archived = list((Path(tmp) / "log").glob("*attempt-*.json"))
                    self.assertEqual(len(archived), 1)
                    self.assertEqual(json.loads(archived[0].read_text())["state"], state)
                else:
                    self.assertTrue(attempt.exists())
                    if state:
                        self.assertEqual(json.loads(attempt.read_text())["state"], state)

    def test_booking_is_not_sent_when_guard_write_fails(self):
        config = {key: True for key in ["indian_citizenship_declared", "corpus_split_accepted", "terms_accepted"]}
        client = Mock(token="session", timeout=30)
        client.continue_nonce_race = Mock(return_value={"message": "SUCCESS", "paymentNonce": "nonce"})
        # The only client.call before the guard write is the release-time quota
        # snapshot; give it a valid dict so the flow reaches the guard write.
        client.call.return_value = {"quotaCount": 10}
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(booking, "prep_before_release", return_value=("09:03:00", 0, BANK, self.fields())), \
             patch.object(booking, "wait_for_release"), \
             patch.object(booking, "create_private_json", side_effect=OSError("fixture write failure")), \
             patch.object(payment, "CheckoutBrowser") as browser, \
             patch.object(payment, "initiate") as initiate:
            with self.assertRaises(OSError):
                booking.submit_once(client, config, BOOKING, Path(tmp) / "attempt.json", Path(tmp) / "payment.json")
            # The nonce race minted the nonce, but the booking POST is never
            # sent because the exclusive guard write fails first. The only
            # client.call() made is the release-time quota snapshot.
            client.continue_nonce_race.assert_called_once()
            self.assertFalse(any(c.args[1] == booking.BOOKING_PATH for c in client.call.call_args_list))
            browser.assert_not_called()
            initiate.assert_not_called()

    def test_post_booking_browser_failure_keeps_order_guard_without_initiating_payment(self):
        config = {key: True for key in ["indian_citizenship_declared", "corpus_split_accepted", "terms_accepted"]}
        client = Mock(token="session", timeout=30)
        client.continue_nonce_race = Mock(return_value={"message": "SUCCESS", "paymentNonce": "nonce"})
        client.call.return_value = {"orderId": "example"}
        browser = Mock()
        browser.__enter__ = Mock(side_effect=payment.PaymentError("Cannot start checkout browser"))
        browser.__exit__ = Mock(return_value=False)
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(booking, "prep_before_release", return_value=("09:03:00", 0, BANK, self.fields())), \
             patch.object(booking, "wait_for_release"), \
             patch.object(payment, "CheckoutBrowser", return_value=browser) as factory, \
             patch.object(payment, "initiate") as initiate:
            attempt, payfile = Path(tmp) / "attempt.json", Path(tmp) / "payment.json"
            with self.assertRaisesRegex(booking.BookingError, "Cannot start checkout browser"):
                booking.submit_once(client, config, BOOKING, attempt, payfile)
            self.assertEqual(json.loads(attempt.read_text())["state"], "success")
            self.assertEqual(client.call.call_count, 2)
            initiate.assert_not_called()
            self.assertFalse(payfile.exists())
            prior_attempt = attempt.read_bytes()
            with patch.object(booking, "_submit_once", return_value=None) as new_booking:
                booking.submit_once(client, config, BOOKING, attempt, payfile)
                new_booking.assert_called_once()
            self.assertFalse(attempt.exists())
            self.assertEqual([path.read_bytes() for path in (Path(tmp) / "log").glob("*attempt-*.json")], [prior_attempt])
            factory.assert_called_once()
            self.assertEqual(client.call.call_count, 2)

    def test_disabled_browser_or_payment_does_not_launch(self):
        declarations = {key: True for key in ["indian_citizenship_declared", "corpus_split_accepted", "terms_accepted"]}
        for flag in ["open_payment_page", "initiate_payment"]:
            with self.subTest(flag=flag), tempfile.TemporaryDirectory() as tmp, \
                 patch.object(booking, "prep_before_release", return_value=("09:03:00", 0, BANK, self.fields())), \
                 patch.object(booking, "wait_for_release"), \
                 patch.object(payment, "CheckoutBrowser") as browser, \
                 patch.object(payment, "initiate", return_value=URL) as initiate:
                client = Mock(token="session", timeout=30)
                client.continue_nonce_race = Mock(return_value={"message": "SUCCESS", "paymentNonce": "nonce"})
                client.call.return_value = {"orderId": "example"}
                booking.submit_once(client, {**declarations, flag: False}, BOOKING,
                                    Path(tmp) / "attempt.json", Path(tmp) / "payment.json")
                browser.assert_not_called()
                self.assertEqual(initiate.call_count, 1 if flag == "open_payment_page" else 0)

    def test_payment_timeout_keeps_marker_and_never_opens_browser(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(payment, "initiate", side_effect=payment.PaymentUncertain("timeout")):
            payfile = Path(tmp) / "payment.json"
            with self.assertRaises(booking.UncertainResult):
                booking.initiate_payment(Mock(), {}, BANK, {"orderId": "example"}, payfile, "nonce", self.fields())
            self.assertEqual(json.loads(payfile.read_text())["state"], "payment_initiation_may_have_been_sent")

    def test_unsupported_gateway_or_uncertain_order_never_submits(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(payment, "CheckoutBrowser") as browser:
            attempt, payfile = Path(tmp) / "attempt.json", Path(tmp) / "payment.json"
            client = Mock()
            with self.assertRaises(booking.BookingError):
                booking.submit_once(client, {"payment_gateway": ""}, BOOKING, attempt, payfile)
            booking.create_private_json(attempt, {"state": "unknown"})
            with self.assertRaises(booking.BookingError):
                booking.submit_once(client, {}, BOOKING, attempt, payfile)
            client.call.assert_not_called()
            browser.assert_not_called()

    @staticmethod
    def make_page():
        # open() now creates its own checkout page via context.new_page() and
        # registers a popup listener on it. Model that page and capture the
        # popup callback so a fixture can spawn a payment popup.
        page = Mock(is_closed=Mock(return_value=False))
        page.popups = []

        def on(event, callback):
            if event == "popup":
                page.popups.append(callback)
        page.on.side_effect = on
        return page

    def test_enter_requires_a_live_debugger_and_never_self_launches(self):
        # With no debugger reachable on the port, __enter__ must raise a clear,
        # actionable PaymentError (how to start the browser; order already
        # exists) and must NOT launch any browser. Kept offline by faking the
        # Playwright client and reporting no debugger on the port.
        fake_pw = Mock()
        fake_pw.chromium.connect_over_cdp.side_effect = AssertionError("must not attach")
        with patch("playwright.sync_api.sync_playwright", return_value=Mock(start=Mock(return_value=fake_pw))), \
             patch.object(payment, "_debugger_alive", return_value=False) as alive:
            with self.assertRaises(payment.PaymentError) as caught:
                payment.CheckoutBrowser(remote_debugging_port=9444).__enter__()
        message = str(caught.exception)
        self.assertIn("--remote-debugging-port=9444", message)
        self.assertIn("do not resubmit", message.lower())
        alive.assert_called_once_with("http://127.0.0.1:9444")
        fake_pw.chromium.connect_over_cdp.assert_not_called()
        fake_pw.stop.assert_called_once()

    def test_enter_attaches_over_cdp_and_opens_a_tab_in_the_users_context(self):
        # With a live debugger, __enter__ attaches via connect_over_cdp, reuses
        # the user's existing context (contexts[0]), and leaves page creation to
        # open(); __exit__ must only stop Playwright, never close the browser.
        user_context = Mock()
        fake_browser = Mock(contexts=[user_context])
        fake_pw = Mock()
        fake_pw.chromium.connect_over_cdp.return_value = fake_browser
        with patch("playwright.sync_api.sync_playwright", return_value=Mock(start=Mock(return_value=fake_pw))), \
             patch.object(payment, "_debugger_alive", return_value=True):
            checkout = payment.CheckoutBrowser(remote_debugging_port=9444)
            with checkout as entered:
                self.assertIs(entered, checkout)
                self.assertTrue(checkout._attached)
                self.assertIs(checkout.context, user_context)
                self.assertIsNone(checkout.page)
                fake_pw.chromium.connect_over_cdp.assert_called_once_with("http://127.0.0.1:9444")
        fake_browser.close.assert_not_called()
        fake_pw.stop.assert_called_once()

    def test_browser_scopes_auth_to_exact_ttd_handoff(self):
        browser = payment.CheckoutBrowser()
        browser.browser = Mock()
        page = self.make_page()
        # Report the checkout page closed so open()'s observe loop exits at once.
        page.is_closed.return_value = True
        browser.context = Mock(new_page=Mock(return_value=page))
        headers = {"accept": "text/html"}
        response = Mock(status=200, headers={"content-type": "text/html"})
        ttd = Mock(request=SimpleNamespace(url=URL, method="GET", headers=headers))
        ttd.fetch.return_value = response
        gateway = Mock(request=SimpleNamespace(url="https://securegw.paytm.in/checkout", method="GET",
                                               headers={**headers, "ttd-auth-token": "must-remove", "x-payment-nonce": "must-remove"}))

        def goto(*args, **kwargs):
            handler = browser.context.route.call_args.args[1]
            handler(ttd)
            handler(gateway)
        page.goto.side_effect = goto
        browser.open(URL, "session", "nonce")
        self.assertEqual(ttd.fetch.call_args.kwargs["max_redirects"], 0)
        self.assertEqual(ttd.fetch.call_args.kwargs["max_retries"], 0)
        self.assertEqual(ttd.fetch.call_args.kwargs["headers"]["ttd-auth-token"], "session")
        ttd.continue_.assert_not_called()
        ttd.fulfill.assert_called_once_with(response=response)
        gateway.fetch.assert_not_called()
        self.assertEqual(gateway.continue_.call_args.kwargs["headers"], headers)

    def test_browser_does_not_follow_authenticated_redirect(self):
        browser = payment.CheckoutBrowser()
        browser.browser = Mock()
        page = self.make_page()
        browser.context = Mock(new_page=Mock(return_value=page))
        route = Mock(request=SimpleNamespace(url=URL, method="GET", headers={}))
        route.fetch.return_value = Mock(status=302, headers={"location": "https://evil.example"})
        page.goto.side_effect = lambda *a, **k: browser.context.route.call_args.args[1](route)
        with self.assertRaises(payment.PaymentError):
            browser.open(URL, "session", "nonce")
        route.abort.assert_called_once()
        route.fulfill.assert_not_called()

    def fake_checkout(self):
        browser = payment.CheckoutBrowser()
        browser.browser = Mock(is_connected=Mock(return_value=True))
        page = self.make_page()
        browser.context = Mock(new_page=Mock(return_value=page))
        browser.page = page
        route = Mock(request=SimpleNamespace(url=URL, method="GET", headers={}))
        route.fetch.return_value = Mock(status=200, headers={"content-type": "text/html"})
        page.goto.side_effect = lambda *a, **k: browser.context.route.call_args.args[1](route)
        return browser

    def test_closing_opener_continues_waiting_on_payment_popup(self):
        browser = self.fake_checkout()
        page = browser.page
        popup = Mock(is_closed=Mock(return_value=False))

        def close_opener(*args):
            # The checkout opener closes; a payment popup it spawned remains.
            page.is_closed.return_value = True
            for callback in page.popups:
                callback(popup)
            raise RuntimeError("Target page has been closed")

        def finish_popup(*args):
            popup.is_closed.return_value = True

        page.wait_for_timeout.side_effect = close_opener
        popup.wait_for_timeout.side_effect = finish_popup
        browser.open(URL, "session", "nonce", order_id="example", amount=21000)
        popup.wait_for_timeout.assert_called_once_with(250)
        browser.browser.close.assert_not_called()

    def test_open_page_errors_are_not_mistaken_for_tab_closure(self):
        browser = self.fake_checkout()
        browser.page.wait_for_timeout.side_effect = RuntimeError("fixture error on an open page")
        with self.assertRaises(payment.PaymentError):
            browser.open(URL, "session", "nonce")

    def test_checkout_flushes_pending_evidence_when_closing_or_interrupted(self):
        for interruption in (None, KeyboardInterrupt(), RuntimeError("fixture browser error")):
            with self.subTest(interruption=type(interruption).__name__):
                browser = self.fake_checkout()
                page = browser.page
                completion = Mock()
                completion.publish.return_value = True

                def finish(*args):
                    if interruption is None:
                        page.is_closed.return_value = True
                    else:
                        raise interruption

                page.wait_for_timeout.side_effect = finish
                with patch.object(payment, "PaymentCompletion", return_value=completion):
                    if interruption is None:
                        browser.open(URL, "session", "nonce", order_id="example", amount=21000)
                    else:
                        expected = KeyboardInterrupt if isinstance(interruption, KeyboardInterrupt) else payment.PaymentError
                        with self.assertRaises(expected):
                            browser.open(URL, "session", "nonce", order_id="example", amount=21000)
                self.assertEqual(completion.publish.call_args.kwargs, {"force": True})
                browser.context.remove_listener.assert_called_once_with("requestfinished", completion.finished)

    def test_checkout_warns_when_final_evidence_save_still_fails(self):
        browser = self.fake_checkout()
        browser.page.is_closed.return_value = True
        completion = Mock()
        completion.publish.return_value = False
        with patch.object(payment, "PaymentCompletion", return_value=completion):
            browser.open(URL, "session", "nonce", order_id="example", amount=21000)
        self.assertIn("Payment evidence remains unsaved", self.stdout.getvalue())


if __name__ == "__main__":
    unittest.main()
