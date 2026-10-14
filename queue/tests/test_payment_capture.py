import asyncio
import base64
import contextlib
import io
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

import collect_payment_api as capture


class CaptureTests(unittest.TestCase):
    def entry(self, url, method="POST", status=200, body=None, resource="xhr"):
        return {
            "_resourceType": resource,
            "request": {"url": url, "method": method,
                        "headers": [{"name": "ttd-auth-token", "value": "SECRET_AUTH"},
                                    {"name": "Content-Type", "value": "application/json"}],
                        "postData": {"text": json.dumps({"orderId": "SECRET_ORDER", "pgId": 1})}},
            "response": {"status": status, "headers": [],
                         "content": {"mimeType": "application/json", "text": json.dumps(body or {})}},
        }

    def analyze(self, entries):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "input.har"
            path.write_text(json.dumps({"log": {"entries": entries}}))
            return capture.analyze_har(path)

    def test_har_payment_redirect_and_redaction(self):
        initiation = self.entry(capture.TTD + "/payment/init?token=SECRET_QUERY", status=302)
        initiation["response"]["redirectURL"] = "https://gateway.example/checkout?token=SECRET_REDIRECT"
        checkout = self.entry("https://gateway.example/checkout", resource="document",
                              body={"txnToken": "SECRET_TOKEN", "nested": [{"mobile": "SECRET_PHONE"}]})
        rows, truncated = self.analyze([initiation, checkout])
        self.assertFalse(truncated)
        self.assertEqual(rows[0]["redirect_to"], "https://gateway.example/checkout")
        self.assertEqual(rows[1]["response_body_fields"]["txnToken"], "[redacted]")
        self.assertNotIn("SECRET_", json.dumps(rows))
        self.assertEqual(len(capture.candidates(rows)), 2)
        self.assertEqual(rows[0]["status"], 302)

    def test_static_only_capture_does_not_invent_endpoint(self):
        rows, _ = self.analyze([self.entry("https://api.razorpay.com/upi.js", resource="script"),
                               self.entry("https://staticpg.paytm.in/upi.svg", resource="image")])
        self.assertEqual(rows, [])
        self.assertEqual(capture.candidates(rows), [])

    def test_failed_candidate_status_preserved(self):
        rows, _ = self.analyze([self.entry(capture.TTD + "/payment/missing", status=404)])
        self.assertEqual(capture.candidates(rows)[0]["status"], 404)

    def test_form_and_base64_bodies(self):
        entry = self.entry(capture.TTD + "/payment/start")
        entry["request"]["headers"] = [{"name": "Content-Type", "value": "application/x-www-form-urlencoded"}]
        entry["request"]["postData"]["text"] = "orderId=SECRET&token=SECRET&empty="
        entry["response"]["content"].update(encoding="base64", text=base64.b64encode(
            b'{"txnToken":"SECRET"}').decode())
        rows, _ = self.analyze([entry])
        self.assertEqual(set(rows[0]["request_body_fields"]), {"orderId", "token", "empty"})
        self.assertEqual(rows[0]["response_body_fields"], {"txnToken": "[redacted]"})

    def test_path_and_url_secrets(self):
        safe = capture.safe_url("https://user:password@example.com/orders/DNI123456789?token=SECRET#SECRET")
        self.assertEqual(safe, "https://example.com/orders/[id]")
        self.assertEqual(capture.safe_url("javascript:SECRET"), "[non-http URL omitted]")

    def test_report_is_private_and_no_overwrite(self):
        with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stdout(io.StringIO()):
            path = Path(tmp) / "report.json"
            capture.save_report(path, [], "test")
            original = path.read_text()
            if os.name == "posix":
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            with self.assertRaises(FileExistsError):
                capture.save_report(path, [], "replacement")
            self.assertEqual(path.read_text(), original)

    def test_cli_har_works_without_browser(self):
        with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stdout(io.StringIO()):
            har, report = Path(tmp) / "input.har", Path(tmp) / "output.json"
            har.write_text(json.dumps({"log": {"entries": [self.entry(capture.TTD + "/payment/init")]}}))
            self.assertEqual(capture.main(["--har", str(har), "--output", str(report)]), 0)
            self.assertEqual(len(json.loads(report.read_text())["events"]), 1)

    def test_capture_limit_is_reported(self):
        with patch.object(capture, "MAX_EVENTS", 1):
            rows, truncated = self.analyze([self.entry(capture.TTD + "/payment/init") for _ in range(2)])
        self.assertEqual(len(rows), 1)
        self.assertTrue(truncated)

    def test_terminal_wait_does_not_block_async_events(self):
        async def run():
            with patch("builtins.input", return_value=""):
                self.assertTrue(await capture.enter("start"))
            with patch("builtins.input", side_effect=EOFError):
                self.assertFalse(await capture.enter("stop"))
        asyncio.run(run())

    def exercise_live(self, interrupted=False):
        """Drive real collector callbacks with browser-shaped mocks; no network."""
        class Request:
            def __init__(self, url, resource="xhr", previous=None, status=200, headers=None):
                self.url, self.resource_type = url, resource
                self.redirected_from = previous
                self.method = "POST"
                self.headers = {"ttd-auth-token": "SECRET_AUTH", "content-type": "application/json"}
                self.post_data = '{"orderId":"SECRET_ORDER"}'
                self.response = AsyncMock(return_value=SimpleNamespace(
                    status=status, headers=headers or {"content-type": "application/json"},
                    body=AsyncMock(return_value=b'{"txnToken":"SECRET_TOKEN"}')))

        listeners = {}
        context = SimpleNamespace(on=lambda name, handler: listeners.update({name: handler}))

        async def goto(*args, **kwargs):
            # Login traffic before the user starts capture must be excluded.
            listeners["request"](Request(capture.TTD + "/v1/authenticate"))

        context.new_page = AsyncMock(return_value=SimpleNamespace(goto=goto))
        browser = SimpleNamespace(new_context=AsyncMock(return_value=context), close=AsyncMock())
        chromium = SimpleNamespace(launch=AsyncMock(return_value=browser))

        class Playwright:
            async def __aenter__(self):
                return SimpleNamespace(chromium=chromium)

            async def __aexit__(self, *args):
                pass

        prompts = 0

        async def enter(prompt):
            nonlocal prompts
            prompts += 1
            if prompts == 2:
                first = Request(capture.TTD + "/payment/init", status=302,
                                headers={"location": "https://gateway.example/checkout?token=SECRET_REDIRECT"})
                popup = Request("https://gateway.example/checkout", resource="document", previous=first)
                failed = Request("https://gateway.example/status")
                for request in (first, popup):
                    listeners["request"](request)
                    listeners["requestfinished"](request)
                listeners["request"](failed)
                listeners["requestfailed"](failed)
                if interrupted:
                    raise asyncio.CancelledError()
            return True

        modules = {"playwright": SimpleNamespace(),
                   "playwright.async_api": SimpleNamespace(async_playwright=Playwright)}
        with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stdout(io.StringIO()), \
             patch.dict("sys.modules", modules), patch.object(capture.sys.stdin, "isatty", return_value=True), \
             patch.object(capture, "enter", side_effect=enter):
            output = Path(tmp) / "report.json"
            args = SimpleNamespace(channel=None, output=output)
            if interrupted:
                with self.assertRaises(asyncio.CancelledError):
                    asyncio.run(capture.collect_live(args))
            else:
                asyncio.run(capture.collect_live(args))
            report = json.loads(output.read_text())
        self.assertEqual(len(report["events"]), 3)
        self.assertNotIn("SECRET_", json.dumps(report))
        self.assertNotIn("authenticate", json.dumps(report))
        self.assertEqual(report["events"][1]["redirected_from_sequence"], 1)
        self.assertEqual(report["events"][0]["status"], 302)
        self.assertEqual(report["events"][1]["response_body_fields"], {"txnToken": "[redacted]"})
        self.assertIn("failed", report["events"][2]["capture_note"])
        browser.close.assert_awaited_once()

    def test_live_context_captures_popup_redirects_after_start_only(self):
        self.exercise_live()

    def test_live_interruption_saves_report(self):
        self.exercise_live(interrupted=True)


if __name__ == "__main__":
    unittest.main()
