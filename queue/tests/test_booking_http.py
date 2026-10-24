"""Gateway error handling with synthetic HTTP responses; no TTD traffic."""
import contextlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
import urllib.error

import srivani_booking as booking


class Response(io.BytesIO):
    status = 200
    headers = {}


class BookingHTTPTests(unittest.TestCase):
    def setUp(self):
        self.output = contextlib.redirect_stdout(io.StringIO())
        self.output.__enter__()
        self.addCleanup(self.output.__exit__, None, None, None)
        self.config = {key: True for key in (
            "indian_citizenship_declared", "corpus_split_accepted", "terms_accepted"
        )}
        self.config["initiate_payment"] = False
        self.payload = {"fixture": "booking"}

    def error(self, path, code):
        error = urllib.error.HTTPError(booking.BASE + path, code, "fixture gateway error", {}, io.BytesIO())
        self.addCleanup(error.close)
        return error

    def client(self, responses):
        transport = Mock()
        transport.open.side_effect = responses
        with patch.object(booking.urllib.request, "build_opener", return_value=transport):
            # reuse_connections=False keeps this on the patched urllib transport;
            # the pooled transport bypasses build_opener and would hit the network.
            client = booking.Client("fixture-token", reuse_connections=False)
        return client, transport

    @contextlib.contextmanager
    def submission(self):
        with tempfile.TemporaryDirectory() as temporary, \
             patch.object(booking, "prep_before_release", return_value=(
                 "09:10:00", 0, {"paymentGatewayName": "ICICI", "pgId": 11}, None
             )), patch.object(booking, "wait_for_release"), \
             patch.object(booking, "refresh_before_continue"), \
             patch.object(booking.time, "sleep") as sleep, \
             patch.object(booking.icici_payment, "CheckoutBrowser") as browser:
            yield Path(temporary) / "attempt.json", Path(temporary) / "payment.json", sleep, browser

    def test_booking_gateway_errors_are_not_retried_and_keep_uncertain_guard(self):
        for code in (502, 503, 504):
            with self.subTest(code=code), self.submission() as (attempt, payment, sleep, browser):
                client, transport = self.client([
                    Response(b'{"message":"SUCCESS","paymentNonce":"fresh-nonce"}'),
                    self.error(booking.BOOKING_PATH, code),
                    Response(b'{"orderId":"must-not-be-created-by-a-retry"}'),
                ])
                with self.assertRaisesRegex(booking.UncertainResult, f"HTTP {code}"):
                    booking.submit_once(client, self.config, self.payload, attempt, payment)
                self.assertEqual(transport.open.call_count, 2)
                sleep.assert_not_called()
                browser.assert_not_called()
                self.assertFalse(payment.exists())
                original = attempt.read_bytes()
                self.assertEqual(json.loads(original)["state"],
                                 "submission_may_have_been_sent_check_response_and_TTD_history")
                with self.assertRaises(booking.BookingError):
                    booking.submit_once(client, self.config, self.payload, attempt, payment)
                self.assertEqual(transport.open.call_count, 2)
                self.assertEqual(attempt.read_bytes(), original)
                self.assertFalse((attempt.parent / "log").exists())

    def test_prerequisite_recovers_with_backoff(self):
        with self.submission() as (attempt, payment, sleep, browser):
            client, transport = self.client([
                self.error("/dms/darshansummarySrivaniCurrentDay", code) for code in (502, 503, 504)
            ] + [Response(b'{"quotaCount":10}')])
            self.assertEqual(client.call("POST", "/dms/darshansummarySrivaniCurrentDay"), {"quotaCount": 10})
            self.assertEqual([call.args[0] for call in sleep.call_args_list], [0.5, 1.0, 2.0])
            self.assertEqual(transport.open.call_count, 4)
            self.assertFalse(attempt.exists())

    def test_booking_uses_fresh_continue_nonce(self):
        with self.submission() as (attempt, payment, sleep, browser):
            client, transport = self.client([
                Response(b'{"message":"SUCCESS","paymentNonce":"new-nonce"}'),
                Response(b'{"orderId":"fixture-order"}')])
            booking.submit_once(client, self.config, self.payload, attempt, payment)
            self.assertEqual(transport.open.call_count, 2)
            sleep.assert_not_called()
            request = transport.open.call_args.args[0]
            self.assertEqual(request.full_url, booking.BASE + booking.BOOKING_PATH)
            self.assertEqual(request.get_header("X-payment-nonce"), "new-nonce")
            self.assertEqual(json.loads(attempt.read_text())["orderId"], "fixture-order")
            browser.assert_not_called()

    def test_continue_error_stops_without_retry_or_attempt_creation(self):
        with self.submission() as (attempt, payment, sleep, browser):
            client, transport = self.client([self.error("/dms/continue", 502) for _ in range(4)])
            with self.assertRaisesRegex(booking.BookingError, "HTTP 502 after 1 attempt"):
                booking.submit_once(client, self.config, self.payload, attempt, payment)
            self.assertEqual(transport.open.call_count, 1)
            sleep.assert_not_called()
            self.assertTrue(all(call.args[0].full_url == booking.BASE + "/dms/continue"
                                for call in transport.open.call_args_list))
            self.assertFalse(attempt.exists())
            self.assertFalse(payment.exists())
            browser.assert_not_called()


if __name__ == "__main__":
    unittest.main()
