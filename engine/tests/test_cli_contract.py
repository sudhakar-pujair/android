"""CLI contract: runs `python -m srivani_booking` as a subprocess against a loopback mock TTD
(SRIVANI_MOCK_ORIGIN) and asserts the stdout line format, exit codes, and the single booking POST.
No real TTD, login, booking or payment is ever contacted."""
from __future__ import annotations

import asyncio
import json
import os
import re
import sys
from email.utils import formatdate
from pathlib import Path

import pytest

ENGINE_ROOT = Path(__file__).resolve().parent.parent
STEP_LINE = re.compile(r"^\[\d{2}\] \d{2}:\d{2}:\d{2}\.\d{3} \S")
DETAIL_LINE = re.compile(r"^     -> \S")

CONFIG = {
    "darshan_date": "today",
    "darshan_price_per_person": 500,
    "donation_per_person": 10000,
    "indian_citizenship_declared": True,
    "corpus_split_accepted": True,
    "terms_accepted": True,
    "payment_gateway": "UNION",
    "initiate_payment": False,
    "continue_race_count": 2,
    "continue_timeout_seconds": 5,
    "booking_parameters": {"slot_id": 31, "slot_name": None, "channel_type_id": 100002, "darshan_type_id": 100077},
    "pilgrims": [{"name": "A", "age": 30, "gender": "M", "id_proof_type": 1015, "id_proof_number": "123456789012"}],
}

SUMMARY = {
    "quotaCount": 5, "quotaReleaseTime": "00:00:01", "slottime": "04:00 PM",
    "minAmount": 10000, "maxAmount": 49999, "darshanAmount": 500, "success": 10, "pending": 0, "released": 20,
}


def json_response(data, status=200, extra=()):
    body = json.dumps(data).encode()
    return status, [("Content-Type", "application/json"), ("Date", formatdate(usegmt=True)), *extra], body


def make_handler(counts, booking_response=None, summary_status=200):
    def handler(req):
        counts[req.path] = counts.get(req.path, 0) + 1
        path = req.path.split("?")[0]
        if path == "/v1/authenticate":
            return json_response({"loginSuccess": True, "userId": "4242"}, extra=[("ttd-auth-token", "tok-cli")])
        if path == "/user/getUserContext":
            return json_response({"userId": "4242", "timeOutPeriod": "1200"})
        if path == "/common/getUserDetail/4242":
            return json_response({"userId": "4242", "userFirstName": "A", "userEmail": "a@b.com", "userPhoneMobile": "9999999999"})
        if path == "/common/isDonorFlag":
            return json_response(False)
        if path == "/dms/darshansummarySrivaniCurrentDay":
            if summary_status != 200:
                return json_response({"message": "Unauthorized"}, status=summary_status)
            return json_response(SUMMARY)
        if path == "/eDonation/trustsandsubtrusts":
            return json_response({"trusts": [{"trustId": 23, "activeFlag": 1, "trustName": "SRIVANI Trust"}]})
        if path == "/dms/getnoOfPersons/10000":
            return json_response({"NoOfPersons": "1"})
        if path == "/dms/validateAmount":
            return 200, [("Date", formatdate(usegmt=True))], b""
        if path == "/common/getlinkstatus":
            return json_response({"enabled": True})
        if path == "/common/banks":
            return json_response({"bankList": [{"pgId": 1, "paymentGatewayName": "UNION"}]})
        if path == "/dms/continue":
            return json_response({"message": "SUCCESS", "paymentNonce": "nonce-cli"})
        if path == "/dms/srivaniCurrentDayDarshanBooking":
            if booking_response is not None:
                return booking_response
            return json_response({"orderId": "ORD-CLI-1", "darshanBookingPilgrimList": [
                {"piligrimName": "A", "piligrimAge": "30", "piligrimGender": "M", "piligrimIdProofType": 1015, "idProofNumber": "123456789012"}]})
        return json_response({"error": f"unexpected {path}"}, status=404)

    return handler


async def run_cli(server, tmp_path, *args, env_extra=None, config=None):
    cfg = tmp_path / "cfg.json"
    cfg.write_text(json.dumps(config or CONFIG), encoding="utf-8")
    env = {
        **os.environ,
        "SRIVANI_MOCK_ORIGIN": server.origin,
        "LOG_ROOT": str(tmp_path / "logs"),
        "TTD_SESSION_FILE": str(tmp_path / "session.json"),
        "TTD_USERNAME": "tester@example.com",
        "TTD_PASSWORD": "pw-secret-123",
        "PYTHONIOENCODING": "utf-8",
        **(env_extra or {}),
    }
    proc = await asyncio.create_subprocess_exec(
        sys.executable, "-u", "-X", "utf8", "-m", "srivani_booking", "--config", str(cfg), *args,
        cwd=ENGINE_ROOT, env=env, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    out, err = await asyncio.wait_for(proc.communicate(), timeout=90)
    return proc.returncode, out.decode("utf-8"), err.decode("utf-8")


def assert_line_format(stdout):
    lines = stdout.splitlines()
    steps = [ln for ln in lines if STEP_LINE.match(ln)]
    assert steps, stdout
    numbers = [int(ln[1:3]) for ln in steps]
    assert numbers == list(range(1, len(numbers) + 1)), "step counter must start at 01 and increase by 1"
    assert any(DETAIL_LINE.match(ln) for ln in lines)


async def test_when_prints_numbered_ist_lines_and_exits_0(mini_server, tmp_path):
    counts = {}
    server = await mini_server(make_handler(counts), patch_base=False)
    code, out, err = await run_cli(server, tmp_path, "--when")
    assert code == 0, err
    assert_line_format(out)
    assert "Logging in as" in out and "Login OK. Authenticated as userId 4242." in out
    assert "Server-reported quota release time: 00:00:01 IST." in out
    assert "pw-secret-123" not in out + err
    assert counts.get("/dms/srivaniCurrentDayDarshanBooking", 0) == 0
    assert counts["/v1/authenticate"] == 1
    # debug log never contains the password or the auth token header value in clear
    logs = list((tmp_path / "logs" / "debug").glob("run-*.log"))
    assert logs
    text = logs[0].read_text(encoding="utf-8")
    assert "[NET  >>]" in text and "pw-secret-123" not in text and "tok-cli" not in text


async def test_check_validates_prerequisites_without_booking(mini_server, tmp_path):
    counts = {}
    server = await mini_server(make_handler(counts), patch_base=False)
    code, out, err = await run_cli(server, tmp_path, "--check", "--no-debug")
    assert code == 0, err
    assert_line_format(out)
    assert "All live prerequisites passed." in out
    assert "Live checks passed; UNION gateway pgId=1." in out
    assert counts.get("/dms/srivaniCurrentDayDarshanBooking", 0) == 0
    assert counts.get("/dms/continue", 0) == 0


async def test_submit_posts_the_booking_exactly_once_and_prints_booking_response(mini_server, tmp_path):
    counts = {}
    server = await mini_server(make_handler(counts), patch_base=False)
    attempt, payment = tmp_path / "attempt.json", tmp_path / "payment.json"
    code, out, err = await run_cli(
        server, tmp_path, "--submit", "--attempt-file", str(attempt), "--payment-file", str(payment),
        "--no-capture", "--continue-race-count", "2", "--lead-ms", "5",
    )
    assert code == 0, err
    assert_line_format(out)
    assert counts["/dms/srivaniCurrentDayDarshanBooking"] == 1
    assert counts["/dms/continue"] >= 1
    assert "BOOKING RESPONSE (srivani-response):" in out
    assert "Order ID: ORD-CLI-1" in out
    assert "Pilgrims confirmed by the server (1):" in out
    assert "Payment completion was not observed." in out
    assert json.loads(attempt.read_text())["state"] == "success"
    assert not payment.exists()  # initiate_payment is false


async def test_submit_with_uncertain_booking_response_exits_3_and_never_retries(mini_server, tmp_path):
    counts = {}
    handler = make_handler(counts, booking_response=(500, [("Content-Type", "text/plain")], b"Internal error"))
    server = await mini_server(handler, patch_base=False)
    code, out, err = await run_cli(
        server, tmp_path, "--submit", "--attempt-file", str(tmp_path / "a.json"),
        "--payment-file", str(tmp_path / "p.json"), "--no-capture",
    )
    assert code == 3
    assert err.startswith("UNKNOWN RESULT:") or "UNKNOWN RESULT:" in err
    assert counts["/dms/srivaniCurrentDayDarshanBooking"] == 1
    assert "BOOKING RESPONSE" in out


async def test_stopped_exit_code_2_for_validation_errors(mini_server, tmp_path):
    server = await mini_server(make_handler({}), patch_base=False)
    bad = {**CONFIG, "pilgrims": [{**CONFIG["pilgrims"][0], "id_proof_number": "1"}]}
    code, out, err = await run_cli(server, tmp_path, "--when", "--no-debug", config=bad)
    assert code == 2
    assert err.startswith("STOPPED:") and "12 digits" in err


async def test_login_only_saves_session_and_keepalive_exit_codes_0_4_1(mini_server, tmp_path):
    counts = {}
    server = await mini_server(make_handler(counts), patch_base=False)
    session = tmp_path / "session.json"
    code, out, err = await run_cli(server, tmp_path, "--login-only", "--no-debug")
    assert code == 0, err
    saved = json.loads(session.read_text())
    assert saved["token"] == "tok-cli" and saved["userId"] == "4242"
    assert "tok-cli" not in out and "pw-secret-123" not in out

    code, out, err = await run_cli(server, tmp_path, "--session-keepalive", "--no-debug")
    assert code == 0, err
    assert "TTD session keep-alive OK for tester@example.com" in out

    rejecting = await mini_server(make_handler({}, summary_status=401), patch_base=False)
    code, out, err = await run_cli(rejecting, tmp_path, "--session-keepalive", "--no-debug")
    assert code == 4
    assert "SESSION_REJECTED:" in err

    flaky = await mini_server(make_handler({}, summary_status=502), patch_base=False)
    code, out, err = await run_cli(flaky, tmp_path, "--session-keepalive", "--no-debug")
    assert code == 1
    assert "KEEPALIVE_TRANSIENT:" in err


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX SIGINT delivery")
async def test_sigint_exits_130_with_stop_message_during_countdown(mini_server, tmp_path):
    import signal

    release_in_future = "23:59:58"
    counts = {}
    base = make_handler(counts)

    def handler(req):
        if req.path.split("?")[0] == "/dms/darshansummarySrivaniCurrentDay":
            return json_response({**SUMMARY, "quotaReleaseTime": release_in_future})
        return base(req)

    server = await mini_server(handler, patch_base=False)
    cfg = tmp_path / "cfg.json"
    cfg.write_text(json.dumps(CONFIG), encoding="utf-8")
    env = {**os.environ, "SRIVANI_MOCK_ORIGIN": server.origin, "LOG_ROOT": str(tmp_path / "logs"),
           "TTD_SESSION_FILE": str(tmp_path / "session.json"), "TTD_USERNAME": "t@example.com", "TTD_PASSWORD": "pw"}
    proc = await asyncio.create_subprocess_exec(
        sys.executable, "-u", "-X", "utf8", "-m", "srivani_booking", "--config", str(cfg), "--submit", "--no-capture",
        "--attempt-file", str(tmp_path / "a.json"), "--payment-file", str(tmp_path / "p.json"), "--no-debug",
        cwd=ENGINE_ROOT, env=env, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    seen = b""
    try:
        while b"Remaining Time" not in seen:
            chunk = await asyncio.wait_for(proc.stdout.read(512), timeout=60)
            if not chunk:
                break
            seen += chunk
        proc.send_signal(signal.SIGINT)
        _, err = await asyncio.wait_for(proc.communicate(), timeout=10)
    finally:
        if proc.returncode is None:
            proc.kill()
    assert proc.returncode == 130
    assert b"Stopped. If an attempt file exists, check TTD history before another attempt." in err
    assert counts.get("/dms/srivaniCurrentDayDarshanBooking", 0) == 0
