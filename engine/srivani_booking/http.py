"""HTTPS transport, session cookie jar, retry logic, and /dms/continue race for
the SRIVANI booking engine.

Uses one httpx.AsyncClient (HTTP/1.1, keep-alive, no redirects, no automatic
cookies or decompression: the engine keeps its own host-scoped CookieJar and
decodes bodies itself). Everything runs on one asyncio event loop in one
process; race losers are cancelled with Task.cancel().

Booking safety rule:
  POST /dms/srivaniCurrentDayDarshanBooking is NEVER retried. Any transport
  failure, non-2xx HTTP status, or unreadable 2xx body raises UncertainResult.
"""
from __future__ import annotations

import asyncio
import gzip
import http.cookiejar
import json
import random
import re
import sys
import time
import zlib
from dataclasses import dataclass, field
from email.utils import parsedate_to_datetime
from typing import Any, Awaitable, Callable, Protocol
from urllib.parse import urlsplit

import brotli
import httpx

from .debug import is_debug, log_failure, log_request, log_response
from .errors import SESSION_REJECTED, UNCERTAIN_BOOKING_CONN, BookingError, UncertainResult
from .log import ok, step
from .mock_origin import mock_origin

_DEFAULT_BASE = "https://tirupatibalaji.ap.gov.in"
TTD_HOST = "tirupatibalaji.ap.gov.in"
BOOKING_PATH = "/dms/srivaniCurrentDayDarshanBooking"

# SRIVANI_MOCK_ORIGIN (loopback http only) replaces the TTD origin for tests/e2e.
BASE = mock_origin() or _DEFAULT_BASE
MOCK_HOST: str | None = urlsplit(BASE).hostname if BASE != _DEFAULT_BASE else None

USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/124.0.0.0 Safari/537.36"
)

CHROME_SEC_HEADERS = {
    "sec-ch-ua": '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"macOS"',
    "Accept-Language": "en-US,en;q=0.9",
    "Accept-Encoding": "gzip, deflate, br",
}


def build_api_headers(
    method: str = "POST",
    content_type: str | None = "application/json",
    token: str | None = None,
    nonce: str | None = None,
    cache_control: str | None = "no-cache, no-store, max-age=0",
    include_pragma: bool = True,
) -> dict[str, str]:
    """Chrome/AngularJS XHR headers for TTD API endpoints (Origin/Content-Type only on non-GET)."""
    upper = str(method or "POST").upper()
    headers = {
        "Accept": "application/json, text/plain, */*",
        **CHROME_SEC_HEADERS,
        "User-Agent": USER_AGENT,
        "Sec-Fetch-Site": "same-origin",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Dest": "empty",
        "Referer": f"{BASE}/",
    }
    if upper != "GET":
        headers["Origin"] = BASE
        if content_type:
            headers["Content-Type"] = content_type
    if cache_control:
        headers["Cache-Control"] = cache_control
    if include_pragma:
        headers["Pragma"] = "no-cache"
    if token:
        headers["ttd-auth-token"] = token
    if nonce:
        headers["x-payment-nonce"] = nonce
    return headers


_BAD_COOKIE_NAME = re.compile(r"[\r\n;=]")
_NEWLINE = re.compile(r"[\r\n]")


class CookieJar:
    """Host-scoped in-memory cookie jar restricted to the TTD host."""

    def __init__(self, initial: dict[str, Any] | None = None):
        self._cookies: dict[str, str] = {}
        if isinstance(initial, dict):
            for k, v in initial.items():
                self.set(k, v)

    @staticmethod
    def is_allowed_host(hostname: Any) -> bool:
        if not isinstance(hostname, str):
            return False
        host = hostname.lower()
        return host == TTD_HOST or (MOCK_HOST is not None and host == MOCK_HOST.lower())

    def set(self, name: Any, value: Any) -> None:
        if not isinstance(name, str) or not name.strip() or _BAD_COOKIE_NAME.search(name):
            return
        if value is None:
            self._cookies.pop(name.strip(), None)
            return
        text = str(value)
        if _NEWLINE.search(text):
            return
        self._cookies[name.strip()] = text

    def update_from_headers(self, headers: dict[str, Any] | None, hostname: str) -> None:
        if not isinstance(headers, dict) or not CookieJar.is_allowed_host(hostname):
            return
        raw = None
        for k, v in headers.items():
            if k.lower() == "set-cookie":
                raw = v
                break
        if not raw:
            return
        lines = raw if isinstance(raw, (list, tuple)) else [raw]
        for line in lines:
            if not isinstance(line, str) or not line.strip():
                continue
            parts = [p.strip() for p in line.split(";")]
            eq = parts[0].find("=")
            if eq <= 0:
                continue
            name = parts[0][:eq].strip()
            val = parts[0][eq + 1 :]
            expired = False
            domain_ok = True
            for attr in parts[1:]:
                aeq = attr.find("=")
                ak = (attr[:aeq] if aeq >= 0 else attr).strip().lower()
                av = attr[aeq + 1 :].strip() if aeq >= 0 else ""
                if ak == "max-age":
                    try:
                        if float(av) <= 0:
                            expired = True
                    except ValueError:
                        pass
                elif ak == "expires" and av:
                    try:
                        when = parsedate_to_datetime(av)
                        if when.timestamp() <= time.time():
                            expired = True
                    except (TypeError, ValueError):
                        pass
                elif ak == "domain" and av:
                    norm = av.lstrip(".").lower()
                    if norm != TTD_HOST and not TTD_HOST.endswith(f".{norm}"):
                        domain_ok = False
            if not domain_ok:
                continue
            if expired or val == "":
                self._cookies.pop(name, None)
            else:
                self.set(name, val)

    def header_value(self, hostname: str) -> str | None:
        if not CookieJar.is_allowed_host(hostname) or not self._cookies:
            return None
        return "; ".join(f"{k}={v}" for k, v in self._cookies.items())

    def to_json(self) -> dict[str, str]:
        return dict(self._cookies)

    @staticmethod
    def from_json(obj: Any) -> "CookieJar":
        return obj if isinstance(obj, CookieJar) else CookieJar(obj)


def decompress_body(buf: bytes, headers: dict[str, Any] | None) -> bytes:
    """Decode gzip/deflate/br/zstd bodies. Returns `buf` unchanged when uncompressed or
    when a gateway returns plain text with a content-encoding header."""
    if not isinstance(buf, (bytes, bytearray)) or not buf or not isinstance(headers, dict):
        return buf
    encoding = ""
    for k, v in headers.items():
        if k.lower() == "content-encoding":
            encoding = ",".join(v) if isinstance(v, (list, tuple)) else str(v or "")
            break
    if not encoding:
        return buf
    encodings = [e for e in (s.strip().lower() for s in encoding.split(",")) if e and e != "identity"]
    if not encodings:
        return buf
    out = bytes(buf)
    try:
        for enc in reversed(encodings):
            if enc in ("gzip", "x-gzip"):
                out = gzip.decompress(out)
            elif enc == "deflate":
                try:
                    out = zlib.decompress(out)
                except zlib.error:
                    out = zlib.decompress(out, -zlib.MAX_WBITS)
            elif enc == "br":
                out = brotli.decompress(out)
            elif enc == "zstd":
                from compression import zstd  # Python 3.14 stdlib

                out = zstd.decompress(out)
        return out
    except Exception:  # noqa: BLE001 - any decode failure returns the raw bytes
        return bytes(buf)


_HTML_START = re.compile(r"^\s*<(!doctype|html)\b", re.IGNORECASE)


def looks_like_html(text: Any) -> bool:
    """True when a response payload starts with an HTML doctype or root tag."""
    return bool(_HTML_START.search(str(text or "")))


def html_summary(text: Any) -> str:
    """Concise visible text from an HTML gateway error page."""
    visible = str(text or "")
    visible = re.sub(r"<!--[\s\S]*?-->", " ", visible)
    visible = re.sub(r"<(script|style|head)\b[\s\S]*?</\1>", " ", visible, flags=re.IGNORECASE)
    visible = re.sub(r"<[^>]+>", " ", visible)
    visible = re.sub(r"\s+", " ", visible).strip()
    short = f"{visible[:160]}..." if len(visible) > 160 else visible
    return f"(HTML error page) {short or '(no visible text)'}"


def _is_transient_gateway_status(status: Any) -> bool:
    return status in (502, 503, 504)


# ---------------------------------------------------------------------------
# Low-level transport
# ---------------------------------------------------------------------------


class TransportError(Exception):
    """Raised by a transport. kind: 'timeout' | 'connect' | 'aborted'."""

    def __init__(self, kind: str, error: BaseException | None = None):
        super().__init__(f"{kind}: {error}" if error else kind)
        self.kind = kind
        self.error = error


@dataclass
class HttpResponse:
    status: int
    headers: dict[str, Any] = field(default_factory=dict)
    body: bytes = b""
    size: int = 0


class Transport(Protocol):
    async def request(
        self,
        method: str,
        url: str,
        headers: dict[str, str],
        body: bytes | None,
        timeout_ms: float,
        opts: dict[str, Any],
    ) -> HttpResponse: ...


def new_http_client() -> httpx.AsyncClient:
    """One keep-alive HTTP/1.1 client: no redirects, no cookie jar, no auto-decompression."""
    client = httpx.AsyncClient(
        http2=False,
        timeout=None,
        follow_redirects=False,
        trust_env=False,
        limits=httpx.Limits(max_connections=64, max_keepalive_connections=64, keepalive_expiry=15.0),
    )
    # Our own host-scoped CookieJar is authoritative; refuse httpx's automatic cookies.
    client.cookies.jar.set_policy(http.cookiejar.DefaultCookiePolicy(allowed_domains=[]))
    return client


def _headers_dict(headers: httpx.Headers) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in headers.multi_items():
        lk = k.lower()
        if lk == "set-cookie":
            out.setdefault(lk, []).append(v)
        elif lk in out:
            out[lk] = f"{out[lk]}, {v}"
        else:
            out[lk] = v
    return out


def _connect_target(url: str) -> tuple[str, int]:
    parts = urlsplit(url)
    default = 443 if parts.scheme == "https" else 80
    return parts.hostname or "", parts.port or default


async def send_request(
    client: httpx.AsyncClient,
    method: str,
    url: str,
    headers: dict[str, str],
    body: bytes | str | None,
    timeout_ms: float | None,
    *,
    cookie_jar: CookieJar | None = None,
    destroy_on_html: bool = False,
    max_bytes: int | None = None,
    capture: Any = None,
) -> HttpResponse:
    """Single HTTP request (no redirect following, no retry).

    Raises TransportError(kind='timeout'|'connect'). Task cancellation propagates
    as asyncio.CancelledError (the engine's equivalent of an aborted request).
    """
    parsed = urlsplit(url)
    req_headers = dict(headers)
    if cookie_jar is not None and not any(k.lower() == "cookie" for k in req_headers):
        cookie_val = cookie_jar.header_value(parsed.hostname or "")
        if cookie_val:
            req_headers["Cookie"] = cookie_val
    payload = None if body is None else (body if isinstance(body, bytes) else str(body).encode("utf-8"))

    started = time.perf_counter()

    def elapsed() -> int:
        return int((time.perf_counter() - started) * 1000)

    row = capture.safely(capture.start, url, method, "fetch", req_headers, payload, "node") if capture else None
    if is_debug():
        host, port = _connect_target(url)
        log_request(method, url, host, port, req_headers, payload)

    timeout_s = timeout_ms / 1000 if timeout_ms and timeout_ms > 0 else None
    limit = max_bytes if max_bytes and max_bytes > 0 else None
    try:
        async with asyncio.timeout(timeout_s):
            async with client.stream(method, url, headers=req_headers, content=payload) as resp:
                chunks: list[bytes] = []
                total = 0
                async for chunk in resp.aiter_raw():
                    total += len(chunk)
                    if limit is None or total <= limit:
                        chunks.append(chunk)
                res_headers = _headers_dict(resp.headers)
                status = resp.status_code
                if cookie_jar is not None:
                    cookie_jar.update_from_headers(res_headers, parsed.hostname or "")
                body_bytes = decompress_body(b"".join(chunks), res_headers)
                drop = _is_transient_gateway_status(status) or (
                    destroy_on_html
                    and 200 <= status < 300
                    and looks_like_html(body_bytes.decode("utf-8", errors="replace"))
                )
                if drop:
                    stream = resp.extensions.get("network_stream")
                    if stream is not None:
                        try:  # never re-pool a socket that returned a gateway error / HTML page
                            await stream.aclose()
                        except Exception:  # noqa: BLE001
                            pass
    except TimeoutError:
        if is_debug():
            log_failure(method, url, "timeout", None, elapsed())
        if row is not None:
            capture.safely(capture.failure, row)
        raise TransportError("timeout") from None
    except httpx.TimeoutException as err:
        if is_debug():
            log_failure(method, url, "timeout", None, elapsed())
        if row is not None:
            capture.safely(capture.failure, row)
        raise TransportError("timeout", err) from None
    except asyncio.CancelledError:
        if row is not None:
            capture.safely(capture.failure, row)
        raise
    except (httpx.HTTPError, OSError) as err:
        if is_debug():
            log_failure(method, url, "connect", str(err) or type(err).__name__, elapsed())
        if row is not None:
            capture.safely(capture.failure, row)
        raise TransportError("connect", err) from None

    result = HttpResponse(status=status, headers=res_headers, body=body_bytes, size=total)
    if row is not None:
        capture.safely(capture.response, row, status, res_headers, body_bytes)
    if is_debug():
        log_response(method, url, status, res_headers, body_bytes, elapsed())
    return result


# ---------------------------------------------------------------------------
# /dms/continue outcome classification and verbatim failure formatting
# ---------------------------------------------------------------------------


def _continue_timeout_label(seconds: float) -> str:
    return f"per-request timeout {seconds:g}s" if seconds and seconds > 0 else "no per-request timeout"


def format_continue_failure(outcomes: list[dict[str, Any] | None], per_request_timeout: float) -> str:
    max_body = 2000
    entries: list[dict[str, Any]] = []
    for i, o in enumerate(outcomes):
        n = i + 1
        if not o:
            entries.append({"n": n, "text": f"  racer {n}: no outcome recorded"})
            continue
        elapsed = o.get("elapsed_ms")
        ms = "" if elapsed is None else f" after {elapsed} ms"
        status = o.get("status")
        if status is None:
            entries.append({"n": n, "text": f"  racer {n}: NO RESPONSE ({o.get('reason')}){ms}"})
            continue
        raw_body = o.get("body")
        body = "" if raw_body is None else raw_body
        if looks_like_html(body):
            summary = html_summary(body)
            last = entries[-1] if entries else None
            if last is not None and last.get("html_key") == f"{status}|{summary}":
                last["ns"].append(n)
                if isinstance(elapsed, (int, float)):
                    last["ms"].append(elapsed)
                continue
            entries.append(
                {
                    "n": n,
                    "html_key": f"{status}|{summary}",
                    "status": status,
                    "summary": summary,
                    "ns": [n],
                    "ms": [elapsed] if isinstance(elapsed, (int, float)) else [],
                }
            )
            continue
        if len(body) > max_body:
            body = f"{body[:max_body]}... [truncated, {len(raw_body)} bytes total]"
        body_text = body if body.strip() else "(empty body)"
        entries.append({"n": n, "text": f"  racer {n}: HTTP {status}{ms} — TTD response: {body_text}"})

    lines = []
    for e in entries:
        if e.get("text"):
            lines.append(e["text"])
            continue
        ns = e["ns"]
        who = f"racer {ns[0]}" if len(ns) == 1 else f"racers {ns[0]}-{ns[-1]}"
        if e["ms"]:
            lo, hi = min(e["ms"]), max(e["ms"])
            ms = f" after {lo} ms" if lo == hi else f" after {lo}-{hi} ms"
        else:
            ms = ""
        lines.append(f"  {who}: HTTP {e['status']}{ms} — TTD response: {e['summary']}")

    return (
        f"All {len(outcomes)} /dms/continue attempts failed to return a usable paymentNonce "
        f"({_continue_timeout_label(per_request_timeout)}). No booking sent. "
        f"Exact TTD responses:\n" + "\n".join(lines)
    )


def _json_message(body: Any, key: str) -> str:
    message = body
    try:
        parsed = json.loads(body)
        if isinstance(parsed, dict) and isinstance(parsed.get(key), str):
            message = parsed[key]
    except ValueError:
        pass
    return message


def _is_booking_not_open_yet(status: Any, body: Any) -> bool:
    if status != 403 or not isinstance(body, str) or not body.strip():
        return False
    lower = _json_message(body, "message").lower()
    return "booking opens at" in lower or "try again later" in lower


def _is_too_many_hits_body(body: Any) -> bool:
    if not isinstance(body, str) or not body.strip():
        return False
    return "too many hits" in _json_message(body, "error").lower()


def _is_auth_rejection_outcome(o: dict[str, Any] | None) -> bool:
    if not o:
        return False
    if o.get("status") == 401:
        return True
    if o.get("status") == 403:
        return not _is_booking_not_open_yet(o.get("status"), o.get("body"))
    return False


def _is_transient_network_outcome(o: dict[str, Any] | None) -> bool:
    if not o or o.get("status") is not None:
        return False
    return o.get("reason") in ("timeout", "connect")


def classify_continue_failure(outcomes: list[dict[str, Any] | None] | None) -> dict[str, bool]:
    any_not_open = any_rate = any_gateway = any_network = any_auth = False
    for o in outcomes or []:
        if o and _is_booking_not_open_yet(o.get("status"), o.get("body")):
            any_not_open = True
        if o and _is_too_many_hits_body(o.get("body")):
            any_rate = True
        if o and _is_transient_gateway_status(o.get("status")):
            any_gateway = True
        if _is_transient_network_outcome(o):
            any_network = True
        if _is_auth_rejection_outcome(o):
            any_auth = True
    return {
        "retry": any_not_open or any_rate or any_gateway or any_network or any_auth,
        "rate_limited": any_rate,
        "not_open": any_not_open,
        "gateway_error": any_gateway,
        "network_error": any_network,
    }


CONTINUE_NOT_OPEN_SLEEP_MS = 25
CONTINUE_RETRY_SLEEP_MS = 100
CONTINUE_RATE_LIMIT_SLEEP_MS = 500
CONTINUE_STRAGGLER_GRACE_MS = 250
CONTINUE_HEDGE_INTERVALS_MS = [350, 450, 650, 900, 1200]
MAX_HEDGES = 5


def _parse_continue_outcome(
    status: int | None, raw_body: Any, elapsed_ms: int | None, override_reason: str | None = None
) -> dict[str, Any]:
    if status is None:
        return {
            "success": False,
            "reason": override_reason or "error",
            "status": None,
            "body": None,
            "elapsed_ms": elapsed_ms,
        }
    body = raw_body if isinstance(raw_body, str) else ""
    if override_reason and override_reason.startswith("aborted"):
        return {"success": False, "reason": override_reason, "status": None, "body": None, "elapsed_ms": elapsed_ms}
    try:
        data = json.loads(body) if body.strip() else None
    except ValueError:
        return {"success": False, "reason": "json-parse-error", "status": status, "body": body, "elapsed_ms": elapsed_ms}
    if _is_too_many_hits_body(body):
        return {
            "success": False,
            "reason": "rate-limited (Too many hits)",
            "status": status,
            "body": body,
            "elapsed_ms": elapsed_ms,
        }
    nonce = data.get("paymentNonce") if isinstance(data, dict) else None
    if isinstance(data, dict) and data.get("message") == "SUCCESS" and isinstance(nonce, str) and nonce:
        return {"success": True, "data": data, "elapsed_ms": elapsed_ms}
    return {
        "success": False,
        "reason": override_reason or "no usable nonce",
        "status": status,
        "body": body,
        "elapsed_ms": elapsed_ms,
    }


def _is_retryable_straggler_trigger(o: dict[str, Any] | None) -> bool:
    if not o:
        return False
    return (
        _is_booking_not_open_yet(o.get("status"), o.get("body"))
        or _is_transient_gateway_status(o.get("status"))
        or _is_auth_rejection_outcome(o)
        or _is_transient_network_outcome(o)
    )


def continue_retry_decision(outcomes: list[dict[str, Any] | None]) -> dict[str, Any]:
    cls = classify_continue_failure(outcomes)
    auth_outcome = next((o for o in (outcomes or []) if _is_auth_rejection_outcome(o)), None)
    if cls["rate_limited"]:
        sleep_ms = CONTINUE_RATE_LIMIT_SLEEP_MS
    elif cls["not_open"] and not cls["gateway_error"] and not cls["network_error"]:
        sleep_ms = CONTINUE_NOT_OPEN_SLEEP_MS
    else:
        sleep_ms = CONTINUE_RETRY_SLEEP_MS
    if cls["rate_limited"]:
        why = f'TTD rate limit ("Too many hits"); backing off {sleep_ms} ms'
    elif cls["not_open"]:
        why = f"TTD says booking not open yet; retrying in {sleep_ms} ms"
    elif cls["gateway_error"]:
        why = f"TTD gateway error (HTTP 502/503/504); retrying in {sleep_ms} ms"
    elif cls["network_error"]:
        why = f"network error/timeout on /dms/continue; retrying in {sleep_ms} ms"
    elif auth_outcome:
        why = f"TTD returned HTTP {auth_outcome['status']} on /dms/continue; retrying in {sleep_ms} ms"
    else:
        why = f"network error/timeout on /dms/continue; retrying in {sleep_ms} ms"
    return {**cls, "sleep_ms": sleep_ms, "why": why}


def _aborted_outcome(elapsed_ms: int | None = None) -> dict[str, Any]:
    return {
        "success": False,
        "reason": "aborted: winner already found",
        "status": None,
        "body": None,
        "elapsed_ms": elapsed_ms,
    }


class _RaceState:
    """Shared state for one continueNonceRace: active request tasks and the global win."""

    def __init__(self, client: "Client"):
        self.client = client
        self.loop = asyncio.get_running_loop()
        self.active: set[asyncio.Task] = set()
        self.global_won = False
        self.global_rate_limited = False
        self.hedge_failures: list[dict[str, Any]] = []
        self.win_future: asyncio.Future = self.loop.create_future()

    def track(self, task: asyncio.Task) -> None:
        self.active.add(task)
        task.add_done_callback(self.active.discard)

    def abort_all(self, except_task: asyncio.Task | None = None) -> None:
        for task in list(self.active):
            if task is not except_task and not task.done():
                task.cancel()

    def trigger_global_win(self, data: dict[str, Any], label: str, elapsed_ms: int) -> bool:
        if self.global_won:
            return False
        self.global_won = True
        self.client.nonce_received_at = time.perf_counter() * 1000
        step(f"/dms/continue {label} WON in {elapsed_ms} ms.")
        if not self.win_future.done():
            self.win_future.set_result(data)
        # Let the winning response finish first, then cancel every other request.
        self.loop.call_soon(self.abort_all)
        return True

    def on_rate_limited(self, except_task: asyncio.Task | None = None) -> None:
        if not self.global_rate_limited:
            self.global_rate_limited = True
            self.abort_all(except_task)


async def _wait_task(task: asyncio.Task) -> dict[str, Any]:
    """Await an attempt task; a cancelled/failed task becomes a failure outcome."""
    await asyncio.wait({task})
    if task.cancelled():
        return _aborted_outcome()
    exc = task.exception()
    if exc is not None:
        return {"success": False, "reason": f"internal-error: {exc}", "status": None, "body": None, "elapsed_ms": None}
    return task.result()


# ---------------------------------------------------------------------------
# Authenticated TTD API Client
# ---------------------------------------------------------------------------


class Client:
    def __init__(
        self,
        token: str,
        *,
        timeout: float = 30,
        cookie_jar: CookieJar | dict[str, Any] | None = None,
        transport: Transport | None = None,
        capture: Any = None,
        retry_attempts: int = 6,
        retry_delay_ms: float = 500,
        retry_backoff: float = 2.0,
        max_retry_delay_ms: float = 5000,
    ):
        if not isinstance(token, str) or not token.strip():
            raise BookingError("Missing or invalid TTD session token.")
        self.token = token
        self.timeout = timeout
        self.cookie_jar = CookieJar.from_json(cookie_jar)
        self.transport = transport
        self.capture = capture
        self.clock_offset = 0.0
        self.clock_offset_uncertainty_ms: int | None = None
        self.clock_offset_samples = 0
        self._clock_offset_lower = float("-inf")
        self._clock_offset_upper = float("inf")
        self._has_live_clock_sample = False
        self.session_started_at = time.time() * 1000
        self.last_keep_alive_at = self.session_started_at
        self.session_timeout_sec: float | None = None
        self.nonce_received_at: float | None = None
        self.retry_attempts = retry_attempts
        self.retry_delay_ms = retry_delay_ms
        self.retry_backoff = retry_backoff
        self.max_retry_delay_ms = max_retry_delay_ms
        self._http: httpx.AsyncClient | None = None

    # -- plumbing -----------------------------------------------------------

    def _retry_delay(self, attempt: int) -> float:
        raw = self.retry_delay_ms * (self.retry_backoff**attempt)
        capped = min(self.max_retry_delay_ms, raw) if self.max_retry_delay_ms and self.max_retry_delay_ms > 0 else raw
        return capped if capped < 50 else capped * (0.9 + random.random() * 0.2)

    def _http_client(self) -> httpx.AsyncClient:
        if self._http is None:
            self._http = new_http_client()
        return self._http

    async def _dispatch(
        self,
        method: str,
        url: str,
        headers: dict[str, str],
        body: bytes | None,
        timeout_ms: float,
        opts: dict[str, Any] | None = None,
    ) -> HttpResponse:
        opts = dict(opts or {})
        if self.capture is not None and "capture" not in opts:
            opts["capture"] = self.capture
        if self.transport is not None:
            return await self.transport.request(method, url, headers, body, timeout_ms, opts)
        return await send_request(self._http_client(), method, url, headers, body, timeout_ms, **opts)

    async def aclose(self) -> None:
        if self._http is not None:
            try:
                await self._http.aclose()
            except Exception:  # noqa: BLE001
                pass
            self._http = None
        close = getattr(self.transport, "close", None)
        if close is not None:
            result = close()
            if asyncio.iscoroutine(result):
                await result

    # -- clock --------------------------------------------------------------

    def record_server_date(
        self,
        date_header: str | None,
        t0_seconds: float,
        t1_seconds: float | None = None,
        headers: dict[str, Any] | None = None,
    ) -> None:
        """Narrow the TTD server clock offset from one HTTP Date header (whole-second resolution)."""
        if not date_header:
            return
        t1_seconds = t0_seconds if t1_seconds is None else t1_seconds
        try:
            server_sec = parsedate_to_datetime(date_header).timestamp()
        except (TypeError, ValueError):
            return
        cache_status = ""
        if headers and isinstance(headers.get("x-cache-status"), str):
            cache_status = headers["x-cache-status"].strip().upper()
        is_hit = cache_status == "HIT"
        if is_hit and self._has_live_clock_sample:
            return
        if not is_hit and not self._has_live_clock_sample and self.clock_offset_samples > 0:
            self._clock_offset_lower = float("-inf")
            self._clock_offset_upper = float("inf")
        if not is_hit:
            self._has_live_clock_sample = True

        # HTTP Date is truncated to whole seconds: S <= T_server < S + 1.
        t0 = min(t0_seconds, t1_seconds)
        t1 = max(t0_seconds, t1_seconds)
        new_lower = server_sec - t1
        new_upper = server_sec + 1 - t0
        merged_lower = max(self._clock_offset_lower, new_lower)
        merged_upper = min(self._clock_offset_upper, new_upper)
        if merged_lower <= merged_upper:
            self._clock_offset_lower = merged_lower
            self._clock_offset_upper = merged_upper
        else:
            self._clock_offset_lower = new_lower
            self._clock_offset_upper = new_upper
        self.clock_offset = (self._clock_offset_lower + self._clock_offset_upper) / 2
        self.clock_offset_uncertainty_ms = max(
            0, round(((self._clock_offset_upper - self._clock_offset_lower) / 2) * 1000)
        )
        self.clock_offset_samples += 1

    # -- single API call ----------------------------------------------------

    async def call(
        self,
        method: str,
        api_path: str,
        body: Any = None,
        nonce: str | None = None,
        *,
        timeout: float | None = None,
        no_retry: bool = False,
    ) -> Any:
        """Call a TTD API path and return the parsed JSON (None for an empty non-booking body).

        Non-booking calls retry transient failures (connection errors, HTTP 502/503/504,
        HTML error pages). POST /dms/srivaniCurrentDayDarshanBooking is sent exactly once.
        """
        if (
            not api_path.startswith(("/common/", "/dms/", "/eDonation/", "/wlpgpayment/"))
            and api_path != "/user/getUserContext"
        ):
            raise BookingError("Unexpected API path.")
        if "?" in api_path or "#" in api_path:
            raise BookingError("Unexpected API path.")
        if nonce is not None and (not isinstance(nonce, str) or not nonce or "\r" in nonce or "\n" in nonce):
            raise BookingError("Missing or invalid fresh payment nonce.")

        upper = str(method).upper()
        headers = build_api_headers(method=method, token=self.token, nonce=nonce)
        payload = None if body is None else json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        booking = api_path == BOOKING_PATH
        trace_timing = booking or api_path == "/dms/continue"
        timeout_sec = timeout if isinstance(timeout, (int, float)) and timeout > 0 else self.timeout
        allow_retry = not no_retry and not booking

        url = BASE + api_path
        if upper == "GET":
            url += f"?_={int(time.time() * 1000)}"

        attempt = 0
        while True:
            t0 = time.time()
            if trace_timing:
                step(f"Starting {upper} {api_path} (attempt {attempt + 1}; local IST)...")
            try:
                res = await self._dispatch(
                    method,
                    url,
                    headers,
                    payload,
                    timeout_sec * 1000,
                    {"cookie_jar": self.cookie_jar, "destroy_on_html": not booking},
                )
            except TransportError as err:
                elapsed = (time.time() - t0) * 1000
                if trace_timing:
                    step(
                        f"{upper} {api_path} (attempt {attempt + 1}): "
                        f"request/response failed ({err.kind}); elapsed {elapsed:.1f} ms (local IST)."
                    )
                if booking:
                    raise UncertainResult(UNCERTAIN_BOOKING_CONN) from None
                if err.kind == "aborted":
                    raise BookingError("Request aborted.") from None
                if not trace_timing:
                    detail = f": {err.error}" if err.error else ""
                    step(f"{upper} {api_path}: request failed ({err.kind}{detail}); elapsed {elapsed:.1f} ms.")
                if allow_retry and attempt < self.retry_attempts - 1:
                    delay = self._retry_delay(attempt)
                    ok(
                        f"{err.kind or 'connection error'} on {api_path} "
                        f"(attempt {attempt + 1}/{self.retry_attempts}); retrying in {delay:.0f} ms..."
                    )
                    await asyncio.sleep(delay / 1000)
                    attempt += 1
                    continue
                raise BookingError("API connection/JSON response failed; stopped without retries.") from None
            except Exception:
                if booking:
                    raise UncertainResult(UNCERTAIN_BOOKING_CONN) from None
                raise

            t1 = time.time()
            self.record_server_date(res.headers.get("date"), t0, t1, res.headers)
            status = res.status
            if trace_timing:
                step(
                    f"{upper} {api_path} (attempt {attempt + 1}): "
                    f"response received, HTTP {status}; elapsed {(t1 - t0) * 1000:.1f} ms (local IST)."
                )

            if status < 200 or status >= 300:
                if booking:
                    self._raise_booking_http_error(status, res)
                if status in (401, 403):
                    raw = res.body.decode("utf-8", errors="replace") if res.body else ""
                    if looks_like_html(raw):
                        text = re.sub(r"<(style|script|head)\b[\s\S]*?</\1>", " ", raw, flags=re.IGNORECASE)
                        text = re.sub(r"<[^>]*>", " ", text)
                        text = re.sub(r"\s+", " ", text).strip()[:200]
                        raise BookingError(
                            f"TTD front end refused {api_path} with HTTP {status} "
                            f"(HTML error page, not a session error). TTD response: {text or '(no text)'}"
                        )
                    raise BookingError(SESSION_REJECTED)
                if allow_retry and _is_transient_gateway_status(status) and attempt < self.retry_attempts - 1:
                    delay = self._retry_delay(attempt)
                    ok(
                        f"HTTP {status} on {api_path} (attempt {attempt + 1}/{self.retry_attempts}); "
                        f"retrying in {delay:.0f} ms..."
                    )
                    await asyncio.sleep(delay / 1000)
                    attempt += 1
                    continue
                raise BookingError(f"API returned HTTP {status} after {attempt + 1} attempt(s); stopped.")

            raw_body = res.body
            raw_text = raw_body.decode("utf-8", errors="replace")
            if not raw_body or not raw_text.strip():
                if booking:
                    raise UncertainResult(UNCERTAIN_BOOKING_CONN)
                return None
            if len(raw_body) > 2_000_000:
                if booking:
                    raise UncertainResult(UNCERTAIN_BOOKING_CONN)
                raise BookingError(f"API returned HTTP {status} after {attempt + 1} attempt(s); stopped.")
            try:
                return json.loads(raw_text)
            except ValueError:
                if booking:
                    raise UncertainResult(UNCERTAIN_BOOKING_CONN) from None
                if allow_retry and looks_like_html(raw_text) and attempt < self.retry_attempts - 1:
                    delay = self._retry_delay(attempt)
                    ok(
                        f"HTML error page (HTTP {status}) on {api_path} "
                        f"(attempt {attempt + 1}/{self.retry_attempts}); retrying in {delay:.0f} ms..."
                    )
                    await asyncio.sleep(delay / 1000)
                    attempt += 1
                    continue
                raise BookingError(
                    f"API returned HTTP {status} after {attempt + 1} attempt(s); stopped."
                ) from None

    @staticmethod
    def _raise_booking_http_error(status: int, res: HttpResponse) -> None:
        body_text = res.body.decode("utf-8", errors="replace").strip() if res.body else ""
        if looks_like_html(body_text):
            body_text = html_summary(body_text)
        out = sys.stdout
        out.write("---------------------------------------------------------------\n\n")
        out.write("BOOKING RESPONSE (srivani-response):\n\n")
        if body_text:
            try:
                out.write(f"{json.dumps(json.loads(body_text), indent=2, ensure_ascii=False)}\n\n")
            except ValueError:
                out.write(f"{body_text}\n\n")
        else:
            out.write(f"(no body; HTTP {status})\n\n")
        out.write("---------------------------------------------------------------\n")
        out.flush()
        lower = body_text.lower()
        if any(w in lower for w in ("quota", "exceed", "sold out", "not available", "full")):
            raise UncertainResult(f"Cannot book — quota exceeded / not available. TTD response: {body_text}")
        raise UncertainResult(
            f"Booking returned HTTP {status}; TTD may have processed the request. "
            + (f"TTD response: {body_text}. " if body_text else "")
            + "No automatic retry was sent. Check TTD transaction history before retrying."
        )

    # -- /dms/continue race ---------------------------------------------------

    async def continue_nonce_race(
        self,
        count: int = 3,
        per_request_timeout: float = 30,
        retry_deadline: float | None = None,
        server_now: Callable[[], float] | None = None,
        parallel: bool = True,
        spread_from: float | None = None,
        spread_to: float | None = None,
    ) -> dict[str, Any]:
        """Race `count` POST /dms/continue requests (parallel wave by default, or a
        sequential spread when `parallel=False`) and return the first response carrying
        message == 'SUCCESS' and a non-empty paymentNonce. The winner cancels every other
        in-flight request."""
        if not parallel:
            return await self._continue_sequential(
                count, per_request_timeout, retry_deadline, spread_from, spread_to, server_now
            )

        count = max(1, int(count))
        can_retry = (
            isinstance(retry_deadline, (int, float))
            and retry_deadline == retry_deadline
            and retry_deadline not in (float("inf"), float("-inf"))
            and callable(server_now)
        )
        api_headers = build_api_headers(method="POST", token=self.token)
        st = _RaceState(self)
        hedges_launched = 0
        max_in_flight = max(count + 4, 14)
        hedge_task: asyncio.Task | None = None
        wave_active = False

        def stop_hedge_loop() -> None:
            nonlocal hedge_task, wave_active
            wave_active = False
            if hedge_task is not None:
                hedge_task.cancel()
                hedge_task = None

        def launch_hedge() -> None:
            nonlocal hedges_launched
            hedges_launched += 1
            idx = hedges_launched
            task = asyncio.ensure_future(self._continue_attempt(per_request_timeout, api_headers))
            st.track(task)

            def done(t: asyncio.Task) -> None:
                if t.cancelled() or t.exception() is not None:
                    return
                o = t.result()
                if o["success"]:
                    st.trigger_global_win(o["data"], f"hedge {idx}", o["elapsed_ms"])
                    return
                if o.get("reason", "").startswith("aborted"):
                    return
                st.hedge_failures.append(o)
                if _is_too_many_hits_body(o.get("body")) and not st.global_rate_limited:
                    st.global_rate_limited = True
                    step(f'/dms/continue hedge {idx}: TTD rate limit ("Too many hits"); stopping other racers.')
                    st.abort_all()

            task.add_done_callback(done)

        async def hedge_loop(delay_ms: float) -> None:
            while True:
                await asyncio.sleep(delay_ms / 1000)
                if not wave_active or st.global_won or st.global_rate_limited:
                    return
                if server_now() >= retry_deadline or hedges_launched >= MAX_HEDGES:
                    return
                if len(st.active) < max_in_flight:
                    launch_hedge()
                if (
                    wave_active
                    and not st.global_won
                    and not st.global_rate_limited
                    and hedges_launched < MAX_HEDGES
                    and server_now() < retry_deadline
                ):
                    delay_ms = CONTINUE_HEDGE_INTERVALS_MS[min(hedges_launched, len(CONTINUE_HEDGE_INTERVALS_MS) - 1)]
                else:
                    return

        def start_hedge_loop() -> None:
            nonlocal hedge_task, wave_active
            stop_hedge_loop()
            if not can_retry or st.global_won or st.global_rate_limited or hedges_launched >= MAX_HEDGES:
                return
            wave_active = True
            delay_ms = CONTINUE_HEDGE_INTERVALS_MS[0]
            if hedges_launched == 0 and isinstance(spread_to, (int, float)):
                ms_until_release = max(0.0, (spread_to - server_now()) * 1000)
                delay_ms = max(delay_ms, min(1200, round(ms_until_release + 40)))
            elif hedges_launched > 0:
                delay_ms = CONTINUE_HEDGE_INTERVALS_MS[min(hedges_launched, len(CONTINUE_HEDGE_INTERVALS_MS) - 1)]
            hedge_task = asyncio.ensure_future(hedge_loop(delay_ms))

        attempt_no = 0
        wave_count = count
        wave_task: asyncio.Task | None = None
        try:
            while True:
                attempt_no += 1
                st.global_rate_limited = False
                st.hedge_failures.clear()

                if can_retry:
                    start_hedge_loop()
                wave_task = asyncio.ensure_future(
                    self._run_continue_wave(
                        st,
                        wave_count,
                        per_request_timeout,
                        api_headers,
                        CONTINUE_STRAGGLER_GRACE_MS if can_retry else 0,
                    )
                )
                await asyncio.wait({wave_task, st.win_future}, return_when=asyncio.FIRST_COMPLETED)
                stop_hedge_loop()

                if st.win_future.done():
                    return st.win_future.result()
                outcome = wave_task.result()
                if outcome["won"]:
                    return outcome["data"]

                combined = list(outcome["outcomes"])
                if st.hedge_failures:
                    combined += st.hedge_failures
                    st.hedge_failures.clear()

                decision = continue_retry_decision(combined)
                if decision["rate_limited"] and wave_count > 2:
                    wave_count = 2

                if can_retry and decision["retry"] and server_now() < retry_deadline:
                    remain = f"{retry_deadline - server_now():.1f}"
                    step(f"/dms/continue attempt {attempt_no}: {decision['why']} ({remain}s before the retry deadline).")
                    sleeper = asyncio.ensure_future(asyncio.sleep(decision["sleep_ms"] / 1000))
                    try:
                        await asyncio.wait({sleeper, st.win_future}, return_when=asyncio.FIRST_COMPLETED)
                    finally:
                        sleeper.cancel()
                    if st.win_future.done():
                        return st.win_future.result()
                    continue

                if can_retry and decision["retry"]:
                    raise BookingError(
                        "/dms/continue could not obtain a nonce within the retry window "
                        f"after {attempt_no} attempt(s) (deadline passed). No booking sent. "
                        f"Last TTD responses:\n{format_continue_failure(combined, per_request_timeout)}"
                    )
                raise BookingError(format_continue_failure(combined, per_request_timeout))
        finally:
            stop_hedge_loop()
            if wave_task is not None and not wave_task.done():
                wave_task.cancel()
            if not st.global_won:
                st.abort_all()

    async def _continue_sequential(
        self,
        raw_count: int,
        per_request_timeout: float,
        retry_deadline: float | None,
        spread_from: float | None,
        spread_to: float | None,
        server_now: Callable[[], float] | None,
    ) -> dict[str, Any]:
        count = max(1, int(raw_count))
        can_retry = isinstance(retry_deadline, (int, float)) and callable(server_now)
        scheduled = count > 1 and callable(server_now) and spread_from is not None and spread_to is not None
        gap_ms = max(0.0, ((spread_to - spread_from) / (count - 1)) * 1000) if scheduled else 0.0

        step(
            f"Sending /dms/continue one at a time: {count} attempt{'' if count == 1 else 's'}"
            + (f", one every {round(gap_ms)} ms" if scheduled else ", back to back")
            + f" ({_continue_timeout_label(per_request_timeout)})"
            + (", retrying transient failures until deadline." if can_retry else ", no retry rounds.")
        )

        api_headers = build_api_headers(method="POST", token=self.token)
        outcomes: list[dict[str, Any]] = []
        not_before = 0.0
        deadline_passed = False
        idx = 0
        while True:
            wait_ms = not_before - time.time() * 1000
            if scheduled and idx < count:
                slot_ms = (spread_from + (idx * (spread_to - spread_from)) / (count - 1) - server_now()) * 1000
                wait_ms = max(wait_ms, slot_ms)
            if wait_ms > 0:
                await asyncio.sleep(wait_ms / 1000)

            outcome = await self._continue_attempt(per_request_timeout, api_headers)
            outcomes.append(outcome)
            if outcome["success"]:
                step(f"/dms/continue attempt {idx + 1} succeeded in {outcome['elapsed_ms']} ms.")
                return outcome["data"]
            if idx + 1 < count:
                if _is_too_many_hits_body(outcome.get("body")):
                    step(
                        f'/dms/continue attempt {idx + 1}: TTD rate limit ("Too many hits"); '
                        f"pausing {CONTINUE_RATE_LIMIT_SLEEP_MS} ms."
                    )
                    not_before = time.time() * 1000 + CONTINUE_RATE_LIMIT_SLEEP_MS
                idx += 1
                continue
            if not can_retry:
                break
            decision = continue_retry_decision([outcome])
            if not decision["retry"]:
                break
            if server_now() >= retry_deadline:
                deadline_passed = True
                break
            remain = f"{retry_deadline - server_now():.1f}"
            step(f"/dms/continue attempt {idx + 1}: {decision['why']} ({remain}s before the retry deadline).")
            not_before = time.time() * 1000 + decision["sleep_ms"]
            idx += 1

        if deadline_passed:
            raise BookingError(
                "/dms/continue could not obtain a nonce within the retry window "
                f"after {len(outcomes)} attempt(s) (deadline passed). No booking sent. "
                f"Last TTD responses:\n{format_continue_failure(outcomes, per_request_timeout)}"
            )
        raise BookingError(format_continue_failure(outcomes, per_request_timeout))

    async def _continue_attempt(
        self, per_request_timeout: float, pre_built_headers: dict[str, str] | None = None
    ) -> dict[str, Any]:
        headers = pre_built_headers or build_api_headers(method="POST", token=self.token)
        start = time.perf_counter()

        def elapsed() -> int:
            return int((time.perf_counter() - start) * 1000)

        try:
            res = await self._dispatch(
                "POST",
                f"{BASE}/dms/continue",
                headers,
                None,
                per_request_timeout * 1000,
                {"cookie_jar": self.cookie_jar, "destroy_on_html": True},
            )
        except TransportError as err:
            return {
                "success": False,
                "reason": "aborted: winner already found" if err.kind == "aborted" else err.kind,
                "status": None,
                "body": None,
                "elapsed_ms": elapsed(),
            }
        except Exception:  # noqa: BLE001 - CancelledError is a BaseException and propagates
            return {"success": False, "reason": "error", "status": None, "body": None, "elapsed_ms": elapsed()}
        body = res.body.decode("utf-8", errors="replace")
        outcome = _parse_continue_outcome(res.status, body, elapsed())
        if outcome["success"]:
            self.nonce_received_at = time.perf_counter() * 1000
        return outcome

    async def _run_continue_wave(
        self,
        st: _RaceState,
        count: int,
        per_request_timeout: float,
        headers: dict[str, str],
        straggler_grace_ms: float,
    ) -> dict[str, Any]:
        count = max(1, int(count))
        loop = st.loop

        if count == 1:
            step(f"Sending /dms/continue ({f'timeout {per_request_timeout:g}s' if per_request_timeout > 0 else 'no timeout'})...")
            task = asyncio.ensure_future(self._continue_attempt(per_request_timeout, headers))
            st.track(task)
            outcome = await _wait_task(task)
            if outcome["success"]:
                st.trigger_global_win(outcome["data"], "racer 1", outcome["elapsed_ms"])
                return {"won": True, "data": outcome["data"]}
            return {"won": False, "outcomes": [outcome]}

        step(f"Racing {count} concurrent /dms/continue requests ({_continue_timeout_label(per_request_timeout)})...")
        result: asyncio.Future = loop.create_future()
        outcomes: list[dict[str, Any] | None] = [None] * count
        tasks: list[asyncio.Task] = []
        state = {"won": False, "rate_limited": False, "failures": 0}
        straggler: asyncio.TimerHandle | None = None

        def settle(value: dict[str, Any]) -> None:
            if not result.done():
                result.set_result(value)

        def clear_straggler() -> None:
            nonlocal straggler
            if straggler is not None:
                straggler.cancel()
                straggler = None

        def finish_fail() -> None:
            if result.done():
                return
            clear_straggler()
            completed = [o for o in outcomes if o]
            settle({"won": False, "outcomes": completed if completed else outcomes})

        def record(i: int, outcome: dict[str, Any]) -> None:
            nonlocal straggler
            outcomes[i] = outcome
            if result.done():
                return
            if outcome["success"]:
                clear_straggler()
                settle({"won": True, "data": outcome["data"]})
                return
            state["failures"] += 1
            if state["failures"] == count:
                clear_straggler()
                settle({"won": False, "outcomes": outcomes})
                return
            if (
                straggler_grace_ms > 0
                and straggler is None
                and not state["rate_limited"]
                and not st.global_rate_limited
                and _is_retryable_straggler_trigger(outcome)
            ):
                straggler = loop.call_later(straggler_grace_ms / 1000, finish_fail)

        def abort_wave_others(except_idx: int) -> None:
            for j, t in enumerate(tasks):
                if j != except_idx and not t.done():
                    t.cancel()

        async def racer(idx: int) -> dict[str, Any]:
            if state["won"] or st.global_won:
                return {"success": False, "reason": "skipped: winner already found"}
            start = time.perf_counter()

            def elapsed() -> int:
                return int((time.perf_counter() - start) * 1000)

            try:
                res = await self._dispatch(
                    "POST",
                    f"{BASE}/dms/continue",
                    headers,
                    None,
                    per_request_timeout * 1000,
                    {"cookie_jar": self.cookie_jar, "destroy_on_html": True},
                )
            except TransportError as err:
                return {
                    "success": False,
                    "reason": "aborted: winner already found" if err.kind == "aborted" else err.kind,
                    "status": None,
                    "body": None,
                    "elapsed_ms": elapsed(),
                }
            except Exception:  # noqa: BLE001
                return {"success": False, "reason": "error", "status": None, "body": None, "elapsed_ms": elapsed()}

            raw_body = res.body.decode("utf-8", errors="replace")
            elapsed_ms = elapsed()
            if state["won"] or st.global_won:
                return {
                    "success": False,
                    "reason": "late: winner already found",
                    "status": res.status,
                    "body": raw_body,
                    "elapsed_ms": elapsed_ms,
                }
            parsed = _parse_continue_outcome(res.status, raw_body, elapsed_ms)
            if parsed.get("reason") == "rate-limited (Too many hits)":
                if not state["rate_limited"] and not st.global_rate_limited:
                    state["rate_limited"] = True
                    abort_wave_others(idx)
                    st.on_rate_limited(asyncio.current_task())
                    step(f'/dms/continue racer {idx + 1}: TTD rate limit ("Too many hits"); stopping other racers.')
                return parsed
            if parsed["success"]:
                if state["won"] or st.global_won:
                    return {
                        "success": False,
                        "reason": "late: winner already found",
                        "status": res.status,
                        "body": raw_body,
                        "elapsed_ms": elapsed_ms,
                    }
                state["won"] = True
                st.trigger_global_win(parsed["data"], f"racer {idx + 1}", elapsed_ms)
            return parsed

        def on_done(i: int, t: asyncio.Task) -> None:
            if t.cancelled():
                outcome = _aborted_outcome()
            elif t.exception() is not None:
                outcome = {
                    "success": False,
                    "reason": f"internal-error: {t.exception()}",
                    "status": None,
                    "body": None,
                    "elapsed_ms": None,
                }
            else:
                outcome = t.result()
            record(i, outcome)

        for i in range(count):
            task = asyncio.ensure_future(racer(i))
            tasks.append(task)
            st.track(task)
        for i, task in enumerate(tasks):
            task.add_done_callback(lambda t, i=i: on_done(i, t))
        try:
            return await result
        finally:
            clear_straggler()
