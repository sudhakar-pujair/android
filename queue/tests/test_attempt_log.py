"""Completed-attempt archive and run-lock tests; temporary files, no network."""
import contextlib
import io
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

import srivani_booking as booking


class AttemptLogTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.attempt = self.root / "srivani-attempt.json"
        self.legacy = self.root / "log" / "srivani-attempt.json"
        self.payment = self.root / "payment.json"
        for name, value in (("DEFAULT_ATTEMPT_FILE", self.attempt),
                            ("LEGACY_ATTEMPT_FILE", self.legacy)):
            cm = patch.object(booking, name, value)
            cm.start()
            self.addCleanup(cm.stop)
        for redirect in (contextlib.redirect_stdout, contextlib.redirect_stderr):
            cm = redirect(io.StringIO())
            cm.__enter__()
            self.addCleanup(cm.__exit__, None, None, None)

    def archives(self, parent=None):
        return sorted(((parent or self.root) / "log").glob("srivani-attempt-*.json"))

    def payment_archives(self, path=None):
        path = path or self.payment
        return sorted((path.parent / "log").glob(f"{path.stem}-*{path.suffix}"))

    def fake_failed_submission(self):
        config = {key: True for key in ("indian_citizenship_declared", "corpus_split_accepted", "terms_accepted")}
        config["initiate_payment"] = False
        bank = {"paymentGatewayName": "ICICI", "pgId": 11}
        client = Mock(token="fixture-token", timeout=30)

        def response(method, path, *args, **kwargs):
            if path == "/dms/continue":
                return {"message": "SUCCESS", "paymentNonce": "fixture-nonce"}
            self.assertEqual(path, booking.BOOKING_PATH)
            self.assertTrue(self.attempt.exists())
            self.assertEqual(json.loads(self.attempt.read_text())["state"],
                             "submission_may_have_been_sent_check_response_and_TTD_history")
            return {"message": "FAILED"}

        client.call.side_effect = response
        with patch.object(booking, "prep_before_release", return_value=("09:03:00", 0, bank, None)), \
             patch.object(booking, "wait_for_release"), \
             patch.object(booking, "refresh_before_continue"), \
             patch.object(booking.icici_payment, "CheckoutBrowser") as browser, \
             patch.object(booking.icici_payment, "initiate") as payment:
            with self.assertRaisesRegex(booking.BookingError, "TTD rejected"):
                booking.submit_once(client, config, {"fixture": "payload"}, self.attempt, self.payment)
            browser.assert_not_called()
            payment.assert_not_called()
        self.assertEqual(client.call.call_count, 2)

    def test_first_submission_keeps_active_marker_at_root_without_log(self):
        self.fake_failed_submission()
        self.assertEqual(json.loads(self.attempt.read_text())["state"], "failed")
        self.assertEqual(self.attempt.stat().st_mode & 0o777, 0o600)
        self.assertFalse((self.root / "log").exists())

    def test_repeated_failed_submissions_preserve_archives_and_new_root_marker(self):
        self.fake_failed_submission()
        expected = []
        for count in (1, 2):
            expected.append(self.attempt.read_bytes())
            self.fake_failed_submission()
            archives = self.archives()
            self.assertEqual(len(archives), count)
            self.assertCountEqual([path.read_bytes() for path in archives], expected)
            self.assertTrue(all(path.stat().st_mode & 0o777 == 0o600 for path in archives))
            self.assertEqual(json.loads(self.attempt.read_text())["state"], "failed")

    def test_unknown_inflight_and_malformed_active_markers_block_without_archive(self):
        for body in ('{"state":"unknown"}',
                     '{"state":"submission_may_have_been_sent_check_response_and_TTD_history"}',
                     "invalid JSON", "[]", "null", "{}", '{"state":"unexpected"}'):
            with self.subTest(body=body):
                self.attempt.write_text(body)
                client = Mock()
                with patch.object(booking, "_submit_once") as submit:
                    with self.assertRaises(booking.BookingError):
                        booking.submit_once(client, {}, {}, self.attempt, self.payment)
                    submit.assert_not_called()
                client.call.assert_not_called()
                self.assertEqual(self.attempt.read_text(), body)
                self.assertFalse((self.root / "log").exists())
                self.attempt.unlink()

    def test_payment_guard_blocks_failed_retry_without_archive(self):
        booking.create_private_json(self.attempt, {"state": "failed"})
        booking.create_private_json(self.payment, {"state": "payment_initiation_may_have_been_sent"})
        original = self.attempt.read_bytes()
        client = Mock()
        with patch.object(booking, "_submit_once") as submit:
            with self.assertRaises(booking.BookingError):
                booking.submit_once(client, {}, {}, self.attempt, self.payment)
            submit.assert_not_called()
        client.call.assert_not_called()
        self.assertEqual(self.attempt.read_bytes(), original)
        self.assertFalse((self.root / "log").exists())

    def test_previous_success_log_default_restores_then_archives_for_a_new_run(self):
        self.legacy.parent.mkdir()
        booking.create_private_json(self.legacy, {"state": "success", "created_at": "fixture"})
        original = self.legacy.read_bytes()
        booking.prepare_default_attempt_file(self.attempt)
        self.assertFalse(self.legacy.exists())
        self.assertEqual(self.attempt.read_bytes(), original)
        self.assertEqual(self.attempt.stat().st_mode & 0o777, 0o600)
        booking.prepare_submission_files(self.attempt, self.payment)
        self.assertFalse(self.attempt.exists())
        self.assertEqual(len(self.archives()), 1)
        self.assertEqual(self.archives()[0].read_bytes(), original)
        self.assertEqual(self.archives()[0].stat().st_mode & 0o777, 0o600)

    def test_previous_failed_log_default_is_archived_for_retry(self):
        self.legacy.parent.mkdir()
        booking.create_private_json(self.legacy, {"state": "failed", "created_at": "fixture"})
        original = self.legacy.read_bytes()
        booking.prepare_submission_files(self.attempt, self.payment)
        self.assertFalse(self.legacy.exists())
        self.assertFalse(self.attempt.exists())
        self.assertEqual(len(self.archives()), 1)
        self.assertEqual(self.archives()[0].read_bytes(), original)

    def test_active_legacy_run_blocks_default_migration_before_login_or_booking(self):
        config, payload = self.main_fixtures()
        self.legacy.parent.mkdir()
        booking.create_private_json(self.legacy, {"state": "failed", "created_at": "fixture"})
        original = self.legacy.read_bytes()
        acquired = threading.Event()
        release = threading.Event()
        thread_errors = []

        def hold_legacy_run():
            try:
                with booking.submission_file_lock(self.legacy):
                    acquired.set()
                    if not release.wait(timeout=5):
                        raise AssertionError("Legacy lock holder was not released by the test.")
            except Exception as exc:
                thread_errors.append(exc)
                acquired.set()

        thread = threading.Thread(target=hold_legacy_run, daemon=True)
        thread.start()
        try:
            self.assertTrue(acquired.wait(timeout=2), "Legacy run did not acquire its lock.")
            self.assertEqual(thread_errors, [])
            with self.assertRaises(booking.BookingError):
                booking.prepare_default_attempt_file(self.attempt)
            with patch.object(booking, "prepare", return_value=payload), \
                 patch.object(booking, "print_pilgrims"), \
                 patch.object(booking, "login") as login, \
                 patch.object(booking, "Client") as client, \
                 patch.object(booking, "_submit_once") as submit:
                self.assertEqual(booking.main([
                    "--config", str(config), "--payment-file", str(self.payment),
                    "--submit", "--no-capture",
                ]), 2)
                login.assert_not_called()
                client.assert_not_called()
                submit.assert_not_called()
            self.assertEqual(self.legacy.read_bytes(), original)
            self.assertFalse(self.attempt.exists())
            self.assertFalse(self.archives())
        finally:
            release.set()
            thread.join(timeout=2)
        self.assertFalse(thread.is_alive())
        self.assertEqual(thread_errors, [])
        booking.prepare_submission_files(self.attempt, self.payment)
        self.assertFalse(self.legacy.exists())
        self.assertFalse(self.attempt.exists())
        self.assertEqual(len(self.archives()), 1)
        self.assertEqual(self.archives()[0].read_bytes(), original)
        self.assertEqual(self.archives()[0].stat().st_mode & 0o777, 0o600)

    def test_direct_default_migration_holds_both_root_and_legacy_path_locks(self):
        self.legacy.parent.mkdir()
        booking.create_private_json(self.legacy, {"state": "success"})
        original = self.legacy.read_bytes()
        real_link = os.link

        def migrate_under_both_locks(source, destination):
            self.assertEqual(Path(source), self.legacy)
            self.assertEqual(Path(destination), self.attempt)
            self.assertEqual(self.competing_lock_result(self.attempt), ["blocked"])
            self.assertEqual(self.competing_lock_result(self.legacy), ["blocked"])
            return real_link(source, destination)

        with patch.object(booking.os, "link", side_effect=migrate_under_both_locks):
            booking.prepare_default_attempt_file(self.attempt)
        self.assertFalse(self.legacy.exists())
        self.assertEqual(self.attempt.read_bytes(), original)
        self.assertEqual(self.attempt.stat().st_mode & 0o777, 0o600)

    def test_root_and_previous_default_conflict_preserves_both(self):
        self.attempt.write_text('{"state":"failed"}')
        self.legacy.parent.mkdir()
        self.legacy.write_text('{"state":"success"}')
        with self.assertRaises(booking.BookingError):
            booking.prepare_submission_files(self.attempt, self.payment)
        self.assertEqual(json.loads(self.attempt.read_text())["state"], "failed")
        self.assertEqual(json.loads(self.legacy.read_text())["state"], "success")
        self.assertFalse(self.archives())

    def test_custom_path_does_not_migrate_or_archive_default_guards(self):
        self.attempt.write_text('{"state":"success"}')
        self.legacy.parent.mkdir()
        self.legacy.write_text('{"state":"unknown"}')
        custom = self.root / "custom" / "attempt.json"
        custom.parent.mkdir()
        booking.prepare_submission_files(custom, self.payment)
        self.assertFalse(custom.exists())
        self.assertEqual(json.loads(self.attempt.read_text())["state"], "success")
        self.assertEqual(json.loads(self.legacy.read_text())["state"], "unknown")
        self.assertFalse((custom.parent / "log").exists())

    def test_custom_completed_marker_archives_only_under_its_parent(self):
        for state in ("failed", "success"):
            with self.subTest(state=state):
                custom = self.root / state / "attempt.json"
                custom.parent.mkdir()
                booking.create_private_json(custom, {"state": state})
                original = custom.read_bytes()
                booking.prepare_submission_files(custom, self.payment)
                self.assertFalse(custom.exists())
                archives = sorted((custom.parent / "log").glob("attempt-*.json"))
                self.assertEqual(len(archives), 1)
                self.assertEqual(archives[0].read_bytes(), original)
                self.assertEqual(archives[0].stat().st_mode & 0o777, 0o600)
        self.assertFalse((self.root / "log").exists())

    def test_archive_refuses_unsafe_state_or_symlink(self):
        self.attempt.write_text('{"state":"unknown"}')
        with self.assertRaises(booking.BookingError):
            booking.archive_completed_attempt(self.attempt)
        self.assertFalse((self.root / "log").exists())
        self.attempt.unlink()
        target = self.root / "guard.json"
        target.write_text('{"state":"failed"}')
        self.attempt.symlink_to(target)
        with self.assertRaises(booking.BookingError):
            booking.archive_completed_attempt(self.attempt)
        self.assertTrue(self.attempt.is_symlink())
        self.assertEqual(json.loads(target.read_text())["state"], "failed")
        self.assertFalse((self.root / "log").exists())

    def test_archive_collision_never_overwrites_or_removes_active_guard(self):
        booking.create_private_json(self.attempt, {"state": "failed"})
        original = self.attempt.read_bytes()
        real_link = os.link
        collisions = []

        def collide(source, destination):
            destination = Path(destination)
            destination.write_text("existing archive")
            collisions.append(destination)
            real_link(source, destination)

        with patch.object(booking.os, "link", side_effect=collide):
            with self.assertRaises((booking.BookingError, OSError)):
                booking.archive_failed_attempt(self.attempt)
        self.assertEqual(self.attempt.read_bytes(), original)
        self.assertEqual(len(collisions), 1)
        self.assertEqual(collisions[0].read_text(), "existing archive")

    def test_archive_unlink_failure_leaves_active_and_archived_guards(self):
        booking.create_private_json(self.attempt, {"state": "failed"})
        original = self.attempt.read_bytes()
        with patch.object(Path, "unlink", side_effect=OSError("fixture unlink failure")):
            with self.assertRaises((booking.BookingError, OSError)):
                booking.archive_failed_attempt(self.attempt)
        self.assertEqual(self.attempt.read_bytes(), original)
        self.assertEqual(len(self.archives()), 1)
        self.assertEqual(self.archives()[0].read_bytes(), original)

    def create_success_pair(self):
        booking.create_private_json(self.attempt, {"state": "success", "created_at": "fixture"})
        booking.create_private_json(self.payment, {"state": "checkout_ready_payment_unverified", "fixture": True})
        return self.attempt.read_bytes(), self.payment.read_bytes()

    def assert_pair_unchanged(self, originals):
        self.assertEqual(self.attempt.read_bytes(), originals[0])
        self.assertEqual(self.payment.read_bytes(), originals[1])

    def test_success_and_paired_payment_archive_before_allowing_a_new_submission(self):
        originals = self.create_success_pair()
        client = Mock()

        def new_submission(*args, **kwargs):
            self.assertFalse(self.attempt.exists())
            self.assertFalse(self.payment.exists())
            self.assertEqual(len(self.archives()), 1)
            self.assertEqual(len(self.payment_archives()), 1)
            self.assertEqual(self.archives()[0].read_bytes(), originals[0])
            self.assertEqual(self.payment_archives()[0].read_bytes(), originals[1])
            return "synthetic new submission"

        with patch.object(booking, "_submit_once", side_effect=new_submission) as submit:
            self.assertEqual(booking.submit_once(client, {}, {}, self.attempt, self.payment),
                             "synthetic new submission")
            submit.assert_called_once()
        client.call.assert_not_called()
        for archive in self.archives() + self.payment_archives():
            self.assertEqual(archive.stat().st_mode & 0o777, 0o600)

    def test_repeated_failed_and_successful_archives_keep_separate_complete_records(self):
        attempts = []
        payments = []
        for index, state in enumerate(("failed", "success", "success")):
            booking.create_private_json(self.attempt, {"state": state, "run": index})
            attempts.append(self.attempt.read_bytes())
            if state == "success":
                booking.create_private_json(self.payment, {"fixture": index})
                payments.append(self.payment.read_bytes())
            booking.prepare_submission_files(self.attempt, self.payment)
            self.assertFalse(self.attempt.exists())
            self.assertFalse(self.payment.exists())
        self.assertEqual(len(self.archives()), 3)
        self.assertEqual(len(self.payment_archives()), 2)
        self.assertCountEqual([path.read_bytes() for path in self.archives()], attempts)
        self.assertCountEqual([path.read_bytes() for path in self.payment_archives()], payments)
        self.assertTrue(all(path.stat().st_mode & 0o777 == 0o600
                            for path in self.archives() + self.payment_archives()))

    def test_custom_success_pair_archives_each_file_under_its_own_parent(self):
        self.attempt.write_text('{"state":"unknown"}')
        original_default = self.attempt.read_bytes()
        custom = self.root / "attempts" / "custom-attempt.json"
        payment = self.root / "payments" / "custom-payment.json"
        custom.parent.mkdir()
        payment.parent.mkdir()
        booking.create_private_json(custom, {"state": "success"})
        booking.create_private_json(payment, {"fixture": "old payment"})
        originals = custom.read_bytes(), payment.read_bytes()
        booking.prepare_submission_files(custom, payment)
        self.assertFalse(custom.exists())
        self.assertFalse(payment.exists())
        attempts = list((custom.parent / "log").glob("custom-attempt-*.json"))
        payments = self.payment_archives(payment)
        self.assertEqual(len(attempts), 1)
        self.assertEqual(len(payments), 1)
        self.assertEqual(attempts[0].read_bytes(), originals[0])
        self.assertEqual(payments[0].read_bytes(), originals[1])
        self.assertEqual(self.attempt.read_bytes(), original_default)
        self.assertFalse((self.root / "log").exists())

    def test_success_with_malformed_or_nonobject_payment_preserves_both_guards(self):
        for body in ("invalid JSON", "[]", "null", "42"):
            with self.subTest(body=body):
                booking.create_private_json(self.attempt, {"state": "success"})
                self.payment.write_text(body)
                originals = self.attempt.read_bytes(), self.payment.read_bytes()
                with self.assertRaises((booking.BookingError, OSError)):
                    booking.prepare_submission_files(self.attempt, self.payment)
                self.assert_pair_unchanged(originals)
                self.assertFalse(self.archives())
                self.assertFalse(self.payment_archives())
                self.attempt.unlink()
                self.payment.unlink()

    def test_success_with_unreadable_payment_preserves_both_guards(self):
        originals = self.create_success_pair()
        real_open = Path.open

        def deny_payment_read(path, *args, **kwargs):
            if path == self.payment:
                raise PermissionError("fixture payment read denied")
            return real_open(path, *args, **kwargs)

        with patch.object(Path, "open", new=deny_payment_read):
            with self.assertRaises((booking.BookingError, OSError)):
                booking.prepare_submission_files(self.attempt, self.payment)
        self.assert_pair_unchanged(originals)
        self.assertFalse(self.archives())
        self.assertFalse(self.payment_archives())

    def test_success_with_mismatched_or_missing_payment_order_id_keeps_both_guards(self):
        for payment_record in ({"orderId": "different-order"}, {"fixture": "missing order"}):
            with self.subTest(payment_record=payment_record):
                booking.create_private_json(self.attempt, {"state": "success", "orderId": "previous-order"})
                booking.create_private_json(self.payment, payment_record)
                originals = self.attempt.read_bytes(), self.payment.read_bytes()
                with self.assertRaises(booking.BookingError):
                    booking.prepare_submission_files(self.attempt, self.payment)
                self.assert_pair_unchanged(originals)
                self.assertFalse(self.archives())
                self.assertFalse(self.payment_archives())
                self.attempt.unlink()
                self.payment.unlink()

    def test_success_with_matching_payment_order_id_archives_both_records(self):
        booking.create_private_json(self.attempt, {"state": "success", "orderId": "previous-order"})
        booking.create_private_json(self.payment, {"orderId": "previous-order", "state": "fixture"})
        originals = self.attempt.read_bytes(), self.payment.read_bytes()
        booking.prepare_submission_files(self.attempt, self.payment)
        self.assertFalse(self.attempt.exists())
        self.assertFalse(self.payment.exists())
        self.assertEqual(self.archives()[0].read_bytes(), originals[0])
        self.assertEqual(self.payment_archives()[0].read_bytes(), originals[1])

    def test_success_refuses_payment_symlink_and_directory_without_archiving(self):
        booking.create_private_json(self.attempt, {"state": "success"})
        original_attempt = self.attempt.read_bytes()
        target = self.root / "payment-target.json"
        booking.create_private_json(target, {"fixture": "payment target"})
        original_target = target.read_bytes()
        self.payment.symlink_to(target)
        with self.assertRaises((booking.BookingError, OSError)):
            booking.prepare_submission_files(self.attempt, self.payment)
        self.assertTrue(self.payment.is_symlink())
        self.assertEqual(target.read_bytes(), original_target)
        self.assertEqual(self.attempt.read_bytes(), original_attempt)
        self.payment.unlink()
        self.payment.mkdir()
        with self.assertRaises((booking.BookingError, OSError)):
            booking.prepare_submission_files(self.attempt, self.payment)
        self.assertTrue(self.payment.is_dir())
        self.assertEqual(self.attempt.read_bytes(), original_attempt)
        self.assertFalse(self.archives())
        self.assertFalse(self.payment_archives())

    def test_pair_archival_creates_both_exclusive_links_before_any_root_unlink(self):
        originals = self.create_success_pair()
        real_link = os.link
        real_unlink = Path.unlink
        links = []

        def record_link(source, destination):
            real_link(source, destination)
            links.append((Path(source), Path(destination)))

        def unlink_after_both_links(path, *args, **kwargs):
            if path in (self.attempt, self.payment):
                self.assertEqual(len(links), 2)
                self.assertTrue(all(archive.is_file() for _, archive in links))
            return real_unlink(path, *args, **kwargs)

        with patch.object(booking.os, "link", side_effect=record_link), \
             patch.object(Path, "unlink", new=unlink_after_both_links):
            booking.archive_completed_attempt(self.attempt, self.payment)
        self.assertFalse(self.attempt.exists())
        self.assertFalse(self.payment.exists())
        self.assertEqual(self.archives()[0].read_bytes(), originals[0])
        self.assertEqual(self.payment_archives()[0].read_bytes(), originals[1])

    def test_pair_second_link_permission_failure_preserves_both_active_guards(self):
        originals = self.create_success_pair()
        real_link = os.link
        links = []

        def fail_second_link(source, destination):
            links.append((source, destination))
            if len(links) > 1:
                raise PermissionError("fixture second archive link denied")
            return real_link(source, destination)

        with patch.object(booking.os, "link", side_effect=fail_second_link):
            with self.assertRaises((booking.BookingError, OSError)):
                booking.archive_completed_attempt(self.attempt, self.payment)
        self.assertEqual(len(links), 2)
        self.assert_pair_unchanged(originals)

    def test_pair_archive_collision_preserves_existing_archive_and_both_roots(self):
        originals = self.create_success_pair()
        real_link = os.link
        links = []
        collisions = []

        def collide_on_second_link(source, destination):
            links.append((source, destination))
            if len(links) == 2:
                destination = Path(destination)
                destination.write_text("existing archive")
                collisions.append(destination)
            return real_link(source, destination)

        with patch.object(booking.os, "link", side_effect=collide_on_second_link):
            with self.assertRaises((booking.BookingError, OSError)):
                booking.archive_completed_attempt(self.attempt, self.payment)
        self.assert_pair_unchanged(originals)
        self.assertEqual(len(collisions), 1)
        self.assertEqual(collisions[0].read_text(), "existing archive")

    def test_pair_second_unlink_failure_restores_both_original_root_guards(self):
        originals = self.create_success_pair()
        real_unlink = Path.unlink
        removed = []

        def fail_second_root_unlink(path, *args, **kwargs):
            if path in (self.attempt, self.payment):
                if removed:
                    raise PermissionError("fixture second root unlink denied")
                real_unlink(path, *args, **kwargs)
                removed.append(path)
                return None
            return real_unlink(path, *args, **kwargs)

        with patch.object(Path, "unlink", new=fail_second_root_unlink):
            with self.assertRaises((booking.BookingError, OSError)):
                booking.archive_completed_attempt(self.attempt, self.payment)
        self.assertEqual(len(removed), 1)
        self.assert_pair_unchanged(originals)
        self.assertEqual(len(self.archives()), 1)
        self.assertEqual(len(self.payment_archives()), 1)
        self.assertEqual(self.archives()[0].read_bytes(), originals[0])
        self.assertEqual(self.payment_archives()[0].read_bytes(), originals[1])

    def test_archive_directory_permission_failure_keeps_completed_root_guard(self):
        booking.create_private_json(self.attempt, {"state": "success"})
        original = self.attempt.read_bytes()
        real_mkdir = Path.mkdir

        def deny_archive_directory(path, *args, **kwargs):
            if path == self.root / "log":
                raise PermissionError("fixture log directory denied")
            return real_mkdir(path, *args, **kwargs)

        with patch.object(Path, "mkdir", new=deny_archive_directory):
            with self.assertRaises((booking.BookingError, OSError)):
                booking.archive_completed_attempt(self.attempt)
        self.assertEqual(self.attempt.read_bytes(), original)
        self.assertFalse(self.archives())

    def test_same_attempt_and_payment_path_blocks_before_any_archival(self):
        booking.create_private_json(self.attempt, {"state": "success"})
        original = self.attempt.read_bytes()
        with self.assertRaises(booking.BookingError):
            booking.prepare_submission_files(self.attempt, self.attempt)
        self.assertEqual(self.attempt.read_bytes(), original)
        self.assertFalse(self.archives())

    def test_submission_file_lock_is_reentrant_and_allows_nested_preparation(self):
        booking.create_private_json(self.attempt, {"state": "failed"})
        original = self.attempt.read_bytes()
        with booking.submission_file_lock(self.attempt):
            with booking.submission_file_lock(self.attempt):
                booking.prepare_submission_files(self.attempt, self.payment)
        self.assertFalse(self.attempt.exists())
        self.assertEqual(self.archives()[0].read_bytes(), original)
        self.assertTrue((self.root / f".{self.attempt.name}.lock").is_file())

    def competing_lock_result(self, attempt=None, payment_file=None):
        results = []
        attempt = attempt or self.attempt

        def compete():
            try:
                with booking.submission_file_lock(attempt, payment_file):
                    results.append("acquired")
            except booking.BookingError:
                results.append("blocked")
            except Exception as exc:
                results.append(exc)

        thread = threading.Thread(target=compete, daemon=True)
        thread.start()
        thread.join(timeout=2)
        self.assertFalse(thread.is_alive(), "Competing submission lock blocked instead of failing promptly.")
        return results

    def test_another_thread_cannot_overlap_an_active_submission_lock(self):
        booking.create_private_json(self.attempt, {"state": "success"})
        original = self.attempt.read_bytes()
        with booking.submission_file_lock(self.attempt):
            self.assertEqual(self.competing_lock_result(), ["blocked"])
        self.assertEqual(self.attempt.read_bytes(), original)
        self.assertFalse(self.archives())

    def test_custom_attempts_cannot_overlap_when_sharing_the_same_payment_path(self):
        other_attempt = self.root / "other-attempt.json"
        with booking.submission_file_lock(self.attempt, self.payment):
            self.assertEqual(self.competing_lock_result(other_attempt, self.payment), ["blocked"])
        self.assertFalse(self.attempt.exists())
        self.assertFalse(other_attempt.exists())
        self.assertFalse(self.payment.exists())

    def main_fixtures(self):
        config = self.root / "config.json"
        config.write_text('{"username":"fixture","password":"fixture"}')
        payload = dict(darshanDate="fixture", noOfPersons=1, donationAmount=10000,
                       darshanAmount=500, totalAmount=10500)
        return config, payload

    def test_preview_and_read_only_modes_leave_guards_and_log_untouched(self):
        config, payload = self.main_fixtures()
        with patch.object(booking, "prepare", side_effect=lambda _: dict(payload)), \
             patch.object(booking, "print_pilgrims"), \
             patch.object(booking, "login", return_value=("fixture-token", "123")), \
             patch.object(booking, "Client"), patch.object(booking, "check_session_context"), patch.object(booking, "report_release"), \
             patch.object(booking, "check_live", return_value={"paymentGatewayName": "ICICI", "pgId": 11}), \
             patch.object(booking, "prepare_submission_files", wraps=booking.prepare_submission_files) as prepare:
            for state in ("failed", "success"):
                body = json.dumps({"state": state})
                self.attempt.write_text(body)
                for mode in ([], ["--when"], ["--check"]):
                    with self.subTest(state=state, mode=mode):
                        self.assertEqual(booking.main(["--config", str(config), "--payment-file", str(self.payment),
                                                       "--no-capture", *mode]), 0)
                        self.assertEqual(self.attempt.read_text(), body)
            prepare.assert_not_called()
        self.assertFalse((self.root / "log").exists())
        self.assertFalse((self.root / f".{self.attempt.name}.lock").exists())

    def test_failed_retry_archives_before_login(self):
        config, payload = self.main_fixtures()
        booking.create_private_json(self.attempt, {"state": "failed"})
        original = self.attempt.read_bytes()
        with patch.object(booking, "prepare", return_value=payload), \
             patch.object(booking, "print_pilgrims"), \
             patch.object(booking, "login", side_effect=booking.BookingError("fixture login failure")) as login:
            self.assertEqual(booking.main(["--config", str(config), "--payment-file", str(self.payment),
                                           "--submit", "--no-capture"]), 2)
            login.assert_called_once()
        self.assertFalse(self.attempt.exists())
        self.assertEqual(len(self.archives()), 1)
        self.assertEqual(self.archives()[0].read_bytes(), original)

    def test_success_retry_archives_attempt_and_payment_before_login(self):
        config, payload = self.main_fixtures()
        originals = self.create_success_pair()

        def login_after_archival(*args):
            self.assertFalse(self.attempt.exists())
            self.assertFalse(self.payment.exists())
            self.assertEqual(self.archives()[0].read_bytes(), originals[0])
            self.assertEqual(self.payment_archives()[0].read_bytes(), originals[1])
            raise booking.BookingError("fixture login failure")

        with patch.object(booking, "prepare", return_value=payload), \
             patch.object(booking, "print_pilgrims"), \
             patch.object(booking, "login", side_effect=login_after_archival) as login:
            self.assertEqual(booking.main(["--config", str(config), "--submit", "--no-capture",
                                           "--payment-file", str(self.payment)]), 2)
            login.assert_called_once()
        self.assertFalse(self.attempt.exists())
        self.assertFalse(self.payment.exists())
        self.assertEqual(len(self.archives()), 1)
        self.assertEqual(len(self.payment_archives()), 1)

    def test_main_keeps_the_submission_lock_held_through_login(self):
        config, payload = self.main_fixtures()

        def login_while_locked(*args):
            self.assertEqual(self.competing_lock_result(), ["blocked"])
            self.assertEqual(self.competing_lock_result(self.root / "other-attempt.json", self.payment), ["blocked"])
            raise booking.BookingError("fixture login failure")

        with patch.object(booking, "prepare", return_value=payload), \
             patch.object(booking, "print_pilgrims"), \
             patch.object(booking, "login", side_effect=login_while_locked) as login:
            self.assertEqual(booking.main(["--config", str(config), "--submit", "--no-capture",
                                           "--payment-file", str(self.payment)]), 2)
            login.assert_called_once()
        with booking.submission_file_lock(self.attempt, self.payment):
            pass  # Main released both locks despite the login exception.

    def test_unsafe_active_marker_stops_before_login(self):
        config, payload = self.main_fixtures()
        self.attempt.write_text('{"state":"unknown"}')
        with patch.object(booking, "prepare", return_value=payload), \
             patch.object(booking, "print_pilgrims"), patch.object(booking, "login") as login:
            self.assertEqual(booking.main(["--config", str(config), "--payment-file", str(self.payment),
                                           "--submit", "--no-capture"]), 2)
            login.assert_not_called()
        self.assertEqual(json.loads(self.attempt.read_text())["state"], "unknown")
        self.assertFalse((self.root / "log").exists())


if __name__ == "__main__":
    unittest.main()
