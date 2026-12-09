"""In-process runner for the Srivani booking engine on Android.

The engine is imported unmodified. Everything device specific is done by
patching module attributes for the duration of one run:

* ``read_session_file`` / ``write_session_file`` / ``clear_session_file`` in
  ``srivani_booking.srivani_booking`` are redirected to a Kotlin session store
  (EncryptedSharedPreferences), so the TTD token never touches a plain file.
* ``_install_sigint`` is a no-op (signal handlers only work on the main
  thread); Stop cancels the engine task instead.
* ``icici_payment.CheckoutBrowser`` and ``razorpay_payment.RazorpayCheckoutBrowser``
  are replaced by WebView-backed adapters (see ``checkout.py``).
* stdout/stderr are replaced by a line writer that hands each line to Kotlin.

The TTD password reaches the engine only through ``os.environ["TTD_PASSWORD"]``
for the duration of the call. It is never put on argv, in a file or in a log.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import os
import sys
import threading
from typing import Any, Callable, Iterator, Optional
from urllib.parse import urlsplit

ALLOWED_GATEWAYS = ("UNION", "ICICI", "HDFC")
MODES = ("run", "login", "keepalive", "when", "check")
STOP_MESSAGE = "Stopped. If an attempt file exists, check TTD history before another attempt."
EXIT_STOPPED = 130
REDACTED = "***"


class RunnerError(ValueError):
    """Invalid run parameters (maps to the dashboard's BranchError / HTTP 400)."""


# ---------------------------------------------------------------------------
# argv / config
# ---------------------------------------------------------------------------


def _to_int(value: Any) -> Optional[int]:
    """Strict integer parse, like dashboard run.js _toInt."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        text = value.strip()
        sign_stripped = text[1:] if text[:1] in "+-" else text
        if sign_stripped.isascii() and sign_stripped.isdigit():
            return int(text)
    return None


def build_argv(
    mode: str,
    *,
    config_path: str,
    session_file: str,
    tab: Optional[str] = None,
    attempt_file: Optional[str] = None,
    payment_file: Optional[str] = None,
    no_ntp: bool = False,
    show_aadhaar: bool = False,
    continue_race_count: Any = None,
    gateway: Optional[str] = None,
    continue_lead_ms: Any = None,
    quota_refresh: bool = True,
    quota_refresh_seconds: Any = None,
    continue_parallel: bool = True,
) -> list[str]:
    """Engine argv (without the program name). Mirrors dashboard run.js buildArgv."""
    if mode not in MODES:
        raise RunnerError(f"invalid mode: '{mode}'")
    argv = ["--config", config_path]
    if mode == "login":
        return argv + ["--login-only", "--session-file", session_file, "--no-browser-login", "--no-debug"]
    if mode == "keepalive":
        return argv + ["--session-keepalive", "--session-file", session_file, "--no-browser-login", "--no-debug"]
    argv.append({"run": "--submit", "when": "--when", "check": "--check"}[mode])
    if tab is not None:
        argv += ["--tab", tab]
    elif mode == "run":
        raise RunnerError("a tab is required")
    if no_ntp:
        argv.append("--no-ntp")
    if show_aadhaar:
        argv.append("--show-aadhaar")
    if continue_race_count is not None:
        count = _to_int(continue_race_count)
        if count is None or count < 1 or count > 100:
            raise RunnerError("Retry times must be an integer between 1 and 100")
        argv += ["--continue-race-count", str(count)]
    if continue_lead_ms is not None:
        lead = _to_int(continue_lead_ms)
        if lead is None or lead < 0 or lead > 10000:
            raise RunnerError("continue lead (ms) must be an integer between 0 and 10000")
        argv += ["--lead-ms", str(lead)]
    if gateway is not None:
        if gateway not in ALLOWED_GATEWAYS:
            raise RunnerError(f"invalid bank: '{gateway}'")
        argv += ["--gateway", gateway]
    if quota_refresh is False:
        argv.append("--no-quota-refresh")
    elif quota_refresh_seconds is not None:
        secs = _to_int(quota_refresh_seconds)
        if secs is None or secs < 1 or secs > 600:
            raise RunnerError("Quota refresh (s) must be an integer between 1 and 600")
        argv += ["--quota-refresh-seconds", str(secs)]
    if continue_parallel is False:
        argv.append("--continue-sequential")
    if mode == "run":
        if attempt_file:
            argv += ["--attempt-file", attempt_file]
        if payment_file:
            argv += ["--payment-file", payment_file]
        argv += ["--session-file", session_file, "--require-session"]
    else:
        argv += ["--session-file", session_file]
    argv.append("--no-browser-login")
    return argv


_SETTINGS_SCALARS = ("continue_race_count", "continue_lead_ms", "quota_refresh_seconds")
_SETTINGS_SHEET = ("doc", "tabs", "webapp", "login_details_webapp")


def merge_config(defaults: dict[str, Any], settings: dict[str, Any]) -> dict[str, Any]:
    """Engine defaults overlaid with the app settings (null/absent settings keep defaults)."""
    config = json.loads(json.dumps(defaults))
    for key in _SETTINGS_SCALARS:
        if settings.get(key) is not None:
            config[key] = settings[key]
    sheet_in = settings.get("sheet")
    if isinstance(sheet_in, dict):
        sheet = config.get("sheet")
        if not isinstance(sheet, dict):
            sheet = config["sheet"] = {}
        for key in _SETTINGS_SHEET:
            if sheet_in.get(key) is not None:
                sheet[key] = sheet_in[key]
    # The device has no Chrome to attach to (CDP login is a desktop-only fallback).
    config["browser_login"] = False
    return config


def merged_config_json(defaults_json: str, settings_json: str) -> str:
    """The effective config (defaults overlaid with the app settings) as JSON."""
    return json.dumps(merge_config(json.loads(defaults_json or "{}"), json.loads(settings_json or "{}")))


def write_runtime_config(defaults_json: str, settings_json: str, dest_path: str) -> str:
    """Write the merged runtime ``srivani-config.json`` and return its path."""
    config = merge_config(json.loads(defaults_json or "{}"), json.loads(settings_json or "{}"))
    os.makedirs(os.path.dirname(dest_path) or ".", exist_ok=True)
    with open(dest_path, "w", encoding="utf-8") as fh:
        json.dump(config, fh, ensure_ascii=False, indent=2)
    return dest_path


# ---------------------------------------------------------------------------
# stdout/stderr capture
# ---------------------------------------------------------------------------


class LineWriter:
    """File-like object that forwards each complete line to ``sink.onLine(line)``.

    Known secrets (password, token) are replaced before a line leaves the
    process, as a last line of defence; the engine does not print them.
    """

    encoding = "utf-8"
    errors = "replace"

    def __init__(self, sink: Any, secrets: Optional[list[str]] = None) -> None:
        self._sink = sink
        self._secrets = [s for s in (secrets or []) if s]
        self._buf = ""
        self._lock = threading.Lock()

    def add_secret(self, secret: Optional[str]) -> None:
        if secret and secret not in self._secrets:
            self._secrets.append(secret)

    def _emit(self, line: str) -> None:
        for secret in self._secrets:
            line = line.replace(secret, REDACTED)
        self._sink.onLine(line)

    def write(self, text: Any) -> int:
        if isinstance(text, bytes):
            text = text.decode("utf-8", "replace")
        text = str(text)
        with self._lock:
            self._buf += text.replace("\r\n", "\n").replace("\r", "\n")
            *lines, self._buf = self._buf.split("\n")
            for line in lines:
                self._emit(line)
        return len(text)

    def flush(self) -> None:
        return None

    def finish(self) -> None:
        with self._lock:
            if self._buf:
                self._emit(self._buf)
                self._buf = ""

    def isatty(self) -> bool:
        return False

    def writable(self) -> bool:
        return True


# ---------------------------------------------------------------------------
# session store patch
# ---------------------------------------------------------------------------


def _session_functions(store: Any, writer: LineWriter) -> dict[str, Callable[..., Any]]:
    from srivani_booking import markers

    def read_session_file(_file: Any = None) -> Optional[dict[str, Any]]:
        try:
            raw = store.readSession()
            if not raw:
                return None
            data = json.loads(str(raw))
            if not isinstance(data, dict):
                return None
            username = data["username"].strip() if isinstance(data.get("username"), str) else ""
            user_id_raw = data.get("userId")
            user_id = str(user_id_raw).strip() if user_id_raw is not None else ""
            token = data["token"].strip() if isinstance(data.get("token"), str) else ""
            if not username or not user_id or not token or markers._NEWLINE.search(token):
                return None
            writer.add_secret(token)
            return {
                "username": username,
                "userId": user_id,
                "token": token,
                "cookies": markers._sanitize_cookies(data.get("cookies")),
                "createdAt": data.get("createdAt") or None,
                "lastActiveAt": data.get("lastActiveAt") or data.get("createdAt") or None,
            }
        except (ValueError, KeyError):
            return None

    def write_session_file(
        _file: Any,
        username: str,
        user_id: Any,
        token: str,
        cookies: Any = None,
        created_at: Optional[str] = None,
        last_active_at: Optional[str] = None,
    ) -> None:
        writer.add_secret(token)
        clean = markers._sanitize_cookies(cookies)
        now = markers._iso_now()
        record: dict[str, Any] = {"username": username, "userId": user_id, "token": token}
        if clean:
            record["cookies"] = clean
        record["createdAt"] = created_at if isinstance(created_at, str) and created_at else now
        record["lastActiveAt"] = last_active_at if isinstance(last_active_at, str) and last_active_at else now
        store.writeSession(json.dumps(record, ensure_ascii=False))

    def clear_session_file(_file: Any = None) -> bool:
        try:
            return bool(store.clearSession())
        except Exception:  # noqa: BLE001
            return False

    return {
        "read_session_file": read_session_file,
        "write_session_file": write_session_file,
        "clear_session_file": clear_session_file,
    }


@contextlib.contextmanager
def _patched(target: Any, replacements: dict[str, Any]) -> Iterator[None]:
    saved = {name: getattr(target, name) for name in replacements}
    try:
        for name, value in replacements.items():
            setattr(target, name, value)
        yield
    finally:
        for name, value in saved.items():
            setattr(target, name, value)


@contextlib.contextmanager
def _environment(values: dict[str, Optional[str]]) -> Iterator[None]:
    saved = {key: os.environ.get(key) for key in values}
    try:
        for key, value in values.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        yield
    finally:
        for key, value in saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value


@contextlib.contextmanager
def _mock_origin() -> Iterator[None]:
    """Point the engine at SRIVANI_MOCK_ORIGIN (loopback http only; debug builds).

    ``http.BASE`` is computed at import time, so a long-lived process has to
    re-apply it for every run.
    """
    from srivani_booking import http as ttd_http
    from srivani_booking.mock_origin import mock_origin

    origin = mock_origin()
    base = origin or ttd_http._DEFAULT_BASE
    saved = (ttd_http.BASE, ttd_http.MOCK_HOST)
    ttd_http.BASE = base
    ttd_http.MOCK_HOST = urlsplit(base).hostname if origin else None
    try:
        yield
    finally:
        ttd_http.BASE, ttd_http.MOCK_HOST = saved


# ---------------------------------------------------------------------------
# run
# ---------------------------------------------------------------------------


class Run:
    """One engine invocation. Single use: a second ``execute`` raises.

    ``execute`` blocks the calling (worker) thread and returns the engine exit
    code. ``cancel`` may be called from any thread; it is the equivalent of
    SIGINT (the engine finalizes and the exit code is 130).
    """

    def __init__(
        self,
        argv: list[str],
        *,
        env: Optional[dict[str, str]] = None,
        password: Optional[str] = None,
        sink: Any,
        store: Any,
        checkout: Any = None,
    ) -> None:
        self._argv = list(argv)
        self._env = dict(env or {})
        self._password = password
        self._sink = sink
        self._store = store
        self._checkout = checkout
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._task: Optional[asyncio.Task] = None
        self._cancelled = False
        self._used = False
        self._lock = threading.Lock()
        self._writer: Optional[LineWriter] = None

    # -- control ----------------------------------------------------------

    def cancel(self) -> None:
        with self._lock:
            self._cancelled = True
            loop, task = self._loop, self._task
        if loop is not None and task is not None:
            try:
                loop.call_soon_threadsafe(self._stop_now)
            except RuntimeError:  # loop already closed: run is over
                pass

    def _stop_now(self) -> None:
        task = self._task
        if task is None or task.done():
            return
        sys.stderr.write("\n" + STOP_MESSAGE + "\n")
        task.cancel()

    # -- execution --------------------------------------------------------

    def execute(self) -> int:
        with self._lock:
            if self._used:
                raise RuntimeError("a Run can only be executed once")
            self._used = True
        from srivani_booking import log as engine_log
        from srivani_booking import srivani_booking as engine

        from . import checkout as checkout_mod

        writer = LineWriter(self._sink, [self._password] if self._password else [])
        self._writer = writer
        env: dict[str, Optional[str]] = dict(self._env)
        if self._password is not None:
            env["TTD_PASSWORD"] = self._password
        replacements = {
            **_session_functions(self._store, writer),
            "_install_sigint": lambda loop, state: None,
        }
        saved_streams = (sys.stdout, sys.stderr)
        code = 1
        with _environment(env), _mock_origin(), _patched(engine, replacements), checkout_mod.installed(
            self._checkout
        ):
            sys.stdout = sys.stderr = writer  # type: ignore[assignment]
            engine_log._step_count = 0
            try:
                code = self._run_engine(engine)
            except SystemExit as exc:
                code = exc.code if isinstance(exc.code, int) else (0 if exc.code is None else 1)
            except BaseException as exc:  # noqa: BLE001 - never leak a traceback with env values
                sys.stderr.write(f"STOPPED: {type(exc).__name__}\n")
                code = 1
            finally:
                writer.finish()
                sys.stdout, sys.stderr = saved_streams
        return int(code)

    def _run_engine(self, engine: Any) -> int:
        args = engine.parse_cli(self._argv)

        async def main() -> int:
            self._loop = asyncio.get_running_loop()
            self._task = asyncio.current_task()
            if self._cancelled:
                sys.stderr.write("\n" + STOP_MESSAGE + "\n")
                return EXIT_STOPPED
            return await engine.amain(args)

        with asyncio.Runner() as runner:
            try:
                return int(runner.run(main()))
            except asyncio.CancelledError:
                return EXIT_STOPPED


_PARAM_KEYS = (
    "tab", "no_ntp", "show_aadhaar", "continue_race_count", "gateway", "continue_lead_ms",
    "quota_refresh", "quota_refresh_seconds", "continue_parallel",
)


def new_run(
    spec_json: str,
    password: Optional[str],
    sink: Any,
    store: Any,
    checkout: Any = None,
) -> Run:
    """Chaquopy entry point. ``spec_json`` is ``{"mode", "params", "paths", "env"}``.

    ``paths`` holds ``config``, ``session``, ``attempt`` and ``payment``; ``params`` the dashboard's
    start options. Raises ``RunnerError`` for invalid values. Plain JSON in avoids Java/Python
    collection conversion; the password is passed separately and never enters ``spec_json``.
    """
    spec = json.loads(spec_json)
    paths = spec.get("paths") or {}
    params = {k: v for k, v in (spec.get("params") or {}).items() if k in _PARAM_KEYS and v is not None}
    argv = build_argv(
        spec["mode"],
        config_path=paths["config"],
        session_file=paths["session"],
        attempt_file=paths.get("attempt"),
        payment_file=paths.get("payment"),
        **params,
    )
    env = {str(k): str(v) for k, v in (spec.get("env") or {}).items()}
    return Run(
        argv,
        env=env,
        password=None if password is None else str(password),
        sink=sink,
        store=store,
        checkout=checkout,
    )


def engine_help() -> int:
    """Run the engine CLI with --help and return its exit status.

    The engine prints usage to stderr and exits 2 for --help, so SystemExit is
    translated into its code instead of propagating as an exception.
    """
    from srivani_booking.srivani_booking import main

    try:
        return int(main(["--help"]))
    except SystemExit as exc:
        return int(exc.code or 0)
