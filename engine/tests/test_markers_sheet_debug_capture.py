"""Sidecar file locking & marker archival, Google Sheets CSV parsing, buffered debug
logging, and redacted RunCapture / BrowserCapture / golden schema tests."""
from __future__ import annotations

import asyncio
import errno
import json
import os
import stat
import sys
from pathlib import Path

import pytest
from filelock import FileLock

from srivani_booking import debug, markers, sheet_source
from srivani_booking.collect_payment_api import (
    BrowserCapture,
    RunCapture,
    analyze_har,
    capture_browser,
    request_record,
    response_record,
    safe_url,
)
from srivani_booking.errors import LOCK_HELD, BookingError, SheetError
from srivani_booking.sheet_source import (
    export_url,
    fetch_csv,
    gviz_url,
    is_publish_csv_url,
    load_sheet,
    parse_credentials,
    resolve_tab_url,
)

FIXTURE_PATH = Path(__file__).parent / "fixtures" / "capture-golden.json"


def write_json(path: Path, data) -> None:
    path.write_text(json.dumps(data), encoding="utf-8")


def test_submission_file_lock_prepare_and_archive_move_markers_safely_including_exdev(tmp_path, monkeypatch):
    logs = tmp_path / "logs"
    monkeypatch.setenv("LOG_ROOT", str(logs))
    attempt = tmp_path / "srivani-attempt.json"
    payment = tmp_path / "srivani-payment.json"

    # Sidecar locking leaves data files absent until written
    release = markers.submission_file_lock(str(attempt), str(payment))
    assert not attempt.exists()
    assert (tmp_path / ".srivani-attempt.json.lock").exists()
    # Re-entrant inside this process
    markers.submission_file_lock(str(attempt), str(payment))()
    release()

    # A lock held elsewhere blocks a new run
    other = FileLock(str(tmp_path / ".srivani-attempt.json.lock"))
    other.acquire()
    try:
        with pytest.raises(BookingError, match="Another booking run is active"):
            markers.submission_file_lock(str(attempt), str(payment))
        assert LOCK_HELD.startswith("Another booking run")
    finally:
        other.release()
    markers.submission_file_lock(str(attempt), str(payment))()  # free again, no leaked in-process lock

    # Existing markers move into logs/attempt and logs/payment
    write_json(attempt, {"state": "unknown", "orderId": "OLD-A"})
    write_json(payment, {"orderId": "OLD-P"})
    markers.prepare_submission_files(str(attempt), str(payment))
    assert not attempt.exists() and not payment.exists()
    archived_attempts = os.listdir(logs / "attempt")
    archived_payments = os.listdir(logs / "payment")
    assert len(archived_attempts) == 1 and len(archived_payments) == 1
    assert json.loads((logs / "attempt" / archived_attempts[0]).read_text())["orderId"] == "OLD-A"

    # EXDEV fallback on archive_completed_attempt
    write_json(attempt, {"state": "failed", "orderId": "ORD-EXDEV"})
    real_link = os.link
    calls = {"n": 0}

    def flaky_link(src, dst, *a, **kw):
        calls["n"] += 1
        if calls["n"] == 1:
            raise OSError(errno.EXDEV, "cross-device link")
        return real_link(src, dst, *a, **kw)

    monkeypatch.setattr(os, "link", flaky_link)
    arch_path = markers.archive_completed_attempt(str(attempt))
    monkeypatch.undo()
    monkeypatch.setenv("LOG_ROOT", str(logs))
    assert Path(arch_path).exists()
    assert not attempt.exists()

    # Unmovable marker fails safely without clobbering
    blocked_dir = tmp_path / "blocked"
    blocked_logs = blocked_dir / "logs"
    blocked_logs.mkdir(parents=True)
    (blocked_logs / "attempt").write_text("file-blocking-mkdir")
    monkeypatch.setenv("LOG_ROOT", str(blocked_logs))
    blocked_attempt = blocked_dir / "srivani-attempt.json"
    write_json(blocked_attempt, {"state": "unknown"})
    with pytest.raises(BookingError, match=r"Could not move the previous srivani-attempt\.json"):
        markers.prepare_submission_files(str(blocked_attempt), str(blocked_dir / "srivani-payment.json"))
    assert blocked_attempt.exists()


def test_session_file_round_trip_is_private_and_sanitised(tmp_path):
    file = tmp_path / "sub" / "ttd-session.json"
    markers.write_session_file(
        str(file),
        username="u@x.com",
        user_id=11,
        token="tok",
        cookies={"JSESSIONID": "A1", "bad;name": "x", "ok": "line\nbreak"},
    )
    if sys.platform != "win32":
        assert stat.S_IMODE(file.stat().st_mode) == 0o600
    data = markers.read_session_file(str(file))
    assert data["username"] == "u@x.com" and data["userId"] == "11" and data["token"] == "tok"
    assert data["cookies"] == {"JSESSIONID": "A1"}
    assert data["createdAt"] and data["lastActiveAt"]

    write_json(file, {"username": "u", "userId": "1", "token": "bad\ntoken"})
    assert markers.read_session_file(str(file)) is None
    assert markers.clear_session_file(str(file)) is True
    assert markers.clear_session_file(str(file)) is True
    assert markers.read_session_file(str(file)) is None


def test_private_json_markers(tmp_path):
    f = tmp_path / "m.json"
    markers.create_private_json(f, {"a": 1})
    if sys.platform != "win32":
        assert stat.S_IMODE(f.stat().st_mode) == 0o600
    with pytest.raises(FileExistsError):
        markers.create_private_json(f, {"a": 2})
    markers.replace_private_json(f, {"a": 3})
    assert json.loads(f.read_text()) == {"a": 3}

    write_json(f, {"state": "submission_may_have_been_sent_check_response_and_TTD_history", "payload_sha256": "abc"})
    markers.reset_unsent_attempt_marker(f, "other")
    assert f.stat().st_size > 0
    markers.reset_unsent_attempt_marker(f, "abc")
    assert f.stat().st_size == 0
    markers.create_private_json(f, {"reused": True})  # empty file may be recreated
    assert json.loads(f.read_text()) == {"reused": True}


CSV_WITH_BOM = (
    '\ufeff"Name",Age,Gender,ID Proof,ID Number\n'
    "Alice,30,Female,Aadhaar,123456789012\n"
    "UPI ID,myupi@okaxis\n"
    "Username,Password,Bank\n"
    "ttd@example.com,pw123,UNION\n"
)


async def test_sheet_source_preserves_exports_bom_credentials_and_body_timeouts(monkeypatch, mini_server):
    export_csv_url = export_url("DOC123", 0)
    gviz_csv_url = gviz_url("DOC123", "Usernames")
    assert is_publish_csv_url(export_csv_url)
    assert is_publish_csv_url(gviz_csv_url)
    assert gviz_csv_url.endswith("sheet=Usernames")
    assert gviz_url("D", "A b/é").endswith("sheet=A%20b%2F%C3%A9")
    assert resolve_tab_url({"sheet": {"doc": "DOC123", "tabs": {"A1": 0}}}, "A1") == export_csv_url
    assert resolve_tab_url({"sheet": {"doc": "DOC123", "by_name": True, "default_tab": "Usernames"}}) == gviz_csv_url
    assert resolve_tab_url({"pilgrims_sheet_csv": "x"}) == "x"
    with pytest.raises(SheetError, match="Available: A1"):
        resolve_tab_url({"sheet": {"doc": "DOC123", "tabs": {"A1": 0}}}, "ZZ")

    # Served by a loopback server through SRIVANI_MOCK_ORIGIN (the real httpx path)
    server = await mini_server(lambda req: (200, [("Content-Type", "text/csv")], CSV_WITH_BOM.encode()), patch_base=False)
    monkeypatch.setenv("SRIVANI_MOCK_ORIGIN", server.origin)

    # fetch_csv preserves the leading BOM (dashboard sheet.js contract)
    raw = await fetch_csv(export_csv_url, timeout=5)
    assert raw[0] == "\ufeff"
    assert server.requests[0].path == "/spreadsheets/d/DOC123/export?format=csv&gid=0"

    # load_sheet strips the BOM and parses pilgrims + credentials
    sheet = await load_sheet(export_csv_url, timeout=5)
    assert sheet["pilgrims"] == [
        {"name": "Alice", "age": 30, "gender": "F", "id_proof_type": 1015, "id_proof_number": "123456789012"}
    ]
    assert sheet["username"] == "ttd@example.com"
    assert sheet["password"] == "pw123"
    assert sheet["payment_gateway"] == "UNION"
    assert sheet["upi_vpa"] == "myupi@okaxis"
    assert parse_credentials([["UPI ID", "solo@upi"]]) == {"upi_vpa": "solo@upi"}

    # Non-publish URLs are refused before any request
    with pytest.raises(SheetError, match="Publish to web"):
        await fetch_csv("https://example.com/x.csv")

    # Non-2xx maps to SheetError
    monkeypatch.setenv("SRIVANI_MOCK_ORIGIN", server.origin)
    server.handler = lambda req: (404, [], b"nope")
    with pytest.raises(SheetError, match="HTTP 404"):
        await fetch_csv(export_csv_url, timeout=5)

    # Stalled body aborts under timeout
    async def stalled(url, timeout):
        async with asyncio.timeout(timeout):
            await asyncio.sleep(30)

    monkeypatch.setattr(sheet_source, "_download", stalled)
    with pytest.raises(SheetError, match="timed out"):
        await fetch_csv(export_csv_url, timeout=0.05)


def test_sheet_parse_errors():
    rows = [["Name", "Age", "Gender", "ID Proof", "ID Number"], ["Bob", "x", "M", "Aadhaar", "1"]]
    with pytest.raises(SheetError, match="age must be a whole number"):
        sheet_source.parse_pilgrims(rows)
    with pytest.raises(SheetError, match="Could not find a pilgrim header"):
        sheet_source.parse_pilgrims([["a", "b"]])


async def test_debug_logger_buffers_hot_path_writes_redacts_secrets_and_formats_lines(tmp_path):
    try:
        f1 = debug.enable_debug(file=str(tmp_path / "run.log"))
        assert debug.is_debug()
        assert Path(f1).name.startswith("run-")
        debug.log_request(
            "POST",
            "https://tirupatibalaji.ap.gov.in/v1/authenticate",
            "tirupatibalaji.ap.gov.in",
            443,
            {"ttd-auth-token": "secret-tok", "content-type": "application/x-www-form-urlencoded"},
            "username=a@b.com&password=mySecretPassword",
        )
        debug.log_response(
            "POST",
            "https://tirupatibalaji.ap.gov.in/v1/authenticate",
            200,
            {"content-type": "application/json"},
            json.dumps({"password": "plainPassword", "userId": "11"}, separators=(",", ":")),
            38,
        )
        # buffered: nothing written until the loop turns or a flush
        assert Path(f1).read_text() == ""
        debug.flush_debug_sync()
        text1 = Path(f1).read_text(encoding="utf-8")
        assert (
            "[NET  >>] POST https://tirupatibalaji.ap.gov.in/v1/authenticate  "
            "(connect tirupatibalaji.ap.gov.in:443)" in text1
        )
        assert "ttd-auth-token: <redacted>" in text1
        assert "password=<redacted>" in text1
        assert '"password":"<redacted>"' in text1
        assert "[NET  <<] POST https://tirupatibalaji.ap.gov.in/v1/authenticate — HTTP 200  (38 ms)" in text1

        debug.log_failure(
            "POST", "https://tirupatibalaji.ap.gov.in/dms/continue", "timeout", "5000ms exceeded", 5000
        )
        await asyncio.sleep(0.025)
        text2 = Path(f1).read_text(encoding="utf-8")
        assert (
            "[NET  !!] POST https://tirupatibalaji.ap.gov.in/dms/continue — "
            "NO SERVER RESPONSE: timeout (5000ms exceeded)  (5000 ms)" in text2
        )
    finally:
        debug.close_debug_sync()
    assert not debug.is_debug()


def test_debug_log_never_contains_password_token_cookie_or_razorpay_signature(tmp_path, monkeypatch):
    monkeypatch.setenv("LOG_ROOT", str(tmp_path / "logs"))
    path = debug.enable_debug(sync=True)
    try:
        assert Path(path).parent == (tmp_path / "logs" / "debug").resolve()
        debug.log_request(
            "POST",
            "https://tirupatibalaji.ap.gov.in/wlpgpayment/x",
            "tirupatibalaji.ap.gov.in",
            443,
            {
                "ttd-auth-token": "TOKEN-SECRET-1",
                "Cookie": "JSESSIONID=COOKIE-SECRET-2",
                "x-payment-nonce": "NONCE-SECRET-3",
                "Authorization": "Bearer AUTH-SECRET-4",
            },
            "razorpay_signature=SIG-SECRET-5&password=PW-SECRET-6&razorpay_payment_id=pay_1",
        )
        debug.log_response(
            "POST",
            "https://tirupatibalaji.ap.gov.in/wlpgpayment/x",
            200,
            {"Set-Cookie": ["JSESSIONID=SETCOOKIE-SECRET-7; Path=/", "ROUTE=r"], "content-type": "application/json"},
            '{"razorpay_signature":"SIG-SECRET-8","pwd":"PW-SECRET-9","ok":true}',
            12,
        )
    finally:
        debug.close_debug_sync()
    text = Path(path).read_text(encoding="utf-8")
    for secret in (
        "TOKEN-SECRET-1",
        "COOKIE-SECRET-2",
        "NONCE-SECRET-3",
        "AUTH-SECRET-4",
        "SIG-SECRET-5",
        "PW-SECRET-6",
        "SETCOOKIE-SECRET-7",
        "SIG-SECRET-8",
        "PW-SECRET-9",
    ):
        assert secret not in text, secret
    assert "razorpay_signature=<redacted>" in text
    assert '"razorpay_signature":"<redacted>"' in text
    assert "razorpay_payment_id=pay_1" in text  # only secrets are redacted


def test_redact_secrets_variants():
    assert debug.redact_secrets("a=1&PASSWORD=x&b=2") == "a=1&PASSWORD=<redacted>&b=2"
    assert debug.redact_secrets('{"password": "a\\"b", "x": 1}') == '{"password": "<redacted>", "x": 1}'
    assert debug.redact_secrets("razorpay_signature=abc") == "razorpay_signature=<redacted>"


def test_safe_url_masks_identifiers_queries_and_fragments():
    assert safe_url("https://h.in/common/getUserDetail/13077985?x=1#f") == "https://h.in/common/getUserDetail/[id]"
    assert safe_url("https://h.in:8443/a/b?q=1") == "https://h.in:8443/a/b"
    assert safe_url("https://h.in:443/a") == "https://h.in/a"
    assert safe_url("ftp://h/a") == "[non-http URL omitted]"
    assert safe_url("not a url") == "[non-http URL omitted]"


async def test_collect_payment_api_key_order_golden_schema_browser_capture_and_har(tmp_path):
    # 1) response_record strict key order: response_body_fields < redirect_to < updated_at
    row_no_redir = request_record(
        "https://tirupatibalaji.ap.gov.in/dms/continue", "POST", "fetch", {"content-type": "application/json"}, "{}", 1
    )
    response_record(row_no_redir, 200, {"content-type": "application/json"}, '{"ok":true}')
    assert "redirect_to" not in row_no_redir
    row_with_redir = request_record(
        "https://tirupatibalaji.ap.gov.in/wlpgpayment/iciciPaymentDetails",
        "POST",
        "fetch",
        {"content-type": "application/json"},
        "{}",
        2,
    )
    response_record(
        row_with_redir,
        302,
        {"content-type": "text/html", "location": "https://tirupatibalaji.ap.gov.in/pg/sendWLPGRequest.jsp?payload=secret"},
        None,
    )
    keys = list(row_with_redir)
    assert keys.index("response_body_fields") < keys.index("redirect_to") < keys.index("updated_at")
    assert row_with_redir["redirect_to"] == "https://tirupatibalaji.ap.gov.in/pg/sendWLPGRequest.jsp"

    # 2) Golden capture schema regression
    golden = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
    expected_keys = [
        "sequence", "url", "method", "resource_type", "status",
        "request_header_names", "request_content_type", "request_body_fields",
        "source", "started_at", "response_content_type", "response_body_fields", "updated_at",
    ]
    for ev in golden["events"]:
        assert list(ev) == expected_keys
        assert ev["source"] in ("node", "browser")

    # 3) RunCapture + BrowserCapture + analyze_har
    assert capture_browser(object(), None) is None
    cap_file = tmp_path / "capture.json"
    cap = RunCapture(cap_file)
    assert json.loads(cap_file.read_text())["capture_state"] == "recording"
    listeners: dict = {}

    class Ctx:
        def on(self, event, fn):
            listeners[event] = fn

        def remove_listener(self, event, fn):
            listeners.pop(event, None)

    ctx = Ctx()
    bc = BrowserCapture(ctx, cap)

    class Resp:
        status = 200
        headers = {"content-type": "application/json", "content-length": "20"}

        @property
        def request(self):
            return req

        async def body(self):
            return json.dumps({"orderId": "ORD-1"}).encode()

    class Req:
        url = "https://tirupatibalaji.ap.gov.in/common/getUserDetail/13077985"
        method = "POST"
        resource_type = "fetch"
        headers = {"content-type": "application/json"}
        post_data = '{"secret":"val"}'
        redirected_from = None

        async def response(self):
            return Resp()

    req = Req()
    listeners["request"](req)
    listeners["requestfinished"](req)
    await asyncio.sleep(0.02)
    bc.detach(ctx)
    bc.detach(ctx)  # idempotent
    assert listeners == {}
    cap.finish()
    saved = json.loads(cap_file.read_text(encoding="utf-8"))
    assert saved["capture_state"] == "finished"
    assert len(saved["events"]) == 1
    assert saved["events"][0]["url"] == "https://tirupatibalaji.ap.gov.in/common/getUserDetail/[id]"
    assert saved["events"][0]["response_body_fields"] == {"orderId": "[redacted]"}
    assert "val" not in json.dumps(saved["events"][0]["request_body_fields"])

    # analyze_har redacts HAR entries cleanly
    har_file = tmp_path / "sample.har"
    har_file.write_text(
        json.dumps(
            {
                "log": {
                    "entries": [
                        {
                            "_resourceType": "xhr",
                            "request": {
                                "method": "POST",
                                "url": "https://securegw.paytm.in/theia/v1/transactionStatus?mid=M&orderId=O",
                                "headers": [{"name": "Content-Type", "value": "application/json"}],
                                "postData": {"text": '{"TXNID":"secret"}'},
                            },
                            "response": {
                                "status": 200,
                                "headers": [{"name": "Content-Type", "value": "application/json"}],
                                "content": {"text": '{"STATUS":"TXN_SUCCESS"}'},
                            },
                        }
                    ]
                }
            }
        ),
        encoding="utf-8",
    )
    har_events, har_trunc = analyze_har(har_file)
    assert har_trunc is False
    assert len(har_events) == 1
    assert har_events[0]["url"] == "https://securegw.paytm.in/theia/v1/transactionStatus"
