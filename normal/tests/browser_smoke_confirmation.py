"""Headless completion smoke test: synthetic popup checkout, all traffic local.

Run: .venv-capture/bin/python tests/browser_smoke_confirmation.py
"""
import contextlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import icici_payment as payment
import payment_confirmation as confirmation
import srivani_booking as booking
from playwright.sync_api import Route, sync_playwright

ORDER = "fixture-order"
MID = "fixture-merchant"
URL = payment.BASE + payment.CHECKOUT_PATH + "?payload=synthetic"
STATUS_URL = confirmation.PAYTM + confirmation.STATUS_PATH + "?mid=" + MID + "&orderId=" + ORDER
ACK = payment.BASE + "/index.html#/acknowledgement_Srivani_currentday/" + ORDER + "/10500/fixture"
TXN = {"ORDERID": ORDER, "MID": MID, "TXNID": "private-fixture-transaction",
       "CHECKSUMHASH": "private-fixture-checksum", "STATUS": "TXN_SUCCESS",
       "RESPCODE": "01", "CURRENCY": "INR", "TXNAMOUNT": "10500.00"}
INITIAL_HTML = ('<html><script>window.open("' + confirmation.PAYTM + '/fixture", "_blank");</script></html>').encode()
POPUP_HTML = """<html><body><script>
(async () => {
  const url = %s;
  await new Promise(resolve => setTimeout(resolve, 200));
  await (await fetch(url, {method: 'POST', body: '{}'})).json();
  await (await fetch(url, {method: 'POST', body: '{}'})).json();
  const form = document.createElement('form');
  form.method = 'POST'; form.action = %s;
  for (const [name, value] of Object.entries(%s)) {
    const input = document.createElement('input'); input.name = name; input.value = value;
    form.appendChild(input);
  }
  document.body.appendChild(form); form.submit();
})();
</script></body></html>""" % (json.dumps(STATUS_URL), json.dumps(payment.BASE + confirmation.CALLBACK_PATH), json.dumps(TXN))


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        assert self.headers["ttd-auth-token"] == "dummy-token"
        assert self.headers["x-payment-nonce"] == "dummy-nonce"
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(INITIAL_HTML)))
        self.end_headers()
        self.wfile.write(INITIAL_HTML)


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    local = f"http://127.0.0.1:{server.server_port}/fixture"
    original_fetch = Route.fetch
    seen, states, errors = [], [], []
    polls = 0
    save_failures = 0

    def fetch_local(route, **kwargs):
        assert route.request.url == URL
        assert kwargs["max_redirects"] == 0 and kwargs["max_retries"] == 0
        return original_fetch(route, url=local, **kwargs)

    def fulfill_offline(route, **kwargs):
        nonlocal polls
        request = route.request
        assert "ttd-auth-token" not in kwargs["headers"]
        assert "x-payment-nonce" not in kwargs["headers"]
        seen.append((request.method, request.url))
        if request.url == confirmation.PAYTM + "/fixture":
            route.fulfill(status=200, content_type="text/html", body=POPUP_HTML)
        elif request.url == STATUS_URL:
            assert request.method == "POST"
            polls += 1
            if polls == 1:
                # Close the original tab while open() is waiting on it. The
                # payment popup must remain usable and finish its own flow.
                checkout.page.close()
            body = {"resultInfo": {"resultStatus": "S", "resultCode": "0000"}, "isPollingRequired": True}
            if polls == 2:
                body = {"resultInfo": {"resultStatus": "S", "resultCode": "01"},
                        "isPollingRequired": False, "txnInfo": TXN}
            route.fulfill(status=200, content_type="application/json", body=json.dumps({"body": body}))
        elif request.url == payment.BASE + confirmation.CALLBACK_PATH:
            assert request.method == "POST"
            route.fulfill(status=302, headers={"location": ACK}, body="")
        else:
            # Even unforeseen requests are fulfilled, never sent publicly.
            route.fulfill(status=200, content_type="text/html", body="<html>Fixture acknowledgement</html>")

    try:
        with tempfile.TemporaryDirectory() as tmp, sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            try:
                checkout = payment.CheckoutBrowser()
                # Redirected navigations may bypass routing. Offline mode is a
                # second barrier; route.fetch below still targets localhost.
                checkout.context = browser.new_context(service_workers="block", offline=True)
                checkout.context.on("page", lambda page: page.on("pageerror", lambda error: errors.append(str(error))))
                # open() now creates the checkout page itself; the fixture's
                # mid-flow checkout.page.close() targets that page.
                checkout.page = None
                deadline = time.monotonic() + 15
                checkout.browser = SimpleNamespace(is_connected=lambda: time.monotonic() < deadline and
                                                  (not states or states[-1] != "payment_completion_observed"))
                marker = Path(tmp) / "payment.json"
                pay = {"state": "checkout_ready_payment_unverified", "orderId": ORDER, "amount": 10500}
                booking.create_private_json(marker, pay)

                def save(observation):
                    nonlocal save_failures
                    if observation["state"] == "payment_completion_observed" and not save_failures:
                        save_failures += 1
                        with patch.object(booking, "replace_private_json", side_effect=OSError("fixture temporary failure")):
                            saved = booking.save_payment_observation(marker, pay, observation)
                        assert not saved
                        assert json.loads(marker.read_text())["state"] == "gateway_success_ttd_unverified"
                        return False
                    saved = booking.save_payment_observation(marker, pay, observation)
                    # Must already be durable while the browser is still open.
                    assert json.loads(marker.read_text())["state"] == observation["state"]
                    states.append(observation["state"])
                    return saved

                with patch.object(Route, "fetch", fetch_local), patch.object(Route, "continue_", fulfill_offline), \
                     contextlib.redirect_stdout(io.StringIO()):
                    result = checkout.open(URL, "dummy-token", "dummy-nonce", order_id=ORDER,
                                           amount=10500, on_update=save)
                assert result is not None, (states, seen, errors)
                assert result["state"] == "payment_completion_observed", (states, seen, errors)
                assert states == ["gateway_success_ttd_unverified", "payment_completion_observed"], states
                assert marker.stat().st_mode & 0o777 == 0o600
                assert not json.loads(marker.read_text())["confirmation"]["receipt_verified"]
                assert "private-fixture" not in marker.read_text()
                assert polls == 2
                assert save_failures == 1
                assert checkout.page.is_closed()
                assert sum(url == payment.BASE + confirmation.CALLBACK_PATH for _, url in seen) == 1
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()
    print("PASS: completion after opener closes, recovery from a failed save, isolated auth; no public traffic.")


if __name__ == "__main__":
    main()
