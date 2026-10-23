import copy
import contextlib
import io
import json
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from urllib.parse import quote, urlencode

from payment_confirmation import PaymentCompletion


ORDER = "TEST-ORDER"
AMOUNT = 10500
MID = "TEST-MERCHANT"
TXN = "TEST-TRANSACTION"
CHECKSUM = "SECRET_CHECKSUM+with/slash=and&separator"
TTD = "https://tirupatibalaji.ap.gov.in"
PAYTM = "https://securegw.paytm.in"
STATUS_PATH = "/theia/v1/transactionStatus"
CALLBACK_PATH = "/wlpgpayment/getPaymentResponsePaytm"
STATUS_URL = PAYTM + STATUS_PATH + "?" + urlencode({"mid": MID, "orderId": ORDER})
CALLBACK_URL = TTD + CALLBACK_PATH
FORM_HEADERS = {"content-type": "application/x-www-form-urlencoded; charset=UTF-8"}


def transaction(**changes):
    return {
        "ORDERID": ORDER, "MID": MID, "TXNID": TXN,
        "STATUS": "TXN_SUCCESS", "RESPCODE": "01", "CURRENCY": "INR",
        "TXNAMOUNT": "10500.00", "CHECKSUMHASH": CHECKSUM,
        "BANKTXNID": "SECRET_BANK_TRANSACTION", "RESPMSG": "Txn Success",
        **changes,
    }


def gateway_payload(txn=None, **body_changes):
    return {"body": {
        "resultInfo": {"resultStatus": "S", "resultCode": "01", "resultMsg": "Txn Success"},
        "isPollingRequired": False,
        "txnInfo": transaction() if txn is None else txn,
        "callbackUrl": CALLBACK_URL,
        **body_changes,
    }}


def ack_location(order=ORDER, amount="10500", encoded=True):
    fragment = "/acknowledgement_Srivani_currentday/" + order + "/" + amount + "/SECRET_PERSON/SECRET_SESSION"
    return TTD + "/index.html#" + (quote(fragment, safe="/") if not encoded else quote(fragment, safe=""))


class ConfirmationTests(unittest.TestCase):
    def gateway(self, watcher, txn=None, payload=None, url=STATUS_URL, method="POST", status=200):
        data = gateway_payload(txn) if payload is None else payload
        watcher.observe(url, method, status, {"content-type": "application/json"},
                        json.dumps({"body": {"orderId": ORDER, "mid": MID}}),
                        {"content-type": "application/json"},
                        data if isinstance(data, (str, bytes)) else json.dumps(data))

    def callback(self, watcher, txn=None, url=CALLBACK_URL, method="POST", status=302,
                 location=None, body=None, headers=None):
        watcher.observe(url, method, status, FORM_HEADERS if headers is None else headers,
                        urlencode(transaction() if txn is None else txn) if body is None else body,
                        {"location": ack_location() if location is None else location})

    def assert_state(self, watcher, state):
        snapshot = watcher.snapshot()
        self.assertIsNotNone(snapshot)
        self.assertEqual(snapshot["state"], state)
        return snapshot

    def test_pending_success_response_does_not_confirm_payment(self):
        watcher = PaymentCompletion(ORDER, AMOUNT)
        self.gateway(watcher, payload={"body": {
            "resultInfo": {"resultStatus": "S", "resultCode": "0000", "resultMsg": "Success"},
            "isPollingRequired": True,
        }})
        self.assertIsNone(watcher.snapshot())

    def test_gateway_success_is_partial_until_ttd_acknowledgement(self):
        watcher = PaymentCompletion(ORDER, AMOUNT)
        self.gateway(watcher)
        snapshot = self.assert_state(watcher, "gateway_success_ttd_unverified")
        self.assertFalse(snapshot["confirmation"]["ttd_callback_acknowledged"])
        self.assertFalse(snapshot["confirmation"]["receipt_verified"])
        self.callback(watcher)
        snapshot = self.assert_state(watcher, "payment_completion_observed")
        self.assertTrue(snapshot["confirmation"]["ttd_callback_acknowledged"])
        self.assertFalse(snapshot["confirmation"]["receipt_verified"])

    def test_callback_can_arrive_before_gateway_evidence(self):
        watcher = PaymentCompletion(ORDER, AMOUNT)
        self.callback(watcher)
        self.assertIsNone(watcher.snapshot())
        self.gateway(watcher)
        self.assert_state(watcher, "payment_completion_observed")

    def test_acknowledgement_null_response_is_not_confirmation(self):
        watcher = PaymentCompletion(ORDER, AMOUNT)
        self.gateway(watcher)
        watcher.observe(TTD + "/common/getAckDetails/" + ORDER + "/EDON", "POST", 200,
                        {}, None, {"content-type": "application/json"},
                        json.dumps({"firstName": None, "amount": None, "userId": None}))
        self.assert_state(watcher, "gateway_success_ttd_unverified")

    def test_only_exact_terminal_success_fields_promote_gateway_evidence(self):
        changes = [
            {"STATUS": "TXN_FAILURE"}, {"STATUS": "PENDING"}, {"STATUS": "Success"},
            {"RESPCODE": "0000"}, {"RESPCODE": 1}, {"CURRENCY": "USD"},
            {"ORDERID": "OTHER-ORDER"}, {"MID": "OTHER-MERCHANT"},
            {"TXNID": ""}, {"CHECKSUMHASH": ""},
        ]
        for change in changes:
            with self.subTest(change=change):
                watcher = PaymentCompletion(ORDER, AMOUNT)
                self.gateway(watcher, transaction(**change))
                self.assertIsNone(watcher.snapshot())
        for value in (None, True, 0, "false"):
            with self.subTest(polling=value):
                watcher = PaymentCompletion(ORDER, AMOUNT)
                self.gateway(watcher, payload=gateway_payload(isPollingRequired=value))
                self.assertIsNone(watcher.snapshot())
        for info in (None, {}, {"resultStatus": "S", "resultCode": "0000"},
                     {"resultStatus": "F", "resultCode": "01"}):
            with self.subTest(result_info=info):
                watcher = PaymentCompletion(ORDER, AMOUNT)
                self.gateway(watcher, payload=gateway_payload(resultInfo=info))
                self.assertIsNone(watcher.snapshot())

    def test_money_is_exact_finite_and_matches_expected_booking_total(self):
        for value in ("10500.01", "10500.001", "10500.000", "1.05e4", "NaN", "Infinity",
                      "-10500", "0", " 10500", 10500.0, True, None):
            with self.subTest(amount=value):
                watcher = PaymentCompletion(ORDER, AMOUNT)
                self.gateway(watcher, transaction(TXNAMOUNT=value))
                self.assertIsNone(watcher.snapshot())
        watcher = PaymentCompletion(ORDER, AMOUNT)
        self.gateway(watcher, transaction(TXNAMOUNT="10500"))
        self.callback(watcher, transaction(TXNAMOUNT="10500.00"), location=ack_location(amount="10500.0"))
        self.assertEqual(self.assert_state(watcher, "payment_completion_observed")["confirmation"]["amount"],
                         "10500.00")

    def test_gateway_requires_exact_origin_path_method_status_and_request_identity(self):
        wrong_urls = [
            "http://securegw.paytm.in" + STATUS_PATH + "?mid=" + MID + "&orderId=" + ORDER,
            "https://securegw.paytm.in.evil.invalid" + STATUS_PATH + "?mid=" + MID + "&orderId=" + ORDER,
            "https://securegw.paytm.in:443" + STATUS_PATH + "?mid=" + MID + "&orderId=" + ORDER,
            "https://user@securegw.paytm.in" + STATUS_PATH + "?mid=" + MID + "&orderId=" + ORDER,
            PAYTM + STATUS_PATH + "/?mid=" + MID + "&orderId=" + ORDER,
            STATUS_URL + "#fragment", PAYTM + STATUS_PATH,
            PAYTM + STATUS_PATH + "?" + urlencode({"mid": MID, "orderId": "OTHER-ORDER"}),
            PAYTM + STATUS_PATH + "?" + urlencode({"mid": "OTHER-MERCHANT", "orderId": ORDER}),
            STATUS_URL + "&orderId=" + ORDER,
            STATUS_URL + "&mid=" + MID,
        ]
        for url in wrong_urls:
            with self.subTest(url=url):
                watcher = PaymentCompletion(ORDER, AMOUNT)
                self.gateway(watcher, url=url)
                self.assertIsNone(watcher.snapshot())
        for method, status in (("GET", 200), ("OPTIONS", 200), ("POST", 201), ("POST", 500)):
            with self.subTest(method=method, status=status):
                watcher = PaymentCompletion(ORDER, AMOUNT)
                self.gateway(watcher, method=method, status=status)
                self.assertIsNone(watcher.snapshot())

    def test_callback_requires_matching_transaction_and_success_fields(self):
        for change in ({"ORDERID": "OTHER-ORDER"}, {"TXNAMOUNT": "10500.01"},
                       {"CURRENCY": "USD"}, {"STATUS": "TXN_FAILURE"},
                       {"RESPCODE": "0000"}, {"CHECKSUMHASH": ""}):
            with self.subTest(change=change):
                watcher = PaymentCompletion(ORDER, AMOUNT)
                self.gateway(watcher)
                self.callback(watcher, transaction(**change))
                self.assert_state(watcher, "gateway_success_ttd_unverified")

    def test_callback_requires_exact_endpoint_form_content_type_and_302(self):
        wrong_urls = [
            "http://tirupatibalaji.ap.gov.in" + CALLBACK_PATH,
            "https://tirupatibalaji.ap.gov.in.evil.invalid" + CALLBACK_PATH,
            "https://tirupatibalaji.ap.gov.in:443" + CALLBACK_PATH,
            "https://user@tirupatibalaji.ap.gov.in" + CALLBACK_PATH,
            CALLBACK_URL + "/", CALLBACK_URL + "?orderId=" + ORDER, CALLBACK_URL + "#fragment",
        ]
        for url in wrong_urls:
            with self.subTest(url=url):
                watcher = PaymentCompletion(ORDER, AMOUNT)
                self.gateway(watcher)
                self.callback(watcher, url=url)
                self.assert_state(watcher, "gateway_success_ttd_unverified")
        for method, status in (("GET", 302), ("OPTIONS", 302), ("POST", 200), ("POST", 303), ("POST", 500)):
            with self.subTest(method=method, status=status):
                watcher = PaymentCompletion(ORDER, AMOUNT)
                self.gateway(watcher)
                self.callback(watcher, method=method, status=status)
                self.assert_state(watcher, "gateway_success_ttd_unverified")
        for headers in ({}, {"content-type": "application/json"}, {"content-type": "text/plain"}):
            with self.subTest(headers=headers):
                watcher = PaymentCompletion(ORDER, AMOUNT)
                self.gateway(watcher)
                self.callback(watcher, headers=headers)
                self.assert_state(watcher, "gateway_success_ttd_unverified")

    def test_ttd_acknowledgement_redirect_validates_origin_route_order_and_amount(self):
        for location in (
            ack_location().replace(TTD, "https://evil.invalid"),
            ack_location().replace(TTD, "http://tirupatibalaji.ap.gov.in"),
            ack_location().replace(TTD, TTD + ":443"),
            ack_location().replace("/index.html", "/other.html"),
            ack_location().replace("/index.html", "/index.html?unexpected=1"),
            ack_location(order="OTHER-ORDER"), ack_location(amount="10500.01"),
            ack_location().replace("acknowledgement_Srivani_currentday", "acknowledgement_other"),
            " " + ack_location(), ack_location() + "\n", ack_location().replace("https://", "https:\\"),
            TTD + "/index.html#/devotee-dashboard/dashboard", "",
        ):
            with self.subTest(location=location):
                watcher = PaymentCompletion(ORDER, AMOUNT)
                self.gateway(watcher)
                self.callback(watcher, location=location)
                self.assert_state(watcher, "gateway_success_ttd_unverified")

    def test_encoded_and_relative_acknowledgement_redirects_are_supported(self):
        for location in (ack_location(encoded=True), ack_location(encoded=False),
                         ack_location().removeprefix(TTD)):
            with self.subTest(location=location):
                watcher = PaymentCompletion(ORDER, AMOUNT)
                self.gateway(watcher)
                self.callback(watcher, location=location)
                self.assert_state(watcher, "payment_completion_observed")

    def test_malformed_and_duplicate_json_cannot_select_a_success_status(self):
        valid = json.dumps(gateway_payload())
        bodies = ["{", "null", "[]", valid.replace('"STATUS": "TXN_SUCCESS"',
                  '"STATUS": "TXN_FAILURE", "STATUS": "TXN_SUCCESS"'),
                  valid.replace('"isPollingRequired": false',
                  '"isPollingRequired": true, "isPollingRequired": false'),
                  valid.replace('"ORDERID": "TEST-ORDER"',
                  '"ORDERID": "OTHER-ORDER", "ORDERID": "TEST-ORDER"'),
                  b"\xff", " " * 65537, "[" * 1100 + "]" * 1100]
        for body in bodies:
            with self.subTest(body_type=type(body).__name__, body_prefix=repr(body[:50])):
                watcher = PaymentCompletion(ORDER, AMOUNT)
                self.gateway(watcher, payload=body)
                self.assertIsNone(watcher.snapshot())

    def test_duplicate_or_malformed_form_fields_do_not_confirm_callback(self):
        valid = urlencode(transaction())
        bodies = [valid + "&STATUS=TXN_SUCCESS", valid + "&ORDERID=" + ORDER,
                  valid + "&CHECKSUMHASH=SECOND_CHECKSUM", "{bad json}",
                  valid.replace("ORDERID=TEST-ORDER", "ORDERID=%FF"),
                  valid.replace("CHECKSUMHASH=", "CHECKSUMHASH=%ZZ"),
                  "&".join("extra" + str(i) + "=x" for i in range(40)) + "&" + valid,
                  " " * 65537]
        for body in bodies:
            with self.subTest(body_prefix=body[:50]):
                watcher = PaymentCompletion(ORDER, AMOUNT)
                self.gateway(watcher)
                self.callback(watcher, body=body)
                self.assert_state(watcher, "gateway_success_ttd_unverified")

    def test_malformed_gateway_query_stays_unknown(self):
        for query in ("mid=%FF&orderId=" + ORDER, "mid=" + MID + "&orderId=%FF",
                      "&".join("extra" + str(i) + "=x" for i in range(20)) + "&mid=" + MID + "&orderId=" + ORDER):
            with self.subTest(query=query):
                watcher = PaymentCompletion(ORDER, AMOUNT)
                self.gateway(watcher, url=PAYTM + STATUS_PATH + "?" + query)
                self.assertIsNone(watcher.snapshot())

    def test_success_poll_checksums_can_change_before_callback(self):
        watcher = PaymentCompletion(ORDER, AMOUNT)
        self.gateway(watcher, transaction(CHECKSUMHASH="SECRET_FIRST_CHECKSUM"))
        self.gateway(watcher, transaction(CHECKSUMHASH="SECRET_SECOND_CHECKSUM"))
        self.assert_state(watcher, "gateway_success_ttd_unverified")
        self.callback(watcher, transaction(CHECKSUMHASH="SECRET_SECOND_CHECKSUM"))
        self.assert_state(watcher, "payment_completion_observed")

    def test_callback_matches_any_observed_success_checksum_for_same_transaction(self):
        watcher = PaymentCompletion(ORDER, AMOUNT)
        self.gateway(watcher, transaction(CHECKSUMHASH="SECRET_FIRST_CHECKSUM"))
        self.gateway(watcher, transaction(CHECKSUMHASH="SECRET_SECOND_CHECKSUM"))
        self.callback(watcher, transaction(CHECKSUMHASH="SECRET_FIRST_CHECKSUM"))
        self.assert_state(watcher, "payment_completion_observed")

    def test_same_transaction_with_unseen_checksum_is_partial_until_observed(self):
        watcher = PaymentCompletion(ORDER, AMOUNT)
        self.gateway(watcher)
        self.callback(watcher, transaction(CHECKSUMHASH="SECRET_NEW_CHECKSUM"))
        self.assert_state(watcher, "gateway_success_ttd_unverified")
        self.gateway(watcher, transaction(CHECKSUMHASH="SECRET_NEW_CHECKSUM"))
        self.assert_state(watcher, "payment_completion_observed")

    def test_completed_observation_is_preserved_when_poll_signature_changes(self):
        watcher = PaymentCompletion(ORDER, AMOUNT)
        self.gateway(watcher)
        self.callback(watcher)
        # More polls than the bounded transient signature history can retain
        # must not discard an acknowledgement that was already correlated.
        for index in range(40):
            self.gateway(watcher, transaction(CHECKSUMHASH="SECRET_LATER_CHECKSUM_" + str(index)))
            self.assert_state(watcher, "payment_completion_observed")
        self.callback(watcher, transaction(CHECKSUMHASH="SECRET_ANOTHER_CHECKSUM"))
        self.assert_state(watcher, "payment_completion_observed")

    def test_different_transaction_ids_cannot_be_combined_for_same_order(self):
        for source in ("gateway", "callback"):
            with self.subTest(source=source):
                watcher = PaymentCompletion(ORDER, AMOUNT)
                self.gateway(watcher)
                other = transaction(TXNID="OTHER-TRANSACTION")
                self.gateway(watcher, other) if source == "gateway" else self.callback(watcher, other)
                snapshot = self.assert_state(watcher, "payment_confirmation_conflict")
                self.assertFalse(snapshot["confirmation"]["ttd_callback_acknowledged"])
                self.callback(watcher)
                self.assert_state(watcher, "payment_confirmation_conflict")

    def test_callback_first_conflicting_transaction_cannot_promote(self):
        watcher = PaymentCompletion(ORDER, AMOUNT)
        self.callback(watcher, transaction(TXNID="OTHER-TRANSACTION"))
        self.gateway(watcher)
        self.assert_state(watcher, "payment_confirmation_conflict")

    def test_snapshot_and_notifications_are_sanitized_and_deduplicated(self):
        updates = []
        watcher = PaymentCompletion(ORDER, AMOUNT, on_update=lambda value: updates.append(copy.deepcopy(value)))
        self.gateway(watcher)
        self.gateway(watcher)
        self.callback(watcher)
        self.callback(watcher)
        self.gateway(watcher, transaction(CHECKSUMHASH="SECRET_NEW_POLL_CHECKSUM"))
        self.assertEqual([item["state"] for item in updates],
                         ["gateway_success_ttd_unverified", "payment_completion_observed"])
        serialized = json.dumps([watcher.snapshot(), updates])
        for sensitive in ("SECRET_", ORDER, MID, TXN, CHECKSUM, "CHECKSUMHASH", "BANKTXNID", "TXNID"):
            self.assertNotIn(sensitive, serialized)

    def test_returned_snapshot_mutation_does_not_change_observed_state(self):
        watcher = PaymentCompletion(ORDER, AMOUNT)
        self.gateway(watcher)
        snapshot = watcher.snapshot()
        snapshot["state"] = "invented"
        snapshot["confirmation"]["ttd_callback_acknowledged"] = True
        self.assert_state(watcher, "gateway_success_ttd_unverified")
        self.assertFalse(watcher.snapshot()["confirmation"]["ttd_callback_acknowledged"])

    def test_failed_save_retries_without_more_payment_events(self):
        save = Mock(side_effect=[False, True])
        watcher = PaymentCompletion(ORDER, AMOUNT, on_update=save)
        with patch("payment_confirmation.time.monotonic", return_value=100) as clock, \
                contextlib.redirect_stdout(io.StringIO()):
            self.gateway(watcher)
            self.assertIsNone(watcher.last_snapshot)
            self.assertFalse(watcher.publish())
            self.gateway(watcher)
            self.assertEqual(save.call_count, 1)
            clock.return_value = 101
            self.assertTrue(watcher.publish())
            self.assertEqual(save.call_count, 2)
            self.assertEqual(watcher.last_snapshot["state"], "gateway_success_ttd_unverified")
            watcher.publish(force=True)
            self.assertEqual(save.call_count, 2)

    def test_final_flush_retries_failed_completion_and_only_saves_latest_evidence(self):
        save = Mock(side_effect=[True, False, True])
        watcher = PaymentCompletion(ORDER, AMOUNT, on_update=save)
        with patch("payment_confirmation.time.monotonic", return_value=100), \
                contextlib.redirect_stdout(io.StringIO()):
            self.gateway(watcher)
            self.callback(watcher)
            self.assertEqual(watcher.last_snapshot["state"], "gateway_success_ttd_unverified")
            self.assertTrue(watcher.publish(force=True))
            self.assertEqual(watcher.last_snapshot["state"], "payment_completion_observed")
        self.assertEqual([call.args[0]["state"] for call in save.call_args_list],
                         ["gateway_success_ttd_unverified", "payment_completion_observed", "payment_completion_observed"])

    def test_conflict_supersedes_pending_success_save(self):
        save = Mock(side_effect=[True, False, True])
        watcher = PaymentCompletion(ORDER, AMOUNT, on_update=save)
        with patch("payment_confirmation.time.monotonic", return_value=100), \
                contextlib.redirect_stdout(io.StringIO()):
            self.gateway(watcher)
            self.callback(watcher)
            self.gateway(watcher, transaction(TXNID="OTHER-TRANSACTION"))
            self.assertEqual(watcher.last_snapshot["state"], "payment_confirmation_conflict")
            watcher.publish(force=True)
        self.assertEqual(save.call_count, 3)
        self.assertEqual(save.call_args.args[0]["state"], "payment_confirmation_conflict")

    def test_write_exception_leaves_evidence_pending_and_warns_once(self):
        save = Mock(side_effect=[OSError("fixture failure"), False, True])
        watcher = PaymentCompletion(ORDER, AMOUNT, on_update=save)
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.gateway(watcher)
            self.assertFalse(watcher.publish(force=True))
            self.assertIsNone(watcher.last_snapshot)
            self.assertTrue(watcher.publish(force=True))
        self.assertEqual(output.getvalue().count("Could not save payment completion evidence"), 1)

    def test_finished_adapter_only_reads_existing_response_and_never_sends_requests(self):
        watcher = PaymentCompletion(ORDER, AMOUNT)
        response = SimpleNamespace(status=200, headers={"content-type": "application/json"},
                                   body=Mock(return_value=json.dumps(gateway_payload()).encode()))
        request = SimpleNamespace(url=STATUS_URL, method="POST", headers={}, post_data="{}",
                                  response=Mock(return_value=response))
        callback_response = SimpleNamespace(status=302, headers={"location": ack_location()}, body=Mock())
        callback_request = SimpleNamespace(url=CALLBACK_URL, method="POST", headers=FORM_HEADERS,
                                           post_data=urlencode(transaction()),
                                           response=Mock(return_value=callback_response))
        with patch("urllib.request.urlopen") as send:
            watcher.finished(request)
            watcher.finished(callback_request)
        send.assert_not_called()
        request.response.assert_called_once_with()
        response.body.assert_called_once_with()
        callback_request.response.assert_called_once_with()
        callback_response.body.assert_not_called()
        self.assert_state(watcher, "payment_completion_observed")

    def test_finished_adapter_ignores_unrelated_requests_and_unavailable_responses(self):
        watcher = PaymentCompletion(ORDER, AMOUNT)
        unrelated = SimpleNamespace(url=TTD + "/common/banks", method="GET", response=Mock())
        watcher.finished(unrelated)
        unrelated.response.assert_not_called()
        for response in (None, SimpleNamespace(status=200, headers={}, body=Mock(side_effect=RuntimeError("closed"))),
                         SimpleNamespace(status=200, headers={}, body=Mock(return_value=b"{")),
                         SimpleNamespace(status=200, headers={"content-length": "65537"}, body=Mock())):
            with self.subTest(response=response):
                request = SimpleNamespace(url=STATUS_URL, method="POST", headers={}, post_data="{}",
                                          response=Mock(return_value=response))
                watcher.finished(request)
                self.assertIsNone(watcher.snapshot())
        self.assertIsNone(watcher.snapshot())


if __name__ == "__main__":
    unittest.main()
