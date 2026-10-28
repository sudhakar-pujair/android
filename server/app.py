"""Flask web UI to launch the js booking automation engine.

Lets a user select a sheet tab and flags, launch the js engine via Node
(node src/srivaniBooking.js --submit ...), and stream combined stdout+stderr
to the browser over SSE.

This app does NOT modify any file inside the js engine; it only reads its
config and runs it with Node.
"""

import hmac
import importlib.util
import json
import logging
import os
import secrets
import signal
import subprocess
import threading
import time
import urllib.request
from functools import wraps
from logging.handlers import RotatingFileHandler

from flask import (
    Flask,
    Response,
    jsonify,
    redirect,
    render_template,
    request,
    session,
    url_for,
)

app = Flask(__name__)

# ---------- Logging: access.log for activity, error.log for errors ----------
LOG_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "logs")
os.makedirs(LOG_DIR, exist_ok=True)

_log_format = logging.Formatter(
    "%(asctime)s %(levelname)s %(name)s: %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)

# access.log: everything at INFO and above (requests + general activity).
_access_handler = RotatingFileHandler(
    os.path.join(LOG_DIR, "access.log"),
    maxBytes=5 * 1024 * 1024,
    backupCount=5,
    encoding="utf-8",
)
_access_handler.setLevel(logging.INFO)
_access_handler.setFormatter(_log_format)

# error.log: only WARNING and above (errors + exceptions, with tracebacks).
_error_handler = RotatingFileHandler(
    os.path.join(LOG_DIR, "error.log"),
    maxBytes=5 * 1024 * 1024,
    backupCount=5,
    encoding="utf-8",
)
_error_handler.setLevel(logging.WARNING)
_error_handler.setFormatter(_log_format)

# Attach both handlers to the app logger and to Werkzeug's request logger so
# HTTP access lines and application messages all land in the files. We clear
# any existing (default console) handlers and disable propagation so records
# go ONLY to the files and are not echoed to the terminal.
for _logger in (app.logger, logging.getLogger("werkzeug")):
    _logger.setLevel(logging.INFO)
    _logger.handlers.clear()
    _logger.propagate = False
    _logger.addHandler(_access_handler)
    _logger.addHandler(_error_handler)


@app.after_request
def _log_request(response):
    """Record one access line per request in access.log."""
    app.logger.info(
        "%s %s %s -> %s",
        request.remote_addr,
        request.method,
        request.full_path.rstrip("?"),
        response.status_code,
    )
    return response


@app.errorhandler(Exception)
def _log_exception(exc):
    """Log any unhandled exception (with traceback) to error.log, then 500."""
    app.logger.exception("Unhandled exception on %s %s", request.method, request.path)
    return jsonify({"ok": False, "error": "internal server error"}), 500


# ---------- Session-based authentication ----------
# Secret key for signing session cookies. Prefer the env var so sessions
# survive a restart; otherwise fall back to a random key and warn.
_secret_key = os.environ.get("APP_SECRET_KEY")
if not _secret_key:
    _secret_key = secrets.token_hex(32)
    app.logger.warning(
        "APP_SECRET_KEY is not set; using a random key. Sessions will NOT "
        "persist across restarts. Set APP_SECRET_KEY to keep users logged in."
    )
app.secret_key = _secret_key

# Credentials. Default to admin/admin so the app works out of the box; the
# env vars APP_USERNAME / APP_PASSWORD override them. These defaults are NOT
# secure — set the env vars (or move to a sheet/secret store) before exposing
# the app beyond localhost.
APP_USERNAME = os.environ.get("APP_USERNAME", "admin")
APP_PASSWORD = os.environ.get("APP_PASSWORD", "password")
if not os.environ.get("APP_PASSWORD"):
    app.logger.warning(
        "APP_PASSWORD is not set; using the default password 'password'. This "
        "is insecure — set APP_PASSWORD before exposing the app beyond localhost."
    )

# Additional login accounts accepted alongside APP_USERNAME/APP_PASSWORD.
# username -> password. Keep this list small; for anything beyond a few local
# operators, move to a real secret store.
EXTRA_ACCOUNTS = {
    "muneeswar_9146": "Qweasd@12345",
}

# Routes whose auth failure should return JSON 401 instead of an HTML
# redirect (API + SSE endpoints consumed by fetch/EventSource).
_API_ENDPOINTS = {"api_config", "api_start", "api_usernames", "api_upi", "stream", "api_stop"}


def _check_credentials(username, password):
    """Constant-time compare against the configured accounts.

    Checks the primary APP_USERNAME/APP_PASSWORD plus any EXTRA_ACCOUNTS.
    Returns False when the primary password is unset AND there are no extra
    accounts (nothing to match). Comparisons use hmac.compare_digest; the loop
    does not early-exit on a username match so it does not leak which usernames
    exist via timing."""
    username = username or ""
    password = password or ""

    accounts = dict(EXTRA_ACCOUNTS)
    if APP_PASSWORD:
        accounts[APP_USERNAME] = APP_PASSWORD
    if not accounts:
        return False

    matched = False
    for acct_user, acct_pass in accounts.items():
        user_ok = hmac.compare_digest(username, acct_user)
        pass_ok = hmac.compare_digest(password, acct_pass)
        if user_ok and pass_ok:
            matched = True
    return matched


def _is_safe_next(target):
    """Allow only local paths to prevent open-redirect: must start with a
    single '/' and must not be scheme-relative ('//') or contain a scheme."""
    if not target or not target.startswith("/"):
        return False
    if target.startswith("//"):
        return False
    if "://" in target or "\\" in target:
        return False
    return True


def login_required(view):
    """Require an authenticated session. Page routes redirect to /login;
    API/stream routes return a JSON 401."""

    @wraps(view)
    def wrapped(*args, **kwargs):
        if not session.get("logged_in"):
            if request.endpoint in _API_ENDPOINTS:
                return jsonify({"ok": False, "error": "authentication required"}), 401
            return redirect(url_for("login", next=request.path))
        return view(*args, **kwargs)

    return wrapped


@app.route("/login", methods=["GET", "POST"])
def login():
    error = None
    next_param = request.values.get("next", "")
    if request.method == "POST":
        username = request.form.get("username", "")
        password = request.form.get("password", "")
        if _check_credentials(username, password):
            session.permanent = True
            session["logged_in"] = True
            app.logger.info("login success for user %r", username)
            target = request.form.get("next", "")
            if _is_safe_next(target):
                return redirect(target)
            return redirect(url_for("index"))
        # Never log the attempted password.
        app.logger.warning("login failed for user %r", username)
        error = "Invalid username or password."
        return render_template("login.html", error=error, next=next_param), 401
    return render_template("login.html", error=error, next=next_param)


@app.route("/logout", methods=["GET", "POST"])
def logout():
    session.clear()
    app.logger.info("logout")
    return redirect(url_for("login"))


# Branch -> engine directory map. The js engine is a sibling of this server
# directory (i.e. <project_root>/js), so we resolve it relative to this file
# rather than hard-coding an absolute path.
# Override with the env var JS_DIR if your layout differs.
_PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BRANCHES = {
    "js": os.environ.get("JS_DIR", os.path.join(_PROJECT_ROOT, "js")),
}

# Default inject position used when a branch config omits inject_position.
DEFAULT_INJECT_POSITION = 2

# Default continue_lead_ms (fire the /dms/continue nonce race this many ms
# before release to pre-mint the nonce) used when the branch config omits it.
DEFAULT_CONTINUE_LEAD_MS = 0

# Default continue_race_count ("Retry times") used when the js engine
# config omits it. Matches the js engine's current srivani-config.json.
DEFAULT_CONTINUE_RACE_COUNT = 5

# Default CDP remote-debugging port the payment checkout attaches to when a
# branch's srivani-config.json omits payment_remote_debugging_port. Defined
# once here so the port default is not duplicated across the probe/launch path.
DEFAULT_PAYMENT_DEBUG_PORT = 9333

# Payment gateways (banks) the UI offers and the server accepts. This list is
# the server-side source of truth; load_branch_config also exposes it so the
# UI renders options from data, but every /api/start request is validated
# against this tuple regardless of what the client sends.
ALLOWED_GATEWAYS = ("UNION", "ICICI", "HDFC")
DEFAULT_GATEWAY = "UNION"

# The sheet endpoints read a published Google Sheet (CSV). Rather than depend
# on the js engine (ESM, Node) for this, the server ships its own
# server/sheet_source.py (a stdlib-only csv/io/urllib copy of the engine's
# sheet parser). It is loaded once and cached.
_sheet_source_cache = {}


def _load_sheet_source(branch):
    """Load and cache the server's own sheet_source module by path.

    The server ships server/sheet_source.py (stdlib-only: csv/io/urllib) so the
    sheet endpoints do not depend on the Node engine. The `branch` argument is
    kept for a uniform call signature / branch validation; the same module is
    returned for every (valid) branch.
    """
    if branch not in BRANCHES:
        raise BranchError(f"invalid branch: {branch!r}")
    cached = _sheet_source_cache.get("server")
    if cached is not None:
        return cached
    module_path = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                               "sheet_source.py")
    spec = importlib.util.spec_from_file_location("server_sheet_source", module_path)
    if spec is None or spec.loader is None:
        raise BranchError("could not load server sheet_source module")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    _sheet_source_cache["server"] = module
    return module


class RunState:
    """Single global current-run state, guarded by a lock.

    Output is kept as an append-only transcript (never destructively
    consumed) so no line can be missed: every /stream consumer replays the
    whole transcript from its own cursor and then tails new lines. A
    condition variable wakes waiting consumers when a line is appended or the
    run ends. This survives SSE reconnects and supports multiple viewers.
    """

    def __init__(self):
        self.lock = threading.Lock()
        self.cond = threading.Condition(self.lock)
        self.process = None          # subprocess.Popen or None
        self.lines = []              # append-only transcript of every line
        self.running = False
        self.finished = False        # True once the run has ended
        self.exit_code = None
        self.run_id = 0              # bumped each start so stale streams end

    def append(self, line):
        with self.cond:
            self.lines.append(line)
            self.cond.notify_all()

    def finish(self, code):
        with self.cond:
            self.running = False
            self.finished = True
            self.exit_code = code
            self.cond.notify_all()


state = RunState()


class BranchError(ValueError):
    """Raised for invalid branch / tab / flag combinations."""


def load_branch_config(branch):
    """Read <worktree>/srivani-config.json fresh and return UI-facing config."""
    if branch not in BRANCHES:
        raise BranchError(f"invalid branch: {branch!r}")

    config_path = os.path.join(BRANCHES[branch], "srivani-config.json")
    with open(config_path, "r", encoding="utf-8") as handle:
        config = json.load(handle)

    sheet = config.get("sheet", {})
    tabs = sheet.get("tabs", {})

    # Current bank from the branch config, normalized; only honored when it is
    # one of the allowed gateways, otherwise fall back to the default. The UI
    # uses this to pre-select the Bank dropdown.
    raw_gateway = config.get("payment_gateway")
    if isinstance(raw_gateway, str) and raw_gateway.strip().upper() in ALLOWED_GATEWAYS:
        payment_gateway = raw_gateway.strip().upper()
    else:
        payment_gateway = DEFAULT_GATEWAY

    return {
        "tabs": sorted(tabs.keys()),
        "default_tab": sheet.get("default_tab"),
        "continue_race_count": config.get(
            "continue_race_count", DEFAULT_CONTINUE_RACE_COUNT
        ),
        # Retry times (concurrent /dms/continue attempts) applies to the js
        # engine.
        "supports_retry_count": branch == "js",
        # Continue lead (ms): fire /dms/continue this many ms before release to
        # pre-mint the nonce. Supported on the js engine.
        "continue_lead_ms": config.get("continue_lead_ms", DEFAULT_CONTINUE_LEAD_MS),
        "supports_continue_lead": branch == "js",
        "payment_gateway": payment_gateway,
        "gateways": list(ALLOWED_GATEWAYS),
    }


def _payment_debug_port(branch):
    """Return the CDP remote-debugging port the checkout attaches to for this
    branch, read fresh from its srivani-config.json. Falls back to
    DEFAULT_PAYMENT_DEBUG_PORT when the key is absent or the config is
    unreadable/invalid (the default is defined in exactly one place)."""
    if branch not in BRANCHES:
        raise BranchError(f"invalid branch: {branch!r}")

    config_path = os.path.join(BRANCHES[branch], "srivani-config.json")
    try:
        with open(config_path, "r", encoding="utf-8") as handle:
            config = json.load(handle)
        port = int(config.get("payment_remote_debugging_port",
                              DEFAULT_PAYMENT_DEBUG_PORT))
    except (OSError, ValueError, TypeError):
        return DEFAULT_PAYMENT_DEBUG_PORT
    return port


def _debug_port_alive(port, timeout=2.0):
    """Return True if a debuggable browser answers on the CDP port.

    Probes http://127.0.0.1:<port>/json/version with a short timeout using
    stdlib urllib (no new deps). Any connection error / non-200 means not up.
    """
    url = f"http://127.0.0.1:{port}/json/version"
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            return resp.status == 200
    except Exception:
        return False


def ensure_checkout_browser(branch):
    """Ensure a debuggable checkout browser is live before a booking starts.

    Returns (ok, message). On success message is None. On failure message is a
    user-facing string explaining what to do (e.g. run ./start-chrome-debug.sh
    by hand). This converts the old late failure (order already created, then
    "no browser on port") into an early, safe refusal before any order exists.

    Never raises for an expected failure (missing/non-executable helper,
    headless environment, port never comes up): those are returned as
    (False, message) so the server does not crash.
    """
    port = _payment_debug_port(branch)

    # Fast path: a debuggable browser is already listening (the user started
    # it, or a prior run left it running). Nothing to launch.
    if _debug_port_alive(port):
        app.logger.info(
            "checkout browser already live on port %s for branch %s", port, branch
        )
        return True, None

    script = os.path.join(_PROJECT_ROOT, "start-chrome-debug.sh")
    if not os.path.isfile(script):
        msg = (
            f"Checkout browser is not running on port {port} and the helper "
            f"{script} was not found. Start a debuggable browser manually "
            f"(e.g. ./start-chrome-debug.sh) before booking."
        )
        app.logger.error("ensure_checkout_browser: helper missing at %s", script)
        return False, msg
    if not os.access(script, os.X_OK):
        msg = (
            f"Checkout browser is not running on port {port} and the helper "
            f"{script} is not executable. Run 'chmod +x start-chrome-debug.sh' "
            f"and/or start the browser manually before booking."
        )
        app.logger.error("ensure_checkout_browser: helper not executable: %s", script)
        return False, msg

    # Launch the helper, passing the branch's port through PORT= so a
    # customized port is honored. The helper itself waits ~15s for the port;
    # bound our wait a little longer so a slow start is not cut off.
    app.logger.info(
        "checkout browser not on port %s; launching %s for branch %s",
        port, script, branch,
    )
    env = dict(os.environ, PORT=str(port))
    stderr_tail = ""
    try:
        result = subprocess.run(
            [script],
            cwd=_PROJECT_ROOT,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=20,
        )
        if result.stderr:
            stderr_tail = result.stderr.strip().splitlines()[-3:]
            stderr_tail = " | ".join(stderr_tail)
    except subprocess.TimeoutExpired:
        app.logger.warning(
            "start-chrome-debug.sh timed out while starting port %s", port
        )
    except OSError as exc:
        msg = (
            f"Could not run the checkout browser helper {script}: {exc}. "
            f"Start a debuggable browser on port {port} manually "
            f"(e.g. ./start-chrome-debug.sh) before booking."
        )
        app.logger.error("ensure_checkout_browser: failed to run helper: %s", exc)
        return False, msg

    # Poll up to ~15s for the port to come up (the helper may have returned
    # before the browser fully exposed the endpoint, or timed out above).
    deadline = time.monotonic() + 15.0
    while time.monotonic() < deadline:
        if _debug_port_alive(port):
            app.logger.info(
                "checkout browser is now live on port %s for branch %s", port, branch
            )
            return True, None
        time.sleep(0.5)

    msg = (
        f"Could not start the payment checkout browser on port {port}. "
        f"Booking was not started so no unpayable order is created. Start a "
        f"debuggable browser manually by running ./start-chrome-debug.sh "
        f"(set PORT={port} if needed) on a machine with a desktop, then try again."
    )
    if stderr_tail:
        msg += f" Helper said: {stderr_tail}"
    app.logger.error(
        "ensure_checkout_browser: port %s not live after launch for branch %s",
        port, branch,
    )
    return False, msg


def _node_bin():
    """Resolve the Node executable. Honors a NODE_BIN env override, else uses
    'node' from PATH. The js engine requires Node >= 18 (ESM)."""
    return os.environ.get("NODE_BIN", "node")


def build_argv(branch, tab, no_ntp, show_aadhaar, inject, inject_position,
               continue_race_count=None, gateway=None, continue_lead_ms=None):
    """Validate inputs and build the argv list for the js engine (Node).

    Raises BranchError on an unknown branch, an unknown tab (not in that
    branch's sheet.tabs allowlist), an out-of-range race count, or an
    out-of-range continue lead on the js engine. When a gateway (bank) is
    given it is validated against ALLOWED_GATEWAYS and appended as
    ["--gateway", <BANK>], which the engine accepts and which overrides the
    sheet's payment_gateway column. A None gateway leaves the bank to the
    sheet (no --gateway flag).

    The returned argv runs with cwd = BRANCHES[branch] (the js dir), so the
    engine's relative paths (srivani-config.json, src/) resolve correctly.
    Node is resolved from PATH (override with NODE_BIN); Node >= 18 is required.
    """
    if branch not in BRANCHES:
        raise BranchError(f"invalid branch: {branch!r}")

    config = load_branch_config(branch)

    if tab not in config["tabs"]:
        raise BranchError(f"invalid tab: {tab!r}")

    argv = [_node_bin(), "src/srivaniBooking.js",
            "--config", "srivani-config.json", "--submit", "--tab", tab]
    if no_ntp:
        argv.append("--no-ntp")
    if show_aadhaar:
        argv.append("--show-aadhaar")
    # Queue injection has been removed. The `inject` and `inject_position`
    # parameters are still accepted so older callers (and a stale cached page,
    # or settings saved in localStorage before the control was removed) do not
    # break, but they are ignored: --inject is never passed to the engine.
    if branch == "js" and continue_race_count is not None:
        try:
            count = int(continue_race_count)
        except (TypeError, ValueError):
            raise BranchError("Retry times must be an integer between 1 and 100")
        if count < 1 or count > 100:
            raise BranchError("Retry times must be an integer between 1 and 100")
        argv.extend(["--continue-race-count", str(count)])
    if branch == "js" and continue_lead_ms is not None:
        try:
            lead = int(continue_lead_ms)
        except (TypeError, ValueError):
            raise BranchError("continue lead (ms) must be an integer between 0 and 10000")
        if lead < 0 or lead > 10000:
            raise BranchError("continue lead (ms) must be an integer between 0 and 10000")
        argv.extend(["--lead-ms", str(lead)])
    if gateway is not None:
        if gateway not in ALLOWED_GATEWAYS:
            raise BranchError(f"invalid bank: {gateway!r}")
        argv.extend(["--gateway", gateway])
    return argv


def _reader(process, run_id):
    """Drain the child's combined output line-by-line into the transcript."""
    try:
        for line in iter(process.stdout.readline, ""):
            # Only record if this is still the current run.
            with state.lock:
                if state.run_id != run_id:
                    break
            state.append(line.rstrip("\n"))
    finally:
        if process.stdout:
            process.stdout.close()
        code = process.wait()
        # finish() takes the lock itself; do NOT hold it here or we deadlock
        # (the condition shares this lock and it is not reentrant).
        with state.lock:
            is_current = state.run_id == run_id
        if is_current:
            state.finish(code)
            if code == 0:
                app.logger.info("run %s finished with exit code 0", run_id)
            else:
                app.logger.warning("run %s exited with code %s", run_id, code)


def start_run(branch, tab, no_ntp, show_aadhaar, inject, inject_position,
              continue_race_count=None, gateway=None, env=None, continue_lead_ms=None):
    """Start the branch's book script. Returns (ok, error_message).

    `env`, when given, is a dict of overrides merged onto the server's own
    os.environ for the child process (e.g. TTD_USERNAME/TTD_PASSWORD). It is
    never logged; only the argv is logged, and the password is never on argv.
    """
    argv = build_argv(branch, tab, no_ntp, show_aadhaar, inject, inject_position,
                      continue_race_count, gateway, continue_lead_ms)

    # Ensure the payment checkout browser is live BEFORE we create any order.
    # If it cannot be ensured, refuse to start so we never leave an unpayable
    # order behind (the old late failure).
    browser_ok, browser_error = ensure_checkout_browser(branch)
    if not browser_ok:
        return False, browser_error

    with state.lock:
        if state.running:
            return False, "a run is already in progress"

        # Fresh transcript for this run.
        state.lines = []
        state.finished = False
        state.exit_code = None
        state.run_id += 1
        run_id = state.run_id
        try:
            process = subprocess.Popen(
                argv,
                cwd=BRANCHES[branch],
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                bufsize=1,
                env=(dict(os.environ, **env) if env else None),
            )
        except OSError as exc:
            app.logger.error("failed to start process %s: %s", argv, exc)
            return False, f"failed to start process: {exc}"

        state.process = process
        state.running = True

    app.logger.info("run %s started: branch=%s tab=%s argv=%s",
                    run_id, branch, tab, argv)
    thread = threading.Thread(target=_reader, args=(process, run_id), daemon=True)
    thread.start()
    return True, None


def stop_run():
    """Terminate the running process. Returns (ok, message)."""
    with state.lock:
        process = state.process
        running = state.running

    if not running or process is None:
        return False, "no run is in progress"

    # Stop like a terminal Ctrl+C: send SIGINT first so the booking script's
    # interrupt handler runs its cleanup (saves attempt/payment markers, releases
    # locks, flushes capture). Escalate only if it does not exit in time.
    try:
        process.send_signal(signal.SIGINT)
    except (ProcessLookupError, OSError):
        return True, "stopped"
    try:
        process.wait(timeout=5)
        return True, "stopped"
    except subprocess.TimeoutExpired:
        pass
    # Did not honor SIGINT in time — escalate to SIGTERM, then SIGKILL.
    process.terminate()
    try:
        process.wait(timeout=3)
    except subprocess.TimeoutExpired:
        process.kill()
    return True, "stopped"


@app.route("/")
@login_required
def index():
    return render_template("index.html")


@app.route("/api/config/<branch>")
@login_required
def api_config(branch):
    try:
        return jsonify(load_branch_config(branch))
    except BranchError as exc:
        app.logger.warning("config request rejected for %r: %s", branch, exc)
        return jsonify({"error": str(exc)}), 400
    except (OSError, ValueError) as exc:
        app.logger.error("could not read config for %r: %s", branch, exc)
        return jsonify({"error": f"could not read config: {exc}"}), 500


def _load_usernames_for_branch(branch, timeout=15):
    """Read the branch's "Usernames" tab via its own sheet_source module.

    Returns the dict from load_usernames: {"accounts": [...]}.
    Raises BranchError on an invalid branch / unreadable config; any sheet or
    network error propagates from load_usernames (callers decide how to
    surface it). Never logs or returns passwords by itself.
    """
    if branch not in BRANCHES:
        raise BranchError(f"invalid branch: {branch!r}")
    config_path = os.path.join(BRANCHES[branch], "srivani-config.json")
    with open(config_path, "r", encoding="utf-8") as handle:
        raw_config = json.load(handle)
    doc_id = (raw_config.get("sheet") or {}).get("doc")
    module = _load_sheet_source(branch)
    return module.load_usernames(doc_id, timeout=timeout)


@app.route("/api/usernames/<branch>")
@login_required
def api_usernames(branch):
    """Return login usernames for a branch's dedicated "Usernames" tab.

    Shape: {"usernames": [<user>, ...]}. The username list comes from the
    "Usernames" tab (Column A usernames, Column B passwords). Passwords are
    NEVER returned, and there is no UPI here (UPI now comes from the selected
    booking tab via /api/upi). Branch is validated via the branch config (400
    on an invalid branch). Any sheet/network error returns HTTP 200 with
    {"usernames": [], "error": "<short msg>"} so the UI can show "unavailable"
    without a 500, and nothing secret is ever leaked.
    """
    try:
        load_branch_config(branch)
    except BranchError as exc:
        app.logger.warning("usernames request rejected for %r: %s", branch, exc)
        return jsonify({"error": str(exc)}), 400
    except (OSError, ValueError) as exc:
        app.logger.error("could not read config for %r: %s", branch, exc)
        return jsonify({"error": f"could not read config: {exc}"}), 400

    try:
        data = _load_usernames_for_branch(branch, timeout=15)
        usernames = [a["username"] for a in data.get("accounts", [])]
        return jsonify({"usernames": usernames})
    except Exception as exc:
        # Do NOT log or return passwords; log only branch and the error.
        app.logger.warning("usernames lookup failed for branch=%s: %s", branch, exc)
        return jsonify({"usernames": [], "error": "usernames unavailable"}), 200


@app.route("/api/upi/<branch>")
@login_required
def api_upi(branch):
    """Return the UPI ID for a branch's SELECTED booking tab.

    Shape: {"upi_vpa": "<value or null>"}. The tab (?tab=<name>) must be in the
    branch config's tab allowlist. The UPI is read from that booking tab's
    "UPI ID" label row (column B) via extract_upi. Branch/tab validation
    failures return 400 JSON. Any sheet/network error returns HTTP 200
    {"upi_vpa": null, "error": "<short msg>"} so the UI can show the error
    without a 500; no other sheet data (pilgrims, passwords) is ever returned.
    """
    tab = request.args.get("tab")
    try:
        config = load_branch_config(branch)
    except BranchError as exc:
        app.logger.warning("upi request rejected for %r: %s", branch, exc)
        return jsonify({"error": str(exc)}), 400
    except (OSError, ValueError) as exc:
        app.logger.error("could not read config for %r: %s", branch, exc)
        return jsonify({"error": f"could not read config: {exc}"}), 400

    if tab not in config["tabs"]:
        app.logger.warning("upi request rejected: invalid tab %r for branch %r",
                          tab, branch)
        return jsonify({"error": f"invalid tab: {tab!r}"}), 400

    try:
        config_path = os.path.join(BRANCHES[branch], "srivani-config.json")
        with open(config_path, "r", encoding="utf-8") as handle:
            raw_config = json.load(handle)
        module = _load_sheet_source(branch)
        url = module.resolve_tab_url(raw_config, tab)
        rows = module._rows(module.fetch_csv(url, timeout=15))
        return jsonify({"upi_vpa": module.extract_upi(rows)})
    except Exception as exc:
        # Log only branch/tab and the error; never leak sheet contents.
        app.logger.warning("upi lookup failed for branch=%s tab=%s: %s",
                          branch, tab, exc)
        return jsonify({"upi_vpa": None, "error": "upi unavailable"}), 200


@app.route("/api/pilgrims/<branch>")
@login_required
def api_pilgrims(branch):
    """Return the pilgrim list for a branch's SELECTED booking tab.

    Shape: {"pilgrims": [{"name","age","gender","id_proof_type","id_proof_number"}, ...]}.
    The tab (?tab=<name>) must be in the branch config's tab allowlist. The
    pilgrims are parsed from that booking tab via the branch's own
    sheet_source.parse_pilgrims. Branch/tab validation failures return 400
    JSON. Any sheet/network/parse error returns HTTP 200 with
    {"pilgrims": [], "error": "<short msg>"} so the UI can show the error
    without a 500, and no credentials/UPI are ever included.
    """
    tab = request.args.get("tab")
    try:
        config = load_branch_config(branch)
    except BranchError as exc:
        app.logger.warning("pilgrims request rejected for %r: %s", branch, exc)
        return jsonify({"error": str(exc)}), 400
    except (OSError, ValueError) as exc:
        app.logger.error("could not read config for %r: %s", branch, exc)
        return jsonify({"error": f"could not read config: {exc}"}), 400

    if tab not in config["tabs"]:
        app.logger.warning("pilgrims request rejected: invalid tab %r for branch %r",
                          tab, branch)
        return jsonify({"error": f"invalid tab: {tab!r}"}), 400

    try:
        config_path = os.path.join(BRANCHES[branch], "srivani-config.json")
        with open(config_path, "r", encoding="utf-8") as handle:
            raw_config = json.load(handle)
        module = _load_sheet_source(branch)
        url = module.resolve_tab_url(raw_config, tab)
        rows = module._rows(module.fetch_csv(url, timeout=15))
        pilgrims = module.parse_pilgrims(rows)
        # Normalize id_proof_type to a label the UI can show (Aadhaar/Passport).
        proof_label = {1015: "Aadhaar", 1013: "Passport"}
        out = []
        for p in pilgrims:
            out.append({
                "name": p.get("name"),
                "age": p.get("age"),
                "gender": p.get("gender"),
                "id_proof_type": proof_label.get(p.get("id_proof_type"),
                                                 str(p.get("id_proof_type"))),
                "id_proof_number": p.get("id_proof_number"),
            })
        return jsonify({"pilgrims": out})
    except Exception as exc:
        # Log only branch/tab and the error; never leak sheet contents.
        app.logger.warning("pilgrims lookup failed for branch=%s tab=%s: %s",
                          branch, tab, exc)
        return jsonify({"pilgrims": [], "error": "pilgrims unavailable"}), 200


@app.route("/api/start", methods=["POST"])
@login_required
def api_start():
    body = request.get_json(silent=True) or {}
    branch = body.get("branch")
    tab = body.get("tab")
    no_ntp = bool(body.get("no_ntp"))
    # Show Aadhaar / ID proof defaults to on in the UI but the user can uncheck it.
    show_aadhaar = bool(body.get("show_aadhaar"))
    inject = bool(body.get("inject"))
    inject_position = body.get("inject_position", DEFAULT_INJECT_POSITION)
    continue_race_count = body.get("continue_race_count")
    continue_lead_ms = body.get("continue_lead_ms")

    # Bank (payment gateway): default to DEFAULT_GATEWAY when omitted, else it
    # must be one of the allowed banks (server-side source of truth).
    gateway = body.get("gateway")
    if gateway is None:
        gateway = DEFAULT_GATEWAY
    elif gateway not in ALLOWED_GATEWAYS:
        app.logger.warning("start request rejected: invalid bank: %r", gateway)
        return jsonify({"ok": False, "error": f"invalid bank: {gateway}"}), 400

    # Login credentials: the UI sends the selected username; the password is
    # looked up here from the "Usernames" tab (Column B) and passed to the
    # child via env only (never on argv, never logged, never returned).
    username = body.get("username")
    if not isinstance(username, str) or not username.strip():
        app.logger.warning("start request rejected: missing username")
        return jsonify({"ok": False, "error": "select a username"}), 400
    username = username.strip()
    try:
        accounts_data = _load_usernames_for_branch(branch, timeout=15)
    except BranchError as exc:
        app.logger.warning("start request rejected: %s", exc)
        return jsonify({"ok": False, "error": str(exc)}), 400
    except Exception as exc:
        app.logger.warning("start request: could not read Usernames tab for %r: %s",
                          branch, exc)
        return jsonify({"ok": False,
                        "error": "could not read the Usernames sheet"}), 400
    account = next((a for a in accounts_data.get("accounts", [])
                    if a.get("username") == username), None)
    if account is None:
        app.logger.warning("start request rejected: unknown username")
        return jsonify({"ok": False, "error": "unknown username"}), 400
    password = account.get("password") or ""
    if not password:
        app.logger.warning("start request rejected: empty password for selected username")
        return jsonify({"ok": False,
                        "error": "no password configured for that username "
                                 "in the Usernames sheet"}), 400
    run_env = {"TTD_USERNAME": username, "TTD_PASSWORD": password}

    try:
        ok, error = start_run(
            branch, tab, no_ntp, show_aadhaar, inject, inject_position,
            continue_race_count, gateway, env=run_env,
            continue_lead_ms=continue_lead_ms
        )
    except BranchError as exc:
        app.logger.warning("start request rejected: %s", exc)
        return jsonify({"ok": False, "error": str(exc)}), 400

    if not ok:
        # already running -> 409, anything else -> 400
        status = 409 if error == "a run is already in progress" else 400
        app.logger.warning("start request failed: %s", error)
        return jsonify({"ok": False, "error": error}), status
    return jsonify({"ok": True})


@app.route("/stream")
@login_required
def stream():
    # Resume from the browser's last-seen line index on reconnect, so no line
    # is replayed twice and none is skipped. EventSource sends Last-Event-ID
    # automatically; a `from` query param is also accepted.
    try:
        start_index = int(request.headers.get("Last-Event-ID",
                                               request.args.get("from", 0)))
    except (TypeError, ValueError):
        start_index = 0
    if start_index < 0:
        start_index = 0

    def generate():
        cursor = start_index
        # Heartbeat the connection open immediately.
        yield ": connected\n\n"
        while True:
            with state.cond:
                # Wait until there's a new line past the cursor or the run ends.
                while cursor >= len(state.lines) and not state.finished:
                    state.cond.wait(timeout=15.0)
                    if cursor >= len(state.lines) and not state.finished:
                        # Idle keep-alive comment so proxies don't drop us.
                        break
                pending = state.lines[cursor:]
                finished = state.finished
                exit_code = state.exit_code

            if pending:
                for line in pending:
                    # id: lets the browser resume at the next line on reconnect.
                    cursor += 1
                    yield f"id: {cursor}\ndata: {line}\n\n"
                continue

            if finished and cursor >= 0:
                # Only end once every buffered line has been flushed.
                with state.lock:
                    remaining = len(state.lines) - cursor
                if remaining > 0:
                    continue
                yield f"event: end\ndata: {exit_code}\n\n"
                break

            # No pending lines and not finished -> send a keep-alive comment.
            yield ": keep-alive\n\n"

    return Response(generate(), mimetype="text/event-stream",
                    headers={"Cache-Control": "no-cache",
                             "X-Accel-Buffering": "no"})


@app.route("/api/stop", methods=["POST"])
@login_required
def api_stop():
    ok, message = stop_run()
    status = 200 if ok else 409
    return jsonify({"ok": ok, "message": message}), status


if __name__ == "__main__":
    # Host/port overridable via env (run.sh passes these). Default port 5001
    # avoids the macOS AirPlay Receiver / Control Center conflict on 5000.
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "5001"))
    # threaded=True so a long-lived /stream (SSE) connection never blocks
    # /api/start, /api/stop, or a second viewer on the single dev server.
    app.run(host=host, port=port, threaded=True)
