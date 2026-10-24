"""Integrated capture tests use synthetic responses only; never call TTD."""
import contextlib
import io
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import urllib.error
import urllib.request

import collect_payment_api as capture
import icici_payment as payment
import srivani_booking as booking


class Response(io.BytesIO):
    def __init__(self, body, status=200, headers=None):
        super().__init__(body)
        self.status = status
        self.headers = headers or {"content-type": "application/json"}


class IntegratedCaptureTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "report.json"
        self.stdout = contextlib.redirect_stdout(io.StringIO())
        self.stdout.__enter__()
        self.addCleanup(self.stdout.__exit__, None, None, None)

    def report(self):
        return json.loads(self.path.read_text())

    def test_login_booking_and_payment_share_report_without_extra_requests(self):
        redirect = payment.BASE + payment.CHECKOUT_PATH + "?payload=SECRET_QUERY"
        error = urllib.error.HTTPError(payment.BASE, 302, "redirect", {"Location": redirect}, io.BytesIO(b"SECRET_BODY"))
        transport = Mock()
        transport.open.side_effect = [Response(b"<html></html>"),
            Response(b'{"loginSuccess":true,"userId":"42"}', headers={"ttd-auth-token": "SECRET_AUTH"}),
            Response(b'{"orderId":"SECRET_ORDER"}'), error]
        with capture.capture_run(self.path), patch.object(urllib.request, "build_opener", return_value=transport):
            token, user = booking.login("SECRET_EMAIL", "SECRET_PASSWORD")
            self.assertEqual((token, user), ("SECRET_AUTH", "42"))
            # reuse_connections=False keeps this test on the urllib transport
            # that `build_opener` is patched to inject; the pooled transport
            # bypasses build_opener and would attempt a real request.
            client = booking.Client(token, reuse_connections=False)
            self.assertEqual(client.call("POST", "/dms/srivaniCurrentDayDarshanBooking", {"pilgrim": "SECRET_NAME"}),
                             {"orderId": "SECRET_ORDER"})
            self.assertEqual(payment.initiate(client.opener, token, "SECRET_NONCE", {"orderId": "SECRET_ORDER"}), redirect)
        self.assertEqual(transport.open.call_count, 4)
        report = self.report()
        self.assertEqual([r["status"] for r in report["events"]], [200, 200, 200, 302])
        self.assertEqual(report["capture_errors"], 0)
        self.assertNotIn("SECRET", json.dumps(report))
        self.assertIsNone(capture.ACTIVE_CAPTURE.get())

    def test_http_error_stream_is_unchanged(self):
        error = urllib.error.HTTPError(capture.TTD, 429, "fixture", {}, io.BytesIO(b"SECRET_BODY"))
        transport = Mock(open=Mock(side_effect=error))
        with capture.capture_run(self.path):
            with self.assertRaises(urllib.error.HTTPError) as raised:
                capture.capture_opener(transport).open(urllib.request.Request(capture.TTD))
            self.assertIs(raised.exception, error)
            self.assertEqual(error.read(), b"SECRET_BODY")
            error.close()
        self.assertEqual(self.report()["events"][0]["status"], 429)
        self.assertNotIn("SECRET", self.path.read_text())

    def test_timeout_is_not_retried_and_report_survives_interrupt(self):
        transport = Mock()
        transport.open.side_effect = TimeoutError("SECRET_DETAILS")
        with self.assertRaises(KeyboardInterrupt):
            with capture.capture_run(self.path):
                with self.assertRaises(TimeoutError):
                    capture.capture_opener(transport).open(urllib.request.Request(capture.TTD + "/payment/start"))
                raise KeyboardInterrupt()
        transport.open.assert_called_once()
        self.assertIn("failed", self.report()["events"][0]["capture_note"])
        self.assertNotIn("SECRET", self.path.read_text())

    def test_capture_error_does_not_change_returned_body(self):
        transport = Mock(open=Mock(return_value=Response(b'{"ok":true}')))
        with capture.capture_run(self.path) as run, patch.object(run, "response", side_effect=ValueError("SECRET")):
            with capture.capture_opener(transport).open(urllib.request.Request(capture.TTD)) as response:
                self.assertEqual(response.read(), b'{"ok":true}')
        self.assertEqual(self.report()["capture_errors"], 2)

    def test_collision_and_disabled_capture(self):
        self.path.write_text("original")
        with self.assertRaises(FileExistsError):
            with capture.capture_run(self.path):
                self.fail("Existing reports must not be opened")
        self.assertEqual(self.path.read_text(), "original")
        opener = object()
        self.assertIs(capture.capture_opener(opener), opener)
        self.assertIsNone(capture.capture_browser(object()))

    def test_browser_redirect_popup_and_authenticated_status(self):
        class Request:
            method = "GET"
            resource_type = "document"
            headers = {}
            post_data = None
            redirected_from = None
            def __init__(self, url):
                self.url = url
        listeners = {}
        context = SimpleNamespace(on=lambda name, fn: listeners.update({name: fn}))
        with capture.capture_run(self.path) as run:
            observer = capture.capture_browser(context)
            first = Request(capture.TTD + "/payment/checkout?SECRET_QUERY")
            listeners["request"](first)
            observer.handoff(first, {"ttd-auth-token": "SECRET_AUTH"},
                             SimpleNamespace(status=302, headers={"location": "https://gateway.example/pay?SECRET"}))
            # The browser's fulfilled response must not overwrite the real fetch status.
            listeners["response"](SimpleNamespace(request=first, status=200, headers={}))
            listeners["requestfinished"](first)
            popup = Request("https://gateway.example/pay")
            popup.redirected_from = first
            response = SimpleNamespace(request=popup, status=200, headers={"content-type": "application/json"},
                                       body=lambda: b'{"txnToken":"SECRET_TOKEN"}')
            popup.response = lambda: response
            listeners["request"](popup)
            listeners["requestfinished"](popup)
            with patch.object(capture, "MAX_EVENTS", 2):
                listeners["request"](Request("https://gateway.example/extra"))
            self.assertEqual(run.capture_errors, 0)
        report = self.report()
        self.assertEqual(len(report["events"]), 2)
        self.assertEqual(report["events"][0]["status"], 302)
        self.assertEqual(report["events"][1]["redirected_from_sequence"], 1)
        self.assertEqual(report["events"][1]["response_body_fields"], {"txnToken": "[redacted]"})
        self.assertTrue(report["truncated"])
        self.assertNotIn("SECRET", json.dumps(report))

    def test_main_offline_disabled_and_failed_login(self):
        config = Path(self.tmp.name) / "config.json"
        config.write_text('{"username":"fixture","password":"fixture"}')
        payload = dict(darshanDate="fixture", noOfPersons=1, donationAmount=10000,
                       darshanAmount=500, totalAmount=10500)
        with patch.object(booking, "prepare", return_value=payload), patch.object(booking, "print_pilgrims"), \
             patch.object(booking, "login", side_effect=booking.BookingError("fixture failure")) as login, \
             contextlib.redirect_stderr(io.StringIO()):
            args = ["--config", str(config), "--capture-file", str(self.path)]
            self.assertEqual(booking.main(args), 0)
            self.assertFalse(self.path.exists())
            login.assert_not_called()
            self.assertEqual(booking.main(["--config", str(config), "--when", "--no-capture"]), 2)
            self.assertFalse(self.path.exists())
            self.assertEqual(booking.main(args + ["--when"]), 2)
            self.assertEqual(self.report()["capture_state"], "finished")
            login.reset_mock()
            self.assertEqual(booking.main(args + ["--when"]), 2)
            login.assert_not_called()


if __name__ == "__main__":
    unittest.main()
