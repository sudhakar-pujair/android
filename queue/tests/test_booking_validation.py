"""Captured-contract validation and admission failures; no remote traffic."""
import contextlib
from datetime import datetime, timedelta
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
import urllib.error

import srivani_booking as booking


NOW = datetime(2026, 10, 9, 9, 3, tzinfo=booking.IST)
SUMMARY = {"quotaCount": 2, "minAmount": 10000, "maxAmount": 49999,
           "darshanAmount": 500, "slottime": "04:00 PM", "quotaReleaseTime": "09:03:00"}
PAYLOAD = {"noOfPersons": "2", "donationAmount": 20000, "darshanAmount": 1000,
           "totalAmount": 21000, "slotName": None}
CONTEXT = {"userId": 123, **{key: True for key in (
    "enabled", "userAvtive", "accountNonExpired", "accountNonLocked",
    "credentialsNonExpired", "isSmsVerified", "isEmailVerified")}}


class ValidationTests(unittest.TestCase):
    def setUp(self):
        cm = contextlib.redirect_stdout(io.StringIO())
        cm.__enter__()
        self.addCleanup(cm.__exit__, None, None, None)

    def test_verhoeff_known_vectors_and_single_digit_corruption(self):
        self.assertTrue(booking.verhoeff_valid("2363"))
        self.assertFalse(booking.verhoeff_valid("2364"))
        valid = "012345678906"  # Synthetic checksum fixture, not a real identity.
        self.assertTrue(booking.verhoeff_valid(valid))
        for index in range(12):
            invalid = valid[:index] + str((int(valid[index]) + 1) % 10) + valid[index + 1:]
            self.assertFalse(booking.verhoeff_valid(invalid))
        for invalid in ("", "１２３", None, "12x"):
            self.assertFalse(booking.verhoeff_valid(invalid))

    def test_prepare_rejects_invalid_checksum_and_emits_integer_age(self):
        config = {"darshan_price_per_person": 500,
                  "booking_parameters": {"slot_id": 31, "channel_type_id": 100002, "darshan_type_id": 100077},
                  "pilgrims": [{"name": "Fixture", "age": "30", "gender": "M",
                                "id_proof_type": 1015, "id_proof_number": "012345678901"}]}
        with self.assertRaisesRegex(booking.BookingError, "checksum"):
            booking.prepare(config)
        config["pilgrims"][0]["id_proof_number"] = "012345678906"
        result = booking.prepare(config)
        self.assertIs(type(result["darshanBookingPilgrimList"][0]["piligrimAge"]), int)

    def test_profile_country_and_identity(self):
        booking.validate_profile({"userId": 123, "userCountry": "1001"}, "123")
        for data in ({"userId": 123}, {"userId": 123, "userCountry": "1002"},
                     {"userId": 456, "userCountry": "1001"}):
            with self.assertRaises(booking.BookingError):
                booking.validate_profile(data, "123")

    def test_session_context_checks_account_without_exposing_values(self):
        client = Mock(call=Mock(return_value=CONTEXT))
        booking.check_session_context(client, "123")
        client.call.assert_called_once_with("POST", "/user/getUserContext")
        for key in CONTEXT:
            client.call.return_value = {**CONTEXT, key: False, "password": "SECRET"}
            with self.assertRaises(booking.BookingError) as raised:
                booking.check_session_context(client, "123")
            self.assertNotIn("SECRET", str(raised.exception))

    def test_live_slot_replaces_null_or_stale_config_value(self):
        for original in (None, "historic value"):
            payload = {**PAYLOAD, "slotName": original}
            booking.validate_summary(SUMMARY, payload, require_quota=True)
            self.assertEqual(payload["slotName"], "04:00 PM")
        for slot in (None, "", 31):
            with self.assertRaises(booking.BookingError):
                booking.validate_summary({**SUMMARY, "slottime": slot}, dict(PAYLOAD), require_quota=True)

    def test_preparation_accepts_zero_but_admission_requires_enough_quota(self):
        booking.validate_summary({**SUMMARY, "quotaCount": 0}, dict(PAYLOAD), require_quota=False)
        for quota in (0, 1, None, True, -1):
            with self.assertRaises(booking.BookingError):
                booking.validate_summary({**SUMMARY, "quotaCount": quota}, dict(PAYLOAD), require_quota=True)

    def test_refresh_checks_latest_release_price_day_and_quota(self):
        # Note: a missing quotaReleaseTime (None/"") is NO LONGER an error.
        # Like the automation-retry flow, refresh_before_continue then proceeds
        # to fire /dms/continue (inject) immediately, so it is not in this
        # "must raise" set.
        cases = ({"quotaReleaseTime": "09:04:00"},
                 {"quotaCount": 0}, {"darshanAmount": 600}, {"maxAmount": 10000})
        for changes in cases:
            with self.subTest(changes=changes), patch.object(booking, "now_ist", return_value=NOW):
                client = Mock(call=Mock(return_value={**SUMMARY, **changes}))
                with self.assertRaises(booking.BookingError):
                    booking.refresh_before_continue(client, dict(PAYLOAD), NOW.date(), 0)
                client.call.assert_called_once_with("POST", "/dms/darshansummarySrivaniCurrentDay")
        with patch.object(booking, "now_ist", return_value=NOW + timedelta(days=1)):
            with self.assertRaisesRegex(booking.BookingError, "Date changed"):
                booking.refresh_before_continue(Mock(call=Mock(return_value=SUMMARY)), dict(PAYLOAD), NOW.date(), 0)

    def test_submission_refreshes_quota_before_nonce_and_preserves_order(self):
        config = {key: True for key in ("indian_citizenship_declared", "corpus_split_accepted", "terms_accepted")}
        config["initiate_payment"] = False
        for available in (0, 2):
            with tempfile.TemporaryDirectory() as temporary, \
                 patch.object(booking, "now_ist", return_value=NOW), \
                 patch.object(booking, "prep_before_release", return_value=("09:03:00", 0, {}, None)), \
                 patch.object(booking, "wait_for_release"):
                client = Mock(call=Mock(side_effect=[{**SUMMARY, "quotaCount": available},
                    {"message": "SUCCESS", "paymentNonce": "fresh"}, {"orderId": "fixture"}]))
                attempt, payment = Path(temporary) / "attempt.json", Path(temporary) / "payment.json"
                payload = dict(PAYLOAD)
                if available == 0:
                    with self.assertRaisesRegex(booking.BookingError, "Quota is insufficient"):
                        booking.submit_once(client, config, payload, attempt, payment)
                    self.assertFalse(attempt.exists())
                    self.assertEqual(client.call.call_count, 1)
                else:
                    booking.submit_once(client, config, payload, attempt, payment)
                    self.assertEqual([c.args[1] for c in client.call.call_args_list],
                        ["/dms/darshansummarySrivaniCurrentDay", "/dms/continue", booking.BOOKING_PATH])
                    self.assertEqual(client.call.call_args.kwargs["nonce"], "fresh")
                    self.assertEqual(client.call.call_args.args[2]["slotName"], "04:00 PM")
                    self.assertEqual(json.loads(attempt.read_text())["orderId"], "fixture")
                self.assertFalse(payment.exists())

    def test_transport_timeout_and_retry_after(self):
        for delay, expected in (("3", 3), ("120", None), ("invalid", None)):
            transport = Mock()
            err = urllib.error.HTTPError(booking.BASE, 503, "fixture", {"Retry-After": delay}, io.BytesIO())
            response = io.BytesIO(b'{"quotaCount":2}')
            response.headers, response.status = {}, 200
            transport.open.side_effect = [err, response]
            with patch.object(booking.urllib.request, "build_opener", return_value=transport), \
                 patch.object(booking.time, "sleep") as sleep:
                client = booking.Client("fixture", reuse_connections=False)
                self.assertEqual(client.timeout, 120)
                if expected is None:
                    with self.assertRaises(booking.BookingError):
                        client.call("POST", "/dms/darshansummarySrivaniCurrentDay")
                    sleep.assert_not_called()
                    self.assertEqual(transport.open.call_count, 1)
                else:
                    client.call("POST", "/dms/darshansummarySrivaniCurrentDay")
                    sleep.assert_called_once_with(expected)
                    self.assertEqual(transport.open.call_args.kwargs["timeout"], 120)
            err.close()

    def test_rate_limit_and_unknown_post_are_not_retried(self):
        for path, status in (("/dms/continue", 429), ("/dms/continue", 503),
                             ("/wlpgpayment/iciciPaymentDetails", 502), ("/dms/unknown", 502)):
            err = urllib.error.HTTPError(booking.BASE, status, "fixture", {}, io.BytesIO())
            transport = Mock(open=Mock(side_effect=err))
            with patch.object(booking.urllib.request, "build_opener", return_value=transport), \
                 patch.object(booking.time, "sleep") as sleep:
                with self.assertRaises(booking.BookingError):
                    booking.Client("fixture", reuse_connections=False).call("POST", path)
                transport.open.assert_called_once()
                sleep.assert_not_called()
            err.close()
