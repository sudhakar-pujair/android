"""Non-blocking per-run network debug file logger.

Records raw HTTP exchanges with TTD in `<LOG_ROOT>/debug/run-<stamp>.log` using
the verbatim line format consumed by monitor/src/lib/bookingDiagnosis.js:
  HH:MM:SS.mmm [NET  >>] METHOD URL  (connect HOST:PORT)
  HH:MM:SS.mmm [NET  <<] METHOD URL — HTTP STATUS  (ELAPSED ms)
  HH:MM:SS.mmm [NET  !!] METHOD URL — NO SERVER RESPONSE: KIND (ERROR)  (ELAPSED ms)
"""
from __future__ import annotations

import asyncio
import atexit
import os
import re
import sys
from pathlib import Path
from typing import Any, Mapping

from .log import ist_time_with_ms, log_root, now_ist, now_ms

REDACT_REQUEST_HEADERS = frozenset({"ttd-auth-token", "x-payment-nonce", "cookie", "authorization"})
REDACT_RESPONSE_HEADERS = frozenset({"set-cookie", "ttd-auth-token"})

_enabled = False
_fd: int | None = None
_file_path: str | None = None
_sync_mode = False
_pending: list[str] = []
_flush_scheduled = False
_exit_hooked = False

_FORM_SECRET_RE = re.compile(r"(^|[&?])(password|pwd|razorpay_signature)=[^&\s]*", re.IGNORECASE)
_JSON_SECRET_RE = re.compile(
    r'("(?:password|pwd|razorpay_signature)"\s*:\s*)"(?:[^"\\]|\\.)*"', re.IGNORECASE
)


def _run_stamp() -> str:
    ms = now_ms()
    d = now_ist(ms)
    return f"{d.year}{d.month:02d}{d.day:02d}-{d.hour:02d}{d.minute:02d}{d.second:02d}-{ms % 1000:03d}"


def resolve_debug_file_path(file: str | None = None) -> str:
    """Resolve a unique per-run debug log path."""
    stamp = _run_stamp()
    if file and str(file).strip():
        trimmed = str(file).strip()
        if "{ts}" in trimmed:
            return trimmed.replace("{ts}", stamp)
        p = Path(trimmed)
        return str(p.parent / f"{p.stem}-{stamp}{p.suffix}")
    return str(log_root() / "debug" / f"run-{stamp}.log")


def enable_debug(file: str | None = None, sync: bool = False) -> str | None:
    """Open a fresh per-run debug file and enable network exchange logging."""
    global _enabled, _fd, _file_path, _sync_mode, _exit_hooked
    close_debug_sync()
    _enabled = True
    _sync_mode = bool(sync)
    target = resolve_debug_file_path(file)
    try:
        Path(target).parent.mkdir(parents=True, exist_ok=True)
        flags = os.O_WRONLY | os.O_CREAT | getattr(os, "O_BINARY", 0)
        try:
            _fd = os.open(target, flags | os.O_EXCL, 0o600)
        except FileExistsError:
            _fd = os.open(target, flags | os.O_TRUNC, 0o600)
        _file_path = target
        if not _exit_hooked:
            _exit_hooked = True
            atexit.register(flush_debug_sync)
    except OSError as err:
        sys.stderr.write(f"[NET] could not open debug file {target}: {err}\n")
        _fd = None
        _file_path = None
    return _file_path


def flush_debug_sync() -> None:
    """Synchronously flush all buffered debug lines to disk."""
    if _fd is None or not _pending:
        return
    payload = "".join(_pending).encode("utf-8", errors="replace")
    _pending.clear()
    try:
        view = memoryview(payload)
        while view:
            written = os.write(_fd, view)
            view = view[written:]
    except OSError:
        pass


def close_debug_sync() -> None:
    """Flush buffered lines, close the debug file, and disable logging."""
    global _enabled, _fd, _file_path
    flush_debug_sync()
    if _fd is not None:
        try:
            os.close(_fd)
        except OSError:
            pass
        _fd = None
        _file_path = None
    _enabled = False


def is_debug() -> bool:
    return _enabled


def debug_file_path() -> str | None:
    return _file_path


def _scheduled_flush() -> None:
    global _flush_scheduled
    _flush_scheduled = False
    flush_debug_sync()


def _emit_lines(lines: list[str]) -> None:
    global _flush_scheduled
    if not _enabled or _fd is None or not lines:
        return
    stamp = ist_time_with_ms()
    block = "".join(f"{stamp} {line}\n" for line in lines)
    _pending.append(block)
    if _sync_mode:
        flush_debug_sync()
        return
    if not _flush_scheduled:
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            flush_debug_sync()
            return
        _flush_scheduled = True
        loop.call_soon(_scheduled_flush)


def redact_secrets(text: Any) -> str:
    """Redact form-encoded or JSON password / razorpay_signature fields."""
    out = _FORM_SECRET_RE.sub(lambda m: f"{m.group(1)}{m.group(2)}=<redacted>", str(text))
    return _JSON_SECRET_RE.sub(lambda m: f'{m.group(1)}"<redacted>"', out)


def _body_text(body: Any) -> str:
    if body is None:
        return ""
    if isinstance(body, (bytes, bytearray)):
        return bytes(body).decode("utf-8", errors="replace")
    return str(body)


def log_request(
    method: str,
    url: str,
    connect_host: str,
    connect_port: int | str,
    headers: Mapping[str, Any] | None = None,
    body: Any = None,
) -> None:
    if not _enabled:
        return
    lines = [f"[NET  >>] {method} {url}  (connect {connect_host}:{connect_port})"]
    for k, v in (headers or {}).items():
        shown = "<redacted>" if k.lower() in REDACT_REQUEST_HEADERS else v
        lines.append(f"[NET  >>]   {k}: {shown}")
    if body:
        text = redact_secrets(_body_text(body))
        shown_body = f"{text[:4000]}... [{len(text)} bytes]" if len(text) > 4000 else text
        lines.append(f"[NET  >>]   body: {shown_body}")
    _emit_lines(lines)


def log_response(
    method: str,
    url: str,
    status: int,
    headers: Mapping[str, Any] | None = None,
    body: Any = "",
    elapsed_ms: int | float | None = None,
) -> None:
    if not _enabled:
        return
    ms = "" if elapsed_ms is None else f"  ({elapsed_ms} ms)"
    lines = [f"[NET  <<] {method} {url} — HTTP {status}{ms}"]
    for k, v in (headers or {}).items():
        val = ", ".join(map(str, v)) if isinstance(v, (list, tuple)) else v
        if k.lower() in REDACT_RESPONSE_HEADERS:
            val = "<redacted>"
        lines.append(f"[NET  <<]   {k}: {val}")
    text = redact_secrets(_body_text(body))
    if len(text) > 8000:
        shown = f"{text[:8000]}... [{len(text)} bytes total]"
    else:
        shown = text or "(empty)"
    lines.append(f"[NET  <<]   body: {shown}")
    _emit_lines(lines)


def log_failure(
    method: str,
    url: str,
    kind: str,
    error: str | None = None,
    elapsed_ms: int | float | None = None,
) -> None:
    if not _enabled:
        return
    ms = "" if elapsed_ms is None else f"  ({elapsed_ms} ms)"
    detail = f" ({error})" if error else ""
    _emit_lines([f"[NET  !!] {method} {url} — NO SERVER RESPONSE: {kind}{detail}{ms}"])
