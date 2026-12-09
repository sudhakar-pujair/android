"""Loopback-only test override for the TTD / Google Sheets origin.

SRIVANI_MOCK_ORIGIN=http://127.0.0.1:<port> replaces the TTD base URL and the
Google Sheets origin. It is honoured only for http URLs whose host is a
loopback address; anything else is ignored with a warning on stderr.
"""
from __future__ import annotations

import ipaddress
import os
import sys
from urllib.parse import urlsplit

_warned = False


def _is_loopback(host: str) -> bool:
    if host.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def mock_origin() -> str | None:
    """Return the validated mock origin ('http://host:port') or None."""
    global _warned
    raw = os.environ.get("SRIVANI_MOCK_ORIGIN", "").strip()
    if not raw:
        return None
    try:
        parts = urlsplit(raw)
        host = parts.hostname or ""
        port = parts.port
    except ValueError:
        parts, host, port = None, "", None
    if parts is None or parts.scheme != "http" or not host or not _is_loopback(host):
        if not _warned:
            _warned = True
            sys.stderr.write(
                "WARNING: SRIVANI_MOCK_ORIGIN ignored (must be http:// with a loopback host).\n"
            )
        return None
    netloc = f"[{host}]" if ":" in host else host
    return f"http://{netloc}:{port}" if port else f"http://{netloc}"
