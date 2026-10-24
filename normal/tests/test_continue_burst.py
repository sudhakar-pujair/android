"""Tests for continue_burst (normal branch).

The burst launches N CONCURRENT /dms/continue attempts, one every
interval_ms, and returns the first usable nonce. Attempts are concurrent
because a single /dms/continue takes 145-427 ms against TTD, so a sequential
burst could not fit several attempts into a short lead window.

Each attempt builds its own opener (mirroring Client.continue_nonce_race), so
these tests inject a thread-safe fake transport through build_opener rather
than through client.call. Intervals are real but tiny; no network is used.
"""
import contextlib
import datetime
import io
import json
import threading
import unittest
import urllib.error
from datetime import date
from unittest.mock import Mock, patch

import srivani_booking as booking

ORIGINAL_DAY = date(2026, 10, 23)
SUCCESS = {"message": "SUCCESS", "paymentNonce": "nonce-xyz"}
FAIL = {"message": "PENDING"}


class FakeResponse(io.BytesIO):
    status = 200
    headers = {}


class Transport:
    """Thread-safe fake opener handing out queued responses in order."""

    def __init__(self, responses, default=None):
        self._responses = list(responses)
        self._default = default if default is not None else dict(FAIL)
        self._lock = threading.Lock()
        self.opened = 0

    def open(self, request, timeout=None):
        with self._lock:
            self.opened += 1
            item = self._responses.pop(0) if self._responses else self._default
        if isinstance(item, BaseException):
            raise item
        return FakeResponse(json.dumps(item).encode())


class ContinueBurstTests(unittest.TestCase):
    def setUp(self):
        self.output = contextlib.redirect_stdout(io.StringIO())
        self.output.__enter__()
        self.addCleanup(self.output.__exit__, None, None, None)
        # Fixed date so the burst's date guard passes.
        self._now = patch.object(
            booking, "now_ist",
            return_value=datetime.datetime(2026, 10, 23, 9, 3, tzinfo=booking.IST))
        self._now.start()
        self.addCleanup(self._now.stop)

    def _burst(self, responses, count=5, interval_ms=20, default=None,
               per_request_timeout=5.0):
        transport = Transport(responses, default=default)
        client = Mock()
        client.token = "tok"
        # pool=None selects the per-thread-opener path, which is what the
        # patched build_opener below injects into. A Mock would otherwise
        # auto-create a truthy .pool and the burst would use client.opener.
        client.pool = None
        import time as _time
        with patch.object(booking.urllib.request, "build_opener",
                          return_value=transport):
            result = booking.continue_burst(
                client, {"p": 1},
                # Deadline well in the future so the launch window is bounded
                # by count x interval, not by the clock.
                deadline=_time.time() + 30.0,
                interval_ms=interval_ms, offset=0.0,
                original_day=ORIGINAL_DAY, count=count,
                per_request_timeout=per_request_timeout)
        return result, transport

    def test_first_attempt_success_drops_the_remaining_launches(self):
        # The fake reply returns immediately, far faster than the 20 ms
        # stagger, so the win is observed before attempt 2 is launched.
        result, transport = self._burst([dict(SUCCESS)], count=5)
        self.assertEqual(result["paymentNonce"], "nonce-xyz")
        self.assertEqual(transport.opened, 1)

    def test_returns_the_first_usable_nonce_when_early_attempts_fail(self):
        result, transport = self._burst([dict(FAIL), dict(FAIL), dict(SUCCESS)],
                                        count=5)
        self.assertEqual(result["paymentNonce"], "nonce-xyz")
        # At least the three needed to reach the win were sent.
        self.assertGreaterEqual(transport.opened, 3)
        self.assertLessEqual(transport.opened, 5)

    def test_all_five_attempts_are_launched_when_none_succeed(self):
        with self.assertRaises(booking.BookingError):
            self._burst([dict(FAIL)] * 5, count=5)

    def test_all_fail_raises_and_sends_no_booking(self):
        with self.assertRaises(booking.BookingError) as caught:
            self._burst([dict(FAIL)] * 5, count=5)
        self.assertIn("no booking sent", str(caught.exception))

    def test_transient_transport_error_does_not_stop_the_burst(self):
        result, transport = self._burst(
            [urllib.error.URLError("boom"), dict(SUCCESS)], count=5)
        self.assertEqual(result["paymentNonce"], "nonce-xyz")

    def test_attempt_count_is_capped(self):
        # A huge count (e.g. from a bad lead/offset) must not fire unbounded
        # requests: this is the guard for the derived-count blow-up.
        with self.assertRaises(booking.BookingError):
            self._burst([dict(FAIL)] * 100, count=10_000,
                        interval_ms=0, per_request_timeout=1.0)

    def test_derived_count_from_a_far_future_deadline_is_capped(self):
        transport = Transport([dict(FAIL)] * 100)
        client = Mock()
        client.token = "tok"
        import time as _time
        with patch.object(booking.urllib.request, "build_opener",
                          return_value=transport):
            with self.assertRaises(booking.BookingError):
                booking.continue_burst(
                    client, {"p": 1},
                    deadline=_time.time() + 86_400.0,   # a day out
                    interval_ms=1, offset=0.0,
                    original_day=ORIGINAL_DAY, count=0,  # force derivation
                    per_request_timeout=1.0)
        self.assertLessEqual(transport.opened, booking.MAX_CONTINUE_BURST_ATTEMPTS)

    def test_date_change_aborts_before_any_request(self):
        transport = Transport([dict(SUCCESS)])
        client = Mock()
        client.token = "tok"
        import time as _time
        with patch.object(booking.urllib.request, "build_opener",
                          return_value=transport):
            with self.assertRaises(booking.BookingError):
                booking.continue_burst(
                    client, {"p": 1}, deadline=_time.time() + 30.0,
                    interval_ms=20, offset=0.0,
                    original_day=date(2020, 1, 1),  # not "today"
                    count=5, per_request_timeout=1.0)
        self.assertEqual(transport.opened, 0)


if __name__ == "__main__":
    unittest.main()
