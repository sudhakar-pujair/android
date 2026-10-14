"""Flask web UI to launch booking automation branches (retry / queue).

Lets a user pick a branch, select a sheet tab and flags, launch that branch's
`book` script, and stream combined stdout+stderr to the browser over SSE.

This app does NOT modify any file inside the retry/queue worktrees; it only
reads their config and runs their executable `book` launcher.
"""

import json
import logging
import os
import subprocess
import threading
from logging.handlers import RotatingFileHandler

from flask import Flask, Response, jsonify, render_template, request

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

# Hard-coded branch -> worktree directory map.
BRANCHES = {
    "retry": "/Users/sudhakarpujair/Desktop/automation/retry",
    "queue": "/Users/sudhakarpujair/Desktop/automation/queue",
}

# Default inject position used when a branch config omits inject_position.
DEFAULT_INJECT_POSITION = 2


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
    return {
        "tabs": sorted(tabs.keys()),
        "default_tab": sheet.get("default_tab"),
        "inject_position": config.get("inject_position", DEFAULT_INJECT_POSITION),
        "supports_inject": branch == "queue",
    }


def build_argv(branch, tab, no_ntp, show_aadhaar, inject, inject_position):
    """Validate inputs and build the argv list for the branch's book script.

    Raises BranchError on an unknown branch, an unknown tab (not in that
    branch's sheet.tabs allowlist), or inject requested for the retry branch.
    """
    if branch not in BRANCHES:
        raise BranchError(f"invalid branch: {branch!r}")

    config = load_branch_config(branch)

    if tab not in config["tabs"]:
        raise BranchError(f"invalid tab: {tab!r}")

    if inject and branch != "queue":
        raise BranchError("inject is not supported for the retry branch")

    argv = [os.path.join(BRANCHES[branch], "book"), "--tab", tab]
    if no_ntp:
        argv.append("--no-ntp")
    if show_aadhaar:
        argv.append("--show-aadhaar")
    if inject and branch == "queue":
        argv.append("--inject")
        argv.extend(["--inject-position", str(int(inject_position))])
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


def start_run(branch, tab, no_ntp, show_aadhaar, inject, inject_position):
    """Start the branch's book script. Returns (ok, error_message)."""
    argv = build_argv(branch, tab, no_ntp, show_aadhaar, inject, inject_position)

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

    process.terminate()
    try:
        process.wait(timeout=3)
    except subprocess.TimeoutExpired:
        process.kill()
    return True, "stopped"


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/api/config/<branch>")
def api_config(branch):
    try:
        return jsonify(load_branch_config(branch))
    except BranchError as exc:
        app.logger.warning("config request rejected for %r: %s", branch, exc)
        return jsonify({"error": str(exc)}), 400
    except (OSError, ValueError) as exc:
        app.logger.error("could not read config for %r: %s", branch, exc)
        return jsonify({"error": f"could not read config: {exc}"}), 500


@app.route("/api/start", methods=["POST"])
def api_start():
    body = request.get_json(silent=True) or {}
    branch = body.get("branch")
    tab = body.get("tab")
    no_ntp = bool(body.get("no_ntp"))
    # Show Aadhaar / ID proof defaults to on in the UI but the user can uncheck it.
    show_aadhaar = bool(body.get("show_aadhaar"))
    inject = bool(body.get("inject"))
    inject_position = body.get("inject_position", DEFAULT_INJECT_POSITION)

    try:
        ok, error = start_run(
            branch, tab, no_ntp, show_aadhaar, inject, inject_position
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
