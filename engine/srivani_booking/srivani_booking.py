"""SRIVANI current-day darshan booking engine (Python port of js/src/srivaniBooking.js).

Implements the clean endpoint sequence and safety rules in srivani-apis.txt:
  1. Auth: POST /v1/authenticate (or saved session reuse / keep-alive)
  2. User context: POST /user/getUserContext
  3. 8 preparation calls ([1/8] getUserDetail ... [8/8] GET /common/banks + payment_fields check),
     followed by a read-only TTD booking server clock offset measurement (or optional NTP).
  4. Countdown to `release - continue_lead_ms` (default 0 ms), refreshing
     /dms/darshansummarySrivaniCurrentDay once at 120 s before release to capture live `slottime`.
  5. /dms/continue nonce race -> single un-retried POST /dms/srivaniCurrentDayDarshanBooking.
  6. WLPG (UNION/ICICI 302 handoff + passive Paytm/TTD observer) or Razorpay
     (HDFC/non-WLPG checkout + passive finalize observer) in the attached Chrome.

The hot path (clock offset, countdown, continue race, booking POST) runs in ONE asyncio event loop.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import math
import os
import re
import socket
import struct
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable
from urllib.parse import quote, urlsplit

from . import cdp
from . import http as ttd_http
from . import sheet_source
from .collect_payment_api import RunCapture
from .debug import close_debug_sync, enable_debug
from .errors import BookingError, PaymentError, PaymentUncertain, SheetError, UncertainResult
from .http import BOOKING_PATH, Client, CookieJar, build_api_headers, looks_like_html, new_http_client, send_request
from .icici_payment import PAYMENT_PATH as WLPG_PAYMENT_PATH
from .icici_payment import initiate, payment_fields
from .log import (
    IST,
    MONTHS,
    format_darshan_date,
    ist_clock_from_unix_seconds,
    ist_date_parts,
    ist_date_string,
    ist_time_with_ms,
    log_root,
    now_ist,
    now_ist_iso,
    ok,
    step,
)
from .markers import (
    DEFAULT_ATTEMPT_FILE,
    DEFAULT_PAYMENT_FILE,
    archive_completed_attempt,
    archive_terminal_outcome,
    clear_session_file,
    create_private_json,
    prepare_submission_files,
    read_session_file,
    replace_private_json,
    reset_unsent_attempt_marker,
    resolve_session_file,
    submission_file_lock,
    write_session_file,
)
from .razorpay_payment import PAYMENT_PATH as RAZORPAY_PAYMENT_PATH
from .razorpay_payment import razorpay_body

DEFAULT_CONTINUE_LEAD_MS = 0
DEFAULT_QUOTA_REFRESH_SECONDS = 120
DEFAULT_CONTINUE_RACE_COUNT = 3
DEFAULT_CONTINUE_TIMEOUT_SECONDS = 30
QUOTA_WAIT_UNTIL_DEFAULT = "12:00:00"

AUTH_PATH = "/v1/authenticate"
DEFAULT_NTP_SERVER = "time.google.com"
NTP_UNIX_DELTA = 2208988800

ID_PROOF_LABELS = {1013: "Passport", 1015: "Aadhaar"}

# pgId 1 (UNION) and 11 (ICICI) use WLPG 302 -> sendWLPGRequest.jsp; others use Razorpay.
WLPG_PG_IDS = frozenset({1, 11})

_HHMMSS = re.compile(r"^(\d{2}):(\d{2}):(\d{2})$")


def _out(text: str) -> None:
    sys.stdout.write(text)
    sys.stdout.flush()


def _fmt_num(value: Any) -> str:
    """Format a number the way JS template strings do (10.0 -> '10')."""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def _js_round(value: float) -> int:
    return math.floor(value + 0.5)


def _js_str(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def _is_num(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _finite(value: Any) -> bool:
    return _is_num(value) and math.isfinite(value)


def _js_number(value: Any) -> float:
    """Number(value) with NaN for unparseable input."""
    if value is None:
        return 0.0
    if isinstance(value, bool):
        return 1.0 if value else 0.0
    if _is_num(value):
        return float(value)
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return 0.0
        try:
            return float(text)
        except ValueError:
            return math.nan
    return math.nan


# ---------------------------------------------------------------------------
# Config & pilgrim validation
# ---------------------------------------------------------------------------


def _whole_number(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        return None
    text = _js_str(value)
    match = re.match(r"^\s*([+-]?[0-9]+)", text)
    if not match:
        return None
    n = int(match.group(1))
    return n if str(n) == text.strip() else None


def integer(value: Any, name: str, minimum: int = 0) -> int:
    n = _whole_number(value)
    if n is None:
        raise BookingError(f"{name} must be a whole number.")
    if n < minimum:
        raise BookingError(f"{name} must be at least {minimum}.")
    return n


def _is_whole_number(value: Any) -> bool:
    return _whole_number(value) is not None


def required_text(value: Any, name: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise BookingError(f"Fill in {name}.")
    trimmed = value.strip()
    if "REPLACE" in trimmed.upper() or "<" in trimmed or ">" in trimmed:
        raise BookingError(f"Replace the placeholder in {name}.")
    return trimmed


def target_date(config: dict[str, Any]) -> dict[str, int]:
    raw = config.get("darshan_date")
    value = raw.strip() if isinstance(raw, str) and raw.strip() else "today"
    if value.lower() == "today":
        parsed = ist_date_parts()
    else:
        iso = re.match(r"^(\d{4})-(\d{2})-(\d{2})$", value)
        dmy = re.match(r"^(\d{2})-([A-Za-z]{3})-(\d{4})$", value)
        if iso:
            parsed = {"year": int(iso.group(1)), "month": int(iso.group(2)), "day": int(iso.group(3))}
        elif dmy:
            names = [m.lower() for m in MONTHS]
            if dmy.group(2).lower() not in names:
                raise BookingError("darshan_date must be 'today', YYYY-MM-DD, or DD-MMM-YYYY.")
            parsed = {
                "year": int(dmy.group(3)),
                "month": names.index(dmy.group(2).lower()) + 1,
                "day": int(dmy.group(1)),
            }
        else:
            raise BookingError("darshan_date must be 'today' or YYYY-MM-DD.")
    today = ist_date_parts()
    if parsed != {"year": today["year"], "month": today["month"], "day": today["day"]}:
        raise BookingError("This captured API supports current-day booking only (India time).")
    return parsed


def validate_pilgrim(pilgrim: Any, index: int, seen_ids: set[str]) -> dict[str, Any]:
    if not isinstance(pilgrim, dict):
        raise BookingError(f"Pilgrim {index} must be an object.")
    name = required_text(pilgrim.get("name"), f"pilgrim {index} name")
    age = integer(pilgrim.get("age"), f"pilgrim {index} age", 1)
    if age > 120:
        raise BookingError(f"Check pilgrim {index} age.")
    gender = required_text(pilgrim.get("gender"), f"pilgrim {index} gender")
    if gender not in ("M", "F"):
        raise BookingError("Only gender codes M and F were verified in this capture.")
    proof_type = integer(pilgrim.get("id_proof_type"), f"pilgrim {index} id_proof_type", 1)
    if proof_type not in (1013, 1015):
        raise BookingError(f"Pilgrim {index}: supported proof types are Passport 1013 and Aadhaar 1015.")
    proof = required_text(pilgrim.get("id_proof_number"), f"pilgrim {index} ID")
    if proof_type == 1015:
        if len(proof) != 12 or not re.fullmatch(r"[0-9]{12}", proof):
            raise BookingError(f"Pilgrim {index} Aadhaar must contain 12 digits.")
    else:
        if len(proof) < 5 or len(proof) > 15 or not proof.isascii() or not re.fullmatch(r"[a-zA-Z0-9]+", proof):
            raise BookingError(f"Pilgrim {index} Passport must contain 5\u201315 ASCII letters or digits.")
        proof = proof.upper()
    if proof in seen_ids:
        raise BookingError("Two pilgrims cannot use the same ID in this configuration.")
    seen_ids.add(proof)
    return {
        "piligrimName": name,
        "piligrimAge": str(age),
        "piligrimGender": gender,
        "piligrimIdProofType": proof_type,
        "idProofNumber": proof,
    }


def validate_pilgrims(config: dict[str, Any]) -> list[dict[str, Any]]:
    people = config.get("pilgrims")
    if not isinstance(people, list) or len(people) < 1 or len(people) > 4:
        raise BookingError("Supply 1\u20134 pilgrims, as allowed by the captured portal.")
    seen: set[str] = set()
    return [validate_pilgrim(p, i + 1, seen) for i, p in enumerate(people)]


def validate_declarations(config: dict[str, Any]) -> None:
    for key in ("indian_citizenship_declared", "corpus_split_accepted", "terms_accepted"):
        if config.get(key) is not True:
            raise BookingError(f"Complete and acknowledge {key} before submitting.")


def _present(value: Any) -> bool:
    return value is not None and value != ""


def validate_config(config: Any) -> dict[str, Any]:
    if not isinstance(config, dict):
        raise BookingError("Configuration must be a JSON object.")
    day = target_date(config)
    raw_user_id = config.get("user_id")
    user_id = str(integer(raw_user_id, "user_id", 1)) if _present(raw_user_id) else None

    per_person = integer(config.get("darshan_price_per_person"), "darshan_price_per_person", 1)
    pilgrims = validate_pilgrims(config)
    num = len(pilgrims)
    darshan = per_person * num

    dpp = config.get("donation_per_person")
    donation_per_person = integer(10000 if dpp is None else dpp, "donation_per_person", 1)
    if _present(config.get("donation_amount")):
        donation = integer(config.get("donation_amount"), "donation_amount", 1)
    else:
        donation = donation_per_person * num
    if _present(config.get("donation_extra")):
        donation += integer(config.get("donation_extra"), "donation_extra", 0)

    if _present(config.get("max_total")):
        limit = integer(config.get("max_total"), "max_total", 1)
    else:
        limit = donation + darshan
    if donation + darshan > limit:
        raise BookingError(f"Total INR {donation + darshan} exceeds max_total INR {limit}.")

    route = config.get("booking_parameters")
    if route is None or route is False or route == 0 or route == "":
        route = {}
    if not isinstance(route, dict):
        raise BookingError("booking_parameters must be an object.")
    slot_name = route.get("slot_name")
    if slot_name is not None and not isinstance(slot_name, str):
        raise BookingError("slot_name must be null or a string from the official flow.")

    return {
        "darshanDate": format_darshan_date(day),
        "userId": user_id,
        "darshanAmount": darshan,
        "donationAmount": donation,
        "totalAmount": donation + darshan,
        "noOfPersons": str(num),
        "slotId": integer(route.get("slot_id"), "slot_id", 1),
        "slotName": slot_name or None,
        "channelTypeId": integer(route.get("channel_type_id"), "channel_type_id", 1),
        "darshanTypeId": integer(route.get("darshan_type_id"), "darshan_type_id", 1),
        "darshanBookingPilgrimList": pilgrims,
    }


def diagnose_booking_payload(p: Any) -> list[str]:
    problems: list[str] = []
    payload = p if isinstance(p, dict) else {}

    def non_empty_str(v: Any) -> bool:
        return isinstance(v, str) and len(v.strip()) > 0

    def positive_num(v: Any) -> bool:
        return _finite(v) and v > 0

    def positive_int_like(v: Any) -> bool:
        if isinstance(v, int) and not isinstance(v, bool) and v > 0:
            return True
        return isinstance(v, str) and bool(re.fullmatch(r"[0-9]+", v.strip())) and int(v.strip()) > 0

    if not non_empty_str(payload.get("darshanDate")):
        problems.append("darshanDate is missing/empty.")
    if not non_empty_str(payload.get("userId")) and not positive_num(payload.get("userId")):
        problems.append("userId is missing/empty.")
    if not positive_num(payload.get("darshanAmount")):
        problems.append("darshanAmount is missing or not a positive number.")
    if not positive_num(payload.get("donationAmount")):
        problems.append("donationAmount is missing or not a positive number.")
    if not positive_num(payload.get("totalAmount")):
        problems.append("totalAmount is missing or not a positive number.")
    if not positive_int_like(payload.get("noOfPersons")):
        problems.append("noOfPersons is missing or not a positive whole number.")
    if not positive_num(payload.get("slotId")):
        problems.append("slotId is missing or not a positive number.")
    slot_name = payload.get("slotName")
    if slot_name is not None and not non_empty_str(slot_name):
        problems.append('slotName must be null or a reporting time like "04:00 PM".')
    if not positive_num(payload.get("channelTypeId")):
        problems.append("channelTypeId is missing or not a positive number.")
    if not positive_num(payload.get("darshanTypeId")):
        problems.append("darshanTypeId is missing or not a positive number.")

    pilgrim_list = payload.get("darshanBookingPilgrimList")
    if not isinstance(pilgrim_list, list) or not pilgrim_list:
        problems.append("darshanBookingPilgrimList is missing or empty.")
    else:
        for idx, pil in enumerate(pilgrim_list):
            n = idx + 1
            if not isinstance(pil, dict):
                problems.append(f"pilgrim {n} is not an object.")
                continue
            if not non_empty_str(pil.get("piligrimName")):
                problems.append(f"pilgrim {n}: piligrimName is missing/empty.")
            if not positive_int_like(pil.get("piligrimAge")):
                problems.append(f"pilgrim {n}: piligrimAge is missing or not a positive number.")
            if not non_empty_str(pil.get("piligrimGender")):
                problems.append(f"pilgrim {n}: piligrimGender is missing/empty.")
            if not positive_int_like(pil.get("piligrimIdProofType")):
                problems.append(f"pilgrim {n}: piligrimIdProofType is missing/invalid.")
            if not non_empty_str(pil.get("idProofNumber")):
                problems.append(f"pilgrim {n}: idProofNumber is missing/empty.")
    return problems


# ---------------------------------------------------------------------------
# Console output helpers
# ---------------------------------------------------------------------------


def mask_id(number: Any) -> str:
    s = str(number)
    return "*" * len(s) if len(s) <= 4 else "*" * (len(s) - 4) + s[-4:]


def _table_header() -> list[str]:
    return [
        f"  {'#':<2} {'Name':<24} {'Age':>3}  {'Gender':<7} {'ID Proof':<10} {'ID Number':<12}",
        f"  {'--':<2} {'-' * 24:<24} {'---':>3}  {'-------':<7} {'----------':<10} {'------------':<12}",
    ]


def print_pilgrims(payload: dict[str, Any], reveal_aadhaar: bool = False) -> None:
    people = payload.get("darshanBookingPilgrimList") or []
    gender_label = {"M": "Male", "F": "Female"}
    lines = [f"Pilgrims to be submitted ({len(people)}):", *_table_header()]
    for i, p in enumerate(people):
        name = str(p.get("piligrimName") or "")
        age = str(p.get("piligrimAge") or "")
        gender = gender_label.get(p.get("piligrimGender")) or str(p.get("piligrimGender") or "")
        proof = ID_PROOF_LABELS.get(p.get("piligrimIdProofType")) or str(p.get("piligrimIdProofType") or "")
        id_num = str(p.get("idProofNumber") or "")
        shown = id_num if reveal_aadhaar else mask_id(id_num)
        lines.append(f"  {i + 1:<2} {name:<24} {age:>3}  {gender:<7} {proof:<10} {shown:<12}")
    _out("\n".join(lines) + "\n")


def print_quota_snapshot(summary: dict[str, Any] | None, darshan_date: str | None = None) -> None:
    def val(key: str) -> str:
        v = summary.get(key) if isinstance(summary, dict) else None
        if v is None or (isinstance(v, str) and not v.strip()):
            return "N/A"
        return _js_str(v)

    date_label = darshan_date.strip() if isinstance(darshan_date, str) and darshan_date.strip() else format_darshan_date()
    line = (
        f"Available Quota for {date_label} (Current Day): {val('quotaCount')} | "
        f"Quota Release Time: {val('quotaReleaseTime')} | "
        f"Reporting Time: {val('slottime')} | "
        f"Payment Pending: {val('pending')} | "
        f"Success: {val('success')}"
    )
    sep = "-" * len(line)
    _out(f"{sep}\n{line}\n{sep}\n")


def object_response(data: Any, name: str) -> dict[str, Any]:
    if not isinstance(data, dict):
        raise BookingError(f"Unexpected {name} response schema: {json.dumps(data, ensure_ascii=False, separators=(',', ':'))}")
    if data.get("error") or data.get("errMsg"):
        raise BookingError(f"TTD rejected {name}: {data.get('error') or data.get('errMsg')}")
    return data


# ---------------------------------------------------------------------------
# Read-only server clock offset (TTD Date header & optional NTP)
# ---------------------------------------------------------------------------


def format_signed_ms(offset_seconds: Any) -> str:
    raw = _js_round((offset_seconds if _finite(offset_seconds) else 0) * 1000)
    ms = 0 if raw == 0 else raw
    return f"{'+' if ms >= 0 else ''}{ms} ms"


def adjusted_continue_lead_ms(
    lead_ms: Any,
    server_clock_offset: Any = 0,
    has_measured_offset: bool | None = None,
    uncertainty_ms: Any = None,
) -> float:
    """Effective lead (ms before release on the LOCAL clock) for /dms/continue.

    With a measured TTD clock offset the fire time is `release - lead` where
    lead = offset*1000 + uncertainty_ms + continue_lead_ms. Aiming early by the
    whole offset uncertainty means the first request reaches TTD no later than
    the published release instant even at the worst edge of the estimate; an
    early arrival only costs a "Booking opens at..." reply and a 25 ms retry.
    Without a measurement the configured lead is used as is."""
    base = lead_ms if _finite(lead_ms) and lead_ms >= 0 else DEFAULT_CONTINUE_LEAD_MS
    off = server_clock_offset if _finite(server_clock_offset) else 0
    measured = has_measured_offset if isinstance(has_measured_offset, bool) else off != 0
    if not measured:
        return base
    unc = uncertainty_ms if _finite(uncertainty_ms) and uncertainty_ms > 0 else 0
    return off * 1000 + unc + base


def _ntp_query(server: str, timeout_s: float) -> float:
    packet = bytearray(48)
    packet[0] = 0x1B
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.settimeout(timeout_s)
        t1 = time.time()
        sock.sendto(bytes(packet), (server, 123))
        try:
            data, _ = sock.recvfrom(512)
        except TimeoutError:
            raise RuntimeError("NTP timeout") from None
        t4 = time.time()
    finally:
        sock.close()
    if len(data) < 48:
        raise RuntimeError("Short NTP response.")
    rx_sec, rx_frac, tx_sec, tx_frac = struct.unpack("!IIII", data[32:48])
    t2 = rx_sec - NTP_UNIX_DELTA + rx_frac / 4294967296
    t3 = tx_sec - NTP_UNIX_DELTA + tx_frac / 4294967296
    return (t2 - t1 + (t3 - t4)) / 2.0


async def ntp_offset(server: str = DEFAULT_NTP_SERVER, timeout_ms: float = 5000) -> float:
    return await asyncio.to_thread(_ntp_query, server, timeout_ms / 1000)


# ---------------------------------------------------------------------------
# Interactive prompts
# ---------------------------------------------------------------------------


async def prompt_line(prompt: str) -> str:
    _out(prompt)
    line = await asyncio.to_thread(sys.stdin.readline)
    return line.strip()


async def prompt_password(prompt: str) -> str:
    import getpass

    return await asyncio.to_thread(getpass.getpass, prompt)


# ---------------------------------------------------------------------------
# Authentication & session keep-alive
# ---------------------------------------------------------------------------


def parse_auth_response(status: int, headers: dict[str, Any] | None, raw_text: str) -> tuple[str, str]:
    if status in (401, 403):
        if looks_like_html(raw_text):
            raise BookingError(f"TTD front end refused {AUTH_PATH} with HTTP {status} (HTML error page).")
        raise BookingError("Login rejected. Check the username and password.")
    if status < 200 or status >= 300:
        raise BookingError(f"Login failed with HTTP {status}.")
    if looks_like_html(raw_text):
        raise BookingError("Login returned an HTML error page instead of JSON.")

    token = None
    if isinstance(headers, dict):
        for k, v in headers.items():
            if str(k).lower() == "ttd-auth-token":
                token = v[0] if isinstance(v, list) else v
                break

    data: Any = {}
    try:
        trimmed = str(raw_text or "").strip()
        if trimmed:
            data = json.loads(trimmed)
    except ValueError:
        raise BookingError("Login request failed (connection or invalid response).") from None

    if not isinstance(data, dict) or not data.get("loginSuccess"):
        raise BookingError("Login did not succeed. Verify the credentials.")
    if not isinstance(token, str) or not token or "\r" in token or "\n" in token:
        raise BookingError("Login succeeded but no valid session token was returned.")
    user_id = data.get("userId")
    if (not isinstance(user_id, (str, int)) or isinstance(user_id, bool)) or not str(user_id).strip():
        raise BookingError("Login succeeded but no userId was returned.")
    return token, str(user_id).strip()


_BROWSER_LOGIN_JS = """async ({authPath, bodyStr}) => {
  const resp = await fetch(authPath, {
    method: 'POST',
    credentials: 'include',
    headers: {
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/x-www-form-urlencoded',
      'Cache-Control': 'no-cache, no-store, max-age=0',
      Pragma: 'no-cache',
    },
    body: bodyStr,
  });
  const text = await resp.text();
  return { status: resp.status, token: resp.headers.get('ttd-auth-token'), text };
}"""


async def login_via_browser(
    username: str,
    password: str,
    *,
    port: int = 9333,
    timeout_ms: float = 20000,
    cookie_jar: CookieJar | None = None,
    probe_alive: Callable[[str], Any] | None = None,
    connect_over_cdp: Callable[[str], Any] | None = None,
) -> tuple[str, str]:
    required_text(username, "username")
    required_text(password, "password")

    endpoint = f"http://127.0.0.1:{port}"
    alive = await (probe_alive or cdp.debugger_alive)(endpoint)
    if not alive:
        raise BookingError(f"No Chrome with remote debugging found on port {port} for browser login.")

    browser = None
    page = None
    try:
        browser = await (connect_over_cdp or cdp.connect_over_cdp)(endpoint)
        contexts = browser.contexts
        context = contexts[0] if contexts else await browser.new_context()
        page = await context.new_page()

        has_route = hasattr(page, "route") and hasattr(page, "unroute")

        async def block_worker_subresources(route: Any) -> None:
            req = route.request
            if req.is_navigation_request() and req.url.startswith(ttd_http.BASE):
                await route.continue_()
            else:
                await route.abort()

        if has_route:
            await page.route("**/*", block_worker_subresources)
        try:
            await page.goto(f"{ttd_http.BASE}/", wait_until="domcontentloaded", timeout=timeout_ms)
        finally:
            if has_route:
                try:
                    await page.unroute("**/*", block_worker_subresources)
                except Exception:  # noqa: BLE001
                    pass

        form_body = f"username={quote(username, safe='')}&password={quote(password, safe='')}"
        auth_result = await page.evaluate(_BROWSER_LOGIN_JS, {"authPath": AUTH_PATH, "bodyStr": form_body})

        if isinstance(cookie_jar, CookieJar) and hasattr(context, "cookies"):
            browser_cookies = await context.cookies(ttd_http.BASE)
            for c in browser_cookies or []:
                if isinstance(c, dict) and isinstance(c.get("name"), str) and isinstance(c.get("value"), str):
                    cookie_jar.set(c["name"], c["value"])

        return parse_auth_response(
            auth_result["status"],
            {"ttd-auth-token": auth_result["token"]} if auth_result.get("token") else {},
            auth_result["text"],
        )
    except BookingError:
        raise
    except Exception as err:  # noqa: BLE001
        raise BookingError(f"Browser login failed: {err}") from None
    finally:
        if page is not None and hasattr(page, "close"):
            try:
                await page.close()
            except Exception:  # noqa: BLE001
                pass
        if browser is not None:
            await cdp.close_browser(browser)


def _transport_error_message(err: BaseException) -> str:
    inner = getattr(err, "error", None)
    if inner is not None and str(inner):
        return str(inner)
    kind = getattr(err, "kind", None)
    if kind:
        return str(kind)
    return str(err) or "connection error"


async def login(config: dict[str, Any], **opts: Any) -> tuple[str, str]:
    """Authenticate via POST /v1/authenticate (no GET / pre-call) and return (token, userId).
    Retries transient 502/503/504 / HTML error pages and falls back to CDP browser login when
    `browser_login` is 'auto'. Options: cookie_jar, transport, capture, on_username, on_clock_sample,
    browser_login, remote_debugging_port, probe_alive, connect_over_cdp, retry_delay_base_ms,
    max_retry_delay_ms."""
    username = os.environ.get("TTD_USERNAME") or config.get("username")
    password = os.environ.get("TTD_PASSWORD") or config.get("password")

    if not password:
        if not sys.stdin or not sys.stdin.isatty():
            raise BookingError("Set TTD_PASSWORD (and TTD_USERNAME) for non-interactive use.")
        if not username:
            username = await prompt_line("TTD username (email): ")
        password = await prompt_password("TTD password (hidden): ")
    if not username:
        raise BookingError('Set TTD_USERNAME or add "username" to the config.')

    required_text(username, "username")
    required_text(password, "password")
    if callable(opts.get("on_username")):
        opts["on_username"](username.strip())

    jar = opts.get("cookie_jar") if isinstance(opts.get("cookie_jar"), CookieJar) else CookieJar()
    browser_mode = opts.get("browser_login")
    if browser_mode is None:
        browser_mode = config.get("browser_login")
    if browser_mode is None:
        browser_mode = "auto"
    cdp_port = opts.get("remote_debugging_port")
    if cdp_port is None:
        cdp_port = config.get("remote_debugging_port")
    if cdp_port is None:
        cdp_port = config.get("payment_remote_debugging_port")
    if cdp_port is None:
        cdp_port = 9333
    probe_alive = opts.get("probe_alive")
    connect = opts.get("connect_over_cdp")
    transport = opts.get("transport")
    capture = opts.get("capture")

    async def via_browser() -> tuple[str, str]:
        return await login_via_browser(
            username, password, port=cdp_port, cookie_jar=jar, probe_alive=probe_alive, connect_over_cdp=connect
        )

    if browser_mode is True:
        step("Logging in via running Chrome (CDP browser session)...")
        return await via_browser()

    login_client = None if transport else new_http_client()

    async def send_auth(url: str, req_headers: dict[str, str], req_body: bytes, timeout_ms: float):
        if transport:
            return await transport.request(
                "POST", url, req_headers, req_body, timeout_ms, {"cookie_jar": jar, "capture": capture}
            )
        return await send_request(
            login_client, "POST", url, req_headers, req_body, timeout_ms,
            cookie_jar=jar, capture=capture, destroy_on_html=True,
        )

    try:
        body = f"username={quote(username, safe='')}&password={quote(password, safe='')}".encode("utf-8")
        headers = build_api_headers(method="POST", content_type="application/x-www-form-urlencoded")

        attempts = 8
        timeout_ms = 20000
        base_delay = opts.get("retry_delay_base_ms")
        base_delay = base_delay if _finite(base_delay) else 500
        max_delay = opts.get("max_retry_delay_ms")
        max_delay = max_delay if _finite(max_delay) else 5000

        def backoff_ms(attempt: int) -> float:
            import random

            raw = min(max_delay, base_delay * 2 ** (attempt - 1))
            return raw if raw < 50 else raw * (0.9 + random.random() * 0.2)

        res = None
        res_t0 = res_t1 = None
        last_error: BaseException | None = None
        attempt = 0
        while True:
            attempt += 1
            try:
                res_t0 = time.time()
                res = await send_auth(ttd_http.BASE + AUTH_PATH, headers, body, timeout_ms)
                res_t1 = time.time()
            except asyncio.CancelledError:
                raise
            except Exception as err:  # noqa: BLE001
                last_error = err
                if attempt >= attempts:
                    res = None
                    break
                delay = backoff_ms(attempt)
                ok(
                    f"Login request failed ({_transport_error_message(err)}, attempt {attempt}/{attempts}); "
                    f"retrying in {_js_round(delay)} ms..."
                )
                await asyncio.sleep(delay / 1000)
                continue

            raw_text = res.body.decode("utf-8", errors="replace")
            gateway_error = res.status in (502, 503, 504) or (
                200 <= res.status < 300 and looks_like_html(raw_text)
            )
            if not gateway_error or attempt >= attempts:
                break
            delay = backoff_ms(attempt)
            reason = f"HTML error page (HTTP {res.status})" if 200 <= res.status < 300 else f"HTTP {res.status}"
            ok(f"Login got {reason} (attempt {attempt}/{attempts}); retrying in {_js_round(delay)} ms...")
            await asyncio.sleep(delay / 1000)

        can_fallback = browser_mode == "auto"
        probe = probe_alive or cdp.debugger_alive
        if res is None:
            if can_fallback and await probe(f"http://127.0.0.1:{cdp_port}"):
                ok("Python login failed after retries; falling back to running Chrome (CDP) login...")
                return await via_browser()
            detail = f": {_transport_error_message(last_error)}" if last_error is not None else ""
            raise BookingError(f"Login request failed (connection or invalid response{detail}).")

        raw_text = res.body.decode("utf-8", errors="replace")
        refusal = (
            res.status in (502, 503, 504)
            or (res.status == 403 and looks_like_html(raw_text))
            or (200 <= res.status < 300 and looks_like_html(raw_text))
        )
        if refusal and can_fallback and await probe(f"http://127.0.0.1:{cdp_port}"):
            ok(f"Python login returned HTTP {res.status}; falling back to running Chrome (CDP) login...")
            return await via_browser()

        if callable(opts.get("on_clock_sample")) and res.headers.get("date") and res_t0 is not None and res_t1 is not None:
            opts["on_clock_sample"](
                {"dateHeader": res.headers["date"], "t0": res_t0, "t1": res_t1, "headers": res.headers}
            )

        return parse_auth_response(res.status, res.headers, raw_text)
    finally:
        if login_client is not None:
            try:
                await login_client.aclose()
            except Exception:  # noqa: BLE001
                pass


def is_session_rejected_error(err: BaseException | None) -> bool:
    msg = str(err).lower() if err is not None else ""
    if not msg:
        return False
    if "not a session error" in msg or "html error page" in msg:
        return False
    return "session rejected" in msg or bool(re.search(r"\bhttp\s*(401|403)\b", msg))


async def load_user_context(client: Client, login_user_id: str) -> None:
    """POST /user/getUserContext right after login / session load (response never printed)."""
    try:
        ctx = await client.call("POST", "/user/getUserContext")
        client.last_keep_alive_at = time.time() * 1000
        if isinstance(ctx, dict):
            if ctx.get("userId") is not None and str(ctx["userId"]) != login_user_id:
                ok(
                    f"User context reports userId {ctx['userId']}, but login returned {login_user_id}; "
                    "continuing with the login userId."
                )
            else:
                ok("User context loaded (/user/getUserContext).")
            raw_timeout = ctx.get("timeOutPeriod")
            parsed = None
            if raw_timeout is not None:
                m = re.match(r"^\s*([+-]?[0-9]+)", _js_str(raw_timeout))
                parsed = int(m.group(1)) if m else None
            if parsed is not None and parsed > 0:
                client.session_timeout_sec = parsed
                if not client.session_started_at:
                    client.session_started_at = time.time() * 1000
        else:
            ok("User context loaded (/user/getUserContext).")
    except asyncio.CancelledError:
        raise
    except Exception as err:  # noqa: BLE001
        ok(f"Could not load the user context (/user/getUserContext): {err}. Continuing.")


# Payloads whose slotName came dynamically from the TTD quota summary (vs fixed config/CLI).
_DYNAMIC_SLOT_PAYLOADS: set[int] = set()


def _is_dynamic_slot(payload: dict[str, Any]) -> bool:
    return id(payload) in _DYNAMIC_SLOT_PAYLOADS


def capture_dynamic_slot(payload: dict[str, Any] | None, summary: Any, log_prefix: str | None = None) -> bool:
    if not payload or not isinstance(summary, dict):
        return False
    if payload.get("slotName") and not _is_dynamic_slot(payload):
        return False
    live = summary.get("slottime")
    if isinstance(live, str) and live.strip():
        nxt = live.strip()
        changed = payload.get("slotName") != nxt
        payload["slotName"] = nxt
        _DYNAMIC_SLOT_PAYLOADS.add(id(payload))
        if changed and log_prefix:
            ok(f"{log_prefix}: {nxt}")
        return True
    return False


async def keep_session_alive_once(client: Any, keep_alive_interval_sec: float = 300, payload: dict[str, Any] | None = None) -> bool:
    """Periodic keep-alive ping during long countdowns (>180 s to release)."""
    if client is None or not callable(getattr(client, "call", None)):
        return False
    timeout_sec = getattr(client, "session_timeout_sec", None)
    timeout_sec = timeout_sec if _finite(timeout_sec) and timeout_sec > 0 else 1200
    interval = min(keep_alive_interval_sec, max(60, math.floor(timeout_sec / 3)))
    last_active = getattr(client, "last_keep_alive_at", None) or getattr(client, "session_started_at", None) or 0
    if last_active and (time.time() * 1000 - last_active) / 1000 < interval:
        return False
    summary = await client.call("POST", "/dms/darshansummarySrivaniCurrentDay", None, None, timeout=10, no_retry=True)
    client.last_keep_alive_at = time.time() * 1000
    if payload and isinstance(summary, dict):
        capture_dynamic_slot(payload, summary)
    return True


# ---------------------------------------------------------------------------
# Gateway dispatch & bank resolution
# ---------------------------------------------------------------------------


def configured_gateway(config: dict[str, Any]) -> str:
    gateway = config.get("payment_gateway")
    if gateway is None or gateway == "" or gateway is False or gateway == 0:
        gateway = "ICICI"
    if not isinstance(gateway, str) or not gateway.strip():
        raise BookingError("payment_gateway must be a non-empty bank name.")
    return gateway.strip().upper()


def uses_razorpay(bank: dict[str, Any]) -> bool:
    pg_id = integer(bank.get("pgId"), "selected payment gateway ID", 1)
    return pg_id not in WLPG_PG_IDS


async def resolve_bank(config: dict[str, Any], client: Any, step_prefix: str = "") -> dict[str, Any]:
    gateway = configured_gateway(config)
    step(f"{step_prefix}Fetching payment gateways (GET /common/banks)...")
    response = object_response(await client.call("GET", "/common/banks"), "bank catalog")
    banks = response.get("bankList")
    if not isinstance(banks, list) or not banks:
        raise BookingError("TTD returned no usable payment gateway list.")

    def named(b: Any) -> bool:
        return isinstance(b, dict) and isinstance(b.get("paymentGatewayName"), str)

    names = [b["paymentGatewayName"].strip().upper() for b in banks if named(b) and b["paymentGatewayName"].strip()]
    matches = [b for b in banks if named(b) and b["paymentGatewayName"].strip().upper() == gateway]
    if not matches:
        raise BookingError(f"Bank '{gateway}' is not listed by TTD. Available banks: {', '.join(sorted(set(names)))}")
    if len(matches) > 1:
        raise BookingError(f"TTD returned ambiguous entries for bank '{gateway}'.")
    pg_id = integer(matches[0].get("pgId"), "server payment gateway ID", 1)
    ok(f"{gateway} gateway selected (pgId={pg_id}, from TTD).")
    return {"pgId": pg_id, "paymentGatewayName": gateway}


# ---------------------------------------------------------------------------
# Release timing, quota gating & countdown
# ---------------------------------------------------------------------------


def release_instant_server_clock(release_time: Any, _server_clock_offset: float = 0, extra_seconds: float = 0) -> float:
    m = _HHMMSS.match(str(release_time or "").strip())
    if not m:
        return math.nan
    rh, rm, rs = (int(g) for g in m.groups())
    now = datetime.fromtimestamp(time.time(), IST)
    ist_midnight = datetime(now.year, now.month, now.day, tzinfo=IST).timestamp()
    return ist_midnight + rh * 3600 + rm * 60 + rs + extra_seconds


def release_has_passed(release_time: Any, server_clock_offset: float = 0) -> bool:
    offset = server_clock_offset if _finite(server_clock_offset) else 0
    at = release_instant_server_clock(release_time, offset)
    return math.isfinite(at) and at < time.time() + offset


def quota_count_of(summary: Any) -> float:
    n = _js_number(summary.get("quotaCount") if isinstance(summary, dict) else None)
    return n if math.isfinite(n) else 0


def is_quota_sold_out_summary(summary: Any, count: int) -> bool:
    if not isinstance(summary, dict):
        return False
    if quota_count_of(summary) >= count:
        return False
    if not _is_whole_number(summary.get("success")) or _js_number(summary.get("success")) <= 0:
        return False
    if not _is_whole_number(summary.get("pending")) or _js_number(summary.get("pending")) != 0:
        return False
    if not _is_whole_number(summary.get("released")):
        return False
    released = _js_number(summary.get("released"))
    return released == 0 or _js_number(summary.get("success")) >= released


def quota_wait_until(config: dict[str, Any] | None) -> str:
    v = config.get("quota_wait_until") if isinstance(config, dict) else None
    if v is None or v == "":
        return QUOTA_WAIT_UNTIL_DEFAULT
    if not isinstance(v, str) or not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d:[0-5]\d", v.strip()):
        raise BookingError('quota_wait_until must be an IST time of day as HH:MM:SS, e.g. "12:00:00".')
    return v.strip()


async def wait_for_release_or_quota(
    client: Any, payload: dict[str, Any], config: dict[str, Any], original_day: str
) -> str | None:
    """Poll the quota summary while Remaining Time is N/A and quota is 0 until a future release time
    appears, quota opens, or `quota_wait_until` (default 12:00:00 IST) arrives."""
    count = integer(payload["noOfPersons"], "noOfPersons")
    raw_interval = config.get("quota_wait_interval")
    interval = _js_number(5 if raw_interval is None else raw_interval)
    if not math.isfinite(interval) or interval < 1:
        interval = 1 if math.isfinite(interval) else 5
    until = quota_wait_until(config)

    def server_offset() -> float:
        off = getattr(client, "clock_offset", None) if client is not None else None
        return off if _finite(off) else 0

    def past_cutoff() -> bool:
        off = server_offset()
        return time.time() + off >= release_instant_server_clock(until, off, 0)

    def proceed_at_cutoff() -> None:
        ok(
            f"It is past {until} IST: not waiting for quota/Remaining Time. "
            "Proceeding to /dms/continue and booking now."
        )
        return None

    if past_cutoff():
        return proceed_at_cutoff()

    step(
        f"Waiting for the Remaining Time to start or quota to open until {until} IST "
        f"(checking every {_fmt_num(interval)}s; use Stop to end)..."
    )
    attempt_num = 0
    last_quota = None

    while True:
        attempt_num += 1
        if ist_date_string() != original_day:
            raise BookingError("India's calendar date changed while waiting for quota. Start fresh.")
        if past_cutoff():
            return proceed_at_cutoff()

        try:
            summary = object_response(await client.call("POST", "/dms/darshansummarySrivaniCurrentDay"), "quota")
        except asyncio.CancelledError:
            raise
        except Exception as err:  # noqa: BLE001
            if is_session_rejected_error(err):
                raise
            ok(f"Poll {attempt_num} failed ({err}); retrying in {_fmt_num(interval)}s...")
            await asyncio.sleep(interval)
            continue

        rel = summary.get("quotaReleaseTime")
        if isinstance(rel, str) and rel.strip() and not release_has_passed(rel, server_offset()):
            capture_dynamic_slot(payload, summary)
            ok(f"Remaining Time started: TTD reports quota release at {rel.strip()} IST. Following the countdown.")
            return rel.strip()

        quota = quota_count_of(summary)
        rel_text = f"release {rel.strip()} IST (passed)" if isinstance(rel, str) and rel.strip() else "no release time"
        state = f"{_fmt_num(quota)}|{rel_text}"
        if state != last_quota:
            ok(f"Poll {attempt_num}: quotaCount={_fmt_num(quota)} (need {count}); {rel_text}; Remaining Time N/A.")
            last_quota = state

        if quota >= count:
            capture_dynamic_slot(payload, summary)
            ok("Quota is available; will fire /dms/continue immediately.")
            return None
        await asyncio.sleep(interval)


async def wait_for_release(
    release_time: str,
    server_clock_offset: float,
    payload: dict[str, Any] | None = None,
    client: Any = None,
    lead_ms: Any = DEFAULT_CONTINUE_LEAD_MS,
    quota_refresh: bool = True,
    quota_refresh_seconds: Any = DEFAULT_QUOTA_REFRESH_SECONDS,
    on_pre_fire: Callable[[], Any] | None = None,
    get_server_clock_offset: Callable[[], float] | None = None,
) -> None:
    """Count down on the server clock until `release_time - lead_ms` (default 0 ms), refreshing the
    quota summary once at `quota_refresh_seconds` (default 120 s) before release for live `slottime`."""
    m = _HHMMSS.match(str(release_time or "").strip())
    if not m:
        ok(f"Unrecognized release time format: {json.dumps(release_time)}. Use HH:MM:SS.")
        raise BookingError("Unrecognized quota release time format.")

    resolved_lead_ms = lead_ms if _finite(lead_ms) and lead_ms >= 0 else DEFAULT_CONTINUE_LEAD_MS
    resolved_refresh_sec = (
        quota_refresh_seconds
        if _finite(quota_refresh_seconds) and quota_refresh_seconds >= 1
        else DEFAULT_QUOTA_REFRESH_SECONDS
    )

    def resolve_offset() -> float:
        if callable(get_server_clock_offset):
            live = get_server_clock_offset()
            if _finite(live):
                return live
        return server_clock_offset if _finite(server_clock_offset) else 0

    def has_measured_offset() -> bool:
        samples = getattr(client, "clock_offset_samples", None) if client is not None else None
        return bool((isinstance(samples, int) and samples > 0) or resolve_offset() != 0)

    last_offset = resolve_offset()
    original_day = ist_date_string()
    release_at = release_instant_server_clock(release_time, last_offset, 0)

    def resolve_uncertainty_ms() -> Any:
        return getattr(client, "clock_offset_uncertainty_ms", None) if client is not None else None
    def local_fire_at() -> float:
        return release_at - adjusted_continue_lead_ms(
            resolved_lead_ms, resolve_offset(), has_measured_offset(), resolve_uncertainty_ms()
        ) / 1000

    def server_time() -> float:
        return time.time() + resolve_offset()

    def refined_offset_note() -> None:
        nonlocal last_offset
        updated = resolve_offset()
        if abs(updated - last_offset) >= 0.001:
            last_offset = updated
            unc_ms = getattr(client, "clock_offset_uncertainty_ms", None)
            unc = f" (\u00b1{unc_ms} ms)" if _finite(unc_ms) else ""
            next_lead = _js_round(adjusted_continue_lead_ms(resolved_lead_ms, updated, True, unc_ms))
            ok(
                f"TTD server clock offset refined to {format_signed_ms(updated)}{unc}. "
                f"Continue lead replaced with {'+' if next_lead >= 0 else ''}{next_lead} ms "
                f"(fires at {ist_time_with_ms(_js_round(local_fire_at() * 1000))} local IST)."
            )

    now_server = server_time()
    remaining_to_open = release_at - now_server
    rem_abs = abs(remaining_to_open)
    rem_hms = f"{int(rem_abs // 3600):02d}:{int((rem_abs % 3600) // 60):02d}:{int(rem_abs % 60):02d}"
    ok(
        f"TTD server time now: {ist_clock_from_unix_seconds(now_server)} IST. "
        f"/dms/continue opens (TTD quotaReleaseTime): {release_time.strip()} IST \u2014 "
        + (f"in {rem_hms} (TTD clock)." if remaining_to_open >= 0 else f"{rem_hms} ago (TTD clock).")
    )
    if has_measured_offset():
        unc_now = resolve_uncertainty_ms()
        unc_part = _js_round(unc_now) if _finite(unc_now) and unc_now > 0 else 0
        effective = _js_round(adjusted_continue_lead_ms(resolved_lead_ms, last_offset, True, unc_now))
        ok(
            f"Release time {release_time.strip()} IST (server clock). /dms/continue lead replaced "
            f"({_fmt_num(resolved_lead_ms)} ms -> {'+' if effective >= 0 else ''}{effective} ms local = "
            f"offset {format_signed_ms(last_offset)} + uncertainty {unc_part} ms + lead {_fmt_num(resolved_lead_ms)} ms) -> "
            f"fires at {ist_time_with_ms(_js_round(local_fire_at() * 1000))} local IST, "
            f"no later than {release_time.strip()}.000 on TTD's clock (system clock unchanged)."
        )
    else:
        ok(
            f"Release time {release_time.strip()} IST (server clock). "
            f"/dms/continue target: release -{_fmt_num(resolved_lead_ms)} ms."
        )

    if time.time() >= local_fire_at():
        ok("Scheduled /dms/continue start has already arrived (server clock). Proceeding now.")
        return

    interactive = bool(sys.stdout.isatty())
    last_shown = None
    slot_fetched = False
    pre_fired = False
    last_day_checked = None
    last_keepalive_attempt_at = 0.0

    while True:
        rem_sec = local_fire_at() - time.time()
        total = math.floor(rem_sec)

        if total != last_day_checked:
            last_day_checked = total
            if ist_date_string() != original_day:
                _out("\n")
                raise BookingError("India's calendar date changed during the wait. Start with a fresh configuration.")
        if rem_sec <= 0:
            break

        # Session keep-alive during long waits (>180 s remaining)
        if rem_sec > 180 and time.time() * 1000 - last_keepalive_attempt_at >= 60_000:
            try:
                if await keep_session_alive_once(client, payload=payload):
                    last_keepalive_attempt_at = time.time() * 1000
                    refined_offset_note()
            except asyncio.CancelledError:
                raise
            except Exception as err:  # noqa: BLE001
                last_keepalive_attempt_at = time.time() * 1000
                ok(f"Session keep-alive during countdown failed ({err}); continuing.")

        # Live quota refresh before release (default 120 s before release)
        if quota_refresh and not slot_fetched and rem_sec <= resolved_refresh_sec and client:
            slot_fetched = True
            try:
                ok(f"{_fmt_num(resolved_refresh_sec)} s to release: fetching live quota snapshot from server...")
                snap_timeout = max(2, min(30, math.floor(rem_sec) - 2))
                snap = object_response(
                    await client.call(
                        "POST", "/dms/darshansummarySrivaniCurrentDay", None, None,
                        timeout=snap_timeout, no_retry=True,
                    ),
                    "quota",
                )
                print_quota_snapshot(snap, (payload or {}).get("darshanDate"))
                if (
                    payload is not None
                    and not capture_dynamic_slot(payload, snap, "Reporting Time (slotName) set to")
                    and not payload.get("slotName")
                ):
                    ok("slottime not yet available in server response; slotName remains unset.")
                refined_offset_note()
            except asyncio.CancelledError:
                raise
            except Exception as err:  # noqa: BLE001
                ok(f"Could not fetch quota snapshot at {_fmt_num(resolved_refresh_sec)} s ({err}).")

        if not pre_fired and callable(on_pre_fire) and rem_sec <= 0.5:
            pre_fired = True
            result = on_pre_fire()
            if asyncio.iscoroutine(result):
                await result

        hrs = total // 3600
        mins = (total % 3600) // 60
        secs = total % 60

        if rem_sec > 0.010 and total != last_shown:
            line = f"     Remaining Time {hrs:02d}:{mins:02d}:{secs:02d} (release {release_time.strip()} IST)"
            _out(f"\r{line}   " if interactive else f"{line}\n")
            last_shown = total

        if rem_sec > 2.0:
            await asyncio.sleep(min(0.25, rem_sec - 1.0))
        elif rem_sec > 0.05:
            await asyncio.sleep(0.001)
        else:
            # Final 50 ms: yield without sleeping (timer granularity is coarse on Windows).
            await asyncio.sleep(0)

    if interactive:
        _out("\n")


# ---------------------------------------------------------------------------
# 8 preparation calls (prep_before_release)
# ---------------------------------------------------------------------------


def _has_amounts(summary: dict[str, Any]) -> bool:
    return all(_is_whole_number(summary.get(k)) for k in ("minAmount", "maxAmount", "darshanAmount"))


async def prep_before_release(
    config: dict[str, Any],
    client: Any,
    payload: dict[str, Any],
    use_ntp: bool = False,
    ntp_server: str | None = None,
) -> dict[str, Any]:
    count = int(payload["noOfPersons"])
    donation = payload["donationAmount"]

    if not payload.get("userId"):
        raise BookingError("No userId resolved from login. Cannot prepare.")

    step("[prep 1/8] Account profile (/common/getUserDetail)...")
    profile = object_response(await client.call("POST", f"/common/getUserDetail/{payload['userId']}"), "profile")
    if _js_str(profile.get("userId")) != str(payload["userId"]):
        raise BookingError("Authenticated account does not match the logged-in user_id.")
    ok("Profile matches the authenticated account.")

    step("[prep 2/8] Donor flag (/common/isDonorFlag)...")
    await client.call("POST", "/common/isDonorFlag")
    ok("Donor flag fetched.")

    step("[prep 3/8] SRIVANI quota summary (/dms/darshansummarySrivaniCurrentDay)...")
    summary = object_response(await client.call("POST", "/dms/darshansummarySrivaniCurrentDay"), "quota")
    print_quota_snapshot(summary, payload.get("darshanDate"))
    capture_dynamic_slot(payload, summary, "Reporting Time (slotName) noted from quota summary")

    if _has_amounts(summary):
        lower = integer(summary.get("minAmount"), "server minAmount", 1)
        upper = integer(summary.get("maxAmount"), "server maxAmount", 1)
        if donation < lower or donation > upper:
            raise BookingError("Donation is outside the current server minimum/maximum.")
        live_price = integer(summary.get("darshanAmount"), "server darshanAmount", 1)
        if live_price * count != payload["darshanAmount"]:
            raise BookingError("Darshan price changed. Review the live portal and update the configuration.")
        ok(f"Amounts OK: donation INR {donation} in [{lower},{upper}]; price INR {live_price}/person.")
    else:
        ok(
            "Server has not published min/max/price yet (quota not open); "
            "deferring amount validation (the booking response is authoritative)."
        )

    release = summary.get("quotaReleaseTime")
    has_release = isinstance(release, str) and release.strip() != ""
    off = getattr(client, "clock_offset", None) if client is not None else None
    server_offset = off if _finite(off) else 0
    if not has_release or release_has_passed(release, server_offset):
        why = (
            f"release time {release.strip()} IST has passed"
            if has_release
            else "server did not report a quota release time"
        )
        quota = quota_count_of(summary)
        if quota >= count:
            ok(f"Remaining Time N/A ({why}); Available Quota {_fmt_num(quota)} (need {count}). Booking now.")
            ok("Quota is available; will fire /dms/continue immediately.")
            release = None
        else:
            if has_release and is_quota_sold_out_summary(summary, count):
                ok(
                    f"WARNING: Today's released quota appears exhausted (success={_js_str(summary.get('success'))}, "
                    f"released={_js_str(summary.get('released'))}, pending={_js_str(summary.get('pending'))}, "
                    f"quotaCount={_fmt_num(quota)}, release={release.strip()} IST passed)."
                )
                if config and config.get("stop_when_sold_out") is True:
                    raise BookingError(
                        f"Today's SRIVANI quota is already sold out (success={_js_str(summary.get('success'))}/"
                        f"{_js_str(summary.get('released'))}, pending=0). "
                        "Start before quotaReleaseTime on the next booking day."
                    )
            ok(
                f"Remaining Time N/A ({why}); Available Quota {_fmt_num(quota)} (need {count}). "
                f"Waiting for the Remaining Time to start or quota to open (until {quota_wait_until(config)} IST, "
                "then booking)."
            )
            release = await wait_for_release_or_quota(client, payload, config, ist_date_string())
            if release is None:
                succ = summary.get("success")
                ok(
                    f"Note: initial quota summary showed quotaCount={_fmt_num(quota)} "
                    f"(success={'N/A' if succ is None else _js_str(succ)}); "
                    'if today\'s quota is sold out, TTD will reject with "quota exceeded".'
                )

    step("[prep 4/8] Trusts and sub-trusts (/eDonation/trustsandsubtrusts)...")
    trusts = await client.call("POST", "/eDonation/trustsandsubtrusts")
    ok("Trust list fetched.")

    step(f"[prep 5/8] Donation entitlement (/dms/getnoOfPersons/{donation})...")
    entitled = None
    for attempt in range(1, 11):
        persons = object_response(await client.call("POST", f"/dms/getnoOfPersons/{donation}"), "pilgrim count")
        raw = persons.get("NoOfPersons")
        if raw == "null" or raw is None:
            ok(f"Donation entitlement not yet published by TTD (attempt {attempt}/10); retrying in 2s...")
            await asyncio.sleep(2)
            continue
        entitled = integer(raw, "server NoOfPersons", 1)
        break
    if entitled is None:
        raise BookingError(
            "TTD did not publish donation entitlement after 10 attempts. Try again closer to quota release time."
        )
    if entitled != count:
        raise BookingError("The donation entitlement does not match the configured pilgrim count.")
    ok(f"Donation entitles {entitled} person(s); requested {count}.")

    step("[prep 6/8] Validate amount (/dms/validateAmount)...")
    amt_result = await client.call("POST", "/dms/validateAmount", {"amount": str(donation)})
    if amt_result is not None:
        raise BookingError("Amount validation changed: expected the captured empty response. Review before proceeding.")
    ok("Amount accepted.")

    step("[prep 7/8] Link status (/common/getlinkstatus)...")
    await client.call("POST", "/common/getlinkstatus")
    ok("Link status fetched.")

    bank = await resolve_bank(config, client, step_prefix="[prep 8/8] ")

    payment_fields_value = None
    if config.get("initiate_payment") is not False:
        payment_fields_value = payment_fields(profile, trusts, payload, config, bank)
        ok(f"{bank['paymentGatewayName']} payment profile, trust and total checked before booking.")

    def client_offset() -> float:
        o = getattr(client, "clock_offset", None) if client is not None else None
        return o if _finite(o) else 0.0

    if use_ntp:
        server = ntp_server or DEFAULT_NTP_SERVER
        step(f"Measuring clock offset via NTP ({server})...")
        try:
            offset = await ntp_offset(server, 5000)
            ok(f"NTP clock offset {format_signed_ms(offset)} (read-only; system clock unchanged).")
        except asyncio.CancelledError:
            raise
        except Exception as err:  # noqa: BLE001
            ok(f"NTP query failed ({err}); falling back to the TTD Date-header offset.")
            offset = client_offset()
            ok(f"Using offset {format_signed_ms(offset)}.")
    else:
        step(f"Measuring clock offset against TTD booking server ({urlsplit(ttd_http.BASE).netloc})...")
        offset = client_offset()
        samples = getattr(client, "clock_offset_samples", 0) if client is not None else 0
        samples = samples if isinstance(samples, int) else 0
        unc_ms = getattr(client, "clock_offset_uncertainty_ms", None) if client is not None else None
        unc = f" (\u00b1{unc_ms} ms)" if _finite(unc_ms) else ""
        detail = f" from {samples} HTTP Date response(s){unc}" if samples > 0 else ""
        ok(f"TTD server clock offset {format_signed_ms(offset)}{detail} (read-only; system clock unchanged).")

    step("Preparation complete. Only /dms/continue and booking remain after the timer.")
    return {
        "release": None if release is None else release.strip(),
        "offset": offset,
        "bank": bank,
        "paymentFields": payment_fields_value,
        "profile": profile,
        "trusts": trusts,
    }


# ---------------------------------------------------------------------------
# Read-only --check and --when modes
# ---------------------------------------------------------------------------


def _ist_now_parts() -> tuple[int, int, int]:
    d = now_ist()
    return d.hour, d.minute, d.second


async def check_live(client: Any, config: dict[str, Any], payload: dict[str, Any]) -> dict[str, Any]:
    count = int(payload["noOfPersons"])

    step("Verifying userId resolved from login...")
    if not payload.get("userId"):
        raise BookingError("No userId resolved from login. Cannot run live checks.")
    ok(f"userId {payload['userId']}")

    step("Fetching account profile (/common/getUserDetail)...")
    profile = object_response(await client.call("POST", f"/common/getUserDetail/{payload['userId']}"), "profile")
    if _js_str(profile.get("userId")) != str(payload["userId"]):
        raise BookingError("Authenticated account does not match the logged-in user_id.")
    ok("Profile matches the authenticated account.")

    step("Fetching SRIVANI current-day quota summary (/dms/darshansummarySrivaniCurrentDay)...")
    summary = object_response(await client.call("POST", "/dms/darshansummarySrivaniCurrentDay"), "quota")
    print_quota_snapshot(summary, payload.get("darshanDate"))

    step("Checking quota release time...")
    release = summary.get("quotaReleaseTime")
    if not isinstance(release, str):
        raise BookingError("No quota release time in the server response.")
    if not re.fullmatch(r"\d{2}:\d{2}:\d{2}", release.strip()):
        raise BookingError("Unexpected quota release time format.")
    h, mi, s = _ist_now_parts()
    now_secs = h * 3600 + mi * 60 + s
    rh, rm, rs = (int(x) for x in release.strip().split(":"))
    release_secs = rh * 3600 + rm * 60 + rs
    ok(f"Release time {release.strip()}; now {h:02d}:{mi:02d}:{s:02d} IST.")
    if now_secs < release_secs:
        raise BookingError("The reported quota release time has not arrived. No booking submitted.")

    step("Validating donation against server min/max...")
    donation = payload["donationAmount"]
    lower = integer(summary.get("minAmount"), "server minAmount", 1)
    upper = integer(summary.get("maxAmount"), "server maxAmount", 1)
    ok(f"Donation INR {donation}; allowed range INR {lower}-{upper}.")
    if donation < lower or donation > upper:
        raise BookingError("Donation is outside the current server minimum/maximum.")

    step("Confirming live darshan price...")
    live_price = integer(summary.get("darshanAmount"), "server darshanAmount", 1)
    ok(f"Server price INR {live_price}/person x {count} = INR {live_price * count}; config INR {payload['darshanAmount']}.")
    if live_price * count != payload["darshanAmount"]:
        raise BookingError("Darshan price changed. Review the live portal and update the configuration.")

    step(f"Checking donation entitlement (/dms/getnoOfPersons/{donation})...")
    entitled = None
    for attempt in range(1, 11):
        persons = object_response(await client.call("POST", f"/dms/getnoOfPersons/{donation}"), "pilgrim count")
        raw = persons.get("NoOfPersons")
        if raw == "null" or raw is None:
            ok(f"Donation entitlement not yet published by TTD (attempt {attempt}/10); retrying in 2s...")
            await asyncio.sleep(2)
            continue
        entitled = integer(raw, "server NoOfPersons", 1)
        break
    if entitled is None:
        raise BookingError("TTD did not publish donation entitlement after 10 attempts.")
    ok(f"Donation entitles {entitled} person(s); requested {count}.")
    if entitled != count:
        raise BookingError("The donation entitlement does not match the configured pilgrim count.")

    step("Validating amount (/dms/validateAmount)...")
    amt_result = await client.call("POST", "/dms/validateAmount", {"amount": str(donation)})
    if amt_result is not None:
        raise BookingError("Amount validation changed: expected the captured empty response. Review before proceeding.")
    ok("Amount accepted.")

    bank = await resolve_bank(config, client)
    step("All live prerequisites passed.")
    return bank


async def report_release(client: Any, payload: dict[str, Any]) -> None:
    count = int(payload["noOfPersons"])
    step("Fetching SRIVANI current-day quota summary (/dms/darshansummarySrivaniCurrentDay)...")
    summary = object_response(await client.call("POST", "/dms/darshansummarySrivaniCurrentDay"), "quota")

    quota = summary.get("quotaCount")
    release = summary.get("quotaReleaseTime")
    ok(f"Current server quotaCount={_js_str(quota) if quota is not None else 'undefined'}; you requested {count} pilgrim(s).")

    if not release or not isinstance(release, str) or not release.strip():
        ok("Server did not report a quotaReleaseTime for today.")
        step("Done (read-only).")
        return
    ok(f"Server-reported quota release time: {release.strip()} IST.")

    if not re.fullmatch(r"\d{2}:\d{2}:\d{2}", release.strip()):
        ok("Release time format was unexpected; showing raw value only.")
        step("Done (read-only).")
        return

    h, mi, s = _ist_now_parts()
    rh, rm, rs = (int(x) for x in release.strip().split(":"))
    diff = rh * 3600 + rm * 60 + rs - (h * 3600 + mi * 60 + s)
    now_str = f"{h:02d}:{mi:02d}:{s:02d}"

    if diff > 0:
        ok(
            f"Now {now_str} IST. Quota opens in {diff // 3600:02d}:{(diff % 3600) // 60:02d}:{diff % 60:02d} "
            f"(at {release.strip()} IST)."
        )
        ok(f"Run --submit at or just after {release.strip()} IST today.")
    else:
        ok(f"Now {now_str} IST. The release time {release.strip()} has already passed today.")
        if _is_num(quota) and quota >= count:
            ok("Quota appears open now. You can run --submit.")
        else:
            ok("Release time passed but quotaCount is not sufficient (slots may already be exhausted).")
    step("Done (read-only).")


# ---------------------------------------------------------------------------
# Booking outcome & payment initiation
# ---------------------------------------------------------------------------

_REF_KEYS = frozenset(
    {
        "bookingId", "bookingID", "booking_id", "bookingRefId", "referenceId",
        "referenceNo", "transactionId", "txnId", "orderId", "dmsBookingId",
    }
)


def find_booking_reference(result: Any) -> str | None:
    stack = [result]
    while stack:
        cur = stack.pop()
        if isinstance(cur, dict):
            for k, v in cur.items():
                if (
                    k in _REF_KEYS
                    and not isinstance(v, bool)
                    and isinstance(v, (str, int, float))
                    and _js_str(v).strip()
                ):
                    return _js_str(v).strip()
                if isinstance(v, (dict, list)):
                    stack.append(v)
        elif isinstance(cur, list):
            for v in cur:
                if isinstance(v, (dict, list)):
                    stack.append(v)
    return None


def booking_outcome(data: Any) -> str:
    if not isinstance(data, dict):
        return "unknown"
    order = data.get("orderId")
    accepted = isinstance(order, str) and len(order.strip()) > 0
    message = str(data.get("message") or "").strip().upper()
    rejected = (
        bool(data.get("error") or data.get("errMsg") or data.get("errorMessage"))
        or message in ("FAILED", "FAILURE", "ERROR")
        or data.get("success") is False
    )
    if rejected:
        other_success = bool(message == "SUCCESS" or data.get("success") is True or find_booking_reference(data))
        return "unknown" if accepted or other_success else "failed"
    return "success" if accepted else "unknown"


_NAME_KEYS = ("piligrimName", "pilgrimName", "name", "PILIGRIM_NAME", "piligrimname")


def _looks_like_pilgrims(v: Any) -> bool:
    return (
        isinstance(v, list)
        and len(v) > 0
        and all(isinstance(x, dict) for x in v)
        and any(k in _NAME_KEYS for k in v[0])
    )


def find_pilgrim_list(data: Any) -> list[dict[str, Any]] | None:
    if _looks_like_pilgrims(data):
        return data
    stack = [data]
    while stack:
        cur = stack.pop()
        if isinstance(cur, dict):
            for v in cur.values():
                if _looks_like_pilgrims(v):
                    return v
                if isinstance(v, (dict, list)):
                    stack.append(v)
        elif isinstance(cur, list):
            for v in cur:
                if isinstance(v, (dict, list)):
                    stack.append(v)
    return None


def print_confirmed_pilgrims(result: Any, reveal_aadhaar: bool = False) -> None:
    people = find_pilgrim_list(result)
    if not people:
        _out(
            "Server response did not contain a recognizable pilgrim list.\n"
            "Review the BOOKING RESPONSE printed above for the exact fields TTD returned.\n"
        )
        return
    gender_label = {"M": "Male", "F": "Female"}

    def first(d: dict[str, Any], *keys: str) -> str:
        for k in keys:
            if k in d and d[k] is not None and d[k] != "":
                return _js_str(d[k])
        return ""

    lines = [f"Pilgrims confirmed by the server ({len(people)}):", *_table_header()]
    for i, p in enumerate(people):
        name = first(p, "piligrimName", "pilgrimName", "name")
        age = first(p, "piligrimAge", "pilgrimAge", "age")
        g = first(p, "piligrimGender", "pilgrimGender", "gender")
        gender = gender_label.get(g) or g
        pt = p.get("piligrimIdProofType")
        if pt is None:
            pt = p.get("idProofType", "")
        proof = ID_PROOF_LABELS.get(pt) or (_js_str(pt) if pt is not None and pt != "" else "")
        id_num = first(p, "idProofNumber", "piligrimIdProofNumber", "aadhaar")
        shown = id_num if reveal_aadhaar else mask_id(id_num)
        lines.append(f"  {i + 1:<2} {name:<24} {age:>3}  {gender:<7} {proof:<10} {shown:<12}")
    _out("\n".join(lines) + "\n")


def open_in_system_browser(url: Any) -> bool:
    if not isinstance(url, str) or not url.strip():
        return False
    try:
        if sys.platform == "win32":
            os.startfile(url)  # type: ignore[attr-defined]  # noqa: S606
        else:
            command = ["open", url] if sys.platform == "darwin" else ["xdg-open", url]
            subprocess.Popen(  # noqa: S603
                command,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
        return True
    except Exception as err:  # noqa: BLE001
        ok(f"Could not launch the system browser ({err}). Open the paymentUrl saved in the payment file manually.")
        return False


def _client_http(client: Any) -> Any:
    """The shared keep-alive httpx client (None when a transport is injected)."""
    if getattr(client, "transport", None) is not None:
        return None
    getter = getattr(client, "_http_client", None)
    return getter() if callable(getter) else None


async def initiate_payment(
    client: Any,
    config: dict[str, Any],
    bank: dict[str, Any],
    booking_result: dict[str, Any],
    payment_file: str,
    nonce: str,
    fields: dict[str, Any] | None,
    capture: Any = None,
) -> dict[str, Any] | None:
    if config.get("initiate_payment") is False:
        step("Automatic payment initiation disabled. Continue via your TTD account.")
        return None
    gateway = bank["paymentGatewayName"]
    expected_id = integer(bank.get("pgId"), "selected payment gateway ID", 1)
    if gateway != configured_gateway(config) or not fields or fields.get("pgId") != str(expected_id):
        raise BookingError("Payment prerequisites do not match the selected gateway.")
    if booking_outcome(booking_result) != "success":
        raise UncertainResult("No unambiguous orderId; payment was not initiated.")

    order_id = booking_result["orderId"].strip()
    body = {**fields, "orderId": order_id}
    record = {
        "created_at": now_ist_iso(),
        "orderId": order_id,
        "state": "payment_initiation_may_have_been_sent",
        "paymentGatewayName": gateway,
        "amount": fields["amount"],
        "currency": "INR",
    }
    create_private_json(payment_file, record)

    if uses_razorpay(bank):
        try:
            razorpay_body(fields, order_id)
        except PaymentUncertain as err:
            raise UncertainResult(str(err)) from None
        except PaymentError as err:
            raise BookingError(str(err)) from None
        step(
            f"Preparing {gateway} (Razorpay) checkout; the script will POST "
            f"{RAZORPAY_PAYMENT_PATH} after the guard is written, then open "
            "the Razorpay payment page in your browser."
        )
        pay = {**record, "state": "checkout_ready_payment_unverified"}
        try:
            replace_private_json(payment_file, pay)
            ok(f"Private Razorpay payment guard saved to {payment_file}.")
        except Exception:  # noqa: BLE001
            ok("Could not update the payment guard; the original guard is retained.")
        return pay

    step(f"Initiating {gateway} checkout (POST {WLPG_PAYMENT_PATH})...")
    try:
        url = await initiate(
            client.token,
            nonce,
            body,
            50,
            cookie_jar=getattr(client, "cookie_jar", None),
            transport=getattr(client, "transport", None),
            capture=capture,
            http_client=_client_http(client),
        )
    except asyncio.CancelledError:
        raise
    except Exception as err:  # noqa: BLE001
        raise UncertainResult(str(err)) from None

    pay = {**record, "state": "checkout_ready_payment_unverified", "paymentUrl": url}
    try:
        replace_private_json(payment_file, pay)
        ok(f"Private checkout redirect saved to {payment_file}.")
    except Exception:  # noqa: BLE001
        ok("Could not save the checkout URL; the original payment guard is retained.")
    return pay


def print_payment_handoff(pay: dict[str, Any] | None) -> None:
    if pay:
        _out(
            f"Order created: {pay['orderId']}. {pay['paymentGatewayName']} checkout is ready; "
            "payment is NOT confirmed.\n"
            "The token-bearing checkout URL is kept in the private payment file, not printed.\n"
        )
    else:
        _out(f"Review the existing order in your TTD account: {ttd_http.BASE}/#/devotee-dashboard/dashboard\n")


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def save_payment_observation(payment_file: str, pay: dict[str, Any], observation: dict[str, Any]) -> bool:
    updated = {**pay, **observation, "updated_at": _iso_now()}
    try:
        replace_private_json(payment_file, updated)
    except Exception:  # noqa: BLE001
        return False
    pay.update(updated)
    state = observation.get("state")
    confirmation = observation.get("confirmation") if isinstance(observation.get("confirmation"), dict) else {}
    gateway = confirmation.get("gateway") or pay.get("paymentGatewayName") or "The gateway"
    if state == "payment_completion_observed":
        _out(
            f"{gateway} payment success and the matching TTD acknowledgement were observed. "
            "Check your darshan receipt in TTD history.\n"
        )
    elif state == "gateway_success_ttd_unverified":
        _out(f"{gateway} reported payment success. Waiting for the matching TTD acknowledgement.\n")
    elif state == "payment_confirmation_conflict":
        _out(
            "Payment evidence contains conflicting transaction identities. "
            "Review the order in TTD history before taking further action.\n"
        )
    return True


# ---------------------------------------------------------------------------
# Full submission lifecycle (submit / submit_once)
# ---------------------------------------------------------------------------


async def submit(
    config: dict[str, Any],
    client: Any,
    attempt_file: str,
    payment_file: str,
    payload: dict[str, Any],
    *,
    reveal_aadhaar: bool = False,
    use_ntp: bool = False,
    ntp_server: str | None = None,
    force: bool = False,
    lead_ms: Any = DEFAULT_CONTINUE_LEAD_MS,
    quota_refresh: bool = True,
    quota_refresh_seconds: Any = DEFAULT_QUOTA_REFRESH_SECONDS,
    capture: Any = None,
) -> None:
    configured_gateway(config)

    release = submission_file_lock(attempt_file, payment_file)
    try:
        prepare_submission_files(attempt_file, payment_file, force=force)
        try:
            await submit_once(
                config, client, attempt_file, payment_file, payload,
                reveal_aadhaar=reveal_aadhaar, use_ntp=use_ntp, ntp_server=ntp_server,
                lead_ms=lead_ms, quota_refresh=quota_refresh,
                quota_refresh_seconds=quota_refresh_seconds, capture=capture,
            )
        except PaymentUncertain as err:
            raise UncertainResult(str(err)) from None
        except PaymentError as err:
            raise BookingError(str(err)) from None
    finally:
        release()


_RACER_PATTERN = re.compile(r"racer (\d+):.*?TTD response:\s*(.+?)(?=\n\s*racer |\s*\Z)", re.S)


def _print_rate_limit(msg: str) -> None:
    _out("---------------------------------------------------------------\n\n")
    _out("TTD RATE LIMIT RESPONSE (srivani-response):\n\n")
    found = False
    for match in _RACER_PATTERN.finditer(msg):
        found = True
        _out(f"Racer {match.group(1)}:\n")
        raw = match.group(2).strip()
        try:
            _out(f"{json.dumps(json.loads(raw), indent=2, ensure_ascii=False)}\n\n")
        except ValueError:
            _out(f"{raw}\n\n")
    if not found:
        _out(f"{msg}\n")
    _out("---------------------------------------------------------------\n")


async def submit_once(
    config: dict[str, Any],
    client: Any,
    attempt_file: str,
    payment_file: str,
    payload: dict[str, Any],
    *,
    reveal_aadhaar: bool = False,
    use_ntp: bool = False,
    ntp_server: str | None = None,
    lead_ms: Any = DEFAULT_CONTINUE_LEAD_MS,
    quota_refresh: bool = True,
    quota_refresh_seconds: Any = DEFAULT_QUOTA_REFRESH_SECONDS,
    capture: Any = None,
) -> None:
    validate_declarations(config)

    # Phase 1: 8 preparation calls + clock offset measurement
    prep = await prep_before_release(config, client, payload, use_ntp=use_ntp, ntp_server=ntp_server)
    release, offset, bank, payment_fields_value = prep["release"], prep["offset"], prep["bank"], prep["paymentFields"]

    race_count = integer(
        config["continue_race_count"] if "continue_race_count" in config else DEFAULT_CONTINUE_RACE_COUNT,
        "continue_race_count",
        1,
    )

    def _race_timeout() -> float:
        v = config.get("continue_timeout_seconds")
        if v is None:
            return DEFAULT_CONTINUE_TIMEOUT_SECONDS
        try:
            n = float(v)
        except (TypeError, ValueError):
            return DEFAULT_CONTINUE_TIMEOUT_SECONDS
        return n if math.isfinite(n) and n >= 0 else DEFAULT_CONTINUE_TIMEOUT_SECONDS

    race_timeout = _race_timeout()
    cfg_grace = config.get("continue_retry_grace_seconds")
    retry_grace_seconds = cfg_grace if _finite(cfg_grace) and cfg_grace >= 0 else 8.0

    def resolved_offset() -> float:
        live = getattr(client, "clock_offset", None) if client is not None else None
        return live if (not use_ntp and _finite(live)) else offset

    def server_now() -> float:
        return time.time() + resolved_offset()

    parallel = config.get("continue_parallel") is not False
    resolved_lead_ms = lead_ms if _finite(lead_ms) and lead_ms >= 0 else DEFAULT_CONTINUE_LEAD_MS
    lead_seconds = resolved_lead_ms / 1000

    state: dict[str, Any] = {"fingerprint": None, "guard": False, "slot_logged": False}

    def ensure_attempt_guard() -> None:
        if state["guard"]:
            return
        canonical = {k: payload[k] for k in sorted(payload)}
        state["fingerprint"] = hashlib.sha256(
            json.dumps(canonical, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        ).hexdigest()
        create_private_json(
            attempt_file,
            {
                "created_at": now_ist_iso(),
                "payload_sha256": state["fingerprint"],
                "state": "submission_may_have_been_sent_check_response_and_TTD_history",
            },
        )
        state["guard"] = True

    def reset_attempt_guard() -> None:
        if state["fingerprint"]:
            reset_unsent_attempt_marker(attempt_file, state["fingerprint"])

    def slot_message() -> str:
        source = "cached from quota summary" if _is_dynamic_slot(payload) else "fixed"
        return f"Reporting Time (slotName) {source}: {payload['slotName']} \u2014 not delaying /dms/continue."

    def pre_fire_hook() -> None:
        if payload.get("slotName"):
            ok(slot_message())
            state["slot_logged"] = True
        else:
            payload["slotName"] = None
        ensure_attempt_guard()

    # Phase 2: countdown (default 120 s quota refresh & default 10 ms lead time)
    if release:
        await wait_for_release(
            release, offset, payload, client, resolved_lead_ms, quota_refresh, quota_refresh_seconds,
            pre_fire_hook, None if use_ntp else resolved_offset,
        )
    else:
        ok("No release time to wait for; quota already available \u2014 booking immediately.")

    # Phase 3: /dms/continue race -> single booking POST
    if payload.get("slotName"):
        if not state["slot_logged"]:
            ok(slot_message())
    else:
        payload["slotName"] = None
        ok("Reporting Time (slotName) unset (null); proceeding directly to /dms/continue.")

    current_offset = resolved_offset()
    release_deadline = release_instant_server_clock(release, current_offset, retry_grace_seconds)
    start_deadline = server_now() + retry_grace_seconds
    retry_deadline = max(release_deadline, start_deadline) if math.isfinite(release_deadline) else start_deadline
    release_instant = release_instant_server_clock(release, current_offset, 0)
    spread_to = release_instant if math.isfinite(release_instant) else None
    spread_from = None if spread_to is None else spread_to - lead_seconds

    ensure_attempt_guard()

    try:
        cont_result = await client.continue_nonce_race(
            count=race_count,
            per_request_timeout=race_timeout,
            retry_deadline=retry_deadline if math.isfinite(retry_deadline) else None,
            server_now=server_now,
            parallel=parallel,
            spread_from=spread_from,
            spread_to=spread_to,
        )
    except asyncio.CancelledError:
        raise
    except Exception as err:  # noqa: BLE001
        msg = str(err)
        if "too many hits" in msg.lower():
            _print_rate_limit(msg)
        reset_attempt_guard()
        raise

    nonce = cont_result.get("paymentNonce") if isinstance(cont_result, dict) else None
    if not isinstance(cont_result, dict) or cont_result.get("message") != "SUCCESS" or not isinstance(nonce, str) or not nonce:
        reset_attempt_guard()
        _out("---------------------------------------------------------------\n\n")
        _out("CONTINUE RESPONSE (dms/continue):\n\n")
        try:
            _out(f"{json.dumps(cont_result, indent=2, ensure_ascii=False)}\n\n")
        except (TypeError, ValueError):
            _out(f"{cont_result}\n\n")
        _out("---------------------------------------------------------------\n")
        ttd_msg = str(cont_result["message"]) if isinstance(cont_result, dict) and cont_result.get("message") else ""
        raise BookingError(
            "Continue did not return SUCCESS and a fresh paymentNonce."
            + (f" TTD response message: {ttd_msg}." if ttd_msg else "")
        )

    published_instant = release_instant_server_clock(release, resolved_offset(), 0)
    gap_ms = _js_round((server_now() - published_instant) * 1000) if math.isfinite(published_instant) else None
    nonce_at_ms = getattr(client, "nonce_received_at", None)
    nonce_at_ms = nonce_at_ms if _finite(nonce_at_ms) else time.perf_counter() * 1000

    # Single, never-retried booking POST on the already-warm connection.
    booking_task = asyncio.ensure_future(client.call("POST", BOOKING_PATH, payload, nonce))
    await asyncio.sleep(0)  # let the request leave before measuring
    ok(f"Booking POST sent {time.perf_counter() * 1000 - nonce_at_ms:.2f} ms after the nonce arrived.")
    if gap_ms is not None:
        if gap_ms < 0:
            when = f"{-gap_ms} ms EARLY (backend opened before the published time)"
        elif gap_ms > 0:
            when = f"{gap_ms} ms late"
        else:
            when = "exactly on time"
        ok(
            f"Quota-open gap: /dms/continue first succeeded {when} vs published "
            f"{release} IST (release {'+' if gap_ms >= 0 else ''}{gap_ms} ms, TTD clock; "
            "measured after the response, so it includes ~1 network RTT \u2014 the true "
            "open is a bit earlier than shown). Tune continue_lead_ms from this over several runs."
        )

    result = await booking_task
    ok(f"Booking response received; attempt marker: {attempt_file}.")
    _out("---------------------------------------------------------------\n\n")
    _out("BOOKING RESPONSE (srivani-response):\n\n")
    _out(f"{json.dumps(result, indent=2, ensure_ascii=False)}\n\n")
    _out("---------------------------------------------------------------\n")

    resp_text = json.dumps(result or {}, ensure_ascii=False, separators=(",", ":")).lower()
    if "mandatory" in resp_text or "invalid input" in resp_text or "missing" in resp_text:
        problems = diagnose_booking_payload(payload)
        _out("\nPAYLOAD FIELD CHECK (what we sent):\n\n")
        if problems:
            for p in problems:
                _out(f"  \u2717 {p}\n")
        else:
            _out("  All mandatory fields are present and well-formed on our side.\n")
            _out("  TTD rejected it anyway \u2014 likely an expired nonce/session or a\n")
            _out("  server-side value (slotId / channelTypeId / darshanTypeId) TTD no longer accepts.\n")
        _out("\n---------------------------------------------------------------\n")

    outcome = booking_outcome(result)
    record: dict[str, Any] = {"created_at": now_ist_iso(), "state": outcome}
    if outcome == "success":
        record["orderId"] = result["orderId"].strip()
    try:
        replace_private_json(attempt_file, record)
    except Exception:  # noqa: BLE001
        ok("Could not update booking outcome; the original attempt guard is retained.")

    if outcome == "unknown":
        raise UncertainResult(
            "Booking response did not establish a usable orderId. Check TTD history; payment was not initiated."
        )
    if outcome == "failed":
        archive_terminal_outcome(attempt_file, payment_file)
        raise BookingError("TTD rejected the booking; payment was not initiated. Review the response above.")

    _out(f"Order ID: {result['orderId'].strip()}\n")
    step("Reading pilgrim details confirmed by the server...")
    print_confirmed_pilgrims(result, reveal_aadhaar)
    _out("Booking request accepted by TTD. Payment is NOT yet done.\n")

    # Phase 4: payment handoff & passive browser observation
    razorpay = uses_razorpay(bank)

    async def continue_pay(browser: Any = None) -> dict[str, Any] | None:
        pay = await initiate_payment(
            client, config, bank, result, payment_file, nonce, payment_fields_value, capture
        )
        print_payment_handoff(pay)
        if pay and browser is not None:
            def on_update(obs: dict[str, Any]) -> bool:
                return save_payment_observation(payment_file, pay, obs)

            if razorpay:
                observation = await browser.run(
                    client.token,
                    nonce,
                    order_id=pay["orderId"],
                    amount=pay["amount"],
                    fields=payment_fields_value,
                    capture=capture,
                    on_update=on_update,
                    transport=getattr(client, "transport", None),
                    cookie_jar=getattr(client, "cookie_jar", None),
                    http_client=_client_http(client),
                )
            else:
                observation = await browser.open(
                    pay["paymentUrl"],
                    client.token,
                    nonce,
                    {"order_id": pay["orderId"], "amount": pay["amount"]},
                    on_update,
                    capture,
                )
            if isinstance(observation, dict):
                return {**pay, **observation}
        elif pay and pay.get("paymentUrl"):
            if open_in_system_browser(pay["paymentUrl"]):
                ok(f"Opening checkout in your default browser for order {pay['orderId']}.")
            _out(
                "Checkout opened in your default browser. Complete payment there. "
                "The paymentUrl is also saved in the payment file if you need to reopen it.\n"
            )
            _out("Do not rerun --submit to reopen payment; review the existing order on TTD.\n")
        elif pay:
            _out("Browser opening disabled. Completing payment needs the authenticated TTD browser context.\n")
            _out("Do not rerun --submit to reopen payment; review the existing order on TTD.\n")
        return pay

    pay: dict[str, Any] | None
    if config.get("initiate_payment") is not False and config.get("open_payment_page") is not False:
        port = config.get("payment_remote_debugging_port")
        if port is None:
            port = config.get("remote_debugging_port")
        if port is None:
            port = 9333
        step(f"Order created. Opening the browser for {bank['paymentGatewayName']} checkout...")
        try:
            if razorpay:
                from .razorpay_payment import RazorpayCheckoutBrowser

                browser_helper: Any = RazorpayCheckoutBrowser(config.get("payment_browser_channel"), port)
            else:
                from .icici_payment import CheckoutBrowser

                browser_helper = CheckoutBrowser(config.get("payment_browser_channel"), port)
            await browser_helper.start()
            try:
                context = getattr(browser_helper, "context", None)
                jar = getattr(client, "cookie_jar", None)
                if context is not None and hasattr(context, "add_cookies") and jar is not None:
                    items = [
                        {
                            "name": name,
                            "value": value,
                            "domain": ttd_http.TTD_HOST,
                            "path": "/",
                            "httpOnly": False,
                            "secure": True,
                        }
                        for name, value in jar.to_json().items()
                        if isinstance(name, str) and name and isinstance(value, str)
                    ]
                    if items:
                        try:
                            await context.add_cookies(items)
                        except Exception:  # noqa: BLE001 - best-effort
                            pass
                pay = await continue_pay(browser_helper)
            finally:
                await browser_helper.close()
        except asyncio.CancelledError:
            raise
        except (UncertainResult, BookingError, PaymentError):
            raise
        except Exception:  # noqa: BLE001
            pay = await continue_pay()
    else:
        pay = await continue_pay()

    pay_state = pay.get("state") if pay else None
    if pay_state == "payment_completion_observed":
        _out(
            "Payment completion observed. Darshan receipt remains independently unverified; "
            "review it in TTD transaction history.\n"
        )
        archive_terminal_outcome(attempt_file, payment_file)
    elif pay_state == "gateway_success_ttd_unverified":
        _out("Gateway success observed, but TTD acknowledgement was not observed. Check TTD history.\n")
    elif pay_state == "payment_confirmation_conflict":
        _out("Conflicting payment evidence requires review in TTD history. Do not repeat payment/booking.\n")
    else:
        _out("Payment completion was not observed. Finish payment and confirm the order in TTD history.\n")


# ---------------------------------------------------------------------------
# CLI argument parser & entry point
# ---------------------------------------------------------------------------

USAGE_TEXT = (
    "Usage: srivani-book --config <file> [--when|--check|--submit] [options]\n"
    "  --config <file>               Config JSON file (required)\n"
    "  --when                        Read-only: print quota release time\n"
    "  --check                       Check live prerequisites without booking\n"
    "  --submit                      Wait for release, submit once, open checkout\n"
    "  --login-only                  Log in to TTD and save a session for later runs\n"
    "  --logout                      Clear the saved TTD session\n"
    "  --session-keepalive           Ping /dms/darshansummarySrivaniCurrentDay to keep saved session alive\n"
    "  --session-file <path>         Saved session file (default: <logs>/ttd-session.json)\n"
    "  --require-session             Fail instead of logging in when no saved session exists\n"
    "  --browser-login               Log in through running Chrome (CDP) instead of Python\n"
    "  --no-browser-login            Disable automatic CDP browser login fallback on 502/403\n"
    "  --browser-http                Accepted for compatibility; the Python engine always uses its HTTPS transport\n"
    "  --node-http                   Accepted for compatibility (no-op)\n"
    "  --tab <name>                  Google Sheet tab name\n"
    "  --gateway <name>              Override payment_gateway in config\n"
    '  --slot-name "HH:MM AM|PM"     Use fixed reporting time instead of reading slottime\n'
    "  --release-time HH:MM:SS       Override quota_release_time\n"
    "  --attempt-file <path>         Booking attempt marker (default: srivani-attempt.json)\n"
    "  --payment-file <path>         Payment marker (default: srivani-payment.json)\n"
    "  --capture-file <path>         Override API capture path\n"
    "  --no-capture                  Disable API capture\n"
    "  --show-id-proof               Show full ID numbers (--show-aadhaar alias)\n"
    "  --ntp                         Measure clock offset via NTP instead of TTD server\n"
    "  --no-ntp                      Measure clock offset against TTD server (default)\n"
    "  --ntp-server <host>           NTP server host (implies --ntp; default: time.google.com)\n"
    "  --force                       Archive existing attempt/payment markers before run\n"
    "  --lead-ms <ms>                Fire /dms/continue this many ms before release (default: 10)\n"
    "  --no-quota-refresh            Skip the quota snapshot refresh before release\n"
    "  --quota-refresh-seconds <N>   Refresh quota N s before release (1-600, default: 120)\n"
    "  --continue-race-count <N>     Concurrent /dms/continue attempts at release (1-100)\n"
    "  --continue-sequential         Send /dms/continue attempts one at a time across the lead window\n"
    "  --debug                       Log raw network exchanges under logs/debug/ (on by default)\n"
    "  --no-debug                    Disable network debug logging for this run\n"
    "  --debug-file <path>           Custom debug log path ({ts} replaced with run timestamp)\n"
)


def usage(msg: str | None = None) -> None:
    """Print usage to stderr and exit with status 2."""
    if msg:
        sys.stderr.write(f"Error: {msg}\n")
    sys.stderr.write(USAGE_TEXT)
    sys.stderr.flush()
    raise SystemExit(2)


_SLOT_NAME = re.compile(r"^\d{1,2}:\d{2}\s?(AM|PM)$", re.I)


def parse_cli(flags: list[str]) -> SimpleNamespace:
    """Parse engine flags (argv without the program name). Exits 2 with usage on any error."""
    args = SimpleNamespace(
        config=None, when=False, check=False, submit=False, capture_file=None, no_capture=False,
        tab=None, gateway=None, slot_name=None, release_time=None,
        attempt_file=DEFAULT_ATTEMPT_FILE, payment_file=DEFAULT_PAYMENT_FILE,
        show_aadhaar=False, no_ntp=True, ntp_server=None, force=False, lead_ms=None,
        quota_refresh=True, quota_refresh_seconds=None, continue_race_count=None,
        continue_sequential=False, login_only=False, logout=False, session_keepalive=False,
        session_file=None, require_session=False, browser_login=None, browser_http=None,
        debug=True, debug_file=None, help=False,
    )
    i = 0
    ntp_flag: bool | None = None

    def value(flag: str) -> str:
        nonlocal i
        i += 1
        if i >= len(flags):
            usage(f"{flag} requires a value")
        return flags[i]

    while i < len(flags):
        f = flags[i]
        if f in ("--help", "-h"):
            args.help = True
        elif f == "--config":
            args.config = value(f)
        elif f == "--when":
            args.when = True
        elif f == "--check":
            args.check = True
        elif f == "--submit":
            args.submit = True
        elif f == "--login-only":
            args.login_only = True
        elif f == "--logout":
            args.logout = True
        elif f == "--session-keepalive":
            args.session_keepalive = True
        elif f == "--session-file":
            args.session_file = value(f)
        elif f == "--require-session":
            args.require_session = True
        elif f == "--browser-login":
            if args.browser_login is False:
                usage("--browser-login and --no-browser-login are mutually exclusive.")
            args.browser_login = True
        elif f == "--no-browser-login":
            if args.browser_login is True:
                usage("--browser-login and --no-browser-login are mutually exclusive.")
            args.browser_login = False
        elif f == "--browser-http":
            if args.browser_http is False:
                usage("--browser-http and --node-http are mutually exclusive.")
            args.browser_http = True
        elif f == "--node-http":
            if args.browser_http is True:
                usage("--browser-http and --node-http are mutually exclusive.")
            args.browser_http = False
        elif f == "--tab":
            args.tab = value(f)
        elif f == "--slot-name":
            raw = value(f).strip()
            if not _SLOT_NAME.match(raw):
                usage('--slot-name must look like "04:00 PM"')
            normalized = re.sub(r"^(\d):", r"0\1:", raw.upper())
            args.slot_name = re.sub(r"\s?(AM|PM)$", r" \1", normalized)
        elif f == "--gateway":
            args.gateway = value(f)
        elif f == "--release-time":
            args.release_time = value(f)
        elif f == "--attempt-file":
            args.attempt_file = value(f)
        elif f == "--payment-file":
            args.payment_file = value(f)
        elif f == "--capture-file":
            args.capture_file = value(f)
        elif f == "--no-capture":
            args.no_capture = True
        elif f in ("--show-id-proof", "--show-aadhaar"):
            args.show_aadhaar = True
        elif f == "--ntp":
            if ntp_flag is False:
                usage("--ntp and --no-ntp are mutually exclusive.")
            ntp_flag = True
            args.no_ntp = False
        elif f == "--no-ntp":
            if ntp_flag is True:
                usage("--ntp and --no-ntp are mutually exclusive.")
            ntp_flag = False
            args.no_ntp = True
        elif f == "--ntp-server":
            args.ntp_server = value(f)
            if ntp_flag is None:
                args.no_ntp = False
        elif f == "--force":
            args.force = True
        elif f == "--quota-refresh-seconds":
            raw = value(f)
            try:
                n = integer(raw, "quota_refresh_seconds", 1)
            except BookingError:
                usage("--quota-refresh-seconds must be an integer >= 1")
            if n > 600:
                usage("--quota-refresh-seconds must be between 1 and 600")
            args.quota_refresh_seconds = n
        elif f == "--no-quota-refresh":
            args.quota_refresh = False
        elif f == "--lead-ms":
            n = _js_number(value(f))
            if not math.isfinite(n) or n < 0:
                usage("--lead-ms must be a non-negative number of milliseconds")
            args.lead_ms = int(n) if n.is_integer() else n
        elif f == "--continue-sequential":
            args.continue_sequential = True
        elif f == "--continue-race-count":
            raw = value(f)
            try:
                n = integer(raw, "continue_race_count", 1)
            except BookingError:
                usage("--continue-race-count must be an integer >= 1")
            if n > 100:
                usage("--continue-race-count must be between 1 and 100")
            args.continue_race_count = n
        elif f == "--debug":
            args.debug = True
        elif f == "--no-debug":
            args.debug = False
        elif f == "--debug-file":
            args.debug_file = value(f)
        else:
            usage(f"Unknown flag: {f}")
        i += 1

    if args.help:
        usage()

    modes = sum(bool(x) for x in (args.when, args.check, args.submit, args.login_only, args.logout, args.session_keepalive))
    if modes > 1:
        usage("--when, --check, --submit, --login-only, --logout, and --session-keepalive are mutually exclusive.")
    if args.require_session and not args.submit:
        usage("--require-session is only valid with --submit.")
    if args.capture_file and args.no_capture:
        usage("--capture-file and --no-capture are mutually exclusive.")
    if not args.config:
        usage("--config is required.")
    return args


def resolve_browser_http_mode(config: dict[str, Any] | None) -> Any:
    if config and config.get("browser_http") is not None:
        return config["browser_http"]
    return False


BROWSER_HTTP_NOTICE = (
    "browser_http (Chrome HTTP/2) is not supported by the Python engine; using the Python HTTPS transport"
)


async def run(args: SimpleNamespace, state: dict[str, Any]) -> int:
    """Execute one engine run for parsed CLI args. Returns the process exit code."""
    try:
        try:
            config_text = Path(args.config).read_text(encoding="utf-8")
        except OSError as err:
            raise BookingError(f"Could not read config file: {err}") from None
        try:
            config = json.loads(config_text)
        except ValueError as err:
            raise BookingError(f"Config file is not valid JSON: {err}") from None
        if not isinstance(config, dict):
            raise BookingError("Configuration must be a JSON object.")

        if args.gateway is not None:
            config["payment_gateway"] = args.gateway
        if args.release_time is not None:
            config["quota_release_time"] = args.release_time
        if args.continue_race_count is not None:
            config["continue_race_count"] = args.continue_race_count
        if args.continue_sequential:
            config["continue_parallel"] = False
        if args.browser_login is not None:
            config["browser_login"] = args.browser_login
        if args.browser_http is not None:
            config["browser_http"] = args.browser_http

        if resolve_browser_http_mode(config) not in (False, None, 0, ""):
            step(BROWSER_HTTP_NOTICE)

        session_file = resolve_session_file(args.session_file)

        if args.logout:
            if not clear_session_file(session_file):
                raise BookingError("Could not remove the saved TTD session file.")
            ok("Logged out. Saved TTD session cleared.")
            return 0

        if args.login_only:
            login_user = (os.environ.get("TTD_USERNAME") or config.get("username") or "").strip()
            step(f"Logging in as {login_user or '(prompt)'} (POST /v1/authenticate)...")
            login_cookies = CookieJar()

            def on_username(u: str) -> None:
                nonlocal login_user
                login_user = u

            token, login_user_id = await login(config, cookie_jar=login_cookies, on_username=on_username)
            write_session_file(
                session_file, login_user, login_user_id, token, login_cookies.to_json()
            )
            ok(f"Login OK. Authenticated as userId {login_user_id}.")
            ok(f"TTD session saved for {login_user or login_user_id}.")
            return 0

        if args.session_keepalive:
            saved = read_session_file(session_file)
            if not saved:
                ok("No saved TTD session; nothing to keep alive.")
                return 0
            jar = CookieJar(saved.get("cookies"))
            ka_client = Client(saved["token"], cookie_jar=jar)
            state["client"] = ka_client
            try:
                summary = await ka_client.call(
                    "POST", "/dms/darshansummarySrivaniCurrentDay", None, None, timeout=15, no_retry=True
                )
                write_session_file(
                    session_file,
                    saved["username"],
                    saved["userId"],
                    saved["token"],
                    ka_client.cookie_jar.to_json(),
                    saved.get("createdAt") or None,
                    _iso_now(),
                )
                quota = summary.get("quotaCount") if isinstance(summary, dict) and summary.get("quotaCount") is not None else "N/A"
                rel = summary.get("quotaReleaseTime") if isinstance(summary, dict) and summary.get("quotaReleaseTime") else "N/A"
                ok(f"TTD session keep-alive OK for {saved['username']} (quotaCount={_js_str(quota)}, release={rel}).")
                return 0
            except asyncio.CancelledError:
                raise
            except Exception as err:  # noqa: BLE001
                if is_session_rejected_error(err):
                    sys.stderr.write(f"SESSION_REJECTED: {err}\n")
                    return 4
                sys.stderr.write(f"KEEPALIVE_TRANSIENT: {err}\n")
                return 1

        # Load Google Sheet CSV if configured
        sheet_url = sheet_source.resolve_tab_url(config, args.tab)
        if sheet_url:
            step("Loading booking data from the configured Google Sheet (CSV)...")
            try:
                sheet_timeout = integer(
                    30 if config.get("api_timeout_seconds") is None else config["api_timeout_seconds"],
                    "Sheet API timeout in seconds",
                    1,
                )
            except BookingError:
                sheet_timeout = 30
            sheet = await sheet_source.load_sheet(sheet_url, timeout=sheet_timeout)
            config["pilgrims"] = sheet["pilgrims"]
            for key in ("username", "password", "upi_vpa"):
                if sheet.get(key):
                    config[key] = sheet[key]
            if args.gateway is None and sheet.get("payment_gateway"):
                config["payment_gateway"] = sheet["payment_gateway"]
            ok(f"Loaded {len(config['pilgrims'])} pilgrim(s) from the sheet.")

        payload = validate_config(config)
        if args.slot_name:
            payload["slotName"] = args.slot_name
        _out(
            f"{payload['darshanDate']}: {payload['noOfPersons']} pilgrims; "
            f"slot {_js_str(payload['slotName'])} (id={payload['slotId']}); "
            f"donation INR {payload['donationAmount']}; "
            f"Darshan INR {payload['darshanAmount']}; total INR {payload['totalAmount']}.\n"
        )
        if payload["slotName"]:
            ok(f"Reporting Time (slotName) fixed: {payload['slotName']} \u2014 will not read from the website.")
        else:
            ok("Reporting Time (slotName) Auto \u2014 will read slottime from the website.")
        print_pilgrims(payload, args.show_aadhaar)

        if not args.when and not args.check and not args.submit:
            _out(
                ("Sheet preview only. No booking/payment requests sent. " if sheet_url
                 else "Offline preview only. No requests sent. ")
                + "Use --when for the quota release time, "
                "--check for live prerequisites, or --submit for one attempt.\n"
            )
            return 0

        if args.submit:
            for output in (args.attempt_file, args.payment_file):
                directory = os.path.dirname(os.path.abspath(output))
                if not os.path.exists(directory):
                    raise BookingError(f"Output directory does not exist: {directory}")

        if not args.no_capture:
            if args.capture_file:
                capture_path = os.path.abspath(args.capture_file)
                capture_dir = os.path.dirname(capture_path)
            else:
                capture_dir = str(log_root() / "payment-api-captures")
                capture_path = os.path.join(capture_dir, f"payment-api-capture-{int(time.time() * 1000)}.json")
            os.makedirs(capture_dir, exist_ok=True)
            try:
                state["capture"] = RunCapture(capture_path)
            except Exception as err:  # noqa: BLE001
                ok(f"Could not reserve capture file ({err}); capture disabled.")
                state["capture"] = None
        capture = state.get("capture")

        saved_session = read_session_file(session_file)
        expected_username = (os.environ.get("TTD_USERNAME") or config.get("username") or "").strip()
        session_cookies = CookieJar(saved_session.get("cookies") if saved_session else None)

        login_clock_sample: dict[str, Any] | None = None
        if saved_session:
            if (
                expected_username
                and saved_session.get("username")
                and saved_session["username"].lower() != expected_username.lower()
            ):
                raise BookingError(
                    f"Saved TTD session is for {saved_session['username']}. Log in as {expected_username} first."
                )
            token = saved_session["token"]
            login_user_id = saved_session["userId"]
            ok(f"Using saved TTD session for {saved_session['username']} (userId {login_user_id}).")
        elif args.require_session:
            raise BookingError("No saved TTD session. Log in before starting.")
        else:
            step(
                f"Logging in as {config.get('username') or os.environ.get('TTD_USERNAME') or '(prompt)'} "
                "(POST /v1/authenticate)..."
            )
            samples: list[dict[str, Any]] = []
            token, login_user_id = await login(
                config, cookie_jar=session_cookies, capture=capture, on_clock_sample=samples.append
            )
            login_clock_sample = samples[-1] if samples else None
            ok(f"Login OK. Authenticated as userId {login_user_id}.")

        if payload["userId"] and payload["userId"] != str(login_user_id):
            raise BookingError(
                "Configured user_id does not match the logged-in account. Remove user_id from config or fix it."
            )
        payload["userId"] = str(login_user_id)

        client = Client(token, cookie_jar=session_cookies, capture=capture)
        state["client"] = client
        if login_clock_sample:
            client.record_server_date(
                login_clock_sample["dateHeader"],
                login_clock_sample["t0"],
                login_clock_sample["t1"],
                login_clock_sample["headers"],
            )
        if saved_session:
            issued = _parse_iso_ms(saved_session.get("createdAt"))
            if issued:
                client.session_started_at = issued
            active = _parse_iso_ms(saved_session.get("lastActiveAt") or saved_session.get("createdAt"))
            if active:
                client.last_keep_alive_at = active

        await load_user_context(client, str(login_user_id))

        if args.when:
            await report_release(client, payload)
        elif args.check:
            bank = await check_live(client, config, payload)
            _out(
                f"Live checks passed; {bank['paymentGatewayName']} gateway pgId={bank['pgId']}. "
                "Availability is not a reservation.\n"
            )
        else:
            if args.lead_ms is not None:
                resolved_lead_ms: Any = args.lead_ms
            else:
                cfg = config.get("continue_lead_ms")
                resolved_lead_ms = cfg if _finite(cfg) and cfg >= 0 else DEFAULT_CONTINUE_LEAD_MS
            if args.quota_refresh_seconds is not None:
                resolved_refresh = args.quota_refresh_seconds
            else:
                cfg = config.get("quota_refresh_seconds")
                resolved_refresh = (
                    cfg if isinstance(cfg, int) and not isinstance(cfg, bool) and 1 <= cfg <= 600
                    else DEFAULT_QUOTA_REFRESH_SECONDS
                )
            await submit(
                config, client, args.attempt_file, args.payment_file, payload,
                reveal_aadhaar=args.show_aadhaar,
                use_ntp=not args.no_ntp,
                ntp_server=args.ntp_server or config.get("ntp_server") or None,
                force=args.force,
                lead_ms=resolved_lead_ms,
                quota_refresh=args.quota_refresh,
                quota_refresh_seconds=resolved_refresh,
                capture=capture,
            )
        return 0
    except UncertainResult as err:
        sys.stderr.write(f"UNKNOWN RESULT: {err}\n")
        return 3
    except Exception as err:  # noqa: BLE001 - BookingError, SheetError and anything unexpected
        sys.stderr.write(f"STOPPED: {err}\n")
        return 2


def _parse_iso_ms(value: Any) -> float:
    if not isinstance(value, str) or not value:
        return 0.0
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000
    except ValueError:
        return 0.0


async def _finalize_resources(state: dict[str, Any]) -> None:
    capture = state.get("capture")
    if capture is not None and not state.get("capture_finished"):
        state["capture_finished"] = True
        try:
            capture.finish()
        except Exception:  # noqa: BLE001
            pass
    client = state.get("client")
    if client is not None:
        try:
            await client.aclose()
        except Exception:  # noqa: BLE001
            pass
    close_debug_sync()


def _install_sigint(loop: asyncio.AbstractEventLoop, state: dict[str, Any]) -> None:
    import signal

    async def stop() -> None:
        try:
            await asyncio.wait_for(_finalize_resources(state), 1.5)
        except BaseException:  # noqa: BLE001
            pass
        _hard_exit(130)

    def on_sigint() -> None:
        if state.get("sigint"):
            _hard_exit(130)
        state["sigint"] = True
        sys.stderr.write("\nStopped. If an attempt file exists, check TTD history before another attempt.\n")
        sys.stderr.flush()
        state["stop_task"] = asyncio.ensure_future(stop())

    try:
        loop.add_signal_handler(signal.SIGINT, on_sigint)
    except (NotImplementedError, RuntimeError, ValueError):
        # Windows: asyncio has no add_signal_handler; fall back to signal.signal + wakeup fd.
        signal.signal(signal.SIGINT, lambda *_: loop.call_soon_threadsafe(on_sigint))


def _hard_exit(code: int) -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.flush()
        except Exception:  # noqa: BLE001
            pass
    os._exit(code)


async def amain(args: SimpleNamespace) -> int:
    state: dict[str, Any] = {}
    _install_sigint(asyncio.get_running_loop(), state)

    debug_off = args.debug is False or os.environ.get("DEBUG") in ("0", "false")
    if not debug_off:
        enable_debug(file=args.debug_file or os.environ.get("DEBUG_FILE") or None)

    try:
        return await run(args, state)
    finally:
        await _finalize_resources(state)


def main(argv: list[str] | None = None) -> int:
    from .log import configure_stdio

    configure_stdio()
    args = parse_cli(list(sys.argv[1:] if argv is None else argv))
    return asyncio.run(amain(args))
