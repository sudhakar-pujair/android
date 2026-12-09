"""Runner tests: argv, config merge, secrets, single booking POST, Stop, patch restoration."""
from __future__ import annotations

import json
import threading

import pytest

from srivani_android import runner
from srivani_android.runner import Run, RunnerError, build_argv

from conftest import BOOKING_PATH, PASSWORD, TOKEN, FakeSink, FakeStore, all_text, ttd_handler, json_response


def argv_for(paths, mode, **kw):
    return build_argv(
        mode,
        config_path=paths["config"],
        session_file=paths["session"],
        attempt_file=paths["attempt"],
        payment_file=paths["payment"],
        **kw,
    )


def inline_run_argv(paths, **kw):
    """Run argv with the pilgrims taken from the inline config (no sheet is read)."""
    argv = argv_for(paths, "run", tab="A1", **kw)
    del argv[argv.index("--tab"):argv.index("--tab") + 2]
    return argv + ["--no-capture"]


def env_for(paths):
    return {
        "LOG_ROOT": paths["log_root"],
        "TTD_SESSION_FILE": paths["session"],
        "TTD_USERNAME": "tester@example.com",
        "VERBOSE": "1",
    }


def make_run(paths, mode, store, sink, password=PASSWORD, **kw):
    return Run(
        argv_for(paths, mode, **kw),
        env=env_for(paths),
        password=password,
        sink=sink,
        store=store,
    )


# -- argv / config ----------------------------------------------------------


def test_build_argv_run_matches_dashboard_shape(paths):
    argv = argv_for(paths, "run", tab="A1", gateway="HDFC", continue_race_count="5", continue_lead_ms=20,
                    quota_refresh_seconds=90, continue_parallel=False, no_ntp=True, show_aadhaar=True)
    assert argv[:4] == ["--config", paths["config"], "--submit", "--tab"]
    for flag, value in [("--tab", "A1"), ("--gateway", "HDFC"), ("--continue-race-count", "5"),
                        ("--lead-ms", "20"), ("--quota-refresh-seconds", "90"), ("--session-file", paths["session"])]:
        assert argv[argv.index(flag) + 1] == value
    for flag in ("--continue-sequential", "--no-ntp", "--show-aadhaar", "--require-session", "--no-browser-login"):
        assert flag in argv
    assert "--no-quota-refresh" not in argv
    assert PASSWORD not in " ".join(argv)


def test_build_argv_quota_refresh_off_skips_seconds(paths):
    argv = argv_for(paths, "run", tab="A1", quota_refresh=False, quota_refresh_seconds=30)
    assert "--no-quota-refresh" in argv and "--quota-refresh-seconds" not in argv


@pytest.mark.parametrize("kw", [
    {"continue_race_count": 0}, {"continue_race_count": 101}, {"continue_race_count": "x"}, {"continue_race_count": True},
    {"continue_lead_ms": -1}, {"continue_lead_ms": 10001}, {"gateway": "PAYTM"},
    {"quota_refresh_seconds": 0}, {"quota_refresh_seconds": 601},
])
def test_build_argv_rejects_bad_values(paths, kw):
    with pytest.raises(RunnerError):
        argv_for(paths, "run", tab="A1", **kw)


def test_build_argv_requires_tab_for_run_and_known_mode(paths):
    with pytest.raises(RunnerError):
        argv_for(paths, "run")
    with pytest.raises(RunnerError):
        argv_for(paths, "nope")


def test_login_and_keepalive_argv(paths):
    login = argv_for(paths, "login")
    assert "--login-only" in login and "--no-debug" in login and "--submit" not in login
    keep = argv_for(paths, "keepalive")
    assert "--session-keepalive" in keep


def test_write_runtime_config_overlays_settings(tmp_path):
    defaults = {"continue_race_count": 3, "quota_refresh_seconds": 120,
                "sheet": {"doc": "D0", "webapp": "W0", "tabs": {"A1": 0}}}
    settings = {"continue_race_count": 7, "continue_lead_ms": None,
                "sheet": {"doc": "D1", "tabs": {"B1": 5}, "webapp": None, "login_details_webapp": "L1"}}
    dest = tmp_path / "cfg" / "srivani-config.json"
    runner.write_runtime_config(json.dumps(defaults), json.dumps(settings), str(dest))
    cfg = json.loads(dest.read_text())
    assert cfg["continue_race_count"] == 7 and cfg["quota_refresh_seconds"] == 120
    assert "continue_lead_ms" not in cfg
    assert cfg["sheet"] == {"doc": "D1", "webapp": "W0", "tabs": {"B1": 5}, "login_details_webapp": "L1"}
    assert cfg["browser_login"] is False


# -- login / session / secrets ----------------------------------------------


def login(paths, store, sink=None):
    sink = sink or FakeSink()
    code = make_run(paths, "login", store, sink).execute()
    return code, sink


def test_login_keeps_token_in_store_only_and_never_prints_secrets(ttd, paths, monkeypatch):
    ttd()
    store = FakeStore()
    code, sink = login(paths, store)
    assert code == 0, sink.text
    saved = json.loads(store.value)
    assert saved["token"] == TOKEN and saved["userId"] == "4242" and saved["username"] == "tester@example.com"
    assert "Login OK. Authenticated as userId 4242." in sink.text
    assert PASSWORD not in sink.text and TOKEN not in sink.text
    disk = all_text(paths["tmp"])
    assert TOKEN not in disk and PASSWORD not in disk
    import os
    assert "TTD_PASSWORD" not in os.environ
    assert not (paths["tmp"] / "session-sentinel.json").exists()


def test_password_is_redacted_if_it_ever_reaches_output():
    sink = FakeSink()
    writer = runner.LineWriter(sink, [PASSWORD])
    writer.add_secret(TOKEN)
    writer.write(f"x {PASSWORD} y\n{TOKEN}")
    writer.finish()
    assert sink.lines == ["x *** y", "***"]


def test_keepalive_and_logout_use_the_store(ttd, paths):
    ttd()
    store = FakeStore()
    login(paths, store)
    sink = FakeSink()
    assert make_run(paths, "keepalive", store, sink, password=None).execute() == 0, sink.text
    assert "keep-alive OK for tester@example.com" in sink.text
    assert json.loads(store.value)["lastActiveAt"]
    assert TOKEN not in sink.text


# -- booking -----------------------------------------------------------------


def test_run_posts_the_booking_exactly_once_and_leaks_nothing(ttd, paths):
    server = ttd()
    store = FakeStore()
    login(paths, store)
    sink = FakeSink()
    argv = inline_run_argv(paths, continue_race_count=2, continue_lead_ms=5)
    code = Run(argv, env=env_for(paths), password=PASSWORD, sink=sink, store=store).execute()
    assert code == 0, sink.text
    assert server.count(BOOKING_PATH) == 1
    assert server.count("/dms/continue") >= 1
    assert "Order ID: ORD-AD-1" in sink.text
    assert "Payment completion was not observed." in sink.text
    assert PASSWORD not in sink.text and TOKEN not in sink.text
    disk = all_text(paths["tmp"])
    assert TOKEN not in disk and PASSWORD not in disk
    assert json.loads(open(paths["attempt"]).read())["state"] == "success"


def test_uncertain_booking_is_not_retried(ttd, paths):
    server = ttd(ttd_handler(booking_response=(500, [("Content-Type", "text/plain")], b"Internal error")))
    store = FakeStore()
    login(paths, store)
    argv = inline_run_argv(paths)
    sink = FakeSink()
    code = Run(argv, env=env_for(paths), password=PASSWORD, sink=sink, store=store).execute()
    assert code == 3
    assert "UNKNOWN RESULT:" in sink.text
    assert server.count(BOOKING_PATH) == 1


def test_run_without_matching_session_is_refused_before_any_booking(ttd, paths):
    server = ttd()
    sink = FakeSink()
    argv = inline_run_argv(paths)
    code = Run(argv, env=env_for(paths), password=PASSWORD, sink=sink, store=FakeStore()).execute()
    assert code != 0
    assert server.count(BOOKING_PATH) == 0 and server.count("/v1/authenticate") == 0


def test_stop_cancels_cleanly_during_countdown(ttd, paths):
    server = ttd(ttd_handler(release_time="23:59:58"))
    store = FakeStore()
    login(paths, store)
    argv = inline_run_argv(paths)
    argv += ["--no-debug"]
    sink = FakeSink()
    run = Run(argv, env=env_for(paths), password=PASSWORD, sink=sink, store=store)
    result = {}
    thread = threading.Thread(target=lambda: result.setdefault("code", run.execute()))
    thread.start()
    sink.wait_for("Remaining Time")
    run.cancel()
    thread.join(timeout=20)
    assert not thread.is_alive()
    assert result["code"] == 130
    assert runner.STOP_MESSAGE in sink.text
    assert server.count(BOOKING_PATH) == 0


def test_cancel_before_start_returns_130_without_contacting_ttd(ttd, paths):
    server = ttd()
    sink = FakeSink()
    run = make_run(paths, "login", FakeStore(), sink)
    run.cancel()
    assert run.execute() == 130
    assert runner.STOP_MESSAGE in sink.text
    assert server.requests == []


def test_a_run_can_only_execute_once(ttd, paths):
    ttd()
    store = FakeStore()
    run = make_run(paths, "login", store, FakeSink())
    assert run.execute() == 0
    with pytest.raises(RuntimeError):
        run.execute()


def test_patches_and_streams_are_restored_and_steps_restart(ttd, paths):
    import sys
    from srivani_booking import icici_payment, razorpay_payment, srivani_booking as engine
    from srivani_booking import http as ttd_http

    ttd()
    before = (engine.read_session_file, engine.write_session_file, engine.clear_session_file,
              engine._install_sigint, icici_payment.CheckoutBrowser, razorpay_payment.RazorpayCheckoutBrowser,
              sys.stdout, sys.stderr, ttd_http.BASE)
    store = FakeStore()
    code, first = login(paths, store)
    assert code == 0
    _, second = login(paths, store)
    after = (engine.read_session_file, engine.write_session_file, engine.clear_session_file,
             engine._install_sigint, icici_payment.CheckoutBrowser, razorpay_payment.RazorpayCheckoutBrowser,
             sys.stdout, sys.stderr, ttd_http.BASE)
    assert before == after
    assert first.lines[0].startswith("[01] ") and second.lines[0].startswith("[01] ")


def test_new_run_builds_from_json_spec_and_validates(paths):
    spec = {
        "mode": "run",
        "params": {"tab": "A1", "gateway": "UNION", "continue_race_count": 4, "quota_refresh": None, "ignored": 1},
        "paths": {"config": paths["config"], "session": paths["session"], "attempt": paths["attempt"], "payment": paths["payment"]},
        "env": {"LOG_ROOT": paths["log_root"]},
    }
    run = runner.new_run(json.dumps(spec), PASSWORD, FakeSink(), FakeStore())
    assert run._argv[run._argv.index("--continue-race-count") + 1] == "4"
    assert "--require-session" in run._argv and PASSWORD not in " ".join(run._argv)
    assert run._env == {"LOG_ROOT": paths["log_root"]}
    spec["params"]["gateway"] = "PAYTM"
    with pytest.raises(RunnerError):
        runner.new_run(json.dumps(spec), PASSWORD, FakeSink(), FakeStore())
