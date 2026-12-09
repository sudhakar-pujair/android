"""8-step preparation, Remaining Time N/A quota gating, countdown defaults (10 ms lead & 120 s quota
refresh), NTP offset, and the full submit lifecycle (ported from js/tests/prep-countdown-and-submit.test.js).
Fake clients/transports only; no real network."""
from __future__ import annotations

import json
import struct
import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from srivani_booking import srivani_booking as sb
from srivani_booking.errors import SESSION_REJECTED, BookingError, PaymentUncertain, UncertainResult
from srivani_booking.http import CookieJar, HttpResponse
from srivani_booking.icici_payment import CheckoutBrowser
from srivani_booking.razorpay_payment import RazorpayCheckoutBrowser

IST = timezone(timedelta(hours=5, minutes=30))


def engine_ist_day() -> str:
    return datetime.now(IST).strftime("%Y-%m-%d")


def ist_clock(offset_seconds: float) -> str:
    now = datetime.now(IST)
    sec = now.hour * 3600 + now.minute * 60 + now.second
    t = int(max(0, min(86399, sec + offset_seconds)))
    return f"{t // 3600:02d}:{(t % 3600) // 60:02d}:{t % 60:02d}"


def make_payload(**overrides):
    payload = {
        "darshanDate": "08-Dec-2026", "userId": "U1", "noOfPersons": "1", "donationAmount": 10000,
        "darshanAmount": 500, "totalAmount": 10500, "slotId": 31, "slotName": None,
        "channelTypeId": 100002, "darshanTypeId": 100077,
        "darshanBookingPilgrimList": [{
            "piligrimName": "A", "piligrimAge": "30", "piligrimGender": "M", "piligrimIdProofType": 1015,
            "piligrimIdProofNumber": "123456789012", "idProofNumber": "123456789012",
        }],
    }
    payload.update(overrides)
    return payload


class BookingClient:
    def __init__(self, summary, gateway="UNION", pg_id=1, order_id="ORD-1001", race_capture=None, transport=None):
        self.token = "tok-abc"
        self.clock_offset = 0
        self.cookie_jar = CookieJar()
        self.transport = transport
        self.calls: list[str] = []
        self.summary = summary
        self.gateway, self.pg_id, self.order_id = gateway, pg_id, order_id
        self.race_capture = race_capture

    async def call(self, method, api_path, body=None, nonce=None, *, timeout=None, no_retry=False):
        self.calls.append(api_path)
        if api_path == "/common/getUserDetail/U1":
            return {"userId": "U1", "userFirstName": "A", "userEmail": "a@b.com", "userPhoneMobile": "9999999999"}
        if api_path == "/common/isDonorFlag":
            return False
        if api_path == "/dms/darshansummarySrivaniCurrentDay":
            return self.summary
        if api_path == "/eDonation/trustsandsubtrusts":
            return {"trusts": [{"trustId": 23, "activeFlag": 1, "trustName": "SRIVANI Trust"}]}
        if api_path == "/dms/getnoOfPersons/10000":
            return {"NoOfPersons": "1"}
        if api_path == "/dms/validateAmount":
            return None
        if api_path == "/common/getlinkstatus":
            return {"enabled": True}
        if api_path == "/common/banks":
            return {"bankList": [{"pgId": self.pg_id, "paymentGatewayName": self.gateway}]}
        if api_path == "/dms/srivaniCurrentDayDarshanBooking":
            assert nonce == "nonce-123"
            return {"orderId": self.order_id, "darshanBookingPilgrimList": []}
        raise AssertionError(f"Unexpected API path: {api_path}")

    async def continue_nonce_race(self, **opts):
        self.calls.append("/dms/continue")
        if self.race_capture:
            self.race_capture(opts)
        return {"message": "SUCCESS", "paymentNonce": "nonce-123"}


GOOD_CONFIG = {
    "payment_gateway": "UNION", "initiate_payment": False,
    "indian_citizenship_declared": True, "corpus_split_accepted": True, "terms_accepted": True,
}


async def test_prep_runs_exact_8_calls_and_submit_once_sends_continue_and_one_booking_with_zero_extra_calls(tmp_path):
    summary = {"quotaCount": 5, "quotaReleaseTime": ist_clock(-20), "slottime": "04:00 PM",
               "minAmount": 10000, "maxAmount": 49999, "darshanAmount": 500}
    seen = {}
    client = BookingClient(summary, race_capture=lambda o: seen.update(o))
    payload = make_payload()
    await sb.submit_once(
        {**GOOD_CONFIG, "continue_timeout_seconds": 50, "continue_race_count": 3},
        client, str(tmp_path / "attempt.json"), str(tmp_path / "payment.json"), payload, use_ntp=False,
    )
    assert payload["slotName"] == "04:00 PM"
    assert client.calls == [
        "/common/getUserDetail/U1", "/common/isDonorFlag", "/dms/darshansummarySrivaniCurrentDay",
        "/eDonation/trustsandsubtrusts", "/dms/getnoOfPersons/10000", "/dms/validateAmount",
        "/common/getlinkstatus", "/common/banks", "/dms/continue", "/dms/srivaniCurrentDayDarshanBooking",
    ]
    assert client.calls.count("/dms/srivaniCurrentDayDarshanBooking") == 1
    assert seen["per_request_timeout"] == 50
    assert seen["retry_deadline"] - seen["server_now"]() >= 7.0
    assert json.loads((tmp_path / "attempt.json").read_text())["state"] == "success"


async def test_wait_for_release_defaults_to_0ms_lead_and_120s_quota_refresh_updating_dynamic_slottime(capsys):
    await sb.wait_for_release(ist_clock(-5), 0)
    assert "target: release -0 ms." in capsys.readouterr().out

    payload = make_payload(slotName=None)
    state = {"refresh": 0, "prefire": 0}

    class SnapClient:
        async def call(self, method, api_path, body=None, nonce=None, *, timeout=None, no_retry=False):
            assert (method, api_path) == ("POST", "/dms/darshansummarySrivaniCurrentDay")
            state["refresh"] += 1
            return {"quotaCount": 25, "quotaReleaseTime": ist_clock(1), "slottime": "05:00 PM"}

    await sb.wait_for_release(ist_clock(1), 0, payload, SnapClient(), on_pre_fire=lambda: state.update(prefire=state["prefire"] + 1))
    assert state == {"refresh": 1, "prefire": 1}
    assert payload["slotName"] == "05:00 PM"
    assert "120 s to release: fetching live quota snapshot from server..." in capsys.readouterr().out

    fixed = make_payload(slotName="06:00 PM")
    await sb.wait_for_release(ist_clock(1), 0, fixed, SnapClient())
    assert fixed["slotName"] == "06:00 PM"


async def test_wait_for_release_honours_no_quota_refresh_and_custom_refresh_seconds(capsys):
    calls = []

    class SnapClient:
        async def call(self, *a, **k):
            calls.append(a)
            return {"quotaCount": 1}

    await sb.wait_for_release(ist_clock(1), 0, make_payload(), SnapClient(), quota_refresh=False)
    assert calls == []
    await sb.wait_for_release(ist_clock(2), 0, make_payload(), SnapClient(), quota_refresh_seconds=30)
    assert len(calls) == 1
    assert "30 s to release" in capsys.readouterr().out


class PollClient:
    def __init__(self, script):
        self.clock_offset = 0
        self.calls: list[str] = []
        self.script = list(script)

    async def call(self, method, api_path, *a, **k):
        self.calls.append(f"{method} {api_path}")
        step = self.script.pop(0) if len(self.script) > 1 else self.script[0]
        if isinstance(step, BaseException):
            raise step
        return step


async def test_wait_for_release_or_quota_handles_polling_cutoffs_errors_and_stop_when_sold_out():
    assert sb.release_has_passed(ist_clock(5), 0) is False
    assert sb.release_has_passed(ist_clock(5), 10) is True
    cfg = {"quota_wait_interval": 1, "quota_wait_until": "23:59:59"}

    poll = PollClient([RuntimeError("temporary network drop"), {"quotaCount": 0}, {"quotaCount": 2, "slottime": "04:30 PM"}])
    p = {"noOfPersons": 2, "slotName": None}
    assert await sb.wait_for_release_or_quota(poll, p, cfg, engine_ist_day()) is None
    assert p["slotName"] == "04:30 PM"
    assert poll.calls == ["POST /dms/darshansummarySrivaniCurrentDay"] * 3

    ahead = ist_clock(3600)
    ahead_client = PollClient([{"quotaCount": 100, "quotaReleaseTime": ahead}])
    assert await sb.wait_for_release_or_quota(ahead_client, {"noOfPersons": 2}, cfg, engine_ist_day()) == ahead

    with pytest.raises(Exception, match="Session rejected"):
        await sb.wait_for_release_or_quota(PollClient([Exception(SESSION_REJECTED)]), {"noOfPersons": 1}, cfg, engine_ist_day())
    with pytest.raises(BookingError, match="calendar date changed"):
        await sb.wait_for_release_or_quota(ahead_client, {"noOfPersons": 1}, cfg, "1999-01-01")

    sold_out = BookingClient({"quotaCount": 0, "released": 500, "success": 500, "pending": 0, "quotaReleaseTime": ist_clock(-600)})
    with pytest.raises(BookingError, match="already sold out"):
        await sb.prep_before_release({"stop_when_sold_out": True, "quota_wait_until": "23:59:59"}, sold_out, make_payload())


def test_print_quota_snapshot_formats_the_exact_dashboard_monitor_banner(capsys):
    sb.print_quota_snapshot(
        {"quotaCount": 20, "quotaReleaseTime": "09:00:00", "slottime": "04:00 PM", "pending": 2, "success": 478},
        "08-Dec-2026",
    )
    out = capsys.readouterr().out
    line = ("Available Quota for 08-Dec-2026 (Current Day): 20 | Quota Release Time: 09:00:00 | "
            "Reporting Time: 04:00 PM | Payment Pending: 2 | Success: 478")
    assert out == f"{'-' * len(line)}\n{line}\n{'-' * len(line)}\n"


class CountingTransport:
    def __init__(self):
        self.posts = 0

    async def request(self, method, url, headers, body, timeout_ms, opts):
        if url.endswith("/wlpgpayment/iciciPaymentDetails"):
            self.posts += 1
        return HttpResponse(500, {"content-type": "text/plain"}, b"Gateway error")


def stub_browser_start(monkeypatch, cls):
    async def start(self):
        self.browser = SimpleNamespace(is_connected=lambda: True)
        self.context = SimpleNamespace()
        return self

    async def close(self):
        pass

    monkeypatch.setattr(cls, "start", start)
    monkeypatch.setattr(cls, "close", close)


async def test_submit_never_retries_payment_initiation_and_maps_payment_uncertain_to_uncertain_result(monkeypatch, tmp_path):
    stub_browser_start(monkeypatch, CheckoutBrowser)
    transport = CountingTransport()
    summary = {"quotaCount": 5, "quotaReleaseTime": None, "minAmount": 10000, "maxAmount": 49999, "darshanAmount": 500}
    wlpg = BookingClient(summary, gateway="UNION", pg_id=1, transport=transport)
    config = {"payment_gateway": "UNION", "initiate_payment": True, "open_payment_page": True,
              "indian_citizenship_declared": True, "corpus_split_accepted": True, "terms_accepted": True}
    with pytest.raises(UncertainResult):
        await sb.submit_once(config, wlpg, str(tmp_path / "a1.json"), str(tmp_path / "p1.json"), make_payload(), use_ntp=False)
    assert transport.posts == 1, "WLPG payment POST must run at most once"

    stub_browser_start(monkeypatch, RazorpayCheckoutBrowser)

    async def run(self, *a, **k):
        raise PaymentUncertain("Razorpay finalize result is unknown")

    monkeypatch.setattr(RazorpayCheckoutBrowser, "run", run)
    rzp = BookingClient(summary, gateway="HDFC", pg_id=15)
    with pytest.raises(UncertainResult, match="Razorpay finalize result is unknown"):
        await sb.submit(
            {**config, "payment_gateway": "HDFC"}, rzp, str(tmp_path / "a2.json"), str(tmp_path / "p2.json"),
            make_payload(), use_ntp=False,
        )
    assert rzp.calls.count("/dms/srivaniCurrentDayDarshanBooking") == 1


async def test_submit_with_payment_disabled_posts_booking_exactly_once_and_prints_booking_response(tmp_path, capsys):
    client = BookingClient({"quotaCount": 5, "quotaReleaseTime": None, "minAmount": 10000, "maxAmount": 49999, "darshanAmount": 500})
    await sb.submit(GOOD_CONFIG, client, str(tmp_path / "a.json"), str(tmp_path / "p.json"), make_payload(), use_ntp=False)
    out = capsys.readouterr().out
    assert client.calls.count("/dms/srivaniCurrentDayDarshanBooking") == 1
    assert "BOOKING RESPONSE (srivani-response):" in out
    assert "Order ID: ORD-1001" in out
    assert "Payment completion was not observed." in out


async def test_unknown_booking_outcome_raises_uncertain_result_and_keeps_attempt_guard(tmp_path):
    client = BookingClient({"quotaCount": 5, "quotaReleaseTime": None, "minAmount": 10000, "maxAmount": 49999, "darshanAmount": 500}, order_id="")
    with pytest.raises(UncertainResult):
        await sb.submit(GOOD_CONFIG, client, str(tmp_path / "a.json"), str(tmp_path / "p.json"), make_payload(), use_ntp=False)
    attempt = json.loads((tmp_path / "a.json").read_text())
    assert attempt["state"] == "unknown"
    assert client.calls.count("/dms/srivaniCurrentDayDarshanBooking") == 1


def test_booking_outcome_classification():
    assert sb.booking_outcome({"orderId": "X1"}) == "success"
    assert sb.booking_outcome({"message": "FAILED"}) == "failed"
    assert sb.booking_outcome({"message": "FAILED", "orderId": "X1"}) == "unknown"
    assert sb.booking_outcome({"error": "x", "bookingId": "B1"}) == "unknown"
    assert sb.booking_outcome({}) == "unknown"
    assert sb.booking_outcome(None) == "unknown"


class FakeUdp:
    closed = False
    mode = "error"

    def __init__(self, *a, **k):
        FakeUdp.closed = False

    def settimeout(self, _t):
        pass

    def sendto(self, _data, _addr):
        if FakeUdp.mode == "error":
            raise OSError("ENOTFOUND")

    def recvfrom(self, _n):
        # server receive == transmit == now + 0.250 s relative to our clock (client sees ~0 RTT)
        now = time.time() + 0.25 + 2208988800
        sec, frac = int(now), int((now % 1) * 4294967296)
        data = bytearray(48)
        data[32:48] = struct.pack("!IIII", sec, frac, sec, frac)
        return bytes(data), ("x", 123)

    def close(self):
        FakeUdp.closed = True


async def test_ntp_offset_closes_udp_socket_on_error_and_computes_offset(monkeypatch):
    fake_socket_mod = SimpleNamespace(AF_INET=2, SOCK_DGRAM=2, socket=FakeUdp)
    monkeypatch.setattr(sb, "socket", fake_socket_mod)
    FakeUdp.mode = "error"
    with pytest.raises(OSError, match="ENOTFOUND"):
        await sb.ntp_offset("bad.ntp.invalid", 1000)
    assert FakeUdp.closed is True
    FakeUdp.mode = "ok"
    offset = await sb.ntp_offset("pool.example", 1000)
    assert FakeUdp.closed is True
    assert 0.20 < offset < 0.30


async def test_prep_defaults_to_ttd_clock_offset_without_ntp_and_wait_for_release_tracks_updates(monkeypatch, capsys):
    def no_udp(*a, **k):
        raise AssertionError("UDP NTP should not be called by default")

    monkeypatch.setattr(sb, "socket", SimpleNamespace(AF_INET=2, SOCK_DGRAM=2, socket=no_udp))
    client = BookingClient({"quotaCount": 5, "quotaReleaseTime": ist_clock(-20), "slottime": "04:00 PM",
                            "minAmount": 10000, "maxAmount": 49999, "darshanAmount": 500})
    client.clock_offset, client.clock_offset_samples, client.clock_offset_uncertainty_ms = 0.042, 8, 35
    prep = await sb.prep_before_release({"payment_gateway": "UNION", "initiate_payment": False}, client, make_payload())
    assert prep["offset"] == 0.042
    out = capsys.readouterr().out
    assert "Measuring clock offset against TTD booking server (tirupatibalaji.ap.gov.in)..." in out
    assert "TTD server clock offset +42 ms from 8 HTTP Date response(s) (\u00b135 ms) (read-only; system clock unchanged)." in out

    class RefreshClient:
        clock_offset = 0.0
        clock_offset_samples = 8
        clock_offset_uncertainty_ms = 25

        async def call(self, *a, **k):
            self.clock_offset = 0.5
            return {"quotaCount": 10, "quotaReleaseTime": ist_clock(1), "slottime": "04:00 PM"}

    refresh = RefreshClient()
    await sb.wait_for_release(ist_clock(1), 0, make_payload(slotName=None), refresh, 10, True, 120, None, lambda: refresh.clock_offset)
    out = capsys.readouterr().out
    # offset 0 + uncertainty 25 ms + lead 10 ms
    assert "/dms/continue lead replaced (10 ms -> +35 ms local = offset +0 ms + uncertainty 25 ms + lead 10 ms)" in out
    # refined: offset +500 + uncertainty 25 + lead 10
    assert "TTD server clock offset refined to +500 ms (\u00b125 ms). Continue lead replaced with +535 ms" in out
    # lead = offset*1000 + uncertainty + configured lead (measured); configured lead alone otherwise
    assert sb.adjusted_continue_lead_ms(10, 0.2) == 210
    assert sb.adjusted_continue_lead_ms(10, -0.168) == -158
    assert sb.adjusted_continue_lead_ms(0, -0.166, True, 70) == -96
    assert sb.adjusted_continue_lead_ms(10, 0, True) == 10
    assert sb.adjusted_continue_lead_ms(10, 0, False) == 10
    assert sb.adjusted_continue_lead_ms(10, 0, False, 70) == 10


def test_measured_lead_never_reaches_ttd_after_release_within_uncertainty():
    """For any true offset inside [estimate - u, estimate + u], the first /dms/continue
    leaves at or before the release instant on TTD's clock."""
    release = 1_000_000.0  # arbitrary release instant on the local wall clock
    for est_s, unc_ms, lead_ms in [(-0.166, 70, 0), (-0.001, 137, 0), (0.25, 40, 10), (-0.067, 127, 5)]:
        lead = sb.adjusted_continue_lead_ms(lead_ms, est_s, True, unc_ms)
        fire_local = release - lead / 1000  # local clock
        for true_s in (est_s - unc_ms / 1000, est_s, est_s + unc_ms / 1000):
            # TTD clock = local + offset; release on TTD's clock happens at local = release - offset.
            ttd_at_fire = fire_local + true_s
            # TTD's release instant reads `release` on TTD's clock.
            assert ttd_at_fire <= release + 1e-9, (est_s, unc_ms, lead_ms, true_s)
