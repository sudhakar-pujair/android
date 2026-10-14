"""Offline pilgrim proof validation and display tests using synthetic IDs only."""

import contextlib
import copy
from datetime import datetime
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import srivani_booking as booking


PASSPORT = "A1234567"
AADHAAR = "012345678901"


class PilgrimProofTests(unittest.TestCase):
    def setUp(self):
        clock = patch.object(
            booking, "now_ist", return_value=datetime(2026, 10, 8, 12, tzinfo=booking.IST)
        )
        clock.start()
        self.addCleanup(clock.stop)

    def person(self, proof_type=1013, proof_number=PASSPORT, name="Test Passport"):
        return {
            "name": name,
            "age": 30,
            "gender": "M",
            "id_proof_type": proof_type,
            "id_proof_number": proof_number,
        }

    def config(self, *people):
        return {
            "darshan_date": "today",
            "darshan_price_per_person": 500,
            "booking_parameters": {
                "slot_id": 1,
                "channel_type_id": 1,
                "darshan_type_id": 1,
            },
            "pilgrims": list(people) or [self.person()],
        }

    def mixed_payload(self):
        return booking.prepare(self.config(
            self.person(), self.person(1015, AADHAAR, "Test Aadhaar")
        ))

    def test_passport_payload_keeps_1013_and_uppercases_number(self):
        for proof_type in (1013, "1013"):
            with self.subTest(proof_type=proof_type):
                config = self.config(self.person(proof_type, "  ab12cd34  "))
                original = copy.deepcopy(config)
                payload = booking.prepare(config)
                self.assertEqual(payload["darshanBookingPilgrimList"], [{
                    "piligrimName": "Test Passport",
                    "piligrimAge": "30",
                    "piligrimGender": "M",
                    "piligrimIdProofType": 1013,
                    "idProofNumber": "AB12CD34",
                }])
                self.assertIsInstance(payload["darshanBookingPilgrimList"][0]["piligrimIdProofType"], int)
                self.assertEqual(config, original)

    def test_passport_accepts_five_and_fifteen_ascii_alphanumeric_characters(self):
        for number in ("A1234", "B12345678901234"):
            with self.subTest(number=number):
                payload = booking.prepare(self.config(self.person(proof_number=number)))
                self.assertEqual(payload["darshanBookingPilgrimList"][0]["idProofNumber"], number)

    def test_passport_rejects_numbers_outside_captured_length_bounds(self):
        for number in ("A123", "A123456789012345"):
            with self.subTest(number=number), self.assertRaises(booking.BookingError):
                booking.prepare(self.config(self.person(proof_number=number)))

    def test_passport_rejects_non_ascii_and_non_alphanumeric_numbers(self):
        for number in (
            "AB 123", "AB-123", "AB_123", "AB/123", "AB\n123",
            "A\u00e91234", "\uff2112345", "A\u0661\u0662\u0663\u0664\u0665",
        ):
            with self.subTest(number=number), self.assertRaises(booking.BookingError):
                booking.prepare(self.config(self.person(proof_number=number)))

    def test_passport_rejects_missing_nonstring_and_placeholder_numbers(self):
        for number in (None, "", "   ", 123456, True, [PASSPORT], "REPLACE", "<VALUE>"):
            with self.subTest(number=number), self.assertRaises(booking.BookingError):
                booking.prepare(self.config(self.person(proof_number=number)))

    def test_aadhaar_payload_preserves_all_twelve_digits_including_leading_zero(self):
        for proof_type in (1015, "1015"):
            with self.subTest(proof_type=proof_type):
                payload = booking.prepare(self.config(self.person(proof_type, AADHAAR)))
                row = payload["darshanBookingPilgrimList"][0]
                self.assertEqual(row["piligrimIdProofType"], 1015)
                self.assertEqual(row["idProofNumber"], AADHAAR)

    def test_aadhaar_rejects_wrong_lengths_letters_and_unicode_digits(self):
        for number in (
            "12345678901", "1234567890123", "A12345678901", "12345 678901",
            "\u0661" * 12, None, "", 123456789012, True,
        ):
            with self.subTest(number=number), self.assertRaises(booking.BookingError):
                booking.prepare(self.config(self.person(1015, number)))

    def test_unsupported_or_invalid_proof_types_are_not_replaced_by_aadhaar(self):
        for proof_type in (1014, 9999, 0, -1, True, 1013.0, None, "passport"):
            with self.subTest(proof_type=proof_type), self.assertRaises(booking.BookingError):
                booking.prepare(self.config(self.person(proof_type, AADHAAR)))

    def test_mixed_proofs_keep_each_payload_type_number_and_existing_totals(self):
        payload = self.mixed_payload()
        self.assertEqual(
            [(row["piligrimIdProofType"], row["idProofNumber"])
             for row in payload["darshanBookingPilgrimList"]],
            [(1013, PASSPORT), (1015, AADHAAR)],
        )
        self.assertEqual(payload["noOfPersons"], "2")
        self.assertEqual(payload["donationAmount"], 20000)
        self.assertEqual(payload["darshanAmount"], 1000)
        self.assertEqual(payload["totalAmount"], 21000)
        self.assertEqual(payload["darshanDate"], "08-Oct-2026")

    def test_duplicate_passports_are_rejected_after_case_normalization(self):
        with self.assertRaises(booking.BookingError):
            booking.prepare(self.config(
                self.person(proof_number="ab12345", name="First Test"),
                self.person(proof_number="AB12345", name="Second Test"),
            ))

    def test_duplicate_aadhaar_numbers_remain_rejected(self):
        with self.assertRaises(booking.BookingError):
            booking.prepare(self.config(
                self.person(1015, AADHAAR, "First Test"),
                self.person(1015, AADHAAR, "Second Test"),
            ))

    def assert_masked_display(self, output):
        self.assertIn("Passport", output)
        self.assertIn("Aadhaar", output)
        self.assertIn("ID Number", output)
        self.assertIn("****4567", output)
        self.assertIn("********8901", output)
        self.assertNotIn(PASSPORT, output)
        self.assertNotIn(AADHAAR, output)

    def test_preview_masks_both_proof_types_and_labels_integer_and_string_codes(self):
        for stringify in (False, True):
            with self.subTest(stringify=stringify):
                payload = self.mixed_payload()
                if stringify:
                    for row in payload["darshanBookingPilgrimList"]:
                        row["piligrimIdProofType"] = str(row["piligrimIdProofType"])
                output = io.StringIO()
                with contextlib.redirect_stdout(output):
                    booking.print_pilgrims(payload)
                self.assert_masked_display(output.getvalue())

    def test_confirmed_display_masks_both_types_and_handles_server_field_aliases(self):
        rows = [{
            "pilgrimName": "Test Passport",
            "pilgrimAge": "30",
            "pilgrimGender": "M",
            "idProofType": "1013",
            "piligrimIdProofNumber": PASSPORT,
        }, {
            "piligrimName": "Test Aadhaar",
            "piligrimAge": "30",
            "piligrimGender": "M",
            "piligrimIdProofType": 1015,
            "idProofNumber": AADHAAR,
        }]
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            booking.print_confirmed_pilgrims({"details": {"pilgrims": rows}})
        self.assert_masked_display(output.getvalue())

    def test_explicit_reveal_displays_full_ids_in_preview_and_confirmed_rows(self):
        payload = self.mixed_payload()
        for display, data in (
            (booking.print_pilgrims, payload),
            (booking.print_confirmed_pilgrims, {"pilgrims": payload["darshanBookingPilgrimList"]}),
        ):
            with self.subTest(display=display.__name__):
                output = io.StringIO()
                with contextlib.redirect_stdout(output):
                    display(data, reveal_aadhaar=True)
                self.assertIn(PASSPORT, output.getvalue())
                self.assertIn(AADHAAR, output.getvalue())

    def test_offline_main_validates_real_mixed_config_and_supports_both_reveal_flags(self):
        config = self.config(self.person(), self.person(1015, AADHAAR, "Test Aadhaar"))
        with tempfile.TemporaryDirectory() as temporary:
            config_path = Path(temporary) / "synthetic-config.json"
            config_path.write_text(json.dumps(config), encoding="utf-8")
            with patch.object(booking, "login", side_effect=AssertionError("Offline preview attempted login")) as login, \
                 patch.object(booking, "Client", side_effect=AssertionError("Offline preview attempted API access")) as client, \
                 patch.object(booking, "capture_run", side_effect=AssertionError("Offline preview created a capture")) as capture, \
                 patch.object(booking.icici_payment, "CheckoutBrowser", side_effect=AssertionError("Offline preview opened checkout")) as browser:
                for flag in (None, "--show-id-proof", "--show-aadhaar"):
                    with self.subTest(flag=flag):
                        arguments = ["--config", str(config_path)]
                        if flag:
                            arguments.append(flag)
                        output = io.StringIO()
                        with contextlib.redirect_stdout(output):
                            self.assertEqual(booking.main(arguments), 0)
                        self.assertIn("Offline preview only", output.getvalue())
                        if flag:
                            self.assertIn(PASSPORT, output.getvalue())
                            self.assertIn(AADHAAR, output.getvalue())
                        else:
                            self.assert_masked_display(output.getvalue())
                login.assert_not_called()
                client.assert_not_called()
                capture.assert_not_called()
                browser.assert_not_called()
            self.assertEqual(list(Path(temporary).iterdir()), [config_path])


if __name__ == "__main__":
    unittest.main()
