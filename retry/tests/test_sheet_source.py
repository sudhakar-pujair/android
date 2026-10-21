import contextlib
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

import sheet_source as sheets
import srivani_booking as booking

CSV = '''name,age,gender,id_proof_type,id_proof_number,Age Calculator
Example Person,35,Female,Passport,P1234567,35
,,,,,2026
Username,Password,UPI ID
sheet@example.invalid,sheet-secret,test@bank
'''
PERSON = {"name": "Example Person", "age": 35, "gender": "F",
          "id_proof_type": 1013, "id_proof_number": "P1234567"}
PAYLOAD = {"darshanDate": "2026-10-12", "noOfPersons": "1", "slotName": "04:00 PM",
           "slotId": 31, "donationAmount": 10000, "darshanAmount": 500, "totalAmount": 10500,
           "userId": None, "pilgrims": [PERSON]}


class SheetSourceTests(unittest.TestCase):
    def test_two_blocks_ignore_extra_columns_and_template_rows(self):
        with patch.object(sheets, "fetch_csv", return_value=CSV):
            data = sheets.load_sheet("mock")
        self.assertEqual(data, {"pilgrims": [PERSON], "username": "sheet@example.invalid",
                                "password": "sheet-secret", "upi_vpa": "test@bank"})

    def test_credentials_block_reads_payment_gateway_when_present(self):
        rows = sheets._rows("Username,Password,UPI ID,payment_gateway\n"
                            "sheet@example.invalid,sheet-secret,test@bank,UNION\n")
        creds = sheets.parse_credentials(rows)
        self.assertEqual(creds["payment_gateway"], "UNION")

    def test_credentials_block_omits_payment_gateway_when_absent(self):
        rows = sheets._rows("Username,Password,UPI ID\n"
                            "sheet@example.invalid,sheet-secret,test@bank\n")
        self.assertNotIn("payment_gateway", sheets.parse_credentials(rows))

    def test_one_to_four_pilgrims_and_optional_credentials(self):
        for count in range(1, 5):
            text = CSV.splitlines()[0] + "\n" + "\n".join([CSV.splitlines()[1]] * count)
            with self.subTest(count=count), patch.object(sheets, "fetch_csv", return_value=text):
                self.assertEqual(sheets.load_sheet("mock"), {"pilgrims": [PERSON] * count})
        text += "\n" + CSV.splitlines()[1]
        with patch.object(sheets, "fetch_csv", return_value=text), self.assertRaises(sheets.SheetError):
            sheets.load_sheet("mock")

    def test_invalid_rows_or_empty_sheet_are_rejected(self):
        for text in ("", "not,a,sheet", CSV.replace(",35,Female", ",bad,Female"),
                     CSV.replace("Female", "unknown"), CSV.replace("Passport", "unknown")):
            with self.subTest(text=text), patch.object(sheets, "fetch_csv", return_value=text), \
                    self.assertRaises(sheets.SheetError):
                sheets.load_sheet("mock")

    def test_load_usernames_pairs_columns(self):
        # Header row + three accounts (one with an empty Column B), a blank
        # Column-A row (skipped). No UPI is read from the Usernames tab anymore.
        csv_text = ("Username,Password,UPI ID\n"
                    "a@x.com,p1\n"
                    "b@x.com,\n"
                    ",ignored\n"
                    "c@x.com,p3\n"
                    "\n\n"
                    ",,upi@bank\n")
        with patch.object(sheets, "fetch_csv", return_value=csv_text) as fetch:
            data = sheets.load_usernames("test-doc")
        self.assertEqual(data, {"accounts": [
            {"username": "a@x.com", "password": "p1"},
            {"username": "b@x.com", "password": ""},
            {"username": "c@x.com", "password": "p3"},
        ]})
        self.assertNotIn("upi_vpa", data)
        # Built the by-name gviz URL for the literal "Usernames" tab.
        self.assertTrue(fetch.call_args.args[0].endswith("sheet=Usernames"))

    def test_load_usernames_empty_sheet(self):
        short = "Username,Password\na@x.com,p1\n"
        with patch.object(sheets, "fetch_csv", return_value=short):
            data = sheets.load_usernames("test-doc")
        self.assertEqual(data, {"accounts": [{"username": "a@x.com", "password": "p1"}]})
        self.assertNotIn("upi_vpa", data)
        with patch.object(sheets, "fetch_csv", return_value=""):
            empty = sheets.load_usernames("test-doc")
        self.assertEqual(empty, {"accounts": []})

    def test_extract_upi_finds_label_row(self):
        base = [["name", "age", "gender", "id_proof_type", "id_proof_number"],
                ["Example Person", "35", "Female", "Passport", "P1234567"]]
        # Column A "UPI ID" -> value in column B.
        self.assertEqual(sheets.extract_upi(base + [["UPI ID", "foo@kotak"]]), "foo@kotak")
        # Label normalization: "upi id" and "UPIID" and "UPI" all match.
        self.assertEqual(sheets.extract_upi([["upi id", "a@b"]]), "a@b")
        self.assertEqual(sheets.extract_upi([["UPIID", "a@b"]]), "a@b")
        self.assertEqual(sheets.extract_upi([["UPI", "a@b"]]), "a@b")
        # Empty value cell -> None.
        self.assertIsNone(sheets.extract_upi(base + [["UPI ID", ""]]))
        self.assertIsNone(sheets.extract_upi(base + [["UPI ID"]]))
        # No label row -> None.
        self.assertIsNone(sheets.extract_upi(base))
        # Label not anchored to column A is ignored (only column A is scanned).
        self.assertIsNone(sheets.extract_upi([["", "UPI ID", "x@y"]]))

    def test_load_sheet_reads_upi_from_booking_tab(self):
        # Booking tab: header + one pilgrim + blank row + a trailing UPI ID
        # label row (gviz trims trailing empties, so no fixed index).
        text = (CSV.splitlines()[0] + "\n"
                + CSV.splitlines()[1] + "\n"
                + ",,,,,\n"
                + "UPI ID,pay@kotak\n")
        with patch.object(sheets, "fetch_csv", return_value=text):
            data = sheets.load_sheet("mock")
        self.assertEqual(data["pilgrims"], [PERSON])
        self.assertEqual(data["upi_vpa"], "pay@kotak")

    def test_new_sheet_header_and_legacy_header_both_parse(self):
        # The new standard sheet uses "ID Proof" / "ID Number" (not the older
        # "ID Proof Type"). Both header spellings must parse (additive alias).
        new_header = ("Name,Age,Gender,ID Proof,ID Number,Age Calculator\n"
                      "A DAMODHARAN,41,Male,Aadhaar Card,940865264798,1985\n"
                      "S N BALAJI,44,Male,Aadhaar Card,316247147316,1982\n"
                      "MAHANTESH M PATIL,44,Male,Aadhaar Card,902490198889,1982\n"
                      ",,Female,Aadhaar Card,,\n"
                      "UPI ID,,,,,\n")
        pilgrims = sheets.parse_pilgrims(sheets._rows(new_header))
        self.assertEqual([p["name"] for p in pilgrims],
                         ["A DAMODHARAN", "S N BALAJI", "MAHANTESH M PATIL"])
        self.assertTrue(all(p["id_proof_type"] == 1015 for p in pilgrims))
        # Legacy "ID Proof Type" header still parses (no regression).
        legacy = ("name,age,gender,ID Proof Type,ID Number,Age Calculator\n"
                  "Example Person,35,Female,Passport,P1234567,35\n")
        self.assertEqual(sheets.parse_pilgrims(sheets._rows(legacy)), [PERSON])

    def test_tab_selection_and_legacy_fallback(self):
        config = {"sheet": {"doc": "test-doc", "default_tab": "A1", "tabs": {"A1": 0, "A2": 12}},
                  "pilgrims_sheet_csv": "https://docs.google.com/spreadsheets/d/legacy/export?format=csv"}
        self.assertTrue(sheets.resolve_tab_url(config, "A2").endswith("gid=12"))
        self.assertTrue(sheets.resolve_tab_url(config, None).endswith("gid=0"))
        del config["sheet"]["default_tab"]
        self.assertEqual(sheets.resolve_tab_url(config, None), config["pilgrims_sheet_csv"])
        self.assertIsNone(sheets.resolve_tab_url({}, None))

    def test_by_name_encodes_visible_tab_name(self):
        config = {"sheet": {"doc": "test-doc", "by_name": True, "default_tab": "A1"}}
        self.assertTrue(sheets.resolve_tab_url(config, "Family & Friends").endswith("sheet=Family%20%26%20Friends"))

    def test_unknown_tab_requires_configuration(self):
        for config in ({}, {"sheet": {"doc": "doc", "tabs": {"A1": 0}}}):
            with self.subTest(config=config), self.assertRaises(sheets.SheetError):
                sheets.resolve_tab_url(config, "missing")

    def test_fetch_rejects_non_google_url_before_network(self):
        with patch.object(sheets.urllib.request, "urlopen") as fetch, self.assertRaises(sheets.SheetError):
            sheets.fetch_csv("https://example.invalid/export?format=csv")
        fetch.assert_not_called()

    def test_fetch_decodes_bom_and_bounds_download(self):
        response = Mock(status=200)
        response.read.return_value = b"\xef\xbb\xbf" + CSV.encode()
        manager = Mock(__enter__=Mock(return_value=response), __exit__=Mock(return_value=False))
        with patch.object(sheets.urllib.request, "urlopen", return_value=manager) as fetch:
            text = sheets.fetch_csv(sheets.export_url("test-doc", 0), timeout=7)
        self.assertEqual(text, CSV)
        self.assertEqual(fetch.call_args.kwargs["timeout"], 7)
        response.read.assert_called_once_with(sheets.MAX_CSV_BYTES + 1)


class SheetBookingTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.config = {"username": "json@example.invalid", "password": "json-secret",
                       "sheet": {"doc": "test-doc", "default_tab": "A1", "tabs": {"A1": 0, "A2": 12}},
                       "pilgrims": [{"name": "Old JSON pilgrim"}],
                       "payment_gateway": "UNION", "inject_position": 10,
                       "continue_race_count": 3, "continue_timeout_seconds": 4}
        self.path = self.root / "config.json"
        self.output = io.StringIO()
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(contextlib.redirect_stdout(self.output))
        self.stack.enter_context(contextlib.redirect_stderr(self.output))
        self.stack.enter_context(patch.dict(os.environ, {}, clear=True))
        self.fetch = self.stack.enter_context(patch.object(sheets, "fetch_csv", return_value=CSV))
        self.prepare = self.stack.enter_context(patch.object(booking, "prepare", return_value=dict(PAYLOAD)))
        self.stack.enter_context(patch.object(booking, "print_pilgrims"))
        self.login = self.stack.enter_context(patch.object(booking, "login", return_value=("token", "user")))
        self.stack.enter_context(patch.object(booking, "Client"))
        self.stack.enter_context(patch.object(booking, "report_release"))
        self.submit = self.stack.enter_context(patch.object(booking, "submit_once"))
        self.stack.enter_context(patch.object(booking, "prepare_submission_files"))
        if hasattr(booking, "check_session_context"):
            self.stack.enter_context(patch.object(booking, "check_session_context"))

    def run_main(self, *args):
        self.path.write_text(json.dumps(self.config))
        return booking.main(["--config", str(self.path), "--no-capture", *args])

    def test_preview_loads_selected_tab_once_before_validation(self):
        self.assertEqual(self.run_main("--tab", "A2"), 0)
        self.fetch.assert_called_once()
        self.assertTrue(self.fetch.call_args.args[0].endswith("gid=12"))
        merged = self.prepare.call_args.args[0]
        self.assertEqual(merged["pilgrims"], [PERSON])
        # Booking tabs now provide ONLY the pilgrim table: username/password/
        # upi_vpa/payment_gateway are no longer injected from the sheet.
        self.assertNotIn("sheet-secret", merged.values())
        self.assertEqual(merged.get("payment_gateway"), "UNION")  # from JSON config
        self.login.assert_not_called()
        self.submit.assert_not_called()
        self.assertIn("Sheet preview only", self.output.getvalue())
        self.assertNotIn("sheet-secret", self.output.getvalue())

    def test_json_credentials_reach_login_when_tab_has_none(self):
        # The booking tab no longer supplies credentials; login receives the
        # JSON config values (env still overrides them, see below).
        self.assertEqual(self.run_main("--when"), 0)
        self.assertEqual(self.login.call_args.args[:2], ("json@example.invalid", "json-secret"))

    def test_environment_credentials_still_take_precedence(self):
        with patch.dict(os.environ, {"TTD_USERNAME": "env@example.invalid", "TTD_PASSWORD": "env-secret"}):
            self.assertEqual(self.run_main("--when"), 0)
        self.assertEqual(self.login.call_args.args[:2], ("env@example.invalid", "env-secret"))

    def test_missing_sheet_credentials_keep_json_values(self):
        self.fetch.return_value = "\n".join(CSV.splitlines()[:2])
        self.assertEqual(self.run_main("--when"), 0)
        self.assertEqual(self.login.call_args.args[:2], ("json@example.invalid", "json-secret"))

    def test_plain_json_configuration_works_without_sheet(self):
        del self.config["sheet"]
        self.assertEqual(self.run_main(), 0)
        self.fetch.assert_not_called()
        self.assertEqual(self.prepare.call_args.args[0]["pilgrims"], self.config["pilgrims"])
        self.assertIn("Offline preview only", self.output.getvalue())

    def test_sheet_error_stops_before_login_or_submit(self):
        self.fetch.side_effect = sheets.SheetError("Sheet unavailable")
        self.assertEqual(self.run_main("--submit"), 2)
        self.login.assert_not_called()
        self.submit.assert_not_called()
        self.prepare.assert_not_called()
        self.assertIn("Sheet unavailable", self.output.getvalue())

    def test_existing_validation_still_rejects_sheet_data(self):
        self.prepare.side_effect = booking.BookingError("Invalid ID proof")
        self.assertEqual(self.run_main("--submit"), 2)
        self.login.assert_not_called()
        self.submit.assert_not_called()
        self.assertIn("Invalid ID proof", self.output.getvalue())

    def test_submission_keeps_branch_specific_options(self):
        args = ["--submit", "--attempt-file", str(self.root / "attempt.json"),
                "--payment-file", str(self.root / "payment.json")]
        if hasattr(booking, "srivani_recovery"):
            args += ["--inject", "--inject-position", "4"]
        self.assertEqual(self.run_main(*args), 0)
        self.submit.assert_called_once()
        config = self.submit.call_args.args[1]
        self.assertEqual(config["pilgrims"], [PERSON])
        self.assertEqual(config["continue_race_count"], 3)
        self.assertEqual(config["continue_timeout_seconds"], 4)
        if hasattr(booking, "srivani_recovery"):
            self.assertTrue(self.submit.call_args.kwargs["inject"])
            self.assertEqual(self.submit.call_args.kwargs["inject_position"], 4)

    @unittest.skipUnless(hasattr(booking, "srivani_recovery"), "Recovery mode exists only on the queue branch")
    def test_recovery_skips_sheet_even_with_invalid_tab_configuration(self):
        self.config["sheet"] = {"default_tab": "missing"}
        with patch.object(booking.srivani_recovery, "history", return_value={}):
            self.assertEqual(self.run_main("--history", "--output", str(self.root / "history.json")), 0)
        self.fetch.assert_not_called()
        self.prepare.assert_not_called()
        self.assertEqual(self.login.call_args.args[:2], ("json@example.invalid", "json-secret"))


if __name__ == "__main__":
    unittest.main()
