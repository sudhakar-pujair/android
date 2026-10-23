"""Tests for continue_lead_ms in the normal branch: fire /dms/continue before
release to pre-mint the nonce, while the booking POST still waits for release+0.

wait_for_release and the network are mocked so no real timing/network occurs.
"""
import contextlib
import io
import tempfile
from pathlib import Path
import unittest
from unittest.mock import Mock, patch

import srivani_booking as booking


RELEASE_TEXT = "09:03:00"
PAYLOAD = {"noOfPersons": "1", "darshanAmount": 500, "donationAmount": 10000,
           "totalAmount": 10500, "slotName": "04:00 PM"}


class ContinueLeadTests(unittest.TestCase):
    def setUp(self):
        self.output = contextlib.redirect_stdout(io.StringIO())
        self.output.__enter__()
        self.addCleanup(self.output.__exit__, None, None, None)

    def _base_config(self, **extra):
        cfg = {key: True for key in (
            "indian_citizenship_declared", "corpus_split_accepted", "terms_accepted")}
        cfg["initiate_payment"] = False
        cfg["open_payment_page"] = False
        cfg.update(extra)
        return cfg

    def _run(self, config):
        client = Mock()
        client.timeout = 10
        order = {"calls": []}

        # continue_nonce_race mints the nonce on the LEGACY path; the EARLY path
        # uses continue_burst (patched below). client.call handles the quota
        # snapshot + booking POST.
        client.continue_nonce_race = Mock(return_value={"message": "SUCCESS",
                                                        "paymentNonce": "fresh"})

        def fake_call(method, path, body=None, nonce=None):
            order["calls"].append(path)
            if path == "/dms/darshansummarySrivaniCurrentDay":
                return {"slottime": "04:00 PM", "quotaCount": 5}
            if path == booking.BOOKING_PATH:
                return {"orderId": "ORD-1"}
            return {}
        client.call = Mock(side_effect=fake_call)

        self.burst = Mock(return_value={"message": "SUCCESS", "paymentNonce": "fresh"})
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(booking, "prep_before_release",
                          return_value=(RELEASE_TEXT, 0.0,
                                        {"paymentGatewayName": "ICICI", "pgId": 11}, None)), \
             patch.object(booking, "wait_for_release") as waiter, \
             patch.object(booking, "continue_burst", self.burst), \
             patch.object(booking, "print_confirmed_pilgrims"), \
             patch.object(booking, "print_quota_snapshot"):
            attempt = Path(tmp) / "attempt.json"
            payfile = Path(tmp) / "payment.json"
            booking._submit_once(client, config, dict(PAYLOAD), attempt, payfile,
                                 use_ntp=False)
        return client, waiter, order

    def test_early_continue_waits_twice_and_skips_snapshot(self):
        config = self._base_config(continue_lead_ms=1000)
        client, waiter, order = self._run(config)
        # The pre-continue quota snapshot is skipped on the early path.
        self.assertNotIn("/dms/darshansummarySrivaniCurrentDay", order["calls"])
        # continue_burst mints the nonce (not the legacy race); booking fires once.
        self.burst.assert_called_once()
        client.continue_nonce_race.assert_not_called()
        self.assertEqual(order["calls"], [booking.BOOKING_PATH])
        # wait_for_release twice: release-1000ms, then release+0.
        self.assertEqual(waiter.call_count, 2)
        offsets = [c.kwargs.get("fire_after_ms") for c in waiter.call_args_list]
        self.assertEqual(offsets, [-1000.0, 0.0])
        # The burst deadline is the release timestamp and the interval default.
        self.assertEqual(self.burst.call_args.kwargs.get("interval_ms"), 50)

    def test_legacy_path_waits_once_and_takes_snapshot(self):
        config = self._base_config()  # no continue_lead_ms
        client, waiter, order = self._run(config)
        # Legacy path: single wait at +0, and the quota snapshot runs first.
        self.assertEqual(waiter.call_count, 1)
        self.assertEqual(waiter.call_args_list[0].kwargs.get("fire_after_ms"), 0.0)
        self.assertEqual(order["calls"],
                         ["/dms/darshansummarySrivaniCurrentDay", booking.BOOKING_PATH])

    def test_zero_lead_is_legacy(self):
        config = self._base_config(continue_lead_ms=0)
        client, waiter, order = self._run(config)
        self.assertEqual(waiter.call_count, 1)
        self.assertIn("/dms/darshansummarySrivaniCurrentDay", order["calls"])


if __name__ == "__main__":
    unittest.main()
