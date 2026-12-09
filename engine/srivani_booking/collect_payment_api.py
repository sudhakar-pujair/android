"""Redacted booking/payment API capture recorder and offline HAR analyzer.

Writes privacy-preserving API shape reports to `<LOG_ROOT>/payment-api-captures/`.
Key invariants:
  - response_record key insertion order:
    status -> response_content_type -> response_body_fields -> [redirect_to] -> updated_at
  - safe_url strips queries/fragments and masks sensitive path segments (< 32 control chars)
  - atomic finish() via temp file + fsync + os.replace

Offline HAR analysis: python -m srivani_booking.collect_payment_api --har <capture.har> [--out <report.json>]
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import secrets
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import parse_qsl, unquote, urljoin, urlsplit

from .log import log_root

MAX_BODY = 1_000_000
MAX_EVENTS = 2000
_STATIC = re.compile(r"\.(js|css|png|jpe?g|svg|gif|ico|woff2?|map)$", re.IGNORECASE)
_DIGITS6 = re.compile(r"[0-9]{6,}")
_HEXID = re.compile(r"^[a-fA-F0-9-]{24,}$")
_PAYMENT_HINT = re.compile(r"payment|checkout|gateway|txntoken|merchant")
_GATEWAY_HOST = re.compile(r"paytm|razorpay|billdesk|ccavenue")
_DEFAULT_PORTS = {"http": 80, "https": 443}


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def safe_url(raw: str) -> str:
    """Redact query/fragment and sensitive path identifiers (control-char threshold: < 32)."""
    try:
        parts = urlsplit(raw)
        if parts.scheme not in ("http", "https"):
            return "[non-http URL omitted]"
        if not parts.hostname:
            return "[invalid URL omitted]"
        segments: list[str] = []
        for segment in (parts.path or "/").split("/"):
            decoded = unquote(segment)
            prev = segments[-1] if segments else None
            sensitive = (
                prev == "getUserDetail"
                or any(ord(c) < 32 for c in decoded)
                or "@" in decoded
                or len(decoded) > 60
                or bool(_DIGITS6.search(decoded))
                or bool(_HEXID.match(decoded))
            )
            segments.append("[id]" if sensitive else segment)
        port = parts.port
        port_text = f":{port}" if port and port != _DEFAULT_PORTS[parts.scheme] else ""
        return f"{parts.scheme}://{parts.hostname}{port_text}{'/'.join(segments)}"
    except ValueError:
        return "[invalid URL omitted]"


def shape(value: Any, depth: int = 0) -> Any:
    """Recursively retain object structure while replacing scalar values with '[redacted]'."""
    if depth > 10:
        return "[depth limit]"
    if isinstance(value, dict):
        return {str(k)[:120]: shape(v, depth + 1) for k, v in list(value.items())[:100]}
    if isinstance(value, list):
        return [shape(v, depth + 1) for v in value[:3]]
    return "[redacted]"


def body_shape(text: str | None, content_type: str | None) -> Any:
    if not text:
        return None
    if len(text) > MAX_BODY:
        return "[body too large; omitted]"
    try:
        return shape(json.loads(text))
    except ValueError:
        pass
    if "application/x-www-form-urlencoded" in str(content_type or "").lower():
        result: dict[str, str] = {}
        for count, (key, _value) in enumerate(parse_qsl(text, keep_blank_values=True)):
            if count >= 1000:
                break
            result[key[:120]] = "[redacted]"
        return result
    return "[non-JSON/form body omitted]"


def _content_type_base(headers: dict[str, str]) -> str:
    return (headers.get("content-type") or "").split(";")[0]


def request_record(
    url: str,
    method: str,
    resource_type: str,
    headers: dict[str, str],
    body: str | None,
    sequence: int,
) -> dict[str, Any]:
    return {
        "sequence": sequence,
        "url": safe_url(url),
        "method": method,
        "resource_type": resource_type,
        "status": None,
        "request_header_names": sorted(headers),
        "request_content_type": _content_type_base(headers),
        "request_body_fields": body_shape(body, headers.get("content-type") or ""),
    }


def response_record(
    row: dict[str, Any],
    status: int,
    headers: dict[str, str],
    body: str | None = None,
    base_url: str = "",
) -> None:
    """Populate response metadata on `row`, preserving key insertion order."""
    row["status"] = status
    row["response_content_type"] = _content_type_base(headers)
    row["response_body_fields"] = body_shape(body, headers.get("content-type") or "")
    location = headers.get("location")
    if location:
        base = base_url or row["url"]
        try:
            resolved = urljoin(base, location)
        except ValueError:
            resolved = location
        row["redirect_to"] = safe_url(resolved)
    row["updated_at"] = now_iso()


def wanted(url: str, resource_type: str) -> bool:
    try:
        parts = urlsplit(url)
        return (
            parts.scheme in ("http", "https")
            and resource_type in ("xhr", "fetch", "document", "other", "")
            and not _STATIC.search(parts.path)
        )
    except ValueError:
        return False


def candidates(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    result = []
    for event in events:
        try:
            parts = urlsplit(event["url"])
        except (ValueError, KeyError):
            continue
        fields = json.dumps(event.get("response_body_fields") or None, separators=(",", ":"), ensure_ascii=False)
        text = f"{parts.path} {fields}".lower()
        reasons = []
        if _PAYMENT_HINT.search(text):
            reasons.append("payment-related path or response field")
        if _GATEWAY_HOST.search(parts.hostname or ""):
            reasons.append("gateway hostname")
        if event.get("redirect_to"):
            reasons.append("HTTP redirect")
        if reasons:
            result.append(
                {
                    "sequence": event.get("sequence"),
                    "method": event.get("method"),
                    "url": event["url"],
                    "status": event.get("status"),
                    "reasons": reasons,
                }
            )
    return result


def report_data(events: list[dict[str, Any]], source: str, truncated: bool = False) -> dict[str, Any]:
    return {
        "created_at": now_iso(),
        "source": source,
        "note": "Candidates are hints, not verified payment APIs. HTTP 200 is not payment confirmation.",
        "privacy": (
            "Payload scalar values, header values, URL queries and fragments omitted. "
            "Paths and field names may still contain identifiers; review before sharing."
        ),
        "truncated": truncated,
        "candidates": candidates(events),
        "events": events,
    }


def _lower_headers(headers: Any) -> dict[str, str]:
    out: dict[str, str] = {}
    for k, v in (headers or {}).items():
        out[str(k).lower()] = ", ".join(map(str, v)) if isinstance(v, (list, tuple)) else str(v)
    return out


def _body_text(body: Any) -> str | None:
    if isinstance(body, (bytes, bytearray)):
        if len(body) <= MAX_BODY:
            return bytes(body).decode("utf-8", errors="replace")
        return "x" * (MAX_BODY + 1)
    return body


class RunCapture:
    def __init__(self, capture_path: str | os.PathLike):
        self.path = str(capture_path)
        self.events: list[dict[str, Any]] = []
        self.truncated = False
        self.capture_errors = 0
        fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600)
        try:
            os.write(fd, json.dumps({"source": "booking-run", "capture_state": "recording", "events": []}).encode())
        finally:
            os.close(fd)

    def safely(self, func: Callable[..., Any], *args: Any) -> Any:
        try:
            return func(*args)
        except Exception:  # noqa: BLE001 - capture must never break the booking path
            self.capture_errors += 1
            return None

    def start(
        self,
        url: str,
        method: str,
        resource_type: str,
        headers: Any,
        body: Any,
        source: str,
    ) -> dict[str, Any] | None:
        if len(self.events) >= MAX_EVENTS:
            self.truncated = True
            return None
        row = request_record(url, method, resource_type, _lower_headers(headers), _body_text(body), len(self.events) + 1)
        row["source"] = source
        row["started_at"] = now_iso()
        self.events.append(row)
        return row

    def response(self, row: dict[str, Any] | None, status: int, headers: Any, body: Any = None) -> None:
        if row is None:
            return
        response_record(row, status, _lower_headers(headers), _body_text(body))

    def failure(self, row: dict[str, Any] | None) -> None:
        if row is not None:
            row["capture_note"] = "Request failed or was interrupted; outcome unverified."

    def finish(self) -> None:
        report = report_data(self.events, "booking-run", self.truncated)
        report["capture_state"] = "finished"
        report["capture_errors"] = self.capture_errors
        directory = Path(self.path).parent
        tmp = directory / f".payment-api-capture-{int(time.time() * 1000)}-{secrets.token_hex(4)}.json"
        try:
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_BINARY", 0), 0o600)
            try:
                os.write(fd, (json.dumps(report, indent=2, ensure_ascii=False) + "\n").encode("utf-8"))
                os.fsync(fd)
            finally:
                os.close(fd)
            os.replace(tmp, self.path)
        finally:
            try:
                os.unlink(tmp)
            except OSError:
                pass
        sys.stdout.write(
            f"API capture saved: {self.path} ({len(self.events)} requests; "
            f"{len(report['candidates'])} payment candidates).\n"
        )
        sys.stdout.flush()


class BrowserCapture:
    """Attach to a Playwright (Python) browser context and record redacted request shapes."""

    def __init__(self, context: Any, capture: RunCapture):
        self.capture = capture
        self.pending: dict[Any, dict[str, Any]] = {}
        self.authenticated: set[Any] = set()
        self._tasks: set[asyncio.Future] = set()

        def started(req: Any) -> None:
            capture.safely(self.started, req)

        def responded(res: Any) -> None:
            capture.safely(self.responded, res)

        def finished(req: Any) -> None:
            try:
                task = asyncio.ensure_future(self._finished_guarded(req))
            except RuntimeError:
                capture.capture_errors += 1
                return
            self._tasks.add(task)
            task.add_done_callback(self._tasks.discard)

        def failed(req: Any) -> None:
            capture.safely(self.failed, req)

        self._listeners = [
            ("request", started),
            ("response", responded),
            ("requestfinished", finished),
            ("requestfailed", failed),
        ]
        for event, handler in self._listeners:
            context.on(event, handler)

    async def _finished_guarded(self, request: Any) -> None:
        try:
            await self.finished(request)
        except Exception:  # noqa: BLE001
            self.capture.capture_errors += 1

    def detach(self, context: Any) -> None:
        for event, handler in self._listeners:
            try:
                context.remove_listener(event, handler)
            except Exception:  # noqa: BLE001 - best-effort
                pass
        self._listeners = []

    def started(self, request: Any) -> None:
        if request in self.pending or not wanted(request.url, request.resource_type):
            return
        row = self.capture.start(
            request.url, request.method, request.resource_type, request.headers, request.post_data, "browser"
        )
        if row is not None:
            prev = self.pending.get(request.redirected_from)
            if prev is not None:
                row["redirected_from_sequence"] = prev["sequence"]
            self.pending[request] = row

    def responded(self, response: Any) -> None:
        request = response.request
        if request not in self.authenticated:
            self.capture.response(self.pending.get(request), response.status, response.headers)

    async def finished(self, request: Any) -> None:
        if request not in self.pending or request in self.authenticated:
            return
        response = await request.response()
        if response is None:
            return
        self.responded(response)
        headers = response.headers
        content_type = headers.get("content-type", "")
        if "json" in content_type or "application/x-www-form-urlencoded" in content_type:
            try:
                length = int(headers.get("content-length", "0") or 0)
            except ValueError:
                length = 0
            if length <= MAX_BODY:
                body = await response.body()
                self.capture.response(self.pending.get(request), response.status, headers, body)

    def failed(self, request: Any) -> None:
        self.capture.failure(self.pending.get(request))

    def handoff(self, request: Any, headers: dict[str, str], response: Any) -> None:
        self.started(request)
        row = self.pending.get(request)
        if row is not None:
            self.authenticated.add(request)
            row["request_header_names"] = sorted(k.lower() for k in headers)
            row["transport"] = "authenticated-checkout-fetch"
            self.capture.response(row, response.status, response.headers)


def capture_browser(context: Any, capture: RunCapture | None) -> BrowserCapture | None:
    return BrowserCapture(context, capture) if capture else None


def analyze_har(har_path: str | os.PathLike) -> tuple[list[dict[str, Any]], bool]:
    raw = Path(har_path).read_text(encoding="utf-8")
    text = raw[1:] if raw.startswith("\ufeff") else raw
    data = json.loads(text)
    entries = (data.get("log") or {}).get("entries") if isinstance(data, dict) else None
    if not isinstance(entries, list):
        raise ValueError("Expected a HAR object with log.entries")
    events: list[dict[str, Any]] = []
    truncated = False
    for entry in entries:
        request = entry["request"]
        response = entry["response"]
        resource_type = entry.get("_resourceType") or ""
        if not wanted(request["url"], resource_type):
            continue
        if len(events) >= MAX_EVENTS:
            truncated = True
            break
        req_headers = {h["name"].lower(): h["value"] for h in request.get("headers") or []}
        post = request.get("postData") or {}
        if not req_headers.get("content-type") and post.get("mimeType"):
            req_headers["content-type"] = post["mimeType"]
        row = request_record(
            request["url"], request["method"], resource_type, req_headers, post.get("text") or None, len(events) + 1
        )
        if not post.get("text") and post.get("params"):
            row["request_body_fields"] = {p["name"]: "[redacted]" for p in post["params"]}
        content = response.get("content") or {}
        body = content.get("text") or ""
        if content.get("encoding") == "base64":
            try:
                import base64

                body = base64.b64decode(body).decode("utf-8", errors="replace") if len(body) <= MAX_BODY else ""
            except ValueError:
                body = ""
        res_headers = {h["name"].lower(): h["value"] for h in response.get("headers") or []}
        if not res_headers.get("content-type") and content.get("mimeType"):
            res_headers["content-type"] = content["mimeType"]
        if response.get("redirectURL") and not res_headers.get("location"):
            res_headers["location"] = response["redirectURL"]
        response_record(row, response["status"], res_headers, body, request["url"])
        events.append(row)
    return events, truncated


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    har_file = out_file = None
    i = 0
    while i < len(args):
        if args[i] == "--har" and i + 1 < len(args):
            i += 1
            har_file = args[i]
        elif args[i] == "--out" and i + 1 < len(args):
            i += 1
            out_file = args[i]
        i += 1
    if not har_file:
        sys.stderr.write("Usage: python -m srivani_booking.collect_payment_api --har <capture.har> [--out <report.json>]\n")
        return 2
    events, truncated = analyze_har(Path(har_file).resolve())
    report = report_data(events, "har-analysis", truncated)
    dest = (
        Path(out_file).resolve()
        if out_file
        else log_root() / "payment-api-captures" / f"har-analysis-{int(time.time() * 1000)}.json"
    )
    dest.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_BINARY", 0), 0o600)
    try:
        os.write(fd, (json.dumps(report, indent=2, ensure_ascii=False) + "\n").encode("utf-8"))
    finally:
        os.close(fd)
    sys.stdout.write(
        f"HAR analysis saved: {dest} ({len(events)} requests; {len(report['candidates'])} payment candidates).\n"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
