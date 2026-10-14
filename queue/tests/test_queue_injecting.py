"""Queue client contract checks; all transport calls are mocked."""

import contextlib
import http.client
import io
import json
from pathlib import Path
import ssl
import tempfile
import unittest
from unittest.mock import Mock, patch
import urllib.error

import queue_injecting as queue


class QueueSubmissionTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.payload_file = Path(temporary.name) / "request.json"
        self.payload = {"user_id": "provided-user", "service": "booking"}
        self.payload_file.write_text(json.dumps(self.payload), encoding="utf-8")
        self.arguments = ["--request-id", "provided-id", "--payload-file", str(self.payload_file)]
        self.transport = Mock()
        self.transport.open.return_value = io.BytesIO(b'{"ok":true,"position":7,"size":7}')
        self.opener_patch = patch.object(queue.urllib.request, "build_opener", return_value=self.transport)
        self.build_opener = self.opener_patch.start()
        self.addCleanup(self.opener_patch.stop)
        self.output = io.StringIO()
        self.errors = io.StringIO()
        self.enterContext(contextlib.redirect_stdout(self.output))
        self.enterContext(contextlib.redirect_stderr(self.errors))
        self.enterContext(patch.dict(queue.os.environ, {"QUEUE_AUTHORIZATION": ""}))

    def test_no_input_makes_no_request_and_creates_no_files(self):
        before = set(self.payload_file.parent.iterdir())
        self.assertEqual(queue.main([]), 0)
        self.build_opener.assert_not_called()
        self.assertIn("No requests were submitted", self.output.getvalue())
        self.assertEqual(set(self.payload_file.parent.iterdir()), before)

    def test_supplied_request_is_sent_once_to_default_https_endpoint(self):
        self.assertEqual(queue.main(self.arguments), 0)
        self.transport.open.assert_called_once()
        request = self.transport.open.call_args.args[0]
        self.assertEqual(request.full_url, "https://localhost:443/queue/enqueue")
        self.assertEqual(request.get_method(), "POST")
        self.assertEqual(json.loads(request.data), {
            "test_id": "provided-id", "payload": self.payload, "allow_duplicate": False,
        })
        self.assertEqual(self.transport.open.call_args.kwargs["timeout"], 30)
        self.assertEqual(json.loads(self.output.getvalue()), {"ok": True, "position": 7, "size": 7})
        handlers = self.build_opener.call_args.args
        https_handler = next(handler for handler in handlers if isinstance(handler, queue.urllib.request.HTTPSHandler))
        self.assertEqual(https_handler._context.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(https_handler._context.check_hostname)
        self.assertTrue(any(isinstance(handler, queue.NoRedirect) for handler in handlers))

    def test_custom_local_origin_timeout_auth_and_ca(self):
        context = ssl.create_default_context()
        with patch.object(queue.ssl, "create_default_context", return_value=context) as create_context:
            result = queue.main(self.arguments + [
                "--base-url", "https://localhost:8443/", "--timeout", "60",
                "--auth-header", "Bearer supplied-token", "--ca-file", "local-ca.pem",
            ])
        self.assertEqual(result, 0)
        create_context.assert_called_once_with(cafile="local-ca.pem")
        request = self.transport.open.call_args.args[0]
        self.assertEqual(request.full_url, "https://localhost:8443/queue/enqueue")
        self.assertEqual(request.get_header("Authorization"), "Bearer supplied-token")
        self.assertEqual(self.transport.open.call_args.kwargs["timeout"], 60)

    def test_authorization_can_come_from_environment(self):
        with patch.dict(queue.os.environ, {"QUEUE_AUTHORIZATION": "Bearer supplied-token"}):
            self.assertEqual(queue.main(self.arguments), 0)
        self.assertEqual(self.transport.open.call_args.args[0].get_header("Authorization"), "Bearer supplied-token")

    def test_partial_input_is_rejected_before_transport_setup(self):
        for arguments in (["--request-id", "provided-id"],
                          ["--payload-file", str(self.payload_file)],
                          ["--request-id", " ", "--payload-file", str(self.payload_file)]):
            with self.subTest(arguments=arguments), self.assertRaises(SystemExit) as raised:
                queue.main(arguments)
            self.assertEqual(raised.exception.code, 2)
        self.build_opener.assert_not_called()

    def test_invalid_payload_is_rejected_before_transport_setup(self):
        for contents in ("not-json", "[]", "null", '{"value":NaN}'):
            self.payload_file.write_text(contents, encoding="utf-8")
            with self.subTest(contents=contents), self.assertRaises(SystemExit) as raised:
                queue.main(self.arguments)
            self.assertEqual(raised.exception.code, 2)
        self.build_opener.assert_not_called()

    def test_missing_payload_file_does_not_submit(self):
        with self.assertRaises(SystemExit) as raised:
            queue.main(["--request-id", "provided-id", "--payload-file", str(self.payload_file.parent / "missing.json")])
        self.assertEqual(raised.exception.code, 2)
        self.transport.open.assert_not_called()

    def test_invalid_origins_and_timeouts_do_not_submit(self):
        options = [["--base-url", value] for value in (
            "http://localhost:443", "https://example.com", "https://localhost@elsewhere.test",
            "https://user:password@localhost", "https://localhost/path", "https://localhost?query=1",
            "https://localhost#fragment", "https://localhost:0", "https://localhost:70000",
        )]
        options += [["--timeout", value] for value in ("0", "-1", "nan", "inf")]
        for option in options:
            with self.subTest(option=option), self.assertRaises(SystemExit) as raised:
                queue.main(self.arguments + option)
            self.assertEqual(raised.exception.code, 2)
        self.build_opener.assert_not_called()

    def test_queue_rejection_is_reported_without_retry(self):
        self.transport.open.return_value = io.BytesIO(b'{"ok":false,"reason":"queue_full"}')
        self.assertEqual(queue.main(self.arguments), 1)
        self.transport.open.assert_called_once()
        self.assertEqual(json.loads(self.output.getvalue()), {"ok": False, "reason": "queue_full"})

    def test_http_errors_are_not_retried_or_reported_as_accepted(self):
        for status in (307, 429, 503):
            self.transport.open.reset_mock()
            self.output.seek(0)
            self.output.truncate()
            self.transport.open.side_effect = urllib.error.HTTPError(
                queue.DEFAULT_QUEUE_URL + "/queue/enqueue", status, "Rejected", {},
                io.BytesIO(b'{"ok":true,"reason":"busy"}'),
            )
            with self.subTest(status=status):
                self.assertEqual(queue.main(self.arguments), 1)
                self.transport.open.assert_called_once()
                result = json.loads(self.output.getvalue())
                self.assertFalse(result["ok"])
                self.assertEqual(result["http_status"], status)

    def test_timeout_tls_and_incomplete_response_are_not_retried(self):
        errors = (TimeoutError("timed out"), urllib.error.URLError("certificate verify failed"),
                  http.client.IncompleteRead(b"partial response"))
        for error in errors:
            self.transport.open.reset_mock()
            self.errors.seek(0)
            self.errors.truncate()
            self.transport.open.side_effect = error
            with self.subTest(error=error):
                self.assertEqual(queue.main(self.arguments), 1)
                self.transport.open.assert_called_once()
                self.assertIn("Submission was not confirmed", self.errors.getvalue())

    def test_incomplete_http_error_body_is_reported_without_retry(self):
        body = Mock(closed=False)
        body.read.side_effect = http.client.IncompleteRead(b"partial error")
        self.transport.open.side_effect = urllib.error.HTTPError(
            queue.DEFAULT_QUEUE_URL + "/queue/enqueue", 503, "Busy", {}, body,
        )
        self.assertEqual(queue.main(self.arguments), 1)
        self.transport.open.assert_called_once()
        self.assertIn("Submission was not confirmed", self.errors.getvalue())

    def test_invalid_responses_are_not_reported_as_accepted(self):
        for response in (b"<html>busy</html>", b"[]", b"{}", b'{"ok":"true"}',
                         b'{"ok":true,"position":0}', b'{"ok":true,"position":true}'):
            self.transport.open.reset_mock()
            self.transport.open.return_value = io.BytesIO(response)
            with self.subTest(response=response):
                self.assertEqual(queue.main(self.arguments), 1)
                self.transport.open.assert_called_once()


if __name__ == "__main__":
    unittest.main()
