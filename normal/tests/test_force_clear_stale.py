"""Tests for --force-clear-stale: clear a leftover UNCERTAIN attempt marker so a
fresh booking can proceed. Opt-in only; never clears success or when a payment
file exists. The uncertain marker is moved to log/, not deleted.
"""
import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path

import srivani_booking as booking


UNCERTAIN = {"created_at": "fixture",
             "state": "submission_may_have_been_sent_check_response_and_TTD_history"}


class ForceClearStaleTests(unittest.TestCase):
    def setUp(self):
        self.output = contextlib.redirect_stdout(io.StringIO())
        self.output.__enter__()
        self.addCleanup(self.output.__exit__, None, None, None)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.attempt = self.root / "attempt.json"
        self.payment = self.root / "payment.json"

    def _write(self, path, data):
        path.write_text(json.dumps(data), encoding="utf-8")

    def _archives(self):
        log = self.root / "log"
        return sorted(log.glob("*.json")) if log.exists() else []

    def test_uncertain_blocks_without_flag(self):
        self._write(self.attempt, UNCERTAIN)
        with self.assertRaisesRegex(booking.BookingError, "Attempt already exists"):
            booking.prepare_submission_files(self.attempt, self.payment)
        # Marker is retained (not cleared) when the flag is off.
        self.assertTrue(self.attempt.exists())

    def test_uncertain_cleared_with_flag(self):
        self._write(self.attempt, UNCERTAIN)
        booking.prepare_submission_files(self.attempt, self.payment,
                                         force_clear_stale=True)
        # The active marker is gone (so a fresh run proceeds) ...
        self.assertFalse(self.attempt.exists())
        # ... and it was MOVED to log/ with a 'forced-' prefix, not deleted.
        archives = self._archives()
        self.assertEqual(len(archives), 1)
        self.assertTrue(archives[0].name.startswith("forced-"))

    def test_payment_present_still_blocks_even_with_flag(self):
        self._write(self.attempt, UNCERTAIN)
        self._write(self.payment, {"state": "payment_may_have_been_sent"})
        with self.assertRaises(booking.BookingError):
            booking.prepare_submission_files(self.attempt, self.payment,
                                             force_clear_stale=True)
        self.assertTrue(self.attempt.exists())  # not cleared

    def test_success_is_never_force_cleared(self):
        self._write(self.attempt, {"state": "success", "orderId": "ORD-1"})
        # Success archives through the normal path (no payment here), not the
        # forced path; force_clear_stale must not fire for a success.
        booking.prepare_submission_files(self.attempt, self.payment,
                                         force_clear_stale=True)
        archives = self._archives()
        self.assertEqual(len(archives), 1)
        # Archived as a normal success record, NOT a 'forced-' clear.
        self.assertFalse(archives[0].name.startswith("forced-"))


if __name__ == "__main__":
    unittest.main()
