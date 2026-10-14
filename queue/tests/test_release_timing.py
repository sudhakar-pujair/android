"""Deterministic release timing tests; no real waits or remote requests."""

import contextlib
from datetime import datetime, timedelta
import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

import srivani_booking as booking


RELEASE = datetime(2026, 10, 8, 9, 3, tzinfo=booking.IST)
RELEASE_TEXT = "09:03:00"


class FakeClock:
    """Progress on clock reads so the final busy-spin stays deterministic."""

    def __init__(self, start, jump_on_sleep=None):
        self.current = start
        self.jump_on_sleep = jump_on_sleep
        self.reads = 0
        self.sleeps = []

    def time(self):
        self.reads += 1
        if self.reads > 50000:
            raise AssertionError("Release wait did not finish on the fake clock.")
        self.current += timedelta(microseconds=10)
        return self.current.timestamp()

    def now_ist(self):
        return self.current

    def sleep(self, seconds):
        if seconds < 0:
            raise AssertionError("Release wait requested a negative sleep.")
        self.sleeps.append(seconds)
        if self.jump_on_sleep is not None:
            self.current = self.jump_on_sleep
            self.jump_on_sleep = None
        else:
            self.current += timedelta(seconds=seconds)


class TimestampedOutput(io.StringIO):
    def __init__(self, clock, interactive=False):
        super().__init__()
        self.clock = clock
        self.interactive = interactive
        self.writes = []

    def isatty(self):
        return self.interactive

    def write(self, value):
        if value:
            self.writes.append((self.clock.current, value))
        return super().write(value)


class ReleaseTimingTests(unittest.TestCase):
    @contextlib.contextmanager
    def clock_context(self, clock, output):
        with patch.object(booking.time, "time", side_effect=clock.time), \
             patch.object(booking.time, "sleep", side_effect=clock.sleep), \
             patch.object(booking, "now_ist", side_effect=clock.now_ist), \
             patch.object(booking, "ntp_offset", side_effect=AssertionError("Unexpected NTP request")) as ntp, \
             contextlib.redirect_stdout(output):
            yield
            ntp.assert_not_called()

    def run_wait(self, clock, offset=0.0, client=None, interactive=False, **arguments):
        if client is None:
            client = Mock(clock_offset=None)
        client.call.side_effect = AssertionError("Pre-fetched release wait attempted an API request")
        output = TimestampedOutput(clock, interactive)
        with self.clock_context(clock, output):
            booking.wait_for_release(
                client, RELEASE.date(), release=RELEASE_TEXT, offset=offset, **arguments
            )
        client.call.assert_not_called()
        return output

    def assert_at_target(self, clock, target):
        # Clock reads advance by 10 us; allow one extra read for float rounding.
        self.assertGreaterEqual(clock.current, target)
        self.assertLessEqual(clock.current - target, timedelta(microseconds=20))

    def test_default_returns_at_release(self):
        clock = FakeClock(RELEASE - timedelta(milliseconds=10))
        output = self.run_wait(clock)
        self.assert_at_target(clock, RELEASE)
        self.assertIn("Quota refresh target: release +0 ms.", output.getvalue())
        self.assertTrue(clock.sleeps)

    def test_prefetched_release_and_offset_do_not_fetch_summary_or_probe_clock(self):
        clock = FakeClock(RELEASE - timedelta(milliseconds=10))
        client = Mock(clock_offset=120.0)
        self.run_wait(clock, offset=0.0, client=client)
        self.assert_at_target(clock, RELEASE)
        client.call.assert_not_called()

    def test_positive_and_negative_server_offsets_shift_local_start_correctly(self):
        for offset in (2.0, -2.0):
            with self.subTest(offset=offset):
                local_release = RELEASE - timedelta(seconds=offset)
                clock = FakeClock(local_release - timedelta(milliseconds=10))
                self.run_wait(clock, offset=offset)
                self.assert_at_target(clock, local_release)
                adjusted = clock.current + timedelta(seconds=offset)
                self.assertGreaterEqual(adjusted, RELEASE)

    def test_missing_explicit_offset_uses_previously_observed_client_offset(self):
        offset = 1.25
        local_release = RELEASE - timedelta(seconds=offset)
        clock = FakeClock(local_release - timedelta(milliseconds=10))
        self.run_wait(clock, offset=None, client=Mock(clock_offset=offset))
        self.assert_at_target(clock, local_release)

    def test_late_start_returns_immediately_without_sleeping(self):
        start = RELEASE + timedelta(seconds=5)
        clock = FakeClock(start)
        self.run_wait(clock)
        self.assertEqual(clock.sleeps, [])
        self.assertEqual(clock.reads, 1)
        self.assertEqual(clock.current, start + timedelta(microseconds=10))

    def test_explicit_signed_adjustments_keep_their_existing_semantics(self):
        for adjustment in (-1.0, 0.0, 1.0, 3.0):
            with self.subTest(adjustment=adjustment):
                target = RELEASE + timedelta(milliseconds=adjustment)
                clock = FakeClock(target - timedelta(milliseconds=10))
                self.run_wait(clock, fire_after_ms=adjustment)
                self.assert_at_target(clock, target)

    def test_calendar_rollover_during_wait_stops_before_returning(self):
        clock = FakeClock(
            RELEASE - timedelta(seconds=3), jump_on_sleep=RELEASE + timedelta(days=1)
        )
        client = Mock(clock_offset=0.0)
        client.call.side_effect = AssertionError("Rollover wait attempted an API request")
        output = TimestampedOutput(clock)
        with self.clock_context(clock, output), self.assertRaises(booking.BookingError):
            booking.wait_for_release(client, RELEASE.date(), release=RELEASE_TEXT, offset=0.0)
        self.assertTrue(clock.sleeps)
        self.assertEqual(clock.current.date(), RELEASE.date() + timedelta(days=1))
        client.call.assert_not_called()

    def test_successful_wait_writes_no_console_output_at_or_after_deadline(self):
        target = RELEASE
        for interactive in (False, True):
            with self.subTest(interactive=interactive):
                clock = FakeClock(RELEASE - timedelta(milliseconds=10))
                output = self.run_wait(clock, interactive=interactive)
                self.assertTrue(output.writes)
                self.assertTrue(all(written_at < target for written_at, _ in output.writes))
                self.assert_at_target(clock, target)

    def test_submission_sends_continue_at_default_target_before_any_booking(self):
        clock = FakeClock(RELEASE - timedelta(milliseconds=10))
        output = TimestampedOutput(clock)
        call_times = []
        client = Mock(clock_offset=0.0)

        def continue_not_ready(*arguments, **keywords):
            call_times.append(clock.current)
            self.assertEqual(arguments, ("POST", "/dms/continue"))
            self.assertEqual(keywords, {})
            return {"message": "NOT_READY"}

        client.call.side_effect = continue_not_ready
        config = {
            "indian_citizenship_declared": True,
            "corpus_split_accepted": True,
            "terms_accepted": True,
        }
        payload = {"noOfPersons": "1", "darshanAmount": 500, "donationAmount": 10000,
                   "totalAmount": 10500}
        with tempfile.TemporaryDirectory() as temporary:
            attempt = Path(temporary) / "attempt.json"
            payment = Path(temporary) / "payment.json"
            with self.clock_context(clock, output), \
                 patch.object(booking, "prep_before_release", return_value=(
                     RELEASE_TEXT, 0.0, {"paymentGatewayName": "ICICI", "pgId": 11}, None
                 )) as prep, \
                 patch.object(booking, "refresh_before_continue") as refresh, \
                 patch.object(booking, "create_private_json", side_effect=AssertionError("Unexpected booking marker")) as marker, \
                 patch.object(booking.icici_payment, "CheckoutBrowser", side_effect=AssertionError("Unexpected checkout")) as browser, \
                 self.assertRaises(booking.BookingError):
                booking._submit_once(client, config, payload, attempt, payment, use_ntp=False)
            prep.assert_called_once_with(client, config, payload, use_ntp=False, ntp_server=None)
            refresh.assert_called_once_with(client, payload, RELEASE.date(), 0.0)
            client.call.assert_called_once_with("POST", "/dms/continue")
            marker.assert_not_called()
            browser.assert_not_called()
            self.assertEqual(len(call_times), 1)
            self.assert_at_target(clock, RELEASE)
            self.assertEqual(call_times[0], clock.current)
            self.assertFalse(attempt.exists())
            self.assertFalse(payment.exists())
            self.assertEqual(list(Path(temporary).iterdir()), [])


if __name__ == "__main__":
    unittest.main()
