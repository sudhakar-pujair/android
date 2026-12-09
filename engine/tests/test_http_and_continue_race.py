"""HTTP client, CookieJar, compression, and /dms/continue race (parallel, sequential,
hedged, straggler escape) tests. No real network: a loopback server or a fake transport."""
from __future__ import annotations

import asyncio
import gzip
import json
import time
import zlib
from email.utils import formatdate
from pathlib import Path

import brotli
import pytest

from srivani_booking import debug
from srivani_booking.errors import BookingError, UncertainResult
from srivani_booking.http import (
    BOOKING_PATH,
    Client,
    CookieJar,
    HttpResponse,
    TransportError,
    build_api_headers,
    classify_continue_failure,
    decompress_body,
    format_continue_failure,
    html_summary,
    looks_like_html,
)

JSON_CT = ("Content-Type", "application/json")


def now_sec() -> float:
    return time.time()


def test_cookie_jar_enforces_ttd_host_scoping_and_max_age_zero_deletion():
    jar = CookieJar()
    jar.update_from_headers(
        {"set-cookie": ["JSESSIONID=A1; Path=/; HttpOnly", "ROUTE=r1; Domain=tirupatibalaji.ap.gov.in"]},
        "tirupatibalaji.ap.gov.in",
    )
    assert jar.header_value("tirupatibalaji.ap.gov.in") == "JSESSIONID=A1; ROUTE=r1"
    assert jar.header_value("evil.example.com") is None

    jar.update_from_headers({"set-cookie": "BAD=1; Path=/"}, "other.example.com")
    assert jar.header_value("tirupatibalaji.ap.gov.in") == "JSESSIONID=A1; ROUTE=r1"

    jar.update_from_headers({"set-cookie": "EVIL=1; Domain=evil.example.com"}, "tirupatibalaji.ap.gov.in")
    assert "EVIL" not in jar.header_value("tirupatibalaji.ap.gov.in")

    jar.update_from_headers({"set-cookie": "ROUTE=deleted; Max-Age=0; Path=/"}, "tirupatibalaji.ap.gov.in")
    assert jar.header_value("tirupatibalaji.ap.gov.in") == "JSESSIONID=A1"

    jar.update_from_headers(
        {"set-cookie": "JSESSIONID=x; Expires=Wed, 21 Oct 2015 07:28:00 GMT"}, "tirupatibalaji.ap.gov.in"
    )
    assert jar.header_value("tirupatibalaji.ap.gov.in") is None

    jar.set("bad;name", "x")
    jar.set("k", "line\nbreak")
    assert jar.to_json() == {}


def test_decompress_body_and_html_helpers():
    payload = json.dumps({"quotaCount": 9}).encode()
    assert decompress_body(gzip.compress(payload), {"Content-Encoding": "gzip"}) == payload
    assert decompress_body(brotli.compress(payload), {"content-encoding": "br"}) == payload
    assert decompress_body(zlib.compress(payload), {"content-encoding": "deflate"}) == payload
    assert decompress_body(gzip.compress(brotli.compress(payload)), {"content-encoding": "br, gzip"}) == payload
    # plain text mislabelled by a gateway is returned unchanged
    assert decompress_body(b"<html>502</html>", {"content-encoding": "gzip"}) == b"<html>502</html>"
    assert decompress_body(payload, {}) == payload

    html = "<!doctype html><html><head><style>p{}</style></head><body><p>Sorry... Busy</p></body></html>"
    assert looks_like_html(html) and not looks_like_html('{"a":1}')
    assert html_summary(html) == "(HTML error page) Sorry... Busy"


def test_build_api_headers_post_vs_get():
    post = build_api_headers(method="POST", token="t", nonce="n")
    assert post["Origin"].startswith("http") and post["Content-Type"] == "application/json"
    assert post["ttd-auth-token"] == "t" and post["x-payment-nonce"] == "n"
    get = build_api_headers(method="GET")
    assert "Origin" not in get and "Content-Type" not in get


async def test_client_call_decompresses_sets_headers_and_retries_non_booking_errors_only(mini_server):
    gz = gzip.compress(json.dumps({"quotaCount": 9}).encode())
    br = brotli.compress(json.dumps({"bankList": [{"pgId": 1, "paymentGatewayName": "UNION"}]}).encode())
    counts = {"prep": 0, "booking": 0}

    def handler(req):
        path = req.path.split("?")[0]
        if path == BOOKING_PATH:
            counts["booking"] += 1
            return 502, [], b"<html>502 Bad Gateway</html>"
        if path == "/common/banks":
            return 200, [JSON_CT, ("Content-Encoding", "br"), ("Date", formatdate(usegmt=True))], br
        counts["prep"] += 1
        if counts["prep"] == 1:
            return None  # connection reset before any response
        if counts["prep"] == 2:
            return 200, [], b"<!doctype html><html><body>Gateway HTML</body></html>"
        return 200, [JSON_CT, ("Content-Encoding", "gzip"), ("Set-Cookie", "ROUTE=r9; Path=/")], gz

    server = await mini_server(handler)
    client = Client("tok-1", cookie_jar=CookieJar({"JSESSIONID": "J7"}), retry_delay_ms=5, max_retry_delay_ms=10)
    try:
        summary = await client.call("POST", "/dms/darshansummarySrivaniCurrentDay")
        assert summary["quotaCount"] == 9
        assert counts["prep"] == 3
        first = server.requests[0]
        assert first.headers["origin"] == server.origin
        assert first.headers["content-type"] == "application/json"
        assert first.headers["cookie"] == "JSESSIONID=J7"
        assert first.headers["ttd-auth-token"] == "tok-1"
        assert client.cookie_jar.header_value("127.0.0.1") == "JSESSIONID=J7; ROUTE=r9"

        banks = await client.call("GET", "/common/banks")
        assert banks["bankList"][0]["pgId"] == 1
        bank_req = next(r for r in server.requests if r.path.startswith("/common/banks"))
        assert "origin" not in bank_req.headers and "content-type" not in bank_req.headers
        assert "ROUTE=r9" in bank_req.headers["cookie"]

        with pytest.raises(UncertainResult):
            await client.call("POST", BOOKING_PATH, {"a": 1}, "nonce-1")
        assert counts["booking"] == 1, "booking POST must never be retried"
        booking_req = [r for r in server.requests if r.path == BOOKING_PATH][0]
        assert booking_req.headers["x-payment-nonce"] == "nonce-1"
        assert json.loads(booking_req.body) == {"a": 1}
    finally:
        await client.aclose()


@pytest.mark.parametrize(
    "response",
    [
        pytest.param(None, id="connection-dropped"),
        pytest.param((500, [], b"boom"), id="http-500"),
        pytest.param((200, [], b""), id="empty-2xx"),
        pytest.param((200, [], b"<html>not json</html>"), id="unparseable-2xx"),
        pytest.param((403, [JSON_CT], b'{"message":"quota exhausted"}'), id="quota-body"),
    ],
)
async def test_booking_post_is_sent_once_and_any_ambiguous_outcome_is_uncertain(mini_server, capsys, response):
    server = await mini_server(lambda req: response)
    client = Client("tok", retry_delay_ms=1, max_retry_delay_ms=2)
    try:
        with pytest.raises(UncertainResult):
            await client.call("POST", BOOKING_PATH, {"x": 1}, "n1")
    finally:
        await client.aclose()
    assert len([r for r in server.requests if r.path == BOOKING_PATH]) == 1
    if response is not None and response[0] >= 300:
        out = capsys.readouterr().out
        assert "BOOKING RESPONSE (srivani-response):" in out


async def test_booking_timeout_is_uncertain_and_not_retried(mini_server):
    async def slow_transport_request(*_a, **_k):
        raise TransportError("timeout")

    class T:
        calls = 0

        async def request(self, *a, **k):
            T.calls += 1
            return await slow_transport_request()

    client = Client("tok", transport=T())
    with pytest.raises(UncertainResult):
        await client.call("POST", BOOKING_PATH, {"x": 1}, "n1")
    assert T.calls == 1


async def test_booking_success_returns_parsed_json_and_non_booking_gateway_errors_stop_after_retries(mini_server):
    def handler(req):
        if req.path == BOOKING_PATH:
            return 200, [JSON_CT], b'{"orderId":"O1"}'
        return 503, [], b"<html>503</html>"

    server = await mini_server(handler)
    client = Client("tok", retry_attempts=3, retry_delay_ms=1, max_retry_delay_ms=2)
    try:
        assert await client.call("POST", BOOKING_PATH, {}, "n") == {"orderId": "O1"}
        with pytest.raises(BookingError, match="HTTP 503 after 3 attempt"):
            await client.call("POST", "/dms/quota")
        with pytest.raises(BookingError, match="Unexpected API path"):
            await client.call("GET", "/other")
        with pytest.raises(BookingError, match="Unexpected API path"):
            await client.call("GET", "/dms/x?y=1")
        with pytest.raises(BookingError, match="invalid fresh payment nonce"):
            await client.call("POST", "/dms/x", None, "bad\nnonce")
    finally:
        await client.aclose()
    assert len([r for r in server.requests if r.path == BOOKING_PATH]) == 1


async def test_session_rejection_and_front_end_html_refusal(mini_server):
    mode = {"v": "json"}

    def handler(req):
        if mode["v"] == "json":
            return 401, [], b"{}"
        return 403, [], b"<html><body>Access Denied by WAF</body></html>"

    await mini_server(handler)
    client = Client("tok", retry_delay_ms=1)
    try:
        with pytest.raises(BookingError, match="Session rejected"):
            await client.call("POST", "/dms/x")
        mode["v"] = "html"
        with pytest.raises(BookingError, match="not a session error.*Access Denied by WAF"):
            await client.call("POST", "/dms/x")
    finally:
        await client.aclose()


async def test_debug_log_from_real_requests_hides_token_cookie_and_set_cookie(mini_server, tmp_path):
    def handler(req):
        return 200, [JSON_CT, ("Set-Cookie", "SRVSESS=SERVER-COOKIE-VALUE; Path=/")], b'{"ok":true}'

    await mini_server(handler)
    path = debug.enable_debug(file=str(tmp_path / "net.log"), sync=True)
    client = Client("TOKEN-VALUE-XYZ", cookie_jar=CookieJar({"JSESSIONID": "COOKIE-VALUE-ABC"}))
    try:
        await client.call("POST", "/dms/x", {"password": "hunter2"}, "NONCE-VALUE-123")
    finally:
        await client.aclose()
        debug.close_debug_sync()
    text = Path(path).read_text(encoding="utf-8")
    assert "[NET  >>] POST" in text and "[NET  <<] POST" in text
    for secret in ("TOKEN-VALUE-XYZ", "COOKIE-VALUE-ABC", "SERVER-COOKIE-VALUE", "NONCE-VALUE-123", "hunter2"):
        assert secret not in text, secret
    assert "ttd-auth-token: <redacted>" in text
    assert '"password":"<redacted>"' in text


def test_format_and_classify_continue_failure_verbatim_bodies_and_retry_signals():
    report = format_continue_failure(
        [
            {"success": False, "reason": "http 403", "status": 403, "body": '{"message":"Booking opens at 09:00:00 IST."}', "elapsed_ms": 30},
            {"success": False, "reason": "http 200", "status": 200, "body": "", "elapsed_ms": 12},
            {"success": False, "reason": "timeout", "status": None, "body": None, "elapsed_ms": 4000},
        ],
        4,
    )
    assert '{"message":"Booking opens at 09:00:00 IST."}' in report
    assert "(empty body)" in report
    assert "NO RESPONSE (timeout)" in report
    assert "overloaded" not in report.lower()
    assert "per-request timeout 4s" in report

    no_timeout = format_continue_failure(
        [{"success": False, "reason": "http 502", "status": 502, "body": "Bad Gateway", "elapsed_ms": 10}], 0
    )
    assert "(no per-request timeout)" in no_timeout

    html = "<!doctype html><html><head><style>p{color:red}</style></head><body><p>Sorry... Busy</p></body></html>"
    merged = format_continue_failure(
        [{"success": False, "reason": "http 502", "status": 502, "body": html, "elapsed_ms": ms} for ms in (15, 20)], 30
    )
    assert "racers 1-2: HTTP 502 after 15-20 ms" in merged
    assert "Sorry... Busy" in merged

    long_body = "x" * 2500
    truncated = format_continue_failure(
        [{"success": False, "reason": "r", "status": 200, "body": long_body, "elapsed_ms": 1}], 1
    )
    assert "... [truncated, 2500 bytes total]" in truncated

    assert classify_continue_failure([{"status": 502, "body": "<html>502</html>", "reason": "no usable nonce"}])["retry"] is True
    assert classify_continue_failure([{"status": 500, "body": "Internal Error", "reason": "no usable nonce"}])["retry"] is False
    assert classify_continue_failure([{"status": None, "body": None, "reason": "timeout"}])["network_error"] is True
    assert classify_continue_failure([{"status": 403, "body": "forbidden", "reason": "x"}])["retry"] is True
    assert classify_continue_failure([{"status": 200, "body": '{"error":"Too many hits"}', "reason": "x"}])["rate_limited"] is True


def ok_body(nonce: str) -> bytes:
    return json.dumps({"message": "SUCCESS", "paymentNonce": nonce}).encode()


class FakeTransport:
    """Scripted transport: `script(n, opts)` is an async function returning an HttpResponse."""

    def __init__(self, script):
        self.script = script
        self.hits = 0

    async def request(self, method, url, headers, body, timeout_ms, opts):
        self.hits += 1
        return await self.script(self.hits, opts)


async def test_continue_race_fast_retry_on_booking_not_open_and_straggler_escape():
    state = {"straggler_cancelled": False}

    async def script(n, opts):
        if n <= 2:
            return HttpResponse(403, {}, json.dumps({"message": "Booking opens at 09:00:00 IST. Please try again later."}).encode())
        if n == 3:
            try:
                await asyncio.sleep(30)
            except asyncio.CancelledError:
                state["straggler_cancelled"] = True
                raise
        return HttpResponse(200, {}, ok_body("escaped-nonce"))

    client = Client("tok-1", transport=FakeTransport(script))
    t0 = time.monotonic()
    win = await client.continue_nonce_race(
        count=3, per_request_timeout=10, retry_deadline=now_sec() + 5, server_now=now_sec, parallel=True
    )
    await asyncio.sleep(0.01)
    assert win["paymentNonce"] == "escaped-nonce"
    assert time.monotonic() - t0 < 0.8
    assert state["straggler_cancelled"] is True
    assert client.nonce_received_at is not None


async def test_continue_race_winner_cancels_all_other_requests():
    cancelled = []

    async def script(n, opts):
        if n == 2:
            await asyncio.sleep(0.02)
            return HttpResponse(200, {}, ok_body("fast"))
        try:
            await asyncio.sleep(30)
        except asyncio.CancelledError:
            cancelled.append(n)
            raise
        return HttpResponse(200, {}, ok_body("slow"))

    client = Client("tok", transport=FakeTransport(script))
    win = await client.continue_nonce_race(count=4, per_request_timeout=10, parallel=True)
    await asyncio.sleep(0.05)
    assert win["paymentNonce"] == "fast"
    assert sorted(cancelled) == [1, 3, 4]


async def test_continue_race_rate_limit_backs_off_and_caps_next_wave_to_two_racers():
    waves = {"wave1": 0, "wave2": 0, "in_wave2": False}

    async def script(n, opts):
        if not waves["in_wave2"]:
            waves["wave1"] += 1
            if n == 1:
                await asyncio.sleep(0.01)  # let the other racers dispatch first, as on a real network
                return HttpResponse(200, {}, json.dumps({"error": "Too many hits. Please try after some time."}).encode())
            await asyncio.sleep(30)
        waves["wave2"] += 1
        return HttpResponse(200, {}, ok_body("rate-limit-ok"))

    loop = asyncio.get_running_loop()
    loop.call_later(0.25, lambda: waves.__setitem__("in_wave2", True))
    client = Client("tok-2", transport=FakeTransport(script))
    win = await client.continue_nonce_race(
        count=4, per_request_timeout=5, retry_deadline=now_sec() + 5, server_now=now_sec, parallel=True
    )
    assert win["paymentNonce"] == "rate-limit-ok"
    assert waves["wave1"] == 4
    assert waves["wave2"] <= 2


async def test_continue_race_launches_hedges_while_wave_is_stuck():
    async def script(n, opts):
        if n <= 2:
            await asyncio.sleep(30)  # original racers hang
        return HttpResponse(200, {}, ok_body("hedge-nonce"))

    transport = FakeTransport(script)
    client = Client("tok", transport=transport)
    t0 = time.monotonic()
    win = await client.continue_nonce_race(
        count=2,
        per_request_timeout=10,
        retry_deadline=now_sec() + 5,
        server_now=now_sec,
        parallel=True,
        spread_to=now_sec(),
    )
    assert win["paymentNonce"] == "hedge-nonce"
    assert transport.hits == 3
    assert 0.3 < time.monotonic() - t0 < 1.5


async def test_continue_race_failure_without_retry_window_reports_exact_responses():
    async def script(n, opts):
        return HttpResponse(500, {}, b"Internal Error")

    client = Client("tok", transport=FakeTransport(script))
    with pytest.raises(BookingError, match=r"(?s)All 2 /dms/continue attempts failed.*racer 1: HTTP 500.*Internal Error"):
        await client.continue_nonce_race(count=2, per_request_timeout=3, parallel=True)


async def test_continue_race_deadline_passed_raises_and_never_posts_booking():
    seen_paths = []

    class T:
        async def request(self, method, url, headers, body, timeout_ms, opts):
            seen_paths.append(url)
            return HttpResponse(502, {}, b"<html>502</html>")

    client = Client("tok", transport=T())
    with pytest.raises(BookingError, match="within the retry window"):
        await client.continue_nonce_race(
            count=2, per_request_timeout=3, retry_deadline=now_sec() + 0.3, server_now=now_sec, parallel=True
        )
    assert seen_paths and all(u.endswith("/dms/continue") for u in seen_paths)
    assert not any(BOOKING_PATH in u for u in seen_paths)


async def test_continue_sequential_mode_retries_transient_502s_past_count_until_deadline():
    hits = {"n": 0}

    async def script(n, opts):
        hits["n"] = n
        if n <= 3:
            return HttpResponse(502, {}, b"<html>502</html>")
        return HttpResponse(200, {}, ok_body("seq-win"))

    client = Client("tok-3", transport=FakeTransport(script))
    win = await client.continue_nonce_race(
        count=2,
        per_request_timeout=2,
        retry_deadline=now_sec() + 5,
        server_now=now_sec,
        parallel=False,
        spread_from=now_sec() - 0.01,
        spread_to=now_sec(),
    )
    assert win["paymentNonce"] == "seq-win"
    assert hits["n"] == 4


async def test_continue_race_over_real_loopback_http_cancels_losers(mini_server):
    n = {"v": 0}

    def handler(req):
        if req.path != "/dms/continue":
            return 404, [], b""
        n["v"] += 1
        return 200, [JSON_CT], ok_body(f"loop-{n['v']}")

    server = await mini_server(handler)
    client = Client("tok")
    try:
        win = await client.continue_nonce_race(count=3, per_request_timeout=5, parallel=True)
        assert win["paymentNonce"].startswith("loop-")
        assert all(r.headers["ttd-auth-token"] == "tok" for r in server.requests)
    finally:
        await client.aclose()


def test_record_server_date_narrows_clock_offset_and_skips_stale_hits():
    c = Client("tok-clock")
    base_sec = 1796744111  # 2026-12-08T15:35:11Z
    date11 = formatdate(base_sec, usegmt=True)
    date12 = formatdate(base_sec + 1, usegmt=True)

    # Sample 1 at 11.10..11.16 with Date=:11 -> bounds [-0.16, +0.90]
    c.record_server_date(date11, base_sec + 0.10, base_sec + 0.16, {"x-cache-status": "BYPASS"})
    assert c.clock_offset_samples == 1
    assert abs(c.clock_offset - 0.37) < 1e-6

    # Sample 2 later in the same second narrows the upper bound to +0.06
    c.record_server_date(date11, base_sec + 0.94, base_sec + 0.98, {"x-cache-status": "MISS"})
    assert c.clock_offset_samples == 2
    assert abs(c.clock_offset - -0.05) < 1e-6
    assert c.clock_offset_uncertainty_ms == 110

    # Sample 3 crosses the second boundary and narrows the lower bound to -0.04
    c.record_server_date(date12, base_sec + 1.01, base_sec + 1.04, {"x-cache-status": "MISS"})
    assert c.clock_offset_samples == 3
    assert abs(c.clock_offset - 0.01) < 1e-6
    assert c.clock_offset_uncertainty_ms == 50

    # A cached HIT is ignored once a live sample exists
    c.record_server_date(formatdate(base_sec - 5, usegmt=True), base_sec + 1.20, base_sec + 1.25, {"x-cache-status": "HIT"})
    assert c.clock_offset_samples == 3
    assert abs(c.clock_offset - 0.01) < 1e-6

    # A conflicting live sample (e.g. a clock jump) resets the bounds
    c.record_server_date(formatdate(base_sec + 10, usegmt=True), base_sec + 1.30, base_sec + 1.34, {"x-cache-status": "BYPASS"})
    assert c.clock_offset_samples == 4
    assert 8 < c.clock_offset < 10
