"""Tests for continue_burst (normal branch): fire /dms/continue every N ms in
the lead window, STOP on the first usable nonce (drop remaining), and give up at
the release deadline. Network and sleep are mocked -- no real timing/requests.
"""
import contextlib
import io
import unittest
from datetime import date
from unittest.mock import Mock, patch

import srivani_booking as booking


ORIGINAL_DAY = date(2026, 10, 23)
SUCCESS = {"message": "SUCCESS", "paymentNonce": "nonce-xyz"}
FAIL = {"message": "PENDING"}


class ContinueBurstTests(unittest.TestCase):
    def setUp(self):
        self.output = contextlib.redirect_stdout(io.StringIO())
        self.output.__enter__()
        self.addCleanup(self.output.__exit__, None, None, None)
        # offset 0; now_ist fixed to ORIGINAL_DAY so the date guard passes.
        self._now = patch.object(booking, "now_ist",
                                 return_value=__import__("datetime").datetime(
                                     2026, 10, 23, 9, 3, tzinfo=booking.IST))
        self._now.start()
        self.addCleanup(self._now.stop)
        self._sleep = patch.object(booking.time, "sleep")
        self.sleep = self._sleep.start()
        self.addCleanup(self._sleep.stop)

    def _client(self, responses):
        c = Mock()
        c.call = Mock(side_effect=responses)
        return c

    def test_stops_on_first_success_and_drops_remaining(self):
        # 3rd attempt succeeds; no further calls should be made after it.
        c = self._client([dict(FAIL), dict(FAIL), dict(SUCCESS), dict(SUCCESS)])
        # Deadline far in the future so the loop is bounded only by success.
        with patch.object(booking.time, "time", return_value=1000.0):
            result = booking.continue_burst(c, {"p": 1}, deadline=1_000_000.0,
                                            interval_ms=50, offset=0.0,
                                            original_day=ORIGINAL_DAY)
        self.assertEqual(result["paymentNonce"], "nonce-xyz")
        # Exactly 3 calls: two fails then the win; the 4th is dropped.
        self.assertEqual(c.call.call_count, 3)

    def test_first_attempt_success_makes_no_further_calls(self):
        c = self._client([dict(SUCCESS), dict(SUCCESS)])
        with patch.object(booking.time, "time", return_value=1000.0):
            result = booking.continue_burst(c, {"p": 1}, deadline=1_000_000.0,
                                            interval_ms=50, offset=0.0,
                                            original_day=ORIGINAL_DAY)
        self.assertEqual(result["paymentNonce"], "nonce-xyz")
        self.assertEqual(c.call.call_count, 1)
        self.sleep.assert_not_called()  # won immediately, no inter-slot sleep

    def test_all_fail_before_deadline_raises(self):
        # Every attempt fails; clock advances past the deadline so it gives up.
        times = iter([1000.0, 1000.0, 1000.05, 1000.05, 1000.10, 1000.10,
                      1000.15, 1000.15, 2000.0, 2000.0, 2000.0, 2000.0])
        c = self._client([dict(FAIL)] * 50)
        with patch.object(booking.time, "time", side_effect=lambda: next(times)):
            with self.assertRaises(booking.BookingError):
                booking.continue_burst(c, {"p": 1}, deadline=1000.20,
                                       interval_ms=50, offset=0.0,
                                       original_day=ORIGINAL_DAY)
        # At least one attempt was made before giving up.
        self.assertGreaterEqual(c.call.call_count, 1)

    def test_transient_error_does_not_stop_the_burst(self):
        # A failed attempt (UncertainResult) is swallowed; the next slot wins.
        c = self._client([booking.UncertainResult("x"), dict(SUCCESS)])
        with patch.object(booking.time, "time", return_value=1000.0):
            result = booking.continue_burst(c, {"p": 1}, deadline=1_000_000.0,
                                            interval_ms=50, offset=0.0,
                                            original_day=ORIGINAL_DAY)
        self.assertEqual(result["paymentNonce"], "nonce-xyz")
        self.assertEqual(c.call.call_count, 2)


if __name__ == "__main__":
    unittest.main()
