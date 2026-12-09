"""Config defaults and zero-prewarm verification for the fresh SRIVANI booking engine."""
from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from srivani_booking.http import Client

ENGINE_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = ENGINE_ROOT / "srivani_booking"
CONFIG_PATH = ENGINE_ROOT / "srivani-config.json"
JS_CONFIG = ENGINE_ROOT.parent / "js" / "srivani-config.json"


def test_config_sets_10ms_lead_120s_quota_refresh_sheet_metadata_and_omits_prewarm_fields():
    cfg = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))

    assert cfg["continue_lead_ms"] == 0
    assert cfg["quota_refresh_seconds"] == 120
    assert cfg["continue_timeout_seconds"] == 0
    assert cfg["continue_race_count"] == 3
    assert cfg["browser_http"] is False

    for key in ("warm_lead_ms", "warm_count", "dns_prewarm", "portal_bootstrap"):
        assert key not in cfg

    assert isinstance(cfg["sheet"]["doc"], str) and len(cfg["sheet"]["doc"]) > 10
    assert cfg["sheet"]["webapp"].startswith("https://script.google.com/")
    assert cfg["sheet"]["login_details_webapp"].startswith("https://script.google.com/")
    assert sorted(cfg["sheet"]["tabs"]) == ["A1", "A2", "A3", "B1", "B2", "B3", "C1", "C2", "C3", "D1", "D2", "D3"]


@pytest.mark.skipif(not JS_CONFIG.exists(), reason="js/ engine already removed")
def test_engine_config_is_byte_identical_to_js_config():
    assert CONFIG_PATH.read_bytes() == JS_CONFIG.read_bytes()


def test_engine_package_contains_zero_dns_prewarm_pool_prewarm_or_portal_bootstrap_code():
    assert not (SRC_DIR / "dns.py").exists(), "dns.py must not exist"
    for attr in ("warm_connections", "warmConnections", "warm"):
        assert not hasattr(Client, attr), f"Client must have no {attr}"

    forbidden = [
        "prefetchAll",
        "prefetch_all",
        "applyDnsCache",
        "apply_dns_cache",
        "warmConnections",
        "warm_connections",
        "warm_lead_ms",
        "warm_count",
        "resolveWarmSettings",
        "resolve_warm_settings",
        "loadPortalContext",
        "load_portal_context",
        "shouldRunPortalBootstrap",
        "should_run_portal_bootstrap",
        "activeEnv",
        "getTimerProperties",
        "get_timer_properties",
        "serviceAndRequestTypeIds",
        "getAllCountryDetails",
        "get_all_country_details",
    ]
    py_files = sorted(SRC_DIR.glob("*.py"))
    assert len(py_files) >= 10
    for path in py_files:
        content = path.read_text(encoding="utf-8")
        for token in forbidden:
            assert token not in content, f"Forbidden prewarm/prefetch symbol '{token}' found in {path.name}"
        assert not re.search(r"\bpre_?warm", content, re.IGNORECASE), f"prewarm reference in {path.name}"


# ---------------------------------------------------------------------------
# validate_config / parse_cli / offline preview (ported from config-and-defaults.test.js)
# ---------------------------------------------------------------------------
import subprocess
import sys

from srivani_booking.errors import BookingError
from srivani_booking.log import format_darshan_date, ist_date_string
from srivani_booking.srivani_booking import (
    DEFAULT_CONTINUE_LEAD_MS,
    DEFAULT_QUOTA_REFRESH_SECONDS,
    parse_cli,
    resolve_browser_http_mode,
    validate_config,
)


def valid_pilgrim(**overrides):
    base = {"name": "Aravind Kumar", "age": 34, "gender": "M", "id_proof_type": 1015, "id_proof_number": "123456789012"}
    base.update(overrides)
    return base


def valid_config(**overrides):
    base = {
        "darshan_date": "today",
        "darshan_price_per_person": 500,
        "donation_per_person": 10000,
        "indian_citizenship_declared": True,
        "corpus_split_accepted": True,
        "terms_accepted": True,
        "booking_parameters": {"slot_id": 31, "slot_name": None, "channel_type_id": 100002, "darshan_type_id": 100077},
        "pilgrims": [valid_pilgrim()],
    }
    base.update(overrides)
    return base


def test_default_constants_match_spec():
    assert DEFAULT_CONTINUE_LEAD_MS == 0
    assert DEFAULT_QUOTA_REFRESH_SECONDS == 120


def test_validate_config_builds_ttd_payload_and_enforces_current_day_pilgrim_and_amount_rules():
    payload = validate_config(
        valid_config(
            donation_extra=500,
            pilgrims=[
                valid_pilgrim(),
                valid_pilgrim(name="Lakshmi Devi", age=29, gender="F", id_proof_type=1013, id_proof_number="ab12345"),
            ],
        )
    )
    assert payload["darshanDate"] == format_darshan_date()
    assert payload["noOfPersons"] == "2"
    assert payload["darshanAmount"] == 1000
    assert payload["donationAmount"] == 20500
    assert payload["totalAmount"] == 21500
    assert payload["slotId"] == 31
    assert payload["slotName"] is None
    assert payload["darshanBookingPilgrimList"][1]["idProofNumber"] == "AB12345"
    assert list(payload) == [
        "darshanDate", "userId", "darshanAmount", "donationAmount", "totalAmount", "noOfPersons",
        "slotId", "slotName", "channelTypeId", "darshanTypeId", "darshanBookingPilgrimList",
    ]
    assert validate_config(valid_config(darshan_date=ist_date_string()))["darshanDate"] == format_darshan_date()
    assert validate_config(valid_config(darshan_date=format_darshan_date()))["darshanDate"] == format_darshan_date()

    with pytest.raises(BookingError, match="current-day booking only"):
        validate_config(valid_config(darshan_date="2099-01-01"))
    with pytest.raises(BookingError, match="same ID"):
        validate_config(valid_config(pilgrims=[valid_pilgrim(), valid_pilgrim(name="Dup")]))
    with pytest.raises(BookingError, match="12 digits"):
        validate_config(valid_config(pilgrims=[valid_pilgrim(id_proof_number="12345")]))
    with pytest.raises(BookingError, match="exceeds max_total"):
        validate_config(valid_config(max_total=5000))
    with pytest.raises(BookingError, match="Supply 1.4 pilgrims"):
        validate_config(valid_config(pilgrims=[valid_pilgrim(id_proof_number=str(100000000000 + i)) for i in range(5)]))


def test_parse_cli_supports_all_dashboard_flags_and_defaults():
    parsed = parse_cli(
        [
            "--config", "srivani-config.json", "--submit", "--tab", "A1", "--no-ntp", "--show-aadhaar",
            "--continue-race-count", "5", "--continue-sequential", "--lead-ms", "10", "--gateway", "UNION",
            "--quota-refresh-seconds", "120", "--slot-name", "4:00 pm", "--browser-http",
            "--session-file", "/tmp/ttd-session.json", "--require-session",
        ]
    )
    assert parsed.submit is True
    assert parsed.tab == "A1"
    assert parsed.no_ntp is True
    assert parsed.show_aadhaar is True
    assert parsed.continue_race_count == 5
    assert parsed.continue_sequential is True
    assert parsed.lead_ms == 10
    assert parsed.gateway == "UNION"
    assert parsed.quota_refresh is True
    assert parsed.quota_refresh_seconds == 120
    assert parsed.slot_name == "04:00 PM"
    assert parsed.browser_http is True
    assert parsed.session_file == "/tmp/ttd-session.json"
    assert parsed.require_session is True
    assert resolve_browser_http_mode({}) is False
    assert resolve_browser_http_mode({"browser_http": True}) is True
    assert resolve_browser_http_mode({"browser_http": "auto"}) == "auto"

    base = ["--config", "srivani-config.json", "--submit"]
    assert parse_cli(base).no_ntp is True
    assert parse_cli([*base, "--ntp"]).no_ntp is False
    with_server = parse_cli([*base, "--ntp-server", "pool.ntp.org"])
    assert with_server.no_ntp is False and with_server.ntp_server == "pool.ntp.org"


def test_parse_cli_accepts_every_flag_the_dashboard_passes():
    parsed = parse_cli(
        [
            "--config", "srivani-config.json", "--submit", "--tab", "B2", "--no-ntp", "--show-aadhaar",
            "--continue-race-count", "7", "--continue-sequential", "--lead-ms", "12.5", "--gateway", "HDFC",
            "--no-quota-refresh", "--quota-refresh-seconds", "90", "--slot-name", "04:00 PM", "--node-http",
            "--session-file", "s.json", "--no-debug",
        ]
    )
    assert parsed.browser_http is False and parsed.quota_refresh is False and parsed.debug is False
    assert parsed.lead_ms == 12.5
    login = parse_cli(["--config", "c.json", "--login-only", "--session-file", "s.json", "--no-debug", "--browser-http"])
    assert login.login_only is True
    keepalive = parse_cli(["--config", "c.json", "--session-keepalive", "--session-file", "s.json"])
    assert keepalive.session_keepalive is True


@pytest.mark.parametrize(
    "bad_flags",
    [
        ["--browser-http", "--node-http", "--when"],
        ["--browser-login", "--no-browser-login", "--when"],
        ["--ntp", "--no-ntp", "--when"],
        ["--session-keepalive", "--submit"],
        ["--when", "--require-session"],
        ["--capture-file", "/tmp/c.json", "--no-capture"],
        ["--bogus"],
        ["--lead-ms", "-1"],
        ["--quota-refresh-seconds", "601"],
        ["--continue-race-count", "0"],
        ["--slot-name", "later"],
        ["--tab"],
    ],
)
def test_parse_cli_rejects_invalid_combinations_with_exit_2(bad_flags, capsys):
    with pytest.raises(SystemExit) as exc:
        parse_cli(["--config", str(CONFIG_PATH), *bad_flags])
    assert exc.value.code == 2
    assert "Usage: srivani-book" in capsys.readouterr().err


def test_parse_cli_requires_config_and_help_exits_2(capsys):
    for flags in ([], ["--help"], ["-h"], ["--config", "x.json", "--help"]):
        with pytest.raises(SystemExit) as exc:
            parse_cli(flags)
        assert exc.value.code == 2
    assert "Usage: srivani-book" in capsys.readouterr().err


def run_engine(args, **kwargs):
    env = {**__import__("os").environ, "PYTHONIOENCODING": "utf-8"}
    return subprocess.run(
        [sys.executable, "-u", "-X", "utf8", "-m", "srivani_booking", *args],
        cwd=ENGINE_ROOT, capture_output=True, text=True, encoding="utf-8", env=env, timeout=60, **kwargs,
    )


def test_cli_help_prints_usage_to_stderr_and_exits_2():
    result = run_engine(["--help"])
    assert result.returncode == 2
    assert result.stdout == ""
    assert result.stderr.startswith("Usage: srivani-book --config <file>")


def test_offline_cli_preview_prints_fixed_or_auto_reporting_time_status_cleanly(tmp_path):
    cfg = tmp_path / "cfg.json"
    cfg.write_text(json.dumps(valid_config()), encoding="utf-8")
    auto = run_engine(["--config", str(cfg), "--no-debug"])
    assert auto.returncode == 0, auto.stderr
    assert "Reporting Time (slotName) Auto \u2014 will read slottime from the website." in auto.stdout
    assert re.search(r"\*{8}9012", auto.stdout)
    assert "Offline preview only. No requests sent." in auto.stdout
    fixed = run_engine(["--config", str(cfg), "--slot-name", "04:00 PM", "--show-aadhaar", "--no-debug"])
    assert fixed.returncode == 0, fixed.stderr
    assert "Reporting Time (slotName) fixed: 04:00 PM \u2014 will not read from the website." in fixed.stdout
    assert "123456789012" in fixed.stdout


def test_browser_http_flag_prints_one_explanatory_line_and_node_http_is_a_noop(tmp_path):
    cfg = tmp_path / "cfg.json"
    cfg.write_text(json.dumps(valid_config()), encoding="utf-8")
    browser = run_engine(["--config", str(cfg), "--browser-http", "--no-debug"])
    assert browser.returncode == 0, browser.stderr
    assert browser.stdout.count("browser_http (Chrome HTTP/2) is not supported by the Python engine") == 1
    node = run_engine(["--config", str(cfg), "--node-http", "--no-debug"])
    assert node.returncode == 0 and "not supported" not in node.stdout
