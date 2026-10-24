"""Synthetic read-only recovery flows; no TTD access or booking mutations."""
import contextlib
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
import urllib.error

import srivani_booking as booking
import srivani_recovery as recovery
from test_booking_validation import CONTEXT


class RecoveryTests(unittest.TestCase):
    def test_history_requires_records_but_does_not_interpret_status(self):
        client = Mock(call=Mock(return_value={"srivaniDarshanList": [{"status": "unknown"}]}))
        result = recovery.history(client, "123")
        self.assertEqual(result["verification"], "manual_review_required")
        client.call.assert_called_once_with("POST", "/eDonation/srivaniAdvanceDarshanHistory/123")
        for data in ({}, {"srivaniDarshanList": None}, {"srivaniDarshanList": [None]},
                     {"error": "SECRET", "srivaniDarshanList": []}):
            client.call.return_value = data
            with self.assertRaises(recovery.RecoveryError) as raised:
                recovery.history(client, "123")
            self.assertNotIn("SECRET", str(raised.exception))
        client.call.return_value = {"srivaniDarshanList": []}
        self.assertEqual(recovery.history(client, "123")["data"]["srivaniDarshanList"], [])

    def test_receipt_data_is_never_automatically_confirmed_as_ticket(self):
        client = Mock(call=Mock(return_value={"trustName": "fixture", "darshanType": "fixture"}))
        result = recovery.darshan_receipt(client, "fixture-booking")
        self.assertEqual(result["verification"], "manual_review_required")
        for data in ({}, {"amount": None}, {"success": False}, {"message": "FAILED"}):
            client.call.return_value = data
            with self.assertRaises(recovery.RecoveryError):
                recovery.darshan_receipt(client, "fixture-booking")

    def test_unsafe_identifiers_never_reach_transport(self):
        for value in ("", "../private", "x/y", "x?y", "x#y", "x%2fy", "x\ny", "é", "a" * 101):
            for operation in (recovery.history, recovery.darshan_receipt, recovery.donation_receipt):
                client = Mock()
                with self.assertRaises(recovery.RecoveryError):
                    operation(client, value)
                client.call.assert_not_called()

    def test_pdf_path_rejects_redirects_traversal_and_ambiguous_encoding(self):
        self.assertEqual(recovery.donation_receipt_url("/fixture.pdf"), recovery.BASE + "/pdf/edonation/fixture.pdf")
        for fragment in (None, "https://evil.invalid/file.pdf", "//evil.invalid/file.pdf",
                         "/../file.pdf", "/%2e%2e/file.pdf", "/%252e%252e/file.pdf",
                         "/file.pdf?secret=x", "/file.pdf#x", "/x\\file.pdf", "/file.html",
                         "/x//file.pdf", "/x\n.pdf"):
            with self.assertRaises(recovery.RecoveryError):
                recovery.donation_receipt_url(fragment)

    def test_pdf_download_is_bounded_and_does_not_follow_redirect(self):
        for raw, mime, accepted in ((b"%PDF-1.7\nfixture", "application/pdf", True),
                                     (b"<html>login</html>", "text/html", False),
                                     (b"not pdf", "application/pdf", False)):
            response = io.BytesIO(raw)
            response.status, response.headers = 200, {"Content-Type": mime}
            client = Mock(token="fixture-token", timeout=120, call=Mock(return_value={"path": "/fixture.pdf"}))
            client.opener.open.return_value = response
            if accepted:
                self.assertEqual(recovery.donation_receipt(client, "fixture"), raw)
                request = client.opener.open.call_args.args[0]
                self.assertEqual(request.full_url, recovery.BASE + "/pdf/edonation/fixture.pdf")
                self.assertEqual(request.get_header("Ttd-auth-token"), "fixture-token")
            else:
                with self.assertRaises(recovery.RecoveryError):
                    recovery.donation_receipt(client, "fixture")
            client.opener.open.assert_called_once()
        err = urllib.error.HTTPError(recovery.BASE, 302, "fixture", {"Location": "https://evil.invalid/"}, io.BytesIO())
        client.opener.open.side_effect = err
        client.opener.open.reset_mock()
        with self.assertRaisesRegex(recovery.RecoveryError, "HTTP 302"):
            recovery.donation_receipt(client, "fixture")
        client.opener.open.assert_called_once()

    def test_save_is_private_complete_and_never_overwrites(self):
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "receipt.json"
            recovery.save_new(output, {"fixture": "value"})
            original = output.read_bytes()
            self.assertEqual(json.loads(original), {"fixture": "value"})
            if os.name != "nt":
                self.assertEqual(output.stat().st_mode & 0o777, 0o600)
            with self.assertRaises(FileExistsError):
                recovery.save_new(output, {"fixture": "replacement"})
            self.assertEqual(output.read_bytes(), original)
            self.assertEqual(list(Path(temporary).iterdir()), [output])

    def test_main_history_works_with_expired_booking_config_and_preserves_guards(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            config, output = root / "config.json", root / "history.json"
            config.write_text(json.dumps({"username": "fixture", "password": "fixture",
                                          "darshan_date": "2000-01-01", "api_timeout_seconds": 75}))
            attempt, payment = root / "attempt.json", root / "payment.json"
            attempt.write_text('{"state":"unknown"}')
            payment.write_text('{"state":"payment_initiation_may_have_been_sent"}')
            originals = attempt.read_bytes(), payment.read_bytes()
            client = Mock(call=Mock(side_effect=[CONTEXT, {"srivaniDarshanList": []}]))
            with patch.object(booking, "login", return_value=("fixture", "123")) as login, \
                 patch.object(booking, "Client", return_value=client) as client_type, \
                 patch.object(booking, "prepare") as prepare, \
                 patch.object(booking, "submit_once") as submit, \
                 patch.object(booking.icici_payment, "CheckoutBrowser") as browser, \
                 contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                args = ["--config", str(config), "--history", "--output", str(output),
                        "--attempt-file", str(attempt), "--payment-file", str(payment), "--no-capture"]
                self.assertEqual(booking.main(args), 0)
                login.assert_called_once_with("fixture", "fixture", 75)
                # reuse_connections carries the connection-pool default; the
                # point of this assertion is the resolved token and timeout.
                client_type.assert_called_once_with("fixture", 75,
                                                    reuse_connections=True)
                self.assertEqual([c.args[1] for c in client.call.call_args_list],
                    ["/user/getUserContext", "/eDonation/srivaniAdvanceDarshanHistory/123"])
                prepare.assert_not_called()
                submit.assert_not_called()
                browser.assert_not_called()
                self.assertEqual((attempt.read_bytes(), payment.read_bytes()), originals)
                self.assertEqual(json.loads(output.read_text())["verification"], "manual_review_required")
                login.reset_mock()
                self.assertEqual(booking.main(args), 2)
                login.assert_not_called()

    def test_main_rejects_output_and_id_errors_before_login(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            config = root / "config.json"
            config.write_text('{"username":"fixture","password":"fixture"}')
            with patch.object(booking, "login") as login, contextlib.redirect_stderr(io.StringIO()):
                base = ["--config", str(config), "--no-capture"]
                for arguments in (["--history"], ["--history", "--output", str(config)],
                                  ["--darshan-receipt", "../x", "--output", str(root / "x.json")],
                                  ["--history", "--output", str(root / "attempt.json"),
                                   "--attempt-file", str(root / "attempt.json")],
                                  ["--history", "--output", str(root / "x.json"), "--api-timeout", "0"]):
                    self.assertEqual(booking.main(base + arguments), 2)
                login.assert_not_called()
