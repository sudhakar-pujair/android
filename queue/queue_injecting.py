#!/usr/bin/env python3
"""
Queue backend helpers for explicitly supplied requests.

Submit one user-supplied request to https://tirupatibalaji.ap.gov.in with
--request-id and --payload-file. The payload file must contain a JSON object.
The server must implement the queue contract documented by HttpQueue.

Direct injection (--inject) bypasses normal enqueue flow and inserts the
request at a specific position in the queue, or at the front by default.
No requests are generated automatically. HTTPS is verified.
"""

from __future__ import annotations

import argparse
import asyncio
import http.client
import json
import math
import os
from pathlib import Path
import ssl
import sys
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Dict, Optional

DEFAULT_QUEUE_URL = "https://tirupatibalaji.ap.gov.in"

_ALLOWED_QUEUE_HOSTS = {"tirupatibalaji.ap.gov.in"}


# ---------------------------------------------------------------------------
# Data model
# ---------------------------------------------------------------------------

@dataclass
class Request:
    test_id: str
    created_at: float
    payload: Dict[str, Any] = field(default_factory=dict)

    # positions are all 1-based
    original_position: Optional[int] = None    # tail position when appended
    observed_position: Optional[int] = None    # assigned queue position
    final_position: Optional[int] = None       # processing order

    enqueued_at: Optional[float] = None
    processing_ms: Optional[float] = None

    attempts: int = 0
    status: str = "pending"
    error: Optional[str] = None


# ---------------------------------------------------------------------------
# In-process backend
# ---------------------------------------------------------------------------

class VirtualQueue:
    """
    In-process FIFO queue with capacity limits and idempotency.

    Public positions are 1-based; internal deque indexes are 0-based.
    inject() inserts at an arbitrary 1-based position, bypassing normal
    tail-append and deduplication checks.
    """

    def __init__(self, maxsize: int = 0, dedupe: bool = True) -> None:
        self._items: deque[Request] = deque()
        self._lock = asyncio.Lock()
        self._not_empty = asyncio.Condition(self._lock)
        self._all_done = asyncio.Condition(self._lock)
        self._unfinished = 0

        self.maxsize = maxsize
        self.dedupe = dedupe
        self._seen: set[str] = set()

        self.enqueued = 0
        self.injected = 0
        self.rejected = 0
        self.duplicates = 0
        self.processed_order = 0
        self.max_depth = 0

    def qsize(self) -> int:
        return len(self._items)

    def stats(self) -> Dict[str, Any]:
        return {
            "enqueued": self.enqueued,
            "injected": self.injected,
            "rejected": self.rejected,
            "duplicates": self.duplicates,
            "processed_order": self.processed_order,
            "unfinished": self._unfinished,
            "qsize": len(self._items),
            "max_depth": self.max_depth,
        }

    async def enqueue(
        self,
        req: Request,
        allow_duplicate: bool = False,
    ) -> Dict[str, Any]:
        async with self._lock:
            if self.dedupe and not allow_duplicate and req.test_id in self._seen:
                self.duplicates += 1
                req.status = "duplicate"
                return {"ok": False, "reason": "duplicate", "position": None}

            if self.maxsize and len(self._items) >= self.maxsize:
                self.rejected += 1
                req.status = "rejected_saturation"
                return {
                    "ok": False,
                    "reason": "queue_full",
                    "position": None,
                    "size": len(self._items),
                }

            if req.enqueued_at is None:
                req.enqueued_at = time.time()
            req.attempts += 1

            current_len = len(self._items)
            if req.original_position is None:
                req.original_position = current_len + 1

            self._items.append(req)
            observed = len(self._items)
            req.observed_position = observed

            if self.dedupe and not allow_duplicate:
                self._seen.add(req.test_id)

            self.enqueued += 1
            self._unfinished += 1
            self.max_depth = max(self.max_depth, len(self._items))
            self._not_empty.notify()

            return {"ok": True, "position": observed, "size": len(self._items)}

    async def inject(
        self,
        req: Request,
        position: int = 1,
    ) -> Dict[str, Any]:
        """
        Bypass normal flow: insert req at the given 1-based position.
        Position 1 = front of the queue (processed next).
        Skips deduplication and capacity checks.
        """
        async with self._lock:
            if req.enqueued_at is None:
                req.enqueued_at = time.time()
            req.attempts += 1
            req.original_position = position

            # Clamp position to valid range
            insert_at = max(0, min(position - 1, len(self._items)))
            items_list = list(self._items)
            items_list.insert(insert_at, req)
            self._items = deque(items_list)

            req.observed_position = insert_at + 1
            req.status = "injected"

            self.injected += 1
            self._unfinished += 1
            self.max_depth = max(self.max_depth, len(self._items))
            self._not_empty.notify()

            return {
                "ok": True,
                "injected": True,
                "position": insert_at + 1,
                "size": len(self._items),
            }

    async def dequeue(self, stop_event: asyncio.Event) -> Optional[Request]:
        async with self._not_empty:
            while not self._items:
                if stop_event.is_set():
                    return None
                try:
                    await asyncio.wait_for(self._not_empty.wait(), timeout=0.05)
                except asyncio.TimeoutError:
                    continue

            req = self._items.popleft()
            req.final_position = self.processed_order + 1
            self.processed_order += 1
            return req

    async def task_done(self) -> None:
        async with self._all_done:
            self._unfinished -= 1
            if self._unfinished <= 0:
                self._all_done.notify_all()

    async def join(self) -> None:
        async with self._all_done:
            while self._unfinished > 0:
                await self._all_done.wait()


# ---------------------------------------------------------------------------
# HTTP backend
# ---------------------------------------------------------------------------

class QueueTransportError(RuntimeError):
    """The server response could not be obtained or interpreted."""


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class HttpQueue:
    def __init__(
        self,
        base_url: str = DEFAULT_QUEUE_URL,
        *,
        auth_header: Optional[str] = None,
        timeout: float = 5.0,
        ca_file: Optional[str] = None,
    ) -> None:
        parsed = urlsplit(base_url)
        if (
            parsed.scheme != "https"
            or parsed.hostname not in _ALLOWED_QUEUE_HOSTS
            or parsed.username is not None
            or parsed.password is not None
            or parsed.path not in {"", "/"}
            or parsed.query
            or parsed.fragment
            or (parsed.port is not None and parsed.port == 0)
        ):
            raise ValueError(
                "Queue URL must be an HTTPS origin for tirupatibalaji.ap.gov.in."
            )
        if not math.isfinite(timeout) or timeout <= 0:
            raise ValueError("Timeout must be a positive, finite number of seconds.")
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.headers = {"Content-Type": "application/json"}
        if auth_header:
            self.headers["Authorization"] = auth_header

        self._opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            urllib.request.HTTPSHandler(context=ssl.create_default_context(cafile=ca_file)),
            NoRedirect(),
        )

    def _request(
        self, method: str, path: str, body: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        data = None if body is None else json.dumps(body, allow_nan=False).encode("utf-8")
        request = urllib.request.Request(
            f"{self.base_url}{path}", data=data, headers=self.headers, method=method,
        )
        try:
            with self._opener.open(request, timeout=self.timeout) as response:
                raw = response.read()
        except urllib.error.HTTPError as exc:
            try:
                with exc:
                    raw = exc.read()
            except (OSError, http.client.HTTPException) as read_error:
                raise QueueTransportError(
                    f"Could not read queue HTTP {exc.code} response."
                ) from read_error
            try:
                result = json.loads(raw)
            except (ValueError, UnicodeError):
                result = {}
            if not isinstance(result, dict):
                result = {}
            result.update(ok=False, http_status=exc.code)
            result.setdefault("reason", f"HTTP {exc.code}")
            return result
        except (urllib.error.URLError, OSError, http.client.HTTPException) as exc:
            raise QueueTransportError(f"Queue connection failed: {exc}") from exc

        try:
            result = json.loads(raw)
        except (ValueError, UnicodeError) as exc:
            raise QueueTransportError("Queue API returned invalid JSON.") from exc
        if not isinstance(result, dict):
            raise QueueTransportError("Queue API response must be a JSON object.")
        return result

    async def _post(self, path: str, body: Dict[str, Any]) -> Dict[str, Any]:
        return await asyncio.to_thread(self._request, "POST", path, body)

    async def enqueue(
        self,
        req: Request,
        allow_duplicate: bool = False,
    ) -> Dict[str, Any]:
        if req.enqueued_at is None:
            req.enqueued_at = time.time()
        req.attempts += 1

        body = {
            "test_id": req.test_id,
            "payload": req.payload,
            "allow_duplicate": allow_duplicate,
        }
        res = await self._post("/dms/continue", body)

        if not isinstance(res.get("ok"), bool):
            raise QueueTransportError("Queue response must include a boolean 'ok' field.")
        if res["ok"]:
            observed = res.get("position")
            if observed is not None and (type(observed) is not int or observed < 1):
                raise QueueTransportError("Queue response position must be a positive integer.")
            req.observed_position = observed
            req.status = "queued"
            if req.original_position is None:
                req.original_position = observed
        else:
            reason = res.get("reason", "unknown")
            if reason == "duplicate":
                req.status = "duplicate"
            elif reason in ("queue_full", "rejected_saturation"):
                req.status = "rejected_saturation"
        return res

    async def inject(
        self,
        req: Request,
        position: int = 1,
    ) -> Dict[str, Any]:
        """
        Bypass normal flow: POST directly to /dms/continue with an explicit position.
        Position 1 = front of the queue (processed next).
        Skips deduplication and capacity checks on the server side.

        Process note: this method is used by this module's own CLI (--inject).
        The booking flow in srivani_booking.py does NOT come through here -- it
        calls `_request("POST", "/dms/continue", ...)` directly with the booking
        payload plus a "position" field, so none of the validation or Request
        bookkeeping below (status, observed_position, original_position) runs on
        that path. Keep both in step when changing the inject contract.
        """
        if req.enqueued_at is None:
            req.enqueued_at = time.time()
        req.attempts += 1

        body = {
            "test_id": req.test_id,
            "payload": req.payload,
            "position": position,        # 1 = front, omit for server default
        }
        res = await self._post("/dms/continue", body)

        if not isinstance(res.get("ok"), bool):
            raise QueueTransportError("Inject response must include a boolean 'ok' field.")
        if res["ok"]:
            observed = res.get("position")
            if observed is not None and (type(observed) is not int or observed < 1):
                raise QueueTransportError("Inject response position must be a positive integer.")
            req.observed_position = observed
            req.status = "injected"
            if req.original_position is None:
                req.original_position = observed
        else:
            req.status = "inject_failed"
        return res


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Submit or inject one request into a local HTTPS queue API. "
            "Use --inject to bypass normal flow and insert at a specific position."
        ),
    )
    parser.add_argument("--base-url", default=DEFAULT_QUEUE_URL,
                        help="Queue API origin (default: https://tirupatibalaji.ap.gov.in).")
    parser.add_argument("--request-id",
                        help="Your unique request ID, sent as the API's test_id.")
    parser.add_argument("--payload-file", type=Path,
                        help="JSON object containing your request payload.")
    parser.add_argument("--inject", action="store_true",
                        help=(
                            "Bypass normal enqueue flow. POSTs to /dms/continue "
                            "and inserts the request at --position (default: 1 = front)."
                        ))
    parser.add_argument("--position", type=int, default=1,
                        help="1-based queue position for injection (default: 1 = front). "
                             "Only used with --inject.")
    parser.add_argument("--timeout", type=float, default=30.0,
                        help="Network timeout in seconds (default: 30).")
    parser.add_argument("--ca-file",
                        help="PEM CA certificate trusted for the local HTTPS server.")
    parser.add_argument("--auth-header", default=os.environ.get("QUEUE_AUTHORIZATION"),
                        help="Authorization header value (defaults to QUEUE_AUTHORIZATION).")
    args = parser.parse_args(argv)

    if args.request_id is None and args.payload_file is None:
        print("No requests were submitted. Supply --request-id and --payload-file.")
        return 0
    if args.request_id is None or not args.request_id.strip() or args.payload_file is None:
        parser.error("Both a non-empty --request-id and --payload-file are required.")
    if args.inject and args.position < 1:
        parser.error("--position must be a positive integer (1 = front of queue).")

    try:
        payload = json.loads(args.payload_file.read_text(encoding="utf-8"))
        if not isinstance(payload, dict):
            raise ValueError("Payload file must contain a JSON object.")
        json.dumps(payload, allow_nan=False)
        queue = HttpQueue(
            args.base_url,
            auth_header=args.auth_header,
            timeout=args.timeout,
            ca_file=args.ca_file,
        )
    except (OSError, ValueError) as exc:
        parser.error(str(exc))

    request = Request(
        test_id=args.request_id.strip(),
        created_at=time.time(),
        payload=payload,
    )

    try:
        if args.inject:
            result = asyncio.run(queue.inject(request, position=args.position))
        else:
            result = asyncio.run(queue.enqueue(request))
    except QueueTransportError as exc:
        print(
            f"{exc} Submission was not confirmed; check the server before resubmitting.",
            file=sys.stderr,
        )
        return 1
    except (OSError, ValueError) as exc:
        print(f"Queue request failed: {exc}", file=sys.stderr)
        return 1

    print(json.dumps(result, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
