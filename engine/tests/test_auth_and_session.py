"""Authentication, session persistence, userContext, and session keep-alive tests
(ported from js/tests/auth-and-session.test.js). Fake transports/CDP objects only."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

import pytest

from srivani_booking.errors import BookingError, SESSION_REJECTED
from srivani_booking.http import USER_AGENT, CookieJar, HttpResponse, TransportError
from srivani_booking.markers import clear_session_file, read_session_file, write_session_file
from srivani_booking.srivani_booking import (
    is_session_rejected_error,
    keep_session_alive_once,
    load_user_context,
    login,
    login_via_browser,
)

ENGINE_ROOT = Path(__file__).resolve().parent.parent
CONFIG_PATH = ENGINE_ROOT / "srivani-config.json"


class FakeTransport:
    """Scripted transport: each step is an HttpResponse or an exception to raise."""

    def __init__(self, steps):
        self.steps = list(steps)
        self.calls = []

    async def request(self, method, url, headers, body, timeout_ms, opts):
        self.calls.append({"method": method, "url": url, "headers": headers, "body": body, "opts": opts})
        step = self.steps.pop(0)
        if isinstance(step, BaseException):
            raise step
        jar = opts.get("cookie_jar")
        if jar is not None:
            jar.update_from_headers(step.headers, urlsplit(url).hostname)
        return step


def login_ok(token="tok-fresh-1", user_id="9911", cookies=None):
    headers = {"content-type": "application/json", "ttd-auth-token": token}
    if cookies:
        headers["set-cookie"] = cookies
    return HttpResponse(200, headers, json.dumps({"loginSuccess": True, "userId": user_id}).encode())


def html(status):
    return HttpResponse(status, {"content-type": "text/html"}, b"<html>error</html>")


async def test_login_posts_authenticate_directly_without_pre_call_and_captures_token_and_cookies():
    transport = FakeTransport([login_ok(cookies=["JSESSIONID=SESS42; Path=/; HttpOnly"])])
    jar = CookieJar()
    seen = []
    token, user_id = await login(
        {"username": "  devotee@example.com  ", "password": "secret", "browser_login": False},
        cookie_jar=jar, transport=transport, on_username=seen.append,
    )
    assert (token, user_id) == ("tok-fresh-1", "9911")
    assert seen == ["devotee@example.com"]
    assert len(transport.calls) == 1, "must send only POST /v1/authenticate with zero GET / pre-call"
    call = transport.calls[0]
    assert call["method"] == "POST"
    assert urlsplit(call["url"]).path == "/v1/authenticate"
    assert call["headers"]["Content-Type"] == "application/x-www-form-urlencoded"
    assert call["headers"]["User-Agent"] == USER_AGENT
    assert call["headers"]["Origin"] == "https://tirupatibalaji.ap.gov.in"
    assert call["body"] == b"username=%20%20devotee%40example.com%20%20&password=secret"
    assert jar.header_value("tirupatibalaji.ap.gov.in") == "JSESSIONID=SESS42"


async def test_login_credentials_come_from_env_and_never_appear_in_urls(monkeypatch):
    monkeypatch.setenv("TTD_USERNAME", "env@example.com")
    monkeypatch.setenv("TTD_PASSWORD", "env-secret")
    transport = FakeTransport([login_ok()])
    await login({"browser_login": False}, transport=transport)
    assert "env-secret" not in transport.calls[0]["url"]
    assert b"env-secret" in transport.calls[0]["body"]


async def test_login_retries_502_socket_errors_and_html_200_then_falls_back_to_cdp_chrome_on_html_403():
    transport = FakeTransport(
        [TransportError("connect", ConnectionResetError("socket hang up")), html(502), html(200), login_ok("tok-recovered", "501")]
    )
    token, user_id = await login(
        {"username": "u@example.com", "password": "secret", "browser_login": False},
        transport=transport, retry_delay_base_ms=1, max_retry_delay_ms=2,
    )
    assert len(transport.calls) == 4
    assert (token, user_id) == ("tok-recovered", "501")

    page_closed = []

    class FakePage:
        async def goto(self, *_a, **_k):
            pass

        async def evaluate(self, _fn, arg):
            assert arg["authPath"] == "/v1/authenticate"
            return {"status": 200, "token": "tok-cdp", "text": json.dumps({"loginSuccess": True, "userId": "777"})}

        async def close(self):
            page_closed.append(True)

    class FakeContext:
        async def new_page(self):
            return FakePage()

        async def cookies(self, *_a):
            return [{"name": "JSESSIONID", "value": "CDP_SESS"}]

    class FakeBrowser:
        contexts = [FakeContext()]

        async def close(self):
            pass

    async def fake_connect(_endpoint):
        return FakeBrowser()

    async def alive(_endpoint):
        return True

    jar = CookieJar()
    token, user_id = await login(
        {"username": "u@example.com", "password": "secret", "browser_login": "auto"},
        cookie_jar=jar, transport=FakeTransport([html(403)]),
        probe_alive=alive, connect_over_cdp=fake_connect, retry_delay_base_ms=1, max_retry_delay_ms=2,
    )
    assert (token, user_id) == ("tok-cdp", "777")
    assert page_closed == [True]
    assert jar.header_value("tirupatibalaji.ap.gov.in") == "JSESSIONID=CDP_SESS"

    async def dead(_endpoint):
        return False

    with pytest.raises(BookingError, match="No Chrome with remote debugging found"):
        await login_via_browser("u@example.com", "secret", port=9333, probe_alive=dead)


async def test_login_rejections_map_to_specific_errors():
    with pytest.raises(BookingError, match="Login rejected"):
        await login({"username": "u@e.com", "password": "p", "browser_login": False},
                    transport=FakeTransport([HttpResponse(401, {}, b"{}")]))
    with pytest.raises(BookingError, match="Login did not succeed"):
        await login({"username": "u@e.com", "password": "p", "browser_login": False},
                    transport=FakeTransport([HttpResponse(200, {"ttd-auth-token": "t"}, b'{"loginSuccess": false}')]))
    with pytest.raises(BookingError, match="no valid session token"):
        await login({"username": "u@e.com", "password": "p", "browser_login": False},
                    transport=FakeTransport([HttpResponse(200, {}, b'{"loginSuccess": true, "userId": "1"}')]))


def test_session_file_helpers_persist_metadata_and_cookies_and_logout_cli_clears_it(tmp_path):
    sess = tmp_path / "ttd-session.json"
    created, active = "2026-12-08T01:00:00.000Z", "2026-12-08T01:08:00.000Z"
    write_session_file(sess, "user@example.com", "13077985", "tok-123", {"JSESSIONID": "S1"}, created, active)
    loaded = read_session_file(sess)
    assert loaded["username"] == "user@example.com"
    assert loaded["userId"] == "13077985"
    assert loaded["token"] == "tok-123"
    assert loaded["createdAt"] == created and loaded["lastActiveAt"] == active
    assert loaded["cookies"] == {"JSESSIONID": "S1"}

    result = subprocess.run(
        [sys.executable, "-u", "-X", "utf8", "-m", "srivani_booking", "--config", str(CONFIG_PATH),
         "--logout", "--session-file", str(sess), "--no-debug"],
        cwd=ENGINE_ROOT, capture_output=True, text=True, encoding="utf-8", timeout=60,
    )
    assert result.returncode == 0, result.stderr
    assert "Logged out. Saved TTD session cleared." in result.stdout
    assert not sess.exists()
    assert clear_session_file(sess) is True


class FakeSessionClient:
    def __init__(self):
        self.session_started_at = time.time() * 1000 - 500_000
        self.last_keep_alive_at = 0
        self.session_timeout_sec = None
        self.calls = 0

    async def call(self, method, api_path, body=None, nonce=None, *, timeout=None, no_retry=False):
        self.calls += 1
        if api_path == "/user/getUserContext":
            assert method == "POST"
            return {"userId": "13077985", "timeOutPeriod": "1200"}
        if api_path == "/dms/darshansummarySrivaniCurrentDay":
            return {"quotaCount": 0, "slottime": "04:00 PM"}
        raise AssertionError(f"Unexpected {api_path}")


async def test_load_user_context_keep_alive_and_session_rejected_rules():
    assert is_session_rejected_error(
        Exception("TTD front end refused /dms/darshansummarySrivaniCurrentDay with HTTP 403 (HTML error page, not a session error).")
    ) is False
    assert is_session_rejected_error(Exception(SESSION_REJECTED)) is True
    assert is_session_rejected_error(Exception("HTTP 401 from server")) is True

    client = FakeSessionClient()
    await load_user_context(client, "13077985")
    assert client.session_timeout_sec == 1200
    assert client.last_keep_alive_at > 0
    assert await keep_session_alive_once(client, 300) is False  # fresh -> skipped

    client.last_keep_alive_at = time.time() * 1000 - 400_000
    payload = {"slotName": None}
    assert await keep_session_alive_once(client, 300, payload) is True
    assert payload["slotName"] == "04:00 PM"
    assert client.calls == 2


def test_cli_session_keepalive_with_no_session_exits_0_and_require_session_exits_2(tmp_path):
    missing = tmp_path / "missing-session.json"
    run = lambda args: subprocess.run(  # noqa: E731
        [sys.executable, "-u", "-X", "utf8", "-m", "srivani_booking", *args, "--no-debug"],
        cwd=ENGINE_ROOT, capture_output=True, text=True, encoding="utf-8", timeout=60,
    )
    ka = run(["--config", str(CONFIG_PATH), "--session-keepalive", "--session-file", str(missing)])
    assert ka.returncode == 0
    assert "No saved TTD session; nothing to keep alive." in ka.stdout

    cfg = tmp_path / "cfg.json"
    cfg.write_text(json.dumps({
        "darshan_date": "today", "darshan_price_per_person": 500, "donation_per_person": 10000,
        "indian_citizenship_declared": True, "corpus_split_accepted": True, "terms_accepted": True,
        "booking_parameters": {"slot_id": 31, "slot_name": None, "channel_type_id": 100002, "darshan_type_id": 100077},
        "pilgrims": [{"name": "A", "age": 30, "gender": "M", "id_proof_type": 1015, "id_proof_number": "123456789012"}],
    }), encoding="utf-8")
    result = run(["--config", str(cfg), "--submit", "--session-file", str(missing), "--require-session",
                  "--no-capture", "--attempt-file", str(tmp_path / "a.json"), "--payment-file", str(tmp_path / "p.json")])
    assert result.returncode == 2
    assert "No saved TTD session" in result.stderr
    assert result.stderr.startswith("STOPPED:")
