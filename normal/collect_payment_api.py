#!/usr/bin/env python3
"""Capture booking/checkout traffic, observe a manual checkout, or analyze HAR offline."""
from __future__ import annotations

import argparse
import asyncio
import base64
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sys
import threading
import tempfile
import urllib.error
import uuid
from urllib.parse import parse_qsl, unquote, urljoin, urlsplit

TTD = "https://tirupatibalaji.ap.gov.in"
DEFAULT_CAPTURE_DIR = Path("log/payment-api-captures")
MAX_BODY = 1_000_000
MAX_EVENTS = 2000
STATIC = re.compile(r"\.(js|css|png|jpe?g|svg|gif|ico|woff2?|map)(?:$)", re.I)
ACTIVE_CAPTURE = ContextVar("payment_api_capture", default=None)


def safe_url(raw: str) -> str:
    """Drop userinfo/query/fragment and mask likely identifiers in path segments."""
    try:
        url = urlsplit(raw)
        if url.scheme not in {"https", "http"} or not url.hostname:
            return "[non-http URL omitted]"
        segments = []
        for segment in url.path.split("/"):
            decoded = unquote(segment)
            sensitive = (bool(segments and segments[-1] == "getUserDetail")
                         or any(ord(c) < 32 for c in decoded) or "@" in decoded
                         or len(decoded) > 60 or re.search(r"\d{6,}", decoded)
                         or re.fullmatch(r"[a-fA-F0-9-]{24,}", decoded))
            segments.append("[id]" if sensitive else segment)
        port = f":{url.port}" if url.port else ""
        return f"{url.scheme}://{url.hostname}{port}" + "/".join(segments)
    except ValueError:
        return "[invalid URL omitted]"


def shape(value, depth=0):
    """Keep field names/nesting; never keep scalar payload values."""
    if depth > 10:
        return "[depth limit]"
    if isinstance(value, dict):
        return {str(k)[:120]: shape(v, depth + 1) for k, v in list(value.items())[:100]}
    if isinstance(value, list):
        return [shape(v, depth + 1) for v in value[:3]]
    return "[redacted]"


def body_shape(text, content_type):
    if not text:
        return None
    if len(text) > MAX_BODY:
        return "[body too large; omitted]"
    try:
        return shape(json.loads(text))
    except (ValueError, RecursionError):
        if "application/x-www-form-urlencoded" in content_type.lower():
            try:
                return {key[:120]: "[redacted]" for key, _ in parse_qsl(
                    text, keep_blank_values=True, max_num_fields=1000)}
            except ValueError:
                pass
        return "[non-JSON/form body omitted]"


def wanted(url, resource_type):
    return (urlsplit(url).scheme in {"https", "http"}
            and resource_type in {"xhr", "fetch", "document", "other", ""}
            and not STATIC.search(urlsplit(url).path))


def request_record(url, method, resource_type, headers, body, sequence):
    return {
        "sequence": sequence, "url": safe_url(url), "method": method,
        "resource_type": resource_type, "status": None,
        "request_header_names": sorted(headers),
        "request_content_type": headers.get("content-type", "").split(";")[0],
        "request_body_fields": body_shape(body, headers.get("content-type", "")),
    }


def response_record(row, status, headers, body=None, base_url=""):
    row["status"] = status
    row["response_content_type"] = headers.get("content-type", "").split(";")[0]
    row["response_body_fields"] = body_shape(body, headers.get("content-type", ""))
    if headers.get("location"):
        row["redirect_to"] = safe_url(urljoin(base_url or row["url"], headers["location"]))


def candidates(events):
    result = []
    for event in events:
        url = urlsplit(event["url"])
        text = (url.path + " " + json.dumps(event.get("response_body_fields"))).lower()
        reasons = []
        if any(word in text for word in ("payment", "checkout", "gateway", "txntoken", "merchant")):
            reasons.append("payment-related path or response field")
        if any(word in (url.hostname or "") for word in ("paytm", "razorpay", "billdesk", "ccavenue")):
            reasons.append("gateway hostname")
        if event.get("redirect_to"):
            reasons.append("HTTP redirect")
        if reasons:
            result.append({"sequence": event["sequence"], "method": event["method"],
                           "url": event["url"], "status": event["status"], "reasons": reasons})
    return result


def report_data(events, source, truncated=False):
    return {
        "created_at": datetime.now(timezone.utc).isoformat(), "source": source,
        "note": "Candidates are hints, not verified payment APIs. HTTP 200 is not payment confirmation.",
        "privacy": "Payload scalar values, header values, URL queries and fragments omitted. "
                   "Paths and field names may still contain identifiers; review before sharing.",
        "truncated": truncated, "candidates": candidates(events), "events": events,
    }


def save_report(path, events, source, truncated=False):
    report = report_data(events, source, truncated)
    # Exclusive creation prevents overwriting earlier captures or following symlinks.
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        json.dump(report, stream, indent=2)
        stream.write("\n")
    print(f"Saved {len(events)} requests to {path}")
    for item in report["candidates"]:
        print(f"  #{item['sequence']} {item['method']} {item['status']} {item['url']}")
    if not report["candidates"]:
        print("No payment candidates found. Capture from before clicking Continue/Pay, with no Network filter.")


class RunCapture:
    """One redacted report spanning Python transport and the checkout context."""
    def __init__(self, path):
        self.path = Path(path)
        self.events = []
        self.truncated = False
        self.capture_errors = 0
        # Reserve output before any API request; never overwrite another file.
        fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump({"source": "booking-run", "capture_state": "recording", "events": []}, stream)

    def safely(self, func, *args):
        # Observability must not turn a successful booking into a failed call.
        try:
            return func(*args)
        except Exception:
            self.capture_errors += 1
            return None

    def start(self, url, method, resource_type, headers, body, source):
        if len(self.events) >= MAX_EVENTS:
            self.truncated = True
            return None
        headers = {k.lower(): v for k, v in headers.items()}
        if isinstance(body, bytes):
            body = body.decode("utf-8", errors="replace") if len(body) <= MAX_BODY else "x" * (MAX_BODY + 1)
        row = request_record(url, method, resource_type, headers, body, len(self.events) + 1)
        row.update(source=source, started_at=datetime.now(timezone.utc).isoformat())
        self.events.append(row)
        return row

    def response(self, row, status, headers, body=None):
        if row is None:
            return
        headers = {k.lower(): v for k, v in headers.items()}
        if isinstance(body, bytes):
            body = body.decode("utf-8", errors="replace") if len(body) <= MAX_BODY else "x" * (MAX_BODY + 1)
        response_record(row, status, headers, body)
        row["updated_at"] = datetime.now(timezone.utc).isoformat()

    def failure(self, row):
        if row is not None:
            row["capture_note"] = "Request failed or was interrupted; outcome unverified."

    def save(self):
        report = report_data(self.events, "booking-run", self.truncated)
        report.update(capture_state="finished", capture_errors=self.capture_errors)
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=self.path.parent,
                                             prefix=".payment-api-capture-", delete=False) as stream:
                temporary = Path(stream.name)
                json.dump(report, stream, indent=2)
                stream.write("\n")
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, self.path)
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)
        print(f"API capture saved: {self.path} ({len(self.events)} requests; "
              f"{len(report['candidates'])} payment candidates).")


def default_capture_path():
    """Create the shared report folder only when a default capture is needed."""
    DEFAULT_CAPTURE_DIR.mkdir(parents=True, exist_ok=True)
    return DEFAULT_CAPTURE_DIR / (
        "payment-api-capture-" + datetime.now().strftime("%Y%m%d-%H%M%S")
        + "-" + uuid.uuid4().hex[:8] + ".json"
    )


@contextmanager
def capture_run(path=None):
    if path is None:
        path = default_capture_path()
    capture = RunCapture(path)
    token = ACTIVE_CAPTURE.set(capture)
    print(f"API capture enabled: {capture.path}")
    try:
        yield capture
    finally:
        ACTIVE_CAPTURE.reset(token)
        try:
            capture.save()
        except OSError:
            print("Could not finish saving the API capture. Booking/payment outcome is unchanged; "
                  "do not resubmit to recreate a report.", file=sys.stderr)


class CapturedResponse:
    """Observe bytes the caller already reads; never consume extra response data."""
    def __init__(self, response, capture, row):
        self.wrapped, self.capture, self.row = response, capture, row

    def __getattr__(self, name):
        return getattr(self.wrapped, name)

    def __enter__(self):
        self.wrapped.__enter__()
        return self

    def __exit__(self, *args):
        return self.wrapped.__exit__(*args)

    def read(self, *args, **kwargs):
        try:
            body = self.wrapped.read(*args, **kwargs)
        except BaseException:
            self.capture.safely(self.capture.failure, self.row)
            raise
        self.capture.safely(self.capture.response, self.row, self.wrapped.status, self.wrapped.headers, body)
        return body


class CapturedOpener:
    def __init__(self, opener, capture):
        self.wrapped, self.capture = opener, capture

    def open(self, request, *args, **kwargs):
        row = self.capture.safely(self.capture.start, request.full_url, request.get_method(),
                                  "http", dict(request.header_items()), request.data, "python")
        try:
            response = self.wrapped.open(request, *args, **kwargs)
        except urllib.error.HTTPError as error:
            self.capture.safely(self.capture.response, row, error.code, error.headers)
            # Keep the original exception/stream intact; no extra body read.
            raise
        except BaseException:
            self.capture.safely(self.capture.failure, row)
            raise
        self.capture.safely(self.capture.response, row, response.status, response.headers)
        return CapturedResponse(response, self.capture, row)


def capture_opener(opener):
    capture = ACTIVE_CAPTURE.get()
    return CapturedOpener(opener, capture) if capture is not None else opener


class BrowserCapture:
    def __init__(self, context, capture):
        self.capture, self.pending, self.authenticated = capture, {}, set()
        self._listeners = []
        for event, handler in (("request", self.started), ("response", self.responded),
                               ("requestfinished", self.finished), ("requestfailed", self.failed)):
            bound = lambda value, handler=handler: capture.safely(handler, value)
            self._listeners.append((event, bound))
            context.on(event, bound)

    def detach(self, context):
        # Remove the context listeners so they do not accumulate on a surviving
        # (persistent/attached) context reused across runs. Safe to call twice.
        for event, bound in self._listeners:
            try:
                context.remove_listener(event, bound)
            except Exception:
                pass
        self._listeners = []

    def started(self, request):
        if request in self.pending or not wanted(request.url, request.resource_type):
            return
        row = self.capture.start(request.url, request.method, request.resource_type,
                                 request.headers, request.post_data, "browser")
        if row is not None:
            previous = self.pending.get(request.redirected_from)
            if previous is not None:
                row["redirected_from_sequence"] = previous["sequence"]
            self.pending[request] = row

    def responded(self, response):
        request = response.request
        if request not in self.authenticated:
            self.capture.response(self.pending.get(request), response.status, response.headers)

    def finished(self, request):
        if request not in self.pending or request in self.authenticated:
            return
        response = request.response()
        if response is None:
            return
        self.responded(response)
        content_type = response.headers.get("content-type", "")
        if "json" in content_type or "application/x-www-form-urlencoded" in content_type:
            if int(response.headers.get("content-length", "0")) <= MAX_BODY:
                self.capture.response(self.pending[request], response.status, response.headers, response.body())

    def failed(self, request):
        self.capture.failure(self.pending.get(request))

    def handoff(self, request, headers, response):
        # route.fetch() is not a second browser request: enrich its existing row
        # with the actual TTD status and header NAMES used by that fetch.
        self.started(request)
        row = self.pending.get(request)
        if row is not None:
            self.authenticated.add(request)
            row["request_header_names"] = sorted(k.lower() for k in headers)
            row["transport"] = "authenticated-checkout-fetch"
            self.capture.response(row, response.status, response.headers)


def capture_browser(context):
    capture = ACTIVE_CAPTURE.get()
    return BrowserCapture(context, capture) if capture is not None else None


def analyze_har(path):
    data = json.loads(path.read_text(encoding="utf-8-sig"))
    entries = data.get("log", {}).get("entries")
    if not isinstance(entries, list):
        raise ValueError("Expected a HAR object with log.entries")
    events = []
    truncated = False
    for entry in entries:
        request, response = entry["request"], entry["response"]
        resource_type = entry.get("_resourceType", "")
        if not wanted(request["url"], resource_type):
            continue
        if len(events) >= MAX_EVENTS:
            truncated = True
            break
        headers = {h["name"].lower(): h["value"] for h in request.get("headers", [])}
        post = request.get("postData", {})
        headers.setdefault("content-type", post.get("mimeType", ""))
        row = request_record(request["url"], request["method"], resource_type,
                             headers, post.get("text"), len(events) + 1)
        if not post.get("text") and post.get("params"):
            row["request_body_fields"] = {p["name"]: "[redacted]" for p in post["params"]}
        content = response.get("content", {})
        body = content.get("text", "")
        if content.get("encoding") == "base64":
            try:
                body = base64.b64decode(body, validate=True).decode("utf-8") if len(body) <= MAX_BODY else ""
            except (ValueError, UnicodeError):
                body = ""
        headers = {h["name"].lower(): h["value"] for h in response.get("headers", [])}
        headers.setdefault("content-type", content.get("mimeType", ""))
        if response.get("redirectURL"):
            headers.setdefault("location", response["redirectURL"])
        response_record(row, response["status"], headers, body, request["url"])
        events.append(row)
    return events, truncated


async def enter(prompt):
    """Read the terminal without blocking browser events or shutdown on Ctrl+C."""
    loop = asyncio.get_running_loop()
    future = loop.create_future()

    def finish(value):
        if not future.done():
            future.set_result(value)

    def read():
        try:
            input(prompt)
            value = True
        except EOFError:
            value = False
        try:
            loop.call_soon_threadsafe(finish, value)
        except RuntimeError:
            pass

    threading.Thread(target=read, daemon=True).start()
    return await future


async def collect_live(args):
    try:
        from playwright.async_api import async_playwright
    except ImportError as exc:
        raise ValueError("Install capture dependencies: python3 -m pip install -r requirements-capture.txt\n"
                         "Then: python3 -m playwright install chromium") from exc
    if not sys.stdin.isatty():
        raise ValueError("Live capture needs an interactive terminal. Use --har for offline analysis.")
    events, pending, tasks = [], {}, set()
    armed = False
    truncated = False

    def started(request):
        nonlocal truncated
        if not armed or not wanted(request.url, request.resource_type):
            return
        if len(events) >= MAX_EVENTS:
            truncated = True
            return
        row = request_record(request.url, request.method, request.resource_type,
                             request.headers, request.post_data, len(events) + 1)
        previous = pending.get(request.redirected_from)
        if previous:
            row["redirected_from_sequence"] = previous["sequence"]
        pending[request] = row
        events.append(row)

    async def completed(request):
        row = pending.get(request)
        if row is None:
            return
        try:
            response = await request.response()
            if response:
                headers = response.headers
                response_record(row, response.status, headers, base_url=request.url)
                content_type = headers.get("content-type", "")
                if "json" in content_type or "application/x-www-form-urlencoded" in content_type:
                    if int(headers.get("content-length", "0")) <= MAX_BODY:
                        body = await response.body()
                        row["response_body_fields"] = (body_shape(body.decode("utf-8"), content_type)
                                                       if len(body) <= MAX_BODY else "[body too large; omitted]")
        except Exception:
            # Exception messages can embed raw URLs or tokens.
            row["capture_note"] = "Response details unavailable; browser may have closed."

    def finished(request):
        if request in pending:
            task = asyncio.create_task(completed(request))
            tasks.add(task)
            task.add_done_callback(tasks.discard)

    def failed(request):
        if request in pending:
            pending[request]["capture_note"] = "Network request failed; outcome unverified."

    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(headless=False, channel=args.channel)
        context = await browser.new_context()
        # Context-level listeners include new gateway tabs/popups and frames.
        context.on("request", started)
        context.on("requestfinished", finished)
        context.on("requestfailed", failed)
        try:
            page = await context.new_page()
            try:
                await page.goto(TTD, wait_until="domcontentloaded", timeout=60000)
            except Exception:
                print("Initial navigation did not finish. Open TTD manually in this browser.")
            print("Log into TTD manually in the new browser and find the existing pending order.")
            print("This browser has a separate session. The script never clicks booking/payment controls.")
            if not await enter("Before clicking Continue/Pay, press Enter here to START capture: "):
                return
            armed = True
            print("Capturing. Continue payment manually. Stop once the gateway checkout appears;")
            print("you do not need to approve payment to identify its initiation endpoint.")
            await enter("Press Enter here to STOP and save (the capture browser will close): ")
        finally:
            armed = False
            if tasks:
                done, unfinished = await asyncio.wait(tasks, timeout=5)
                for task in unfinished:
                    task.cancel()
                await asyncio.gather(*unfinished, return_exceptions=True)
            save_report(args.output, events, "live-browser", truncated)
            await browser.close()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--har", type=Path, help="Analyze an existing HAR without launching a browser")
    parser.add_argument("--output", type=Path,
                        help="Report path (default: log/payment-api-captures/payment-api-capture-<timestamp>-<id>.json).")
    parser.add_argument("--channel", choices=["chrome", "msedge"],
                        help="Use installed Chrome/Edge instead of Playwright Chromium")
    args = parser.parse_args(argv)
    try:
        if args.output is None:
            args.output = default_capture_path()
        if args.output.exists():
            raise ValueError("Output already exists; choose a different --output path")
        if not args.output.parent.is_dir():
            raise ValueError("Output directory does not exist")
        if args.har:
            events, truncated = analyze_har(args.har)
            save_report(args.output, events, "HAR", truncated)
        else:
            asyncio.run(collect_live(args))
        return 0
    except KeyboardInterrupt:
        print("Capture stopped.")
        return 130
    except (OSError, ValueError, KeyError, TypeError) as exc:
        print(f"Capture error: {exc}", file=sys.stderr)
        return 2
    except Exception:
        print("Browser capture failed. Install Chromium with: python3 -m playwright install chromium\n"
              "Use --har capture.har if the portal cannot be used in this browser.", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
