"""Optional real-browser smoke test using a local fake server; no TTD traffic.

Run from the repo: .venv-capture/bin/python tests/browser_smoke_icici.py
"""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import contextlib
import json
from pathlib import Path
import socket
import subprocess
import sys
import threading
import tempfile
import time
from types import SimpleNamespace
from unittest.mock import patch
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import icici_payment as payment
import collect_payment_api as capture
from srivani_booking import NoRedirect
from playwright.sync_api import Route, sync_playwright

URL = payment.BASE + payment.CHECKOUT_PATH + "?payload=synthetic%2Bpayload%3D"
seen = []


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        seen.append(("POST", dict(self.headers), body))
        self.send_response(302)
        self.send_header("Location", URL)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        seen.append(("GET", dict(self.headers), self.path))
        content = b'''<!doctype html><title>Local checkout fixture</title>
        <script>fetch('https://gateway.example/options').then(r => r.json()).then(() => {
          document.documentElement.dataset.gatewayLoaded = 'yes';
        });</script>'''
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    local = f"http://127.0.0.1:{server.server_port}"
    external = []
    original_fetch = Route.fetch

    def fetch_local(route, **kwargs):
        assert route.request.url == URL
        assert kwargs["max_redirects"] == 0 and kwargs["max_retries"] == 0
        # Every authenticated request is redirected to our local fixture only.
        return original_fetch(route, url=local + "/checkout", **kwargs)

    def continue_offline(route, **kwargs):
        # No continued request can reach TTD, Paytm or any public server.
        assert "ttd-auth-token" not in kwargs["headers"]
        assert "x-payment-nonce" not in kwargs["headers"]
        external.append(route.request.url)
        route.fulfill(status=200, content_type="application/json", body='{"ok":true}')

    try:
        with tempfile.TemporaryDirectory() as tmp:
            run_capture(Path(tmp) / "report.json", local, fetch_local, continue_offline, external)
    finally:
        server.shutdown()
        server.server_close()


def run_capture(report_path, local, fetch_local, continue_offline, external):
    with capture.capture_run(report_path):
        with patch.object(payment, "BASE", local):
            url = payment.initiate(capture.capture_opener(urllib.request.build_opener(NoRedirect())), "dummy-token",
                                   "dummy-nonce", {"orderId": "fixture", "pgId": "11"})
        assert url == URL
        # Default launched path: the browser owns its own context/window.
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            try:
                checkout = payment.CheckoutBrowser()
                checkout.context = browser.new_context(service_workers="block")
                checkout.page = None
                check_handoff(checkout, fetch_local, continue_offline)
            finally:
                browser.close()
        assert [item[0] for item in seen] == ["POST", "GET"]
        for _, headers, _ in seen:
            headers = {k.lower(): v for k, v in headers.items()}
            assert headers["ttd-auth-token"] == "dummy-token"
            assert headers["x-payment-nonce"] == "dummy-nonce"
        assert "https://gateway.example/options" in external
    report = json.loads(report_path.read_text())
    assert report["capture_errors"] == 0, report
    assert [r["status"] for r in report["events"]] == [302, 200, 200], report
    assert [r["source"] for r in report["events"]] == ["python", "browser", "browser"]
    assert report["events"][1]["transport"] == "authenticated-checkout-fetch"
    assert report["events"][2]["response_body_fields"] == {"ok": "[redacted]"}
    assert "dummy-token" not in report_path.read_text()
    assert "dummy-nonce" not in report_path.read_text()
    assert "synthetic" not in report_path.read_text()
    # Option A2 path (no capture context): a detached Chrome on a debugging
    # port, attached twice (two runs) to prove the surviving context gains a
    # tab per attach and that an attached __exit__ does not close the browser.
    check_persistent_tab()
    print("PASS: local ICICI handoff, browser rendering, isolated headers, combined redacted capture.")


def check_handoff(checkout, fetch_local, continue_offline):
    # Keep the wait loop (and the context route) alive until the fixture's
    # gateway fetch has resolved on the page open() created, then stop. This
    # exercises open()'s own page-tracking loop instead of inspecting the page
    # after the route is torn down.
    def loaded():
        page = checkout.page
        if page is None:
            return False
        try:
            return bool(page.evaluate("document.documentElement.dataset.gatewayLoaded === 'yes'"))
        except Exception:
            return False
    checkout.browser = SimpleNamespace(is_connected=lambda: not loaded())
    with patch.object(Route, "fetch", fetch_local), patch.object(Route, "continue_", continue_offline), \
         contextlib.redirect_stdout(io.StringIO()):
        checkout.open(URL, "dummy-token", "dummy-nonce")
        # open() created the page; the loop ran until the gateway fetch loaded.
        assert checkout.page.url == URL
        assert checkout.page.evaluate("document.documentElement.dataset.gatewayLoaded") == "yes"


def free_port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def check_persistent_tab():
    """Attach to a detached Chrome twice and assert tab-reuse + lifecycle."""
    from playwright.sync_api import sync_playwright
    port = free_port()
    endpoint = f"http://127.0.0.1:{port}"
    with tempfile.TemporaryDirectory() as udd:
        with sync_playwright() as resolver:
            binary = resolver.chromium.executable_path
        proc = subprocess.Popen(
            [binary, f"--remote-debugging-port={port}", f"--user-data-dir={udd}",
             "--headless=new", "--no-first-run", "--no-default-browser-check"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        try:
            deadline = time.monotonic() + 20
            while not payment._debugger_alive(endpoint):
                assert time.monotonic() < deadline, "detached Chrome never came up"
                time.sleep(0.25)
            # Simulate two independent runs: each attaches via the real
            # persistent-tab __enter__/__exit__, adds a tab to the one surviving
            # window, and detaches without closing the browser. The route-based
            # auth handoff is already covered by check_handoff above; here the
            # focus is the cross-run tab-reuse and lifecycle contract.
            tab_counts = []
            for _ in range(2):
                with payment.CheckoutBrowser(mode="persistent-tab",
                                             remote_debugging_port=port,
                                             user_data_dir=udd) as checkout:
                    # __enter__ attached over CDP to the already-running Chrome.
                    assert checkout._attached
                    page = checkout.context.new_page()
                    page.goto("about:blank")
                    tab_counts.append(len(checkout.context.pages))
                # Attached __exit__ must leave the detached Chrome running.
                assert payment._debugger_alive(endpoint), "attached __exit__ closed the browser"
            # Second run added another tab to the same surviving window/context.
            assert tab_counts[1] > tab_counts[0], tab_counts
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()


if __name__ == "__main__":
    main()
