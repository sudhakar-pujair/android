"""IST clock formatting, log directory resolution, and flushed stdout step logging.

IST is UTC+05:30 (+19800 seconds). Timestamps are computed directly from
epoch milliseconds, so no timezone database is needed.
"""
from __future__ import annotations

import os
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

IST_OFFSET_SECONDS = 19800
IST_OFFSET_MS = IST_OFFSET_SECONDS * 1000
IST = timezone(timedelta(seconds=IST_OFFSET_SECONDS))
MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

ENGINE_DIR = Path(__file__).resolve().parent.parent


def configure_stdio() -> None:
    """Force UTF-8 on stdout/stderr (needed on Windows consoles and pipes)."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except (OSError, ValueError):
                pass


def log_root() -> Path:
    """Shared root logs directory (<repo>/logs, or the LOG_ROOT override)."""
    override = os.environ.get("LOG_ROOT", "").strip()
    if override:
        return Path(override).resolve()
    return (ENGINE_DIR.parent / "logs").resolve()


def now_ms() -> int:
    return int(time.time() * 1000)


def now_ist(epoch_ms: int | float | None = None) -> datetime:
    """Aware datetime in IST for the given epoch milliseconds (default: now)."""
    ms = now_ms() if epoch_ms is None else epoch_ms
    return datetime.fromtimestamp(ms / 1000, tz=IST)


def ist_date_parts(epoch_ms: int | float | None = None) -> dict[str, int]:
    d = now_ist(epoch_ms)
    return {"year": d.year, "month": d.month, "day": d.day}


def ist_date_string(epoch_ms: int | float | None = None) -> str:
    p = ist_date_parts(epoch_ms)
    return f"{p['year']}-{p['month']:02d}-{p['day']:02d}"


def format_darshan_date(day: dict[str, int] | None = None) -> str:
    """DD-MMM-YYYY (TTD darshanDate format)."""
    day = day or ist_date_parts()
    return f"{day['day']:02d}-{MONTHS[day['month'] - 1]}-{day['year']}"


def ist_time_with_ms(epoch_ms: int | float | None = None) -> str:
    """IST wall clock as HH:MM:SS.mmm."""
    ms = now_ms() if epoch_ms is None else int(epoch_ms)
    d = now_ist(ms)
    return f"{d.hour:02d}:{d.minute:02d}:{d.second:02d}.{ms % 1000:03d}"


def ist_clock_from_unix_seconds(unix_seconds: float) -> str:
    d = datetime.fromtimestamp(unix_seconds, tz=IST)
    return f"{d.hour:02d}:{d.minute:02d}:{d.second:02d}"


def now_ist_iso(epoch_ms: int | float | None = None) -> str:
    """ISO-8601 IST timestamp with 6 fractional digits, e.g. 2026-12-08T09:00:00.123000+05:30."""
    ms = now_ms() if epoch_ms is None else int(epoch_ms)
    d = now_ist(ms)
    return (
        f"{d.year:04d}-{d.month:02d}-{d.day:02d}T{d.hour:02d}:{d.minute:02d}:{d.second:02d}"
        f".{ms % 1000:03d}000+05:30"
    )


_step_count = 0


def step(msg: str) -> None:
    """Emit a numbered progress step: '[NN] HH:MM:SS.mmm <msg>'."""
    global _step_count
    _step_count += 1
    sys.stdout.write(f"[{_step_count:02d}] {ist_time_with_ms()} {msg}\n")
    sys.stdout.flush()


def ok(msg: str) -> None:
    """Emit a detail sub-line: '     -> <msg>'."""
    sys.stdout.write(f"     -> {msg}\n")
    sys.stdout.flush()
