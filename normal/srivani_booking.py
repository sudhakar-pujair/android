#!/usr/bin/env python3
"""SRIVANI booking with configured-bank browser checkout from the supplied HAR captures.

Preview is offline. --check reads the live prerequisites. --submit makes ONE
booking request, then initiates the selected checkout once. Payment is completed manually.
Python 3.10+; Playwright is required only for authenticated browser checkout.
"""
from __future__ import annotations

import argparse
from contextlib import ExitStack, contextmanager
from contextvars import ContextVar
import email.utils
import errno
import getpass
import hashlib
import http.client
import io
import json
import math
import os
import socket
import queue
import ssl
import stat
import struct
import sys
import tempfile
import time
from threading import get_ident, Event, Lock, Thread
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import icici_payment
import sheet_source
from collect_payment_api import capture_opener, capture_run

BASE = "https://tirupatibalaji.ap.gov.in"
AUTH_PATH = "/v1/authenticate"
IST = timezone(timedelta(hours=5, minutes=30))
MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
BOOKING_PATH = "/dms/srivaniCurrentDayDarshanBooking"
# Upper bound on concurrent /dms/continue attempts in one burst. Each attempt
# is a thread and a live request, so this caps what a misconfigured lead or a
# bad clock offset can fire at TTD.
MAX_CONTINUE_BURST_ATTEMPTS = 20
# Attempts used for a simultaneous burst (continue_burst_interval_ms == 0),
# where the count cannot be derived by dividing the lead window by an interval.
DEFAULT_SIMULTANEOUS_BURST = 5
# Tiny read-only endpoint used to probe TTD's wall clock (4 scalar fields, no
# side effects). POST, so no cache or CDN can serve a stale Date header.
CLOCK_PROBE_PATH = "/common/activeEnv"
DEFAULT_CLOCK_PROBE_SAMPLES = 30
DEFAULT_CLOCK_PROBE_SECONDS = 3.0
DEFAULT_ATTEMPT_FILE = Path("srivani-attempt.json")
LEGACY_ATTEMPT_FILE = Path("log/srivani-attempt.json")
# Payment-initiation endpoint that fires right after booking (from the
# successful-booking capture). Returns a 302 redirect to TTD's checkout JSP.
PAYMENT_PATH = "/wlpgpayment/iciciPaymentDetails"
# Default NTP server for read-only clock-offset measurement (no system change).
DEFAULT_NTP_SERVER = "time.google.com"
ID_PROOF_LABELS = {1013: "Passport", "1013": "Passport", 1015: "Aadhaar", "1015": "Aadhaar"}
# NTP epoch (1900) is 2208988800 seconds before the Unix epoch (1970).
_NTP_UNIX_DELTA = 2208988800
_SUBMISSION_LOCKS: ContextVar[frozenset] = ContextVar("srivani_submission_locks", default=frozenset())


class BookingError(Exception):
    """A prerequisite failed or the server rejected the request."""


class UncertainResult(BookingError):
    """The booking may have reached TTD; do not resubmit automatically."""


def now_ist() -> datetime:
    return datetime.now(IST)


def measure_server_clock_offset(samples: int = DEFAULT_CLOCK_PROBE_SAMPLES,
                                max_seconds: float = DEFAULT_CLOCK_PROBE_SECONDS,
                                token: str | None = None,
                                timeout: float = 5.0) -> tuple[float, float, int]:
    """Measure (TTD server clock - local clock) in seconds, to sub-RTT precision.

    Why this exists: the quota release instant is on TTD's wall clock, so that
    is the clock the countdown must track. The two cheaper sources are both
    inadequate for a race decided in tens of milliseconds:

      * NTP measures TRUE time, not TTD's time. If TTD's clock sits 400 ms
        away from true time, an NTP-perfect countdown fires 400 ms away from
        TTD's actual release.
      * A single Date response header is truncated to whole seconds, so it
        pins the offset only to within +/-500 ms.

    Method (interval intersection). A response whose Date header reads second
    D proves the server's clock was somewhere in [D, D+1) at the instant it
    generated that response, and that instant lies between the local send time
    t0 and receive time t1. So, with offset = server - local:

        D <= t_gen + offset < D + 1   and   t0 <= t_gen <= t1
        =>  D - t1 <= offset < D + 1 - t0

    Each probe therefore yields a bound on the offset. Intersecting bounds from
    probes that straddle a server second-boundary collapses the feasible range
    from ~1 s to roughly one round trip; the midpoint is the estimate and half
    the remaining width is the uncertainty.

    Probes are PACED across `max_seconds` rather than fired back to back. The
    bound only tightens when probes land on both sides of a server second
    boundary, and on a fast link all of them would otherwise complete inside a
    few tens of milliseconds and could miss every boundary -- leaving the
    estimate no better than the +/-500 ms a single Date header gives. The
    window is held to at least 1.1 s so at least one boundary is crossed.

    Probes deliberately bypass the API capture layer: they are measurement, not
    booking traffic, and 30 extra entries would swamp a report that normally
    holds about a dozen.

    Returns (offset_seconds, uncertainty_seconds, samples_used).
    Raises BookingError if no usable sample was collected.
    """
    low = -math.inf   # offset cannot be below this
    high = math.inf   # offset must be below this
    used = 0
    opener = urllib.request.build_opener(NoRedirect())
    headers = {
        "Accept": "application/json, text/plain, */*",
        "Content-Type": "application/json",
        "Origin": BASE, "Referer": BASE + "/",
        "Cache-Control": "no-cache, no-store, max-age=0", "Pragma": "no-cache",
    }
    if token:
        headers["ttd-auth-token"] = token

    def probe_once() -> tuple[float, float, float] | None:
        """One probe. Returns (server_second, local_t0, local_t1) or None."""
        request = urllib.request.Request(BASE + CLOCK_PROBE_PATH, data=b"",
                                         headers=headers, method="POST")
        try:
            t0 = time.time()
            with opener.open(request, timeout=timeout) as response:
                t1 = time.time()
                response.read(100_000)
                date_hdr = response.headers.get("Date")
        except (urllib.error.URLError, http.client.HTTPException,
                OSError, ValueError):
            return None
        if not date_hdr:
            return None
        try:
            parsed = email.utils.parsedate_to_datetime(date_hdr)
        except (TypeError, ValueError):
            return None
        if parsed is None:
            return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.timestamp(), t0, t1   # Date is truncated to a whole second

    samples = max(1, int(samples))
    # At least 1.1 s of span guarantees a server second boundary is crossed.
    window = max(1.1, max_seconds)
    spacing = window / samples
    # Safety bound so a slow link cannot stretch this indefinitely.
    hard_deadline = time.monotonic() + window * 2.0 + timeout
    for index in range(samples):
        if used and time.monotonic() >= hard_deadline:
            break
        slot_started = time.monotonic()
        sample = probe_once()
        if sample is not None:
            second, t0, t1 = sample
            new_low = max(low, second - t1)
            new_high = min(high, second + 1.0 - t0)
            if new_low > new_high:
                # The bounds no longer intersect: a clock step on either side,
                # or a proxied/stale Date. Restart from this sample rather than
                # return an estimate built on contradictory evidence.
                low, high, used = second - t1, second + 1.0 - t0, 1
            else:
                low, high, used = new_low, new_high, used + 1
        # Pace the next probe so the samples span the whole window, even when
        # the request itself returns in a millisecond.
        if index + 1 < samples:
            rest = spacing - (time.monotonic() - slot_started)
            if rest > 0:
                time.sleep(rest)

    if not used or low == -math.inf or high == math.inf:
        raise BookingError("Could not measure the TTD server clock from Date headers.")
    return (low + high) / 2.0, max(0.0, (high - low) / 2.0), used


def ntp_offset(server: str = DEFAULT_NTP_SERVER, timeout: float = 5.0) -> float:
    """Return (true_time - local_time) in seconds, measured against an NTP server.

    Read-only: queries the NTP server over UDP and computes the clock offset
    using the standard NTP algorithm. Does NOT change the system clock and needs
    no privileges. Standard library only (socket/struct). Raises OSError on any
    network/parse failure so callers can fall back.

    offset = ((T2 - T1) + (T3 - T4)) / 2
      T1 = local send time, T4 = local receive time,
      T2 = server receive time, T3 = server transmit time.
    """
    # NTPv3 client request: first byte 0x1B (LI=0, VN=3, Mode=3 client).
    packet = b"\x1b" + b"\0" * 47
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.settimeout(timeout)
    try:
        t1 = time.time()
        sock.sendto(packet, (server, 123))
        data, _ = sock.recvfrom(48)
        t4 = time.time()
    finally:
        sock.close()
    if len(data) < 48:
        raise OSError("Short NTP response.")
    # Server receive (T2) at bytes 32-40, transmit (T3) at 40-48. Each is
    # seconds.fraction in NTP (1900) epoch; convert to Unix seconds.
    rx_s, rx_f = struct.unpack("!II", data[32:40])
    tx_s, tx_f = struct.unpack("!II", data[40:48])
    t2 = (rx_s - _NTP_UNIX_DELTA) + rx_f / 2**32
    t3 = (tx_s - _NTP_UNIX_DELTA) + tx_f / 2**32
    return ((t2 - t1) + (t3 - t4)) / 2.0


_STEP = 0


def step(message: str) -> None:
    """Print a numbered progress line with an IST timestamp."""
    global _STEP
    _STEP += 1
    print(f"[{_STEP:02d}] {now_ist():%H:%M:%S.%f}"[:-3] + f" {message}", flush=True)


def ok(message: str) -> None:
    """Print a success/detail line indented under the current step."""
    print(f"     -> {message}", flush=True)


def show_image(path: Any, label: str | None = None) -> bool:
    """Display an image inline in the terminal, step-wise.

    Supports iTerm2's inline-image protocol and kitty's graphics protocol.
    Falls back to printing the file path when the terminal cannot render
    images (or output is piped). Returns True if an image was emitted inline.
    """
    import base64

    image_path = Path(path)
    if label:
        ok(label)
    if not image_path.is_file():
        ok(f"(image not found: {image_path})")
        return False

    # Only attempt inline rendering to a real terminal, not when piped.
    if not sys.stdout.isatty():
        ok(f"(image saved at {image_path}; not a TTY, cannot display inline)")
        return False

    try:
        data = image_path.read_bytes()
    except OSError as exc:
        ok(f"(could not read image {image_path}: {exc})")
        return False

    b64 = base64.b64encode(data).decode("ascii")
    term_program = os.environ.get("TERM_PROGRAM", "")
    term = os.environ.get("TERM", "")

    # iTerm2 inline images: OSC 1337 ; File = [args] : base64 ^G
    if term_program == "iTerm.app" or os.environ.get("LC_TERMINAL") == "iTerm2":
        name_b64 = base64.b64encode(image_path.name.encode()).decode("ascii")
        sys.stdout.write(
            f"\033]1337;File=name={name_b64};size={len(data)};"
            f"inline=1;preserveAspectRatio=1:{b64}\a\n"
        )
        sys.stdout.flush()
        return True

    # kitty graphics protocol: transmit + display a PNG in one shot, chunked.
    if term == "xterm-kitty" or os.environ.get("KITTY_WINDOW_ID"):
        chunk = 4096
        i = 0
        first = True
        while i < len(b64):
            piece = b64[i : i + chunk]
            i += chunk
            more = 1 if i < len(b64) else 0
            if first:
                # a=T (transmit+display), f=100 (PNG)
                sys.stdout.write(f"\033_Ga=T,f=100,m={more};{piece}\033\\")
                first = False
            else:
                sys.stdout.write(f"\033_Gm={more};{piece}\033\\")
        sys.stdout.write("\n")
        sys.stdout.flush()
        return True

    # Unsupported terminal: fall back to the path.
    ok(f"(inline images not supported by this terminal; image at {image_path})")
    return False


def mask_aadhaar(number: str) -> str:
    """Mask an ID number so only the last 4 characters are shown."""
    number = str(number)
    if len(number) <= 4:
        return "*" * len(number)
    return "*" * (len(number) - 4) + number[-4:]


def print_pilgrims(payload: dict, reveal_aadhaar: bool = False) -> None:
    """Print the pilgrim details exactly as the script will submit them.

    These come from the config, not the website. ID numbers are masked by default
    (last 4 characters only); pass reveal_aadhaar=True to show them in full.
    """
    people = payload.get("darshanBookingPilgrimList", [])
    gender_label = {"M": "Male", "F": "Female"}
    print(f"Pilgrims to be submitted ({len(people)}):", flush=True)
    print(f"  {'#':<2} {'Name':<24} {'Age':>3}  {'Gender':<7} {'ID Proof':<10} {'ID Number':<12}", flush=True)
    print(f"  {'-'*2} {'-'*24} {'-'*3}  {'-'*7} {'-'*10} {'-'*12}", flush=True)
    for i, p in enumerate(people, 1):
        name = str(p.get("piligrimName", ""))
        age = str(p.get("piligrimAge", ""))
        gender = gender_label.get(p.get("piligrimGender", ""), str(p.get("piligrimGender", "")))
        proof_type = p.get("piligrimIdProofType", "")
        proof = ID_PROOF_LABELS.get(proof_type, str(proof_type))
        id_number = str(p.get("idProofNumber", ""))
        shown = id_number if reveal_aadhaar else mask_aadhaar(id_number)
        print(f"  {i:<2} {name:<24} {age:>3}  {gender:<7} {proof:<10} {shown:<12}", flush=True)


def _find_pilgrim_list(data: Any) -> list | None:
    """Search a booking response for a list of pilgrim objects.

    The server's response shape was not in the capture, so we look, at any
    depth, for a list of dicts that carry a pilgrim-name-like key. Returns the
    first such list found, or None.
    """
    name_keys = ("piligrimName", "pilgrimName", "name", "PILIGRIM_NAME", "piligrimname")

    def looks_like_pilgrims(value: Any) -> bool:
        return (
            isinstance(value, list) and value
            and all(isinstance(x, dict) for x in value)
            and any(k in value[0] for k in name_keys)
        )

    if looks_like_pilgrims(data):
        return data
    stack = [data]
    while stack:
        cur = stack.pop()
        if isinstance(cur, dict):
            for v in cur.values():
                if looks_like_pilgrims(v):
                    return v
                if isinstance(v, (dict, list)):
                    stack.append(v)
        elif isinstance(cur, list):
            for v in cur:
                if isinstance(v, (dict, list)):
                    stack.append(v)
    return None


def print_confirmed_pilgrims(result: Any, reveal_aadhaar: bool = False) -> None:
    """Print pilgrim details as CONFIRMED BY THE SERVER in the booking response.

    Unlike print_pilgrims (which shows what we submitted from the config), this
    reads the server's reply. If the response has no recognizable pilgrim list,
    it says so and points to the printed response rather than inventing data.
    """
    people = _find_pilgrim_list(result)
    if not people:
        print("Server response did not contain a recognizable pilgrim list.", flush=True)
        print("Review the BOOKING RESPONSE printed above for the exact fields TTD returned.", flush=True)
        return

    gender_label = {"M": "Male", "F": "Female"}

    def first(d: dict, *keys: str) -> str:
        for k in keys:
            if k in d and d[k] not in (None, ""):
                return str(d[k])
        return ""

    print(f"Pilgrims confirmed by the server ({len(people)}):", flush=True)
    print(f"  {'#':<2} {'Name':<24} {'Age':>3}  {'Gender':<7} {'ID Proof':<10} {'ID Number':<12}", flush=True)
    print(f"  {'-'*2} {'-'*24} {'-'*3}  {'-'*7} {'-'*10} {'-'*12}", flush=True)
    for i, p in enumerate(people, 1):
        name = first(p, "piligrimName", "pilgrimName", "name")
        age = first(p, "piligrimAge", "pilgrimAge", "age")
        g = first(p, "piligrimGender", "pilgrimGender", "gender")
        gender = gender_label.get(g, g)
        pt = p.get("piligrimIdProofType", p.get("idProofType", ""))
        proof = ID_PROOF_LABELS.get(pt, str(pt) if pt not in (None, "") else "")
        id_number = first(p, "idProofNumber", "piligrimIdProofNumber", "aadhaar")
        shown = id_number if reveal_aadhaar else mask_aadhaar(id_number)
        print(f"  {i:<2} {name:<24} {age:>3}  {gender:<7} {proof:<10} {shown:<12}", flush=True)


def integer(value: Any, name: str, minimum: int = 0) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, str)):
        raise BookingError(f"{name} must be a whole number.")
    try:
        number = int(value)
    except ValueError as exc:
        raise BookingError(f"{name} must be a whole number.") from exc
    if number < minimum:
        raise BookingError(f"{name} must be at least {minimum}.")
    return number


def _is_whole_number(value: Any) -> bool:
    """True if value parses as a non-bool whole number (int or numeric str)."""
    if isinstance(value, bool) or not isinstance(value, (int, str)):
        return False
    try:
        int(value)
    except (TypeError, ValueError):
        return False
    return True


def _has_amounts(summary: dict) -> bool:
    """True only when the server has published usable min/max/price amounts.

    Before the quota opens these fields are typically null/absent; in that
    case the preparatory amount check is skipped and deferred (the booking
    response is the authoritative result).
    """
    return all(_is_whole_number(summary.get(k))
               for k in ("minAmount", "maxAmount", "darshanAmount"))


def required_text(value: Any, name: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise BookingError(f"Fill in {name}.")
    value = value.strip()
    if "REPLACE" in value.upper() or "<" in value or ">" in value:
        raise BookingError(f"Replace the placeholder in {name}.")
    return value


def target_date(config: dict) -> date:
    value = config.get("darshan_date", "today")
    try:
        result = now_ist().date() if value == "today" else date.fromisoformat(value)
    except (TypeError, ValueError) as exc:
        raise BookingError("darshan_date must be 'today' or YYYY-MM-DD.") from exc
    if result != now_ist().date():
        raise BookingError("This captured API supports current-day booking only (India time).")
    return result


def prepare(config: dict) -> dict:
    if not isinstance(config, dict):
        raise BookingError("Configuration must be a JSON object.")
    day = target_date(config)
    # user_id is optional now: it is normally derived from the login response.
    # If supplied in config it is validated and used as a cross-check.
    raw_user_id = config.get("user_id")
    user_id = str(integer(raw_user_id, "user_id", 1)) if raw_user_id not in (None, "") else None
    per_person = integer(config.get("darshan_price_per_person"), "darshan_price_per_person", 1)
    people = config.get("pilgrims")
    if not isinstance(people, list) or not 1 <= len(people) <= 4:
        raise BookingError("Supply 1–4 pilgrims, as allowed by the captured portal.")
    pilgrims = []
    identities = set()
    for i, person in enumerate(people, 1):
        if not isinstance(person, dict):
            raise BookingError(f"Pilgrim {i} must be an object.")
        name = required_text(person.get("name"), f"pilgrim {i} name")
        age = integer(person.get("age"), f"pilgrim {i} age", 1)
        if age > 120:
            raise BookingError(f"Check pilgrim {i} age.")
        gender = required_text(person.get("gender"), f"pilgrim {i} gender")
        if gender not in {"M", "F"}:
            raise BookingError("Only gender codes M and F were verified in this capture.")
        proof_type = integer(person.get("id_proof_type"), f"pilgrim {i} id_proof_type", 1)
        if proof_type not in {1013, 1015}:
            raise BookingError(f"Pilgrim {i}: supported proof types are Passport 1013 and Aadhaar 1015.")
        proof = required_text(person.get("id_proof_number"), f"pilgrim {i} ID")
        if proof_type == 1015:
            if len(proof) != 12 or not proof.isascii() or not proof.isdigit():
                raise BookingError(f"Pilgrim {i} Aadhaar must contain 12 digits.")
        else:
            # The captured current-day portal validates 5-15 ASCII letters/digits
            # and uppercases Passport numbers in its booking request.
            if not 5 <= len(proof) <= 15 or not proof.isascii() or not proof.isalnum():
                raise BookingError(f"Pilgrim {i} Passport must contain 5–15 ASCII letters or digits.")
            proof = proof.upper()
        if proof in identities:
            raise BookingError("Two pilgrims cannot use the same ID in this configuration.")
        identities.add(proof)
        pilgrims.append({
            "piligrimName": name, "piligrimAge": str(age), "piligrimGender": gender,
            "piligrimIdProofType": proof_type, "idProofNumber": proof,
        })
    num = len(pilgrims)
    darshan = per_person * num

    # donation_amount and max_total are auto-derived from the pilgrim count,
    # but any value explicitly set in the config overrides the computed one.
    #   donation_amount = donation_per_person * num_pilgrims   (default 10000 each)
    #   max_total       = donation_amount + darshan
    donation_per_person = integer(
        config.get("donation_per_person", 10000), "donation_per_person", 1
    )
    if config.get("donation_amount") not in (None, ""):
        donation = integer(config.get("donation_amount"), "donation_amount", 1)
    else:
        donation = donation_per_person * num

    if config.get("max_total") not in (None, ""):
        limit = integer(config.get("max_total"), "max_total", 1)
    else:
        limit = donation + darshan

    if donation + darshan > limit:
        raise BookingError(f"Total INR {donation + darshan} exceeds max_total INR {limit}.")
    # These IDs came from ONE captured request. They remain explicit configuration.
    route = config.get("booking_parameters", {})
    if not isinstance(route, dict):
        raise BookingError("booking_parameters must be an object.")
    if route.get("slot_name") is not None and not isinstance(route["slot_name"], str):
        raise BookingError("slot_name must be null or a string from the official flow.")
    return {
        "darshanDate": f"{day.day:02d}-{MONTHS[day.month-1]}-{day.year}",
        "userId": user_id,
        "darshanAmount": darshan, "donationAmount": donation,
        "totalAmount": donation + darshan, "noOfPersons": str(len(pilgrims)),
        "slotId": integer(route.get("slot_id"), "slot_id", 1),
        "slotName": route.get("slot_name"),
        "channelTypeId": integer(route.get("channel_type_id"), "channel_type_id", 1),
        "darshanTypeId": integer(route.get("darshan_type_id"), "darshan_type_id", 1),
        "darshanBookingPilgrimList": pilgrims,
    }


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # Never forward the session token to a login page or payment provider.
        return None


def login(username: str, password: str, timeout: int = 30) -> tuple[str, str]:
    """Authenticate with username/password and return (token, user_id).

    Self-contained login using only the standard library. The TTD portal
    returns the session token in the response header `ttd-auth-token` and the
    account id in the JSON body field `userId`. No CAPTCHA is required for this
    endpoint. Credentials are sent as application/x-www-form-urlencoded,
    matching the official login call.
    """
    username = required_text(username, "username")
    password = required_text(password, "password")

    common_headers = {
        "Accept": "application/json, text/plain, */*",
        "Origin": BASE,
        "Referer": BASE + "/",
        # Bypass any HTTP cache so login always hits the live server.
        "Cache-Control": "no-cache, no-store, max-age=0",
        "Pragma": "no-cache",
        "User-Agent": (
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
            "AppleWebKit/537.36 (KHTML, like Gecko) "
            "Chrome/124.0.0.0 Safari/537.36"
        ),
    }
    opener = capture_opener(urllib.request.build_opener(NoRedirect()))

    # Prime the session so the server can issue a fresh cookie before login,
    # matching the browser flow. Failure here is non-fatal.
    try:
        prime = urllib.request.Request(BASE + "/", headers=common_headers, method="GET")
        with opener.open(prime, timeout=timeout) as response:
            response.read(1_000_000)
    except (urllib.error.URLError, TimeoutError, socket.timeout, OSError):
        pass

    body = urllib.parse.urlencode({"username": username, "password": password}).encode("utf-8")
    headers = dict(common_headers)
    headers["Content-Type"] = "application/x-www-form-urlencoded"
    request = urllib.request.Request(BASE + AUTH_PATH, data=body, headers=headers, method="POST")
    try:
        with opener.open(request, timeout=timeout) as response:
            token = response.headers.get("ttd-auth-token")
            raw = response.read(1_000_001)
            if len(raw) > 1_000_000:
                raise BookingError("Unexpectedly large login response.")
            data = json.loads(raw) if raw.strip() else {}
    except urllib.error.HTTPError as exc:
        if exc.code in {401, 403}:
            raise BookingError("Login rejected. Check the username and password.") from exc
        raise BookingError(f"Login failed with HTTP {exc.code}.") from exc
    except (urllib.error.URLError, TimeoutError, socket.timeout, OSError, ValueError) as exc:
        raise BookingError("Login request failed (connection or invalid response).") from exc

    if not isinstance(data, dict) or not data.get("loginSuccess"):
        raise BookingError("Login did not succeed. Verify the credentials.")
    if not token or "\r" in token or "\n" in token:
        raise BookingError("Login succeeded but no valid session token was returned.")
    user_id = data.get("userId")
    if not isinstance(user_id, (str, int)) or not str(user_id).strip():
        raise BookingError("Login succeeded but no userId was returned.")
    return token, str(user_id).strip()


# The default headers urllib would add on its own (notably User-Agent).
# Captured once so the pooled transport sends an identical request fingerprint.
_URLLIB_DEFAULT_HEADERS = tuple(urllib.request.OpenerDirector().addheaders)


class ConnectionPool:
    """Reusable pool of TLS connections to one host (HTTP/1.1 keep-alive).

    Why this exists: urllib opens a brand-new TCP+TLS connection for every
    call and sends `Connection: close`, so each request pays a handshake
    before its first byte leaves. Measured against TTD (TLS 1.2, no 1.3) that
    is 1 RTT for TCP plus 2 RTT for TLS; at the ~67 ms RTT seen in the packet
    capture it costs roughly 200 ms, which matched the gap between the ~400 ms
    the run logs recorded per call and the ~140 ms of actual network+server
    time. Reusing an established connection removes that cost entirely.

    Connections idle longer than `max_idle_seconds` are dropped instead of
    reused: TTD may reap an idle keep-alive connection, and discovering that by
    failing a request is exactly what must not happen at the release instant.
    """

    def __init__(self, host: str, port: int = 443, max_idle_seconds: float = 15.0):
        self.host = host
        self.port = port
        self.max_idle_seconds = max_idle_seconds
        self._idle: list[tuple[http.client.HTTPSConnection, float]] = []
        self._lock = Lock()
        self._context = ssl.create_default_context()
        self.created = 0
        self.reused = 0
        self.discarded = 0

    @staticmethod
    def _shut(conn) -> None:
        try:
            conn.close()
        except Exception:  # noqa: BLE001 - closing must never raise
            pass

    def _new(self, timeout: float) -> http.client.HTTPSConnection:
        conn = http.client.HTTPSConnection(self.host, self.port, timeout=timeout,
                                           context=self._context)
        # Connect eagerly so warm() really does the handshake up front rather
        # than deferring it to the first request.
        conn.connect()
        with self._lock:
            self.created += 1
        return conn

    def acquire(self, timeout: float) -> tuple[http.client.HTTPSConnection, bool]:
        """Return (connection, was_reused). Caller owns it until release/discard."""
        now = time.monotonic()
        while True:
            with self._lock:
                if not self._idle:
                    break
                conn, released_at = self._idle.pop()
            if now - released_at > self.max_idle_seconds or conn.sock is None:
                self._shut(conn)
                continue
            try:
                conn.sock.settimeout(timeout)
            except OSError:
                self._shut(conn)
                continue
            conn.timeout = timeout
            with self._lock:
                self.reused += 1
            return conn, True
        return self._new(timeout), False

    def release(self, conn) -> None:
        with self._lock:
            self._idle.append((conn, time.monotonic()))

    def discard(self, conn) -> None:
        with self._lock:
            self.discarded += 1
        self._shut(conn)

    def idle_count(self) -> int:
        with self._lock:
            return len(self._idle)

    def warm(self, count: int, timeout: float = 10.0) -> int:
        """Pre-establish up to `count` idle connections, handshaking in parallel.

        Returns the number of connections newly established. Called shortly
        before the release so the release-time calls and the /dms/continue race
        all start on connections that are already through TCP and TLS.
        """
        missing = max(0, int(count) - self.idle_count())
        if not missing:
            return 0
        established: list = []
        errors: list[str] = []
        guard = Lock()

        def build() -> None:
            try:
                conn = self._new(timeout)
            except (OSError, ssl.SSLError, http.client.HTTPException) as exc:
                with guard:
                    errors.append(type(exc).__name__)
                return
            with guard:
                established.append(conn)

        threads = [Thread(target=build, daemon=True) for _ in range(missing)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout + 1.0)
        for conn in established:
            self.release(conn)
        if errors:
            ok(f"{len(errors)} of {missing} connection warm-ups failed ({', '.join(sorted(set(errors)))}); "
               "the remaining requests will connect on demand.")
        return len(established)

    def close_all(self) -> None:
        with self._lock:
            idle, self._idle = self._idle, []
        for conn, _ in idle:
            self._shut(conn)


class PooledResponse:
    """urllib-like response that returns its connection to the pool when closed."""

    def __init__(self, response, pool: ConnectionPool, conn, reusable: bool):
        self._response = response
        self._pool = pool
        self._conn = conn
        self._reusable = reusable
        self._released = False

    @property
    def status(self):
        return self._response.status

    @property
    def headers(self):
        return self._response.headers

    def read(self, amt=None):
        return self._response.read(amt)

    def __getattr__(self, name):
        # Delegate anything else (reason, getheader, ...) to the real response.
        # Guarded so an attribute lookup during __init__ cannot recurse.
        if name.startswith("_"):
            raise AttributeError(name)
        return getattr(self.__dict__["_response"], name)

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        self._finish(failed=exc_type is not None)
        return False

    def close(self):
        self._finish(failed=False)

    def _finish(self, failed: bool) -> None:
        if self._released:
            return
        self._released = True
        if failed or not self._reusable:
            self._pool.discard(self._conn)
            return
        try:
            # A connection can only be reused when the socket sits exactly at a
            # message boundary, so drain whatever the caller left unread.
            if not self._response.isclosed():
                self._response.read()
            self._pool.release(self._conn)
        except Exception:  # noqa: BLE001 - an undrainable socket is not reusable
            self._pool.discard(self._conn)


class PooledOpener:
    """Drop-in replacement for a urllib opener that reuses connections.

    Deliberately keeps urllib's `open(Request) -> response` contract, including
    raising urllib.error.HTTPError for any non-2xx status, so the existing
    capture layer (CapturedOpener) and every error path in Client keep working
    unchanged.
    """

    def __init__(self, pool: ConnectionPool, no_retry_paths: tuple[str, ...] = ()):
        self.pool = pool
        # Paths that must never be replayed on a second connection, even when
        # the failure looks like a reaped idle keep-alive: a booking POST may
        # already have been processed, so a retry could duplicate an order.
        self.no_retry_paths = no_retry_paths

    def open(self, request, timeout: float | None = None):
        url = urllib.parse.urlsplit(request.full_url)
        if (url.scheme != "https" or url.hostname != self.pool.host
                or (url.port or 443) != self.pool.port):
            # Never send the session token anywhere but the expected host:port.
            raise BookingError("Refusing to send a request to an unexpected host.")
        target = url.path or "/"
        if url.query:
            target += "?" + url.query
        method = request.get_method()
        body = request.data
        headers = {key: value for key, value in request.header_items()}
        headers.setdefault("Connection", "keep-alive")
        # urllib adds a default User-Agent via OpenerDirector.addheaders; keep
        # sending the same one so the request fingerprint does not change.
        for name, value in _URLLIB_DEFAULT_HEADERS:
            headers.setdefault(name, value)
        replayable = not any(url.path == path for path in self.no_retry_paths)

        attempt = 0
        while True:
            conn, was_reused = self.pool.acquire(timeout if timeout else 30.0)
            try:
                conn.request(method, target, body=body, headers=headers)
                response = conn.getresponse()
            except (OSError, http.client.HTTPException) as exc:
                self.pool.discard(conn)
                # A reaped idle keep-alive connection fails before the server
                # ever sees the request, so one replay on a fresh connection is
                # safe -- except for the booking POST, which is never replayed.
                stale = isinstance(exc, (http.client.RemoteDisconnected,
                                         ConnectionResetError, BrokenPipeError,
                                         http.client.BadStatusLine))
                if stale and was_reused and replayable and attempt == 0:
                    attempt += 1
                    continue
                # Mirror urllib, which wraps transport failures in URLError, so
                # every existing error path in Client keeps matching. URLError
                # subclasses OSError, so the booking still maps to
                # UncertainResult rather than a silent retry.
                if isinstance(exc, http.client.HTTPException):
                    raise urllib.error.URLError(exc) from exc
                raise
            except BaseException:
                self.pool.discard(conn)
                raise

            closing = "close" in (response.headers.get("Connection") or "").lower()
            reusable = not closing and response.version >= 11
            if not (200 <= response.status < 300):
                # Match urllib: any non-2xx is an HTTPError. Read the body here
                # so the connection reaches a message boundary and can be kept.
                try:
                    payload = response.read()
                except Exception:  # noqa: BLE001
                    payload = b""
                    reusable = False
                if reusable:
                    self.pool.release(conn)
                else:
                    self.pool.discard(conn)
                raise urllib.error.HTTPError(request.full_url, response.status,
                                             response.reason, response.headers,
                                             io.BytesIO(payload))
            return PooledResponse(response, self.pool, conn, reusable)


class Client:
    def __init__(self, token: str, timeout: int = 30,
                 reuse_connections: bool = True):
        self.token = required_text(token, "TTD session token")
        if "\r" in token or "\n" in token:
            raise BookingError("Invalid token format.")
        self.timeout = timeout
        # Connection reuse: keep TLS connections alive between calls so a
        # request does not pay a TCP+TLS handshake (~200 ms at the observed
        # RTT) before its first byte leaves. The pool is shared by the
        # /dms/continue burst threads, which each used to open their own
        # connection. Set reuse_connections=False to fall back to urllib's
        # connect-per-call (the tests rely on that seam).
        self.pool: ConnectionPool | None = None
        if reuse_connections:
            _base = urllib.parse.urlsplit(BASE)
            self.pool = ConnectionPool(_base.hostname, _base.port or 443)
            self.opener = capture_opener(PooledOpener(self.pool,
                                                      no_retry_paths=(BOOKING_PATH,)))
        else:
            self.opener = capture_opener(urllib.request.build_opener(NoRedirect()))
        # Clock offset (server - local, seconds), learned passively from the
        # Date header of normal API responses. No dedicated polling.
        self.clock_offset: float | None = None
        # Retry config for transient server errors (502/503/504) on non-booking
        # endpoints. Booking POST is never retried (UncertainResult).
        self.retry_attempts: int = 4        # total tries (1 original + 3 retries)
        self.retry_delay_ms: float = 500.0  # initial backoff in milliseconds
        self.retry_backoff: float = 2.0     # multiplier per retry

    def _record_server_date(self, date_hdr: str | None, local_mid: float) -> None:
        """Update clock_offset from a response's Date header (no extra request)."""
        if not date_hdr:
            return
        try:
            parsed = email.utils.parsedate_to_datetime(date_hdr)
        except (TypeError, ValueError):
            return
        if parsed is None:
            return
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        self.clock_offset = parsed.timestamp() - local_mid

    def warm_connections(self, count: int) -> int:
        """Pre-establish `count` pooled connections; returns how many were added.

        No-op when connection reuse is disabled. Called a few seconds before
        the release so every /dms/continue burst attempt and the booking POST
        start on an already-handshaked socket.
        """
        if self.pool is None or count <= 0:
            return 0
        added = self.pool.warm(count, timeout=min(float(self.timeout), 10.0))
        ok(f"Connection pool warm: {self.pool.idle_count()} ready "
           f"({added} newly established, {self.pool.reused} reuses so far).")
        return added

    def close(self) -> None:
        """Close any pooled connections. Safe to call more than once."""
        if self.pool is not None:
            self.pool.close_all()

    def call(self, method: str, path: str, body: Any = None, nonce: str | None = None):
        """Dispatch a single API call; non-booking 502/503/504 are retried automatically."""
        return self._call_attempt(method, path, body, nonce, _attempt=0)

    def continue_nonce_race(self, count: int = 3, per_request_timeout: float = 4.0) -> dict:
        """Fire several concurrent POST /dms/continue and return the first that wins.

        Under release-time load, a single /dms/continue can stall for many
        seconds (observed 11.4 s), which pushes the booking POST late into an
        overwhelmed backend. /dms/continue only mints a payment nonce; it books
        nothing, so firing it concurrently carries no duplicate-order risk. The
        first racer that returns message == "SUCCESS" with a non-empty
        paymentNonce wins; the losing requests are abandoned (their nonces are
        never used). Falls back to a single blocking call when count <= 1.

        Returns the winning /dms/continue JSON object (dict with paymentNonce).
        Raises BookingError if no racer produced a usable nonce.
        """
        count = max(1, int(count))
        if count == 1:
            return object_response(self.call("POST", "/dms/continue"), "continue")

        results: "queue.Queue[tuple[bool, Any]]" = queue.Queue()
        # Set as soon as one racer wins. Remaining racers that have not yet sent
        # their request check this flag and skip it, so a success stops the rest
        # instead of letting them keep hitting /dms/continue.
        won_event = Event()

        def racer(idx: int) -> None:
            # Each racer uses its own short timeout so a stalled request is
            # dropped quickly instead of holding up the whole attempt. A fresh
            # opener per thread avoids sharing one connection object across
            # threads; the capture layer remains thread-safe per request.
            # Skip entirely if another racer already won before this one started.
            if won_event.is_set():
                results.put((False, "skipped: winner already found"))
                return
            opener = capture_opener(urllib.request.build_opener(NoRedirect()))
            headers = {
                "Accept": "application/json, text/plain, */*",
                "Content-Type": "application/json", "Origin": BASE, "Referer": BASE + "/",
                "ttd-auth-token": self.token,
                "Cache-Control": "no-cache, no-store, max-age=0", "Pragma": "no-cache",
            }
            request = urllib.request.Request(BASE + "/dms/continue", data=None,
                                             headers=headers, method="POST")
            # Final check right before sending: another racer may have won while
            # this thread was building the request.
            if won_event.is_set():
                results.put((False, "skipped: winner already found"))
                return
            started = time.monotonic()
            try:
                with opener.open(request, timeout=per_request_timeout) as response:
                    raw = response.read(2_000_001)
                    elapsed = (time.monotonic() - started) * 1000
                    data = json.loads(raw) if raw.strip() else None
                    nonce = data.get("paymentNonce") if isinstance(data, dict) else None
                    if isinstance(data, dict) and data.get("message") == "SUCCESS" \
                            and isinstance(nonce, str) and nonce:
                        # First racer to win claims it and silences the rest. A
                        # racer that finishes after the flag is already set does
                        # not log a redundant WON; its nonce is simply discarded.
                        if won_event.is_set():
                            results.put((False, "late: winner already found"))
                            return
                        won_event.set()
                        step(f"/dms/continue racer {idx} WON in {elapsed:.0f} ms.")
                        results.put((True, data))
                    else:
                        results.put((False, "no usable nonce"))
            except Exception as exc:  # noqa: BLE001 - a losing racer must not crash the run
                results.put((False, f"{type(exc).__name__}"))

        step(f"Racing {count} concurrent /dms/continue requests "
             f"(per-request timeout {per_request_timeout:g}s)...")
        for i in range(count):
            # Daemon threads so a straggler can never block process exit.
            Thread(target=racer, args=(i + 1,), daemon=True).start()

        # Wait for the first success, or until every racer has reported back.
        failures = 0
        deadline = time.monotonic() + per_request_timeout + 1.0
        while failures < count:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            try:
                won, payload = results.get(timeout=remaining)
            except queue.Empty:
                break
            if won:
                return payload
            failures += 1
        raise BookingError(
            f"All {count} /dms/continue attempts failed to return a usable paymentNonce "
            f"within {per_request_timeout:g}s. Server likely overloaded; no booking sent."
        )

    def _call_attempt(self, method: str, path: str, body: Any = None,
                      nonce: str | None = None, _attempt: int = 0):
        if not path.startswith(("/common/", "/dms/", "/eDonation/", "/wlpgpayment/")) or "?" in path or "#" in path:
            raise BookingError("Unexpected API path.")
        headers = {
            "Accept": "application/json, text/plain, */*",
            "Content-Type": "application/json", "Origin": BASE, "Referer": BASE + "/",
            "ttd-auth-token": self.token,
            # Always bypass any HTTP cache so every run hits the live server.
            "Cache-Control": "no-cache, no-store, max-age=0",
            "Pragma": "no-cache",
        }
        if nonce is not None:
            if not isinstance(nonce, str) or not nonce or "\r" in nonce or "\n" in nonce:
                raise BookingError("Missing or invalid fresh payment nonce.")
            headers["x-payment-nonce"] = nonce
        payload = None if body is None else json.dumps(body).encode("utf-8")
        url = BASE + path
        if method.upper() == "GET":
            # A unique query param defeats URL-based caches/CDNs for GETs.
            url += ("&" if "?" in path else "?") + "_=" + str(int(time.time() * 1000))
        request = urllib.request.Request(url, data=payload, headers=headers, method=method)
        booking = path == BOOKING_PATH
        trace_timing = booking or path == "/dms/continue"
        if trace_timing:
            step(f"Starting {method.upper()} {path} (attempt {_attempt + 1}; local IST)...")
        request_started = time.monotonic()

        def report_timing(result: str) -> None:
            if trace_timing:
                elapsed_ms = (time.monotonic() - request_started) * 1000
                step(f"{method.upper()} {path} (attempt {_attempt + 1}): "
                     f"{result}; elapsed {elapsed_ms:.1f} ms (local IST).")

        # urllib does not retry application requests. In particular, do not retry
        # a timed-out POST: TTD may already have accepted it.
        try:
            t0 = time.time()
            with self.opener.open(request, timeout=self.timeout) as response:
                t1 = time.time()
                # Capture the server clock from the Date header on every call,
                # so we never need a separate polling probe for clock sync.
                self._record_server_date(response.headers.get("Date"), (t0 + t1) / 2.0)
                raw = response.read(2_000_001)
                report_timing(f"response received, HTTP {response.status}")
                if len(raw) > 2_000_000:
                    raise ValueError("Unexpectedly large response")
                if not raw.strip():
                    if booking:
                        raise ValueError("Empty booking response")
                    return None
                return json.loads(raw)
        except urllib.error.HTTPError as exc:
            report_timing(f"HTTP {exc.code}")
            if booking:
                # A gateway error can occur after the backend accepted the POST.
                # Without an idempotency guarantee or verified order status,
                # repeating it could create another order.
                raise UncertainResult(
                    f"Booking returned HTTP {exc.code}; TTD may have processed the request. "
                    "No automatic retry was sent. Check TTD transaction history before retrying."
                ) from exc
            if exc.code in {401, 403}:
                raise BookingError("Session rejected. Complete official login/CAPTCHA again; supply the fresh token.") from exc
            if exc.code in {502, 503, 504} and _attempt < self.retry_attempts - 1:
                _delay = self.retry_delay_ms * (self.retry_backoff ** _attempt) / 1000.0
                ok(f"HTTP {exc.code} on {path} (attempt {_attempt+1}/{self.retry_attempts}); "
                   f"retrying in {_delay*1000:.0f} ms...")
                time.sleep(_delay)
                return self._call_attempt(method, path, body, nonce, _attempt + 1)
            raise BookingError(f"API returned HTTP {exc.code} after {_attempt+1} attempt(s); stopped.") from exc
        except (urllib.error.URLError, TimeoutError, socket.timeout, OSError,
                http.client.HTTPException, ValueError) as exc:
            # http.client.HTTPException covers IncompleteRead and friends, which
            # a keep-alive response body can raise and which are not OSErrors.
            report_timing(f"request/response failed ({type(exc).__name__})")
            if booking:
                raise UncertainResult("Booking result is unknown. Check TTD transaction history before retrying.") from exc
            raise BookingError("API connection/JSON response failed; stopped without retries.") from exc
        except KeyboardInterrupt:
            report_timing("interrupted; request outcome may be unknown")
            raise


def object_response(data: Any, name: str) -> dict:
    if not isinstance(data, dict):
        raise BookingError(f"Unexpected {name} response schema: {data!r}")
    if data.get("error") or data.get("errMsg"):
        # Surface the server's actual message so failures are diagnosable.
        message = data.get("error") or data.get("errMsg")
        raise BookingError(f"TTD rejected {name}: {message}")
    return data


def print_quota_snapshot(summary: dict) -> None:
    """Print the live current-day quota snapshot for information only.

    Mirrors the portal's summary strip (Available Quota, Reporting Time,
    Payment Pending, Success). Purely informational; it does not gate booking.
    """
    def val(key: str) -> str:
        v = summary.get(key)
        return "N/A" if v is None or (isinstance(v, str) and not v.strip()) else str(v)

    line = (
        f"Available Quota (Current Day): {val('quotaCount')} | "
        f"Quota Release Time: {val('quotaReleaseTime')} | "
        f"Reporting Time: {val('slottime')} | "
        f"Payment Pending: {val('pending')} | "
        f"Success: {val('success')}"
    )
    separator = "-" * len(line)
    print(separator, flush=True)
    print(line, flush=True)
    print(separator, flush=True)


def check_live(client: Client, config: dict, payload: dict) -> dict:
    """Read fresh server data; never use the HAR's overridden quota response.

    Each step prints a progress line so the full sequence of live checks is
    visible. No token, Aadhaar number or pilgrim name is ever printed.
    """
    count = int(payload["noOfPersons"])

    step("Verifying userId resolved from login...")
    if not payload.get("userId"):
        raise BookingError("No userId resolved from login. Cannot run live checks.")
    ok(f"userId {payload['userId']}")

    step("Fetching account profile (/common/getUserDetail)...")
    profile = object_response(client.call("POST", "/common/getUserDetail/" + payload["userId"]), "profile")
    if str(profile.get("userId")) != payload["userId"]:
        raise BookingError("Authenticated account does not match the logged-in user_id.")
    ok("Profile matches the authenticated account.")

    step("Fetching SRIVANI current-day quota summary (/dms/darshansummarySrivaniCurrentDay)...")
    summary = object_response(client.call("POST", "/dms/darshansummarySrivaniCurrentDay"), "quota")
    # A quota snapshot can precede availability updates. Do not gate on it,
    # including when an older config contains validate_quota_count=true.
    print_quota_snapshot(summary)

    step("Checking quota release time...")
    release = summary.get("quotaReleaseTime")
    if not isinstance(release, str):
        raise BookingError("No quota release time in the server response.")
    try:
        release_time = datetime.strptime(release, "%H:%M:%S").time()
    except ValueError as exc:
        raise BookingError("Unexpected quota release time format.") from exc
    ok(f"Release time {release}; now {now_ist():%H:%M:%S.%f}"[:-3] + " IST.")
    if now_ist().time() < release_time:
        raise BookingError("The reported quota release time has not arrived. No booking submitted.")

    step("Validating donation against server min/max...")
    donation = payload["donationAmount"]
    lower = integer(summary.get("minAmount"), "server minAmount", 1)
    upper = integer(summary.get("maxAmount"), "server maxAmount", 1)
    ok(f"Donation INR {donation}; allowed range INR {lower}-{upper}.")
    if not lower <= donation <= upper:
        raise BookingError("Donation is outside the current server minimum/maximum.")

    step("Confirming live darshan price...")
    live_price = integer(summary.get("darshanAmount"), "server darshanAmount", 1)
    ok(f"Server price INR {live_price}/person x {count} = INR {live_price * count}; config INR {payload['darshanAmount']}.")
    if live_price * count != payload["darshanAmount"]:
        raise BookingError("Darshan price changed. Review the live portal and update the configuration.")

    step(f"Checking donation entitlement (/dms/getnoOfPersons/{donation})...")
    persons = object_response(client.call("POST", f"/dms/getnoOfPersons/{donation}"), "pilgrim count")
    entitled = integer(persons.get("NoOfPersons"), "server NoOfPersons", 1)
    ok(f"Donation entitles {entitled} person(s); requested {count}.")
    if entitled != count:
        raise BookingError("The donation entitlement does not match the configured pilgrim count.")

    step("Validating amount (/dms/validateAmount)...")
    result = client.call("POST", "/dms/validateAmount", {"amount": str(donation)})
    if result is not None:
        raise BookingError("Amount validation changed: expected the captured empty response. Review before proceeding.")
    ok("Amount accepted.")

    bank = select_gateway(config, client)
    step("All live prerequisites passed.")
    return bank


def configured_gateway(config: dict) -> str:
    gateway = config.get("payment_gateway", "ICICI")
    if not isinstance(gateway, str) or not gateway.strip():
        raise BookingError("payment_gateway must be a non-empty bank name.")
    return gateway.strip().upper()


def select_gateway(config: dict, client: Client, announce: bool = True) -> dict:
    """Resolve the configured name using the current TTD bank catalog."""
    gateway = configured_gateway(config)
    if announce:
        step("Fetching payment gateways (GET /common/banks)...")
    response = object_response(client.call("GET", "/common/banks"), "bank catalog")
    banks = response.get("bankList")
    if not isinstance(banks, list) or not banks:
        raise BookingError("TTD returned no usable payment gateway list.")
    names = [b["paymentGatewayName"].strip().upper() for b in banks
             if isinstance(b, dict) and isinstance(b.get("paymentGatewayName"), str)
             and b["paymentGatewayName"].strip()]
    matches = [b for b in banks if isinstance(b, dict)
               and isinstance(b.get("paymentGatewayName"), str)
               and b["paymentGatewayName"].strip().upper() == gateway]
    if not matches:
        raise BookingError(f"Bank '{gateway}' is not listed by TTD. Available banks: "
                           + ", ".join(sorted(set(names))))
    if len(matches) != 1:
        raise BookingError(f"TTD returned ambiguous entries for bank '{gateway}'.")
    pg_id = integer(matches[0].get("pgId"), "server payment gateway ID", 1)
    if announce:
        ok(f"{gateway} gateway selected (pgId={pg_id}, from TTD).")
    return {"pgId": pg_id, "paymentGatewayName": gateway}


def report_release(client: Client, payload: dict) -> None:
    """Read-only: print quota release time and current availability.

    Reports the release time even when quota is zero so you know when to run
    --submit. It never books.
    """
    count = int(payload["noOfPersons"])
    step("Fetching SRIVANI current-day quota summary (/dms/darshansummarySrivaniCurrentDay)...")
    summary = object_response(client.call("POST", "/dms/darshansummarySrivaniCurrentDay"), "quota")

    quota = summary.get("quotaCount")
    release = summary.get("quotaReleaseTime")
    now = now_ist()
    ok(f"Current server quotaCount={quota}; you requested {count} pilgrim(s).")

    if not isinstance(release, str) or not release.strip():
        ok("Server did not report a quotaReleaseTime for today.")
        step("Done (read-only).")
        return

    ok(f"Server-reported quota release time: {release} IST.")
    try:
        release_time = datetime.strptime(release.strip(), "%H:%M:%S").time()
    except ValueError:
        ok("Release time format was unexpected; showing raw value only.")
        step("Done (read-only).")
        return

    release_dt = now.replace(
        hour=release_time.hour, minute=release_time.minute,
        second=release_time.second, microsecond=0,
    )
    if now < release_dt:
        remaining = release_dt - now
        total = int(remaining.total_seconds())
        hrs, rem = divmod(total, 3600)
        mins, secs = divmod(rem, 60)
        ok(f"Now {now:%H:%M:%S.%f}"[:-3] + f" IST. Quota opens in {hrs:02d}:{mins:02d}:{secs:02d} (at {release} IST).")
        ok(f"Run --submit at or just after {release} IST today.")
    else:
        ok(f"Now {now:%H:%M:%S.%f}"[:-3] + f" IST. The release time {release} has already passed today.")
        if isinstance(quota, int) and quota >= count:
            ok("Quota appears open now. You can run --submit.")
        else:
            ok("Release time passed but quotaCount is not sufficient (slots may already be exhausted).")
    step("Done (read-only).")


def create_private_json(path: Path, data: Any) -> None:
    """Exclusive create: do not overwrite another attempt or response."""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
        f.flush()
        os.fsync(f.fileno())


@contextmanager
def submission_file_lock(attempt: Path, payment_file: Path | None = None):
    """Keep one run in control of its state files through browser checkout."""
    if payment_file is not None:
        if attempt.is_symlink() or payment_file.is_symlink():
            raise BookingError("Booking state files must not be symbolic links.")
        # Shared payment paths must also be protected across custom attempt
        # paths. Deterministic ordering prevents opposing lock acquisition.
        paths = sorted({attempt.resolve(), payment_file.resolve()}, key=str)
        with ExitStack() as locks:
            for path in paths:
                locks.enter_context(submission_file_lock(path))
            yield
        return
    if attempt.is_symlink():
        raise BookingError("Attempt markers must not be symbolic links.")
    resolved = attempt.resolve()
    key = (os.getpid(), get_ident(), resolved)
    held = _SUBMISSION_LOCKS.get()
    if key in held:
        yield
        return
    lock_path = resolved.with_name(f".{resolved.name}.lock")
    if lock_path.is_symlink():
        raise BookingError("Booking lock must not be a symbolic link.")
    flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(lock_path, flags, 0o600)
    locked = False
    token = None
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise BookingError("Booking lock must be a regular file.")
        if os.name == "nt":
            import msvcrt
            os.lseek(fd, 0, os.SEEK_SET)
            # Locking a byte beyond EOF is supported; no shared file writes.
            lock = lambda: msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
            def unlock():
                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        else:
            import fcntl
            lock = lambda: fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            unlock = lambda: fcntl.flock(fd, fcntl.LOCK_UN)
        try:
            lock()
        except OSError as exc:
            if exc.errno in {errno.EACCES, errno.EAGAIN}:
                raise BookingError("Another booking run is active. Wait for it to finish before starting a new booking.") from exc
            raise
        locked = True
        token = _SUBMISSION_LOCKS.set(held | {key})
        yield
    finally:
        if token is not None:
            _SUBMISSION_LOCKS.reset(token)
        try:
            if locked:
                unlock()
        finally:
            # Keep the lock file: deleting it could give competing processes
            # different lock inodes. Closing releases the OS lock, even on exit.
            os.close(fd)


def prepare_default_attempt_file(attempt: Path) -> None:
    """Restore a guard from the previous log/ default without overwriting it."""
    if attempt.resolve() != DEFAULT_ATTEMPT_FILE.resolve():
        return
    legacy = LEGACY_ATTEMPT_FILE
    if legacy.is_symlink() or attempt.is_symlink():
        raise BookingError("Attempt markers must not be symbolic links.")
    if not legacy.exists():
        return
    # A custom run can still use the older path. Hold its lock as well so its
    # active marker cannot be migrated while that booking is in progress.
    with submission_file_lock(attempt, legacy):
        if not legacy.exists():
            return
        if attempt.exists():
            raise BookingError(
                f"Attempt markers exist at both {legacy} and {attempt}. "
                "Review both and TTD history before another booking."
            )
        # Exclusive linking keeps the contents and permissions and fails if
        # another process creates the destination. Unlink failure leaves both.
        os.link(legacy, attempt)
        legacy.unlink()
        step(f"Restored active attempt marker to {attempt}.")


def archive_completed_attempt(attempt: Path, payment_file: Path | None = None) -> Path:
    """Archive a confirmed outcome and its previous checkout before a new run."""
    with submission_file_lock(attempt, payment_file):
        record = _attempt_record(attempt)
        if attempt.is_symlink() or not record or record.get("state") not in {"failed", "success"}:
            raise BookingError("Only a confirmed failed or successful attempt can be archived for a new booking.")
        sources = [attempt]
        if payment_file is not None:
            if attempt.resolve() == payment_file.resolve():
                raise BookingError("Booking and payment markers must use different file paths.")
            if record["state"] != "success":
                raise BookingError("An existing payment record requires a successful booking before archival.")
            payment = _attempt_record(payment_file)
            if payment_file.is_symlink() or not payment:
                raise BookingError("Existing payment record is unreadable or invalid. Review the existing order.")
            if record.get("orderId") and payment.get("orderId") != record["orderId"]:
                raise BookingError("Existing payment record does not match the previous booking order ID.")
            sources.append(payment_file)
        stamp = f"{now_ist():%Y%m%d-%H%M%S}-{uuid.uuid4().hex[:8]}"
        archives = []
        # Establish every archive before removing either active file. A failed
        # link leaves the active guards intact; existing archives are untouched.
        for source in sources:
            archive_dir = source.parent / "log"
            archive_dir.mkdir(parents=True, exist_ok=True)
            archive = archive_dir / f"{source.stem}-{stamp}{source.suffix}"
            os.link(source, archive)
            archives.append(archive)
        removed = []
        try:
            for source, archive in reversed(list(zip(sources, archives))):
                source.unlink()
                removed.append((source, archive))
        except OSError:
            # Restore any already removed root using an exclusive link. If
            # restoration itself fails, its archive and remaining guard survive.
            for source, archive in removed:
                os.link(archive, source)
            raise
        for archive in archives:
            step(f"Archived previous {record['state']} booking record to {archive}.")
        return archives[0]


def archive_failed_attempt(attempt: Path) -> Path:
    """Compatibility helper for archiving confirmed failures only."""
    with submission_file_lock(attempt):
        if not _prior_attempt_failed(attempt):
            raise BookingError("Only a confirmed failed attempt can be archived for a retry.")
        return archive_completed_attempt(attempt)


def archive_stale_attempt(attempt: Path) -> Path:
    """Forcefully archive an UNCERTAIN attempt marker so a fresh booking can
    proceed. Opt-in only (--force-clear-stale): use ONLY after confirming on
    TTD that the previous uncertain attempt created no order. The marker is
    MOVED to log/ (prefixed 'forced-'), never silently deleted, so there is an
    audit trail. Refuses a symlink or a confirmed success (which must archive
    through the normal path with its payment record)."""
    with submission_file_lock(attempt):
        if attempt.is_symlink():
            raise BookingError("Attempt marker must not be a symbolic link.")
        record = _attempt_record(attempt)
        if record and record.get("state") == "success":
            raise BookingError("Refusing to force-clear a successful attempt. "
                               "Review the existing order on TTD.")
        if not attempt.exists():
            raise BookingError("No attempt marker to clear.")
        stamp = f"{now_ist():%Y%m%d-%H%M%S}-{uuid.uuid4().hex[:8]}"
        archive_dir = attempt.parent / "log"
        archive_dir.mkdir(parents=True, exist_ok=True)
        archive = archive_dir / f"forced-{attempt.stem}-{stamp}{attempt.suffix}"
        os.link(attempt, archive)
        try:
            attempt.unlink()
        except OSError:
            archive.unlink(missing_ok=True)
            raise
        step(f"FORCE-CLEARED uncertain attempt to {archive} "
             "(opt-in; you confirmed no TTD order exists).")
        return archive


def clear_markers_for_new_run(attempt: Path, payment_file: Path | None = None) -> list[Path]:
    """Move ANY existing markers to log/ so a new run can always start.

    UNCONDITIONAL BY DESIGN. This clears a marker whatever its state: a
    confirmed failure, a confirmed success with its payment record, and -- the
    dangerous case -- an UNRESOLVED marker left by a booking POST whose
    response never arrived.

    That last case is why this used to block. If the previous POST did reach
    TTD, an order may exist and be holding a slot as `pending`; proceeding can
    create a SECOND order and a second payment. The caller warns loudly when it
    happens. Verify against TTD history when you see that warning.

    Markers are MOVED to log/ with a `cleared-` prefix, never deleted, so the
    audit trail survives for reconciliation.

    Symlinks are still refused. That check guards against a swapped-path
    attack, not against double booking, so the new policy does not relax it.

    Returns the archive paths created (empty when there was nothing to clear).
    """
    moved: list[Path] = []
    stamp = f"{now_ist():%Y%m%d-%H%M%S}-{uuid.uuid4().hex[:8]}"
    archive_dir = attempt.parent / "log"
    for source in (attempt, payment_file):
        if source is None:
            continue
        if source.is_symlink():
            raise BookingError(f"{source} is a symbolic link; refusing to touch it.")
        if not source.exists():
            continue
        record = _attempt_record(source)
        state = (record or {}).get("state")
        if state not in {"failed", "success"}:
            ok(f"WARNING: clearing an UNRESOLVED marker ({source.name}, state "
               f"{state!r}). The previous booking POST may have reached TTD; if "
               "it did, this run can create a SECOND order and a second "
               "payment. Check TTD history.")
        elif state == "success":
            ok(f"WARNING: clearing a SUCCESSFUL previous attempt ({source.name}). "
               "A new booking will be submitted on top of it.")
        archive_dir.mkdir(parents=True, exist_ok=True)
        archive = archive_dir / f"cleared-{source.stem}-{stamp}{source.suffix}"
        os.link(source, archive)
        try:
            source.unlink()
        except OSError:
            archive.unlink(missing_ok=True)
            raise
        ok(f"Previous marker archived to {archive}.")
        moved.append(archive)
    return moved


def prepare_submission_files(attempt: Path, payment_file: Path,
                             force_clear_stale: bool = False) -> None:
    """Clear any previous markers so a new run always starts.

    POLICY: a new run is never blocked by a previous attempt. Confirmed
    failures, confirmed successes and UNRESOLVED markers are all archived to
    log/ and the run proceeds.

    This deliberately removes the only guard against submitting a second
    booking for an order that may already exist. See
    clear_markers_for_new_run() for what that risks and what is still refused.
    `force_clear_stale` is retained for CLI compatibility and is now redundant:
    clearing is unconditional.
    """
    if attempt.resolve() == payment_file.resolve():
        raise BookingError("Booking and payment markers must use different file paths.")
    with submission_file_lock(attempt, payment_file):
        # Clear whatever is active first, so the legacy-path migration below
        # cannot trip over an existing marker, then clear anything that
        # migration brings in. Both calls are no-ops when nothing exists.
        clear_markers_for_new_run(attempt, payment_file)
        prepare_default_attempt_file(attempt)
        clear_markers_for_new_run(attempt, payment_file)

def archive_terminal_outcome(attempt: Path, payment_file: Path) -> None:
    """Move the attempt (and payment) markers to log/ after a confirmed outcome.

    Called at the end of a run that reached a definite terminal state: a
    confirmed booking rejection/payment failure (attempt state "failed", no
    payment file yet) or an observed payment completion (attempt state
    "success", payment markers present). Uncertain states are never archived
    here so their guards keep protecting against a repeat booking/payment.
    Archival failures are reported but never raised: the run has already
    finished its network work, and keeping the guards is the safe fallback.
    """
    try:
        record = _attempt_record(attempt)
        if not record or record.get("state") not in {"failed", "success"}:
            return
        has_payment = payment_file.exists() or payment_file.is_symlink()
        if record.get("state") == "success" and has_payment:
            archive_completed_attempt(attempt, payment_file)
        else:
            archive_completed_attempt(attempt)
        step(f"Terminal outcome reached; markers archived to {attempt.parent / 'log'}.")
    except (BookingError, OSError) as exc:
        ok(f"Could not archive the booking markers ({exc}); guards retained for review.")


def prep_before_release(client: Client, config: dict, payload: dict,
                        use_ntp: bool = True, ntp_server: str | None = None) -> tuple[str, float, dict, dict | None]:
    """Run every call that can be done BEFORE the countdown.

    Executes the 7 preparation endpoints in the order the website uses, plus the
    gateway selection from GET /common/banks, so that at T=0 only
    /dms/continue and the booking remain. Returns
    (release_time_str, clock_offset_seconds, resolved_gateway, payment_fields).

      1. /common/getUserDetail/{userId}
      2. /common/isDonorFlag
      3. /dms/darshansummarySrivaniCurrentDay   (also gives release time)
      4. /eDonation/trustsandsubtrusts
      5. /dms/getnoOfPersons/{donation}
      6. /dms/validateAmount
      7. /common/getlinkstatus
    Plus: validate the payment gateway and measure the TTD clock offset.
    """
    count = int(payload["noOfPersons"])
    donation = payload["donationAmount"]

    if not payload.get("userId"):
        raise BookingError("No userId resolved from login. Cannot prepare.")

    step("[prep 1/7] Account profile (/common/getUserDetail)...")
    profile = object_response(client.call("POST", "/common/getUserDetail/" + payload["userId"]), "profile")
    if str(profile.get("userId")) != payload["userId"]:
        raise BookingError("Authenticated account does not match the logged-in user_id.")
    ok("Profile matches the authenticated account.")

    step("[prep 2/7] Donor flag (/common/isDonorFlag)...")
    client.call("POST", "/common/isDonorFlag")
    ok("Donor flag fetched.")

    step("[prep 3/7] SRIVANI quota summary (/dms/darshansummarySrivaniCurrentDay)...")
    summary = object_response(client.call("POST", "/dms/darshansummarySrivaniCurrentDay"), "quota")
    # Availability may update after preparation; quotaCount does not gate the
    # countdown. The booking response determines whether seats are available.
    print_quota_snapshot(summary)

    # Validate amounts/price now, while we have the summary, so nothing numeric
    # needs re-checking at T=0. Before the quota opens, the server publishes no
    # min/max/price (null); do NOT hard-stop on that — defer the check. The
    # booking response is the authoritative result (same "fire and let TTD
    # decide" principle this branch already uses for a missing release time).
    if _has_amounts(summary):
        lower = integer(summary.get("minAmount"), "server minAmount", 1)
        upper = integer(summary.get("maxAmount"), "server maxAmount", 1)
        if not lower <= donation <= upper:
            raise BookingError("Donation is outside the current server minimum/maximum.")
        live_price = integer(summary.get("darshanAmount"), "server darshanAmount", 1)
        if live_price * count != payload["darshanAmount"]:
            raise BookingError("Darshan price changed. Review the live portal and update the configuration.")
        ok(f"Amounts OK: donation INR {donation} in [{lower},{upper}]; price INR {live_price}/person.")
    else:
        ok("Server has not published min/max/price yet (quota not open); "
           "deferring amount validation (the booking response is authoritative).")

    release = summary.get("quotaReleaseTime")
    # When the server reports no release time ("Remaining Time N/A"), do NOT
    # exit. Fire /dms/continue and the booking immediately so TTD's own backend
    # response is captured and printed (e.g. the "bookings currently in
    # progress" / quota JSON). "" is the fire-immediately sentinel below.
    if not isinstance(release, str) or not release.strip():
        ok("Remaining Time N/A (server did not report a quota release time); "
           "will fire /dms/continue immediately to capture TTD's response.")
        release = ""

    step("[prep 4/7] Trusts and sub-trusts (/eDonation/trustsandsubtrusts)...")
    trusts = client.call("POST", "/eDonation/trustsandsubtrusts")
    ok("Trust list fetched.")

    step(f"[prep 5/7] Donation entitlement (/dms/getnoOfPersons/{donation})...")
    persons = object_response(client.call("POST", f"/dms/getnoOfPersons/{donation}"), "pilgrim count")
    entitled = integer(persons.get("NoOfPersons"), "server NoOfPersons", 1)
    if entitled != count:
        raise BookingError("The donation entitlement does not match the configured pilgrim count.")
    ok(f"Donation entitles {entitled} person(s); requested {count}.")

    step("[prep 6/7] Validate amount (/dms/validateAmount)...")
    result = client.call("POST", "/dms/validateAmount", {"amount": str(donation)})
    if result is not None:
        raise BookingError("Amount validation changed: expected the captured empty response. Review before proceeding.")
    ok("Amount accepted.")

    step("[prep 7/7] Link status (/common/getlinkstatus)...")
    client.call("POST", "/common/getlinkstatus")
    ok("Link status fetched.")

    # Resolve the configured bank before the countdown and /dms/continue.
    bank = select_gateway(config, client)
    payment_fields = None
    if config.get("initiate_payment") is not False:
        payment_fields = icici_payment.payment_fields(profile, trusts, payload, config, bank)
        ok(f"{bank['paymentGatewayName']} payment profile, trust and total checked before booking.")

    # Clock offset used by the countdown. The release instant is on TTD's wall
    # clock, so TTD's clock is the one to track -- not true time, and not the
    # local clock.
    #
    # Sources, best first:
    #   1. measure_server_clock_offset(): intersects Date-header bounds over
    #      many probes, which pins TTD's clock to roughly one round trip.
    #   2. NTP: precise, but it measures TRUE time. Kept as a cross-check, and
    #      as the fallback when the probe fails.
    #   3. A single passive Date header: only +/-500 ms, because Date is
    #      truncated to whole seconds.
    offset = 0.0
    ntp_measured: float | None = None
    if use_ntp:
        server = ntp_server or DEFAULT_NTP_SERVER
        step(f"Measuring clock offset via NTP ({server})...")
        try:
            ntp_measured = ntp_offset(server)
            offset = ntp_measured
            ok(f"NTP clock offset {offset*1000:+.0f} ms (read-only; system clock unchanged).")
        except (OSError, socket.timeout) as exc:
            ok(f"NTP query failed ({exc}); falling back to the TTD Date-header offset.")
            offset = client.clock_offset if client.clock_offset is not None else 0.0
            ok(f"Using offset {offset*1000:+.0f} ms.")
    else:
        offset = client.clock_offset if client.clock_offset is not None else 0.0
        ok(f"NTP disabled; using TTD Date-header offset {offset*1000:+.0f} ms.")

    # Opt-in by config. Defaulting this ON would make every caller that runs
    # prep with an ad-hoc config (the test suite included) issue live probe
    # requests to TTD. srivani-config.json enables it for real runs.
    if config.get("clock_probe_enabled", False) is True:
        probe_samples = integer(config.get("clock_probe_samples",
                                           DEFAULT_CLOCK_PROBE_SAMPLES),
                                "clock_probe_samples", 1)
        probe_seconds = float(config.get("clock_probe_seconds",
                                         DEFAULT_CLOCK_PROBE_SECONDS) or
                              DEFAULT_CLOCK_PROBE_SECONDS)
        step(f"Pinning TTD's own clock ({probe_samples} Date probes over "
             f"{probe_seconds:g}s, read-only)...")
        try:
            server_offset, uncertainty, used = measure_server_clock_offset(
                samples=probe_samples, max_seconds=probe_seconds,
                token=client.token)
        except (BookingError, OSError) as exc:
            ok(f"Server clock probe failed ({exc}); keeping offset "
               f"{offset*1000:+.0f} ms.")
        else:
            ok(f"TTD clock offset {server_offset*1000:+.0f} ms "
               f"+/-{uncertainty*1000:.0f} ms from {used} probe(s).")
            if ntp_measured is not None:
                drift = server_offset - ntp_measured
                ok(f"TTD's clock differs from true time by {drift*1000:+.0f} ms "
                   "(countdown follows TTD, which is what the release time is on).")
            offset = server_offset

    step("Preparation complete. Only /dms/continue and booking remain after the timer.")
    return release.strip(), offset, bank, payment_fields


def wait_for_release(client: Client, original_day: date,
                     release: str | None = None, offset: float | None = None,
                     fire_after_ms: float = 0.0, payload: dict | None = None,
                     warm_lead_ms: float = 0.0, warm_count: int = 0,
                     resync_lead_ms: float = 0.0,
                     resync_samples: int = DEFAULT_CLOCK_PROBE_SAMPLES,
                     resync_seconds: float = DEFAULT_CLOCK_PROBE_SECONDS) -> None:
    """Count down to the server's quotaReleaseTime; return at releaseTime + fire_after_ms.

    If `release` (HH:MM:SS) and `offset` (server-local clock delta, seconds) are
    provided, they are used directly, no extra summary fetch or clock probe, so
    all prep happens BEFORE the countdown and /dms/continue fires immediately on
    return. Otherwise they are fetched here (legacy path).

    `fire_after_ms` is a signed offset in milliseconds; the default 0.0 targets
    the release time itself. The final 2 ms use a busy-spin (no sleep)
    to reduce sleep delays. Clock accuracy, OS scheduling, request preparation
    and network latency still affect actual dispatch and arrival times.

    When `payload` is supplied and its slotName is not yet set, a fresh summary
    is fetched at 30 seconds remaining to capture the live Reporting Time
    (slottime) from the server and populate payload["slotName"].
    """
    # An empty string is the "fire immediately" sentinel from prep: the server
    # reported no release time, so there is nothing to count down to. Proceed
    # straight to /dms/continue + booking so TTD's backend response is captured.
    if release == "":
        ok("Remaining Time N/A; no countdown. Firing /dms/continue immediately.")
        return
    if release is None:
        step("Fetching quota release time to time the submission...")
        summary = object_response(client.call("POST", "/dms/darshansummarySrivaniCurrentDay"), "quota")
        release = summary.get("quotaReleaseTime")
    # Server gave no usable release time on the legacy fetch path: fire now too.
    if not isinstance(release, str) or not release.strip():
        ok("Remaining Time N/A (server did not report a quota release time); "
           "firing /dms/continue immediately.")
        return
    try:
        release_time = datetime.strptime(release.strip(), "%H:%M:%S").time()
    except ValueError:
        ok(f"Remaining Time N/A (unrecognized release time format: {release!r}); "
           "firing /dms/continue immediately.")
        return

    # Sync to TTD's clock, not the local one. The release time is on the
    # server's wall clock; if the server is ahead/behind our Mac, counting on
    # local time fires early or late. offset = server_clock - local_clock.
    if offset is None:
        # Use the offset learned passively from earlier API calls' Date headers;
        # no dedicated polling. Falls back to the local clock if unknown.
        offset = client.clock_offset if client.clock_offset is not None else 0.0
        ok(f"Server clock offset {offset*1000:+.0f} ms (from response Date headers; no polling).")

    def server_time() -> float:
        """Unix timestamp adjusted to the TTD server clock."""
        return time.time() + offset

    def server_now() -> datetime:
        return now_ist() + timedelta(seconds=offset)

    def compute_fire_at() -> float:
        """Absolute deadline: releaseTime + fire_after_ms on the server clock.

        Recomputed whenever `offset` changes, because the deadline is derived
        from the server-side wall clock and a corrected offset moves it.
        """
        release_dt = server_now().replace(
            hour=release_time.hour, minute=release_time.minute,
            second=release_time.second, microsecond=0,
        )
        return release_dt.timestamp() + fire_after_ms / 1000.0

    fire_at: float = compute_fire_at()
    ok(f"Release time {release} IST (server clock). "
       f"/dms/continue target: release {fire_after_ms:+.0f} ms.")

    if server_time() >= fire_at:
        ok("Scheduled /dms/continue start has already arrived (server clock). Proceeding now.")
        return

    interactive = sys.stdout.isatty()
    last_shown = None  # last whole-second value we printed, to avoid flooding
    slot_fetched = False  # fetch slottime once at 30 s remaining
    pool_warmed = False  # pre-establish connections once at warm_lead_ms
    clock_resynced = False  # re-measure TTD's clock once at resync_lead_ms
    while True:
        ts = server_time()
        if now_ist().date() != original_day:
            print()  # end the countdown line
            raise BookingError("India's calendar date changed during the wait. Start with a fresh configuration.")
        rem_s = fire_at - ts
        if rem_s <= 0:
            break
        total = int(rem_s)

        # Re-measure TTD's clock close to the target. The prep-time offset can
        # be many minutes old by now, and over that gap it degrades two ways:
        # the local crystal drifts (10-50 ppm, so tens of ms over ~12 min), and
        # the host's own time daemon may step time.time() mid-wait, which
        # silently shifts the deadline. Re-probing here re-anchors both, and
        # fire_at is recomputed from the corrected offset.
        if (not clock_resynced and resync_lead_ms > 0
                and rem_s <= resync_lead_ms / 1000.0
                # Leave room for the probe window plus a safety margin so the
                # measurement can never run into the deadline itself.
                and rem_s > (resync_seconds + 1.0)):
            clock_resynced = True
            try:
                new_offset, uncertainty, used = measure_server_clock_offset(
                    samples=resync_samples, max_seconds=resync_seconds,
                    token=client.token)
            except (BookingError, OSError) as exc:
                ok(f"Clock re-sync failed ({exc}); keeping the prep-time offset.")
            else:
                correction = (new_offset - offset) * 1000.0
                offset = new_offset
                previous_fire_at = fire_at
                fire_at = compute_fire_at()
                ok(f"Clock re-synced {rem_s:.0f}s out: TTD offset "
                   f"{new_offset*1000:+.0f} ms +/-{uncertainty*1000:.0f} ms from "
                   f"{used} probe(s); correction {correction:+.0f} ms, target moved "
                   f"{(fire_at - previous_fire_at)*1000:+.0f} ms.")
                continue  # re-evaluate the remaining time against the new target

        # At 30 seconds remaining, fetch a fresh summary to get the live
        # Reporting Time (slottime), print the snapshot, and populate slotName.
        # Shortly before the target, open the pooled connections the burst and
        # the booking POST will use, so none of them pays a handshake.
        if (not pool_warmed and warm_lead_ms > 0 and warm_count > 0
                and rem_s <= warm_lead_ms / 1000.0 and rem_s > 0.05
                and getattr(client, "pool", None) is not None):
            pool_warmed = True
            try:
                client.warm_connections(warm_count)
            except (BookingError, OSError) as exc:
                ok(f"Connection warm-up failed ({exc}); requests will connect on demand.")

        if (not slot_fetched and rem_s <= 30.0):
            slot_fetched = True
            try:
                ok("30 s to release: fetching live quota snapshot from server...")
                snap = object_response(
                    client.call("POST", "/dms/darshansummarySrivaniCurrentDay"), "quota")
                print_quota_snapshot(snap)
                if payload is not None and not payload.get("slotName"):
                    live_slot = snap.get("slottime")
                    if isinstance(live_slot, str) and live_slot.strip():
                        payload["slotName"] = live_slot.strip()
                        ok(f"Reporting Time (slotName) set to: {payload['slotName']}")
                    else:
                        ok("slottime not yet available in server response; slotName remains unset.")
            except (BookingError, OSError) as exc:
                ok(f"Could not fetch quota snapshot at 30 s ({exc}).")

        hrs, rem = divmod(total, 3600)
        mins, secs = divmod(rem, 60)
        # Keep console output out of the final 2 ms and finish the interactive
        # countdown line before the deadline, so returning needs no flush.
        if rem_s > 0.002 and total != last_shown:
            line = f"     Remaining Time {hrs:02d}:{mins:02d}:{secs:02d} (release {release} IST)"
            if interactive:
                print("\r" + line + "   ", end="\n" if total == 0 else "", flush=True)
            else:
                print(line, flush=True)  # one line per second when piped
            last_shown = total
        # Coarse sleep while far out; 0.5 ms steps under 2 s; busy-spin the
        # final 2 ms to avoid a sleep spanning the deadline.
        if rem_s > 2.0:
            time.sleep(min(0.25, rem_s - 1.0))
        elif rem_s > 0.002:
            time.sleep(0.0005)  # 0.5 ms steps over the last 2 seconds
        # else: busy-spin until the target; scheduling can still delay it.


def wait_for_quota(client: Client, payload: dict, config: dict, original_day: date) -> None:
    """Poll the quota summary until quotaCount >= requested, within a window.

    Around the release moment quota can flip from 0 to available with a small
    delay, and a few seconds of late start shouldn't cause a stop. This polls
    briefly and stops with a clear message if quota never opens in the window
    (which means slots are genuinely unavailable/exhausted). It does NOT hammer
    the server: interval and window are bounded and configurable.

    Config keys (all optional):
      quota_poll_seconds   total time to keep polling      (default 20)
      quota_poll_interval  seconds between polls            (default 1.0)
    """
    count = int(payload["noOfPersons"])
    window = integer(config.get("quota_poll_seconds", 20), "quota_poll_seconds", 0)
    interval = float(config.get("quota_poll_interval", 1.0) or 1.0)
    if interval < 0.5:
        interval = 0.5  # never poll faster than twice a second

    step(f"Waiting for quota to open (up to {window}s, checking every {interval:g}s)...")
    deadline = time.time() + window
    attempt_num = 0
    last_quota = None
    while True:
        attempt_num += 1
        if now_ist().date() != original_day:
            raise BookingError("India's calendar date changed while waiting for quota. Start fresh.")
        summary = object_response(client.call("POST", "/dms/darshansummarySrivaniCurrentDay"), "quota")
        quota = integer(summary.get("quotaCount"), "server quotaCount")
        if quota != last_quota:
            ok(f"Poll {attempt_num}: quotaCount={quota} (need {count}).")
            last_quota = quota
        if quota >= count:
            ok(f"Quota is open (quotaCount={quota}). Proceeding.")
            return
        if time.time() >= deadline:
            raise BookingError(
                f"Quota did not open within {window}s (quotaCount stayed below {count}). "
                "Slots appear unavailable/exhausted; no booking submitted."
            )
        time.sleep(interval)


def booking_outcome(data: Any) -> str:
    """An orderId establishes order creation, not a paid ticket."""
    if not isinstance(data, dict):
        return "unknown"
    order = data.get("orderId")
    accepted = isinstance(order, str) and bool(order.strip())
    message = str(data.get("message", "")).strip().upper()
    rejected = bool(data.get("error") or data.get("errMsg") or data.get("errorMessage"))
    rejected = rejected or message in {"FAILED", "FAILURE", "ERROR"} or data.get("success") is False
    if rejected:
        other_success = message == "SUCCESS" or data.get("success") is True or _find_booking_reference(data)
        return "unknown" if accepted or other_success else "failed"
    return "success" if accepted else "unknown"


def _response_is_failure(data: Any) -> bool:
    return booking_outcome(data) == "failed"


def replace_private_json(path: Path, data: Any) -> None:
    """Atomically replace a private state file without removing its old guard."""
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                         prefix=".srivani-state-", delete=False) as stream:
            temporary = Path(stream.name)
            json.dump(data, stream, indent=2)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def _attempt_record(attempt_file: Path) -> dict | None:
    """Read a regular JSON state record without following symbolic links."""
    if attempt_file.is_symlink() or not attempt_file.is_file():
        return None
    try:
        data = json.loads(attempt_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _prior_attempt_failed(attempt_file: Path) -> bool:
    """True if the previous attempt marker records a confirmed failure.

    This compatibility helper recognizes only a recorded "failed" state.
    """
    data = _attempt_record(attempt_file)
    return bool(data and data.get("state") == "failed")


def _find_booking_reference(result: Any) -> str | None:
    """Search for references when detecting contradictory booking replies.

    A reference combined with an error means the outcome may be uncertain.
    Actual ICICI initiation requires the captured top-level orderId field.
    """
    ref_keys = (
        "bookingId", "bookingID", "booking_id", "bookingRefId", "referenceId",
        "referenceNo", "transactionId", "txnId", "orderId", "dmsBookingId",
    )
    stack = [result]
    while stack:
        cur = stack.pop()
        if isinstance(cur, dict):
            for k, v in cur.items():
                if k in ref_keys and not isinstance(v, bool) and isinstance(v, (str, int)) and str(v).strip():
                    return str(v).strip()
                if isinstance(v, (dict, list)):
                    stack.append(v)
        elif isinstance(cur, list):
            stack.extend(cur)
    return None


def initiate_payment(client: Client, config: dict, bank: dict, booking_result: Any,
                     payment_file: Path, nonce: str, fields: dict | None) -> dict | None:
    """Initiate the selected captured gateway once and save its private redirect."""
    if config.get("initiate_payment") is False:
        step("Automatic payment initiation disabled. Continue via your TTD account.")
        return None
    gateway = bank.get("paymentGatewayName")
    expected_id = integer(bank.get("pgId"), "selected payment gateway ID", 1)
    if (gateway != configured_gateway(config) or not fields
            or fields.get("pgId") != str(expected_id)):
        raise BookingError("Payment prerequisites do not match the selected gateway.")
    if booking_outcome(booking_result) != "success":
        raise UncertainResult("No unambiguous orderId; payment was not initiated.")
    order_id = booking_result["orderId"].strip()
    body = {**fields, "orderId": order_id}
    # Exclusive marker BEFORE the consequential POST. On errors this remains,
    # and a rerun cannot initiate another payment or create another booking.
    record = {"created_at": now_ist().isoformat(), "orderId": order_id,
              "state": "payment_initiation_may_have_been_sent", "paymentGatewayName": gateway,
              "amount": fields["amount"], "currency": "INR"}
    create_private_json(payment_file, record)
    step(f"Initiating {gateway} checkout (POST {PAYMENT_PATH})...")
    try:
        url = icici_payment.initiate(client.opener, client.token, nonce, body)
    except icici_payment.PaymentUncertain as exc:
        raise UncertainResult(str(exc)) from exc
    pay = {**record, "state": "checkout_ready_payment_unverified", "paymentUrl": url}
    try:
        replace_private_json(payment_file, pay)
        ok(f"Private checkout redirect saved to {payment_file}.")
    except OSError:
        ok("Could not save the checkout URL; the original payment guard is retained.")
    return pay


def print_payment_handoff(pay: dict | None) -> None:
    if pay:
        print(f"Order created: {pay['orderId']}. {pay['paymentGatewayName']} checkout is ready; payment is NOT confirmed.")
        print("The token-bearing checkout URL is kept in the private payment file, not printed.")
    else:
        print(f"Review the existing order in your TTD account: {BASE}/#/devotee-dashboard/dashboard")


def save_payment_observation(payment_file: Path, pay: dict, observation: dict) -> bool:
    """Persist completion evidence during checkout, retaining the existing guard."""
    updated = {**pay, **observation, "updated_at": now_ist().isoformat()}
    try:
        replace_private_json(payment_file, updated)
    except OSError:
        return False
    pay.update(updated)
    state = observation["state"]
    if state == "payment_completion_observed":
        print("Paytm payment success and the matching TTD acknowledgement were observed. "
              "Check your darshan receipt in TTD history.", flush=True)
    elif state == "gateway_success_ttd_unverified":
        print("Paytm reported payment success. Waiting for the matching TTD acknowledgement.", flush=True)
    elif state == "payment_confirmation_conflict":
        print("Payment evidence contains conflicting transaction identities. "
              "Review the order in TTD history before taking further action.", flush=True)
    return True


def release_timestamp(release: str | None, offset: float) -> float | None:
    """Return the release time as a server-clock unix timestamp, or None if the
    release string is missing/unparseable (the fire-immediately case)."""
    if not isinstance(release, str) or not release.strip():
        return None
    try:
        rt = datetime.strptime(release.strip(), "%H:%M:%S").time()
    except ValueError:
        return None
    server_now = now_ist() + timedelta(seconds=offset)
    release_dt = server_now.replace(hour=rt.hour, minute=rt.minute,
                                    second=rt.second, microsecond=0)
    return release_dt.timestamp()


def continue_burst(client: Client, payload: dict, deadline: float,
                   interval_ms: float, offset: float,
                   original_day: date, count: int = 0,
                   per_request_timeout: float = 10.0) -> dict:
    """Launch `count` /dms/continue attempts and return the first that returns
    message == "SUCCESS" with a usable nonce.

    `interval_ms` controls the spacing: 0 fires all of them simultaneously,
    a positive value staggers them that many ms apart.

    Attempts are CONCURRENT: each is launched in its own thread and the next
    launch does NOT wait for the previous response. This is what makes "N
    attempts inside a short window" possible. A sequential burst cannot: a
    single /dms/continue against TTD takes 145-427 ms (median ~228 ms measured
    from this project's own capture logs), so a window shorter than one round
    trip fits exactly one sequential attempt no matter how small the interval.

    `deadline` (server-clock unix timestamp, normally the release time) bounds
    only the LAUNCH window. Replies are still collected after it: with a lead
    shorter than one round trip every reply necessarily lands after release,
    and the nonce is just as usable then. The booking POST is gated separately
    on release+0 by the caller, so collecting late never books early.

    STOP-ON-FIRST-SUCCESS: once a usable nonce arrives, attempts not yet
    launched are skipped and in-flight ones are abandoned (their nonces are
    never used). /dms/continue only mints a nonce and books nothing, so firing
    several carries no duplicate-order risk; the booking POST still fires once.

    Returns the winning /dms/continue JSON object (dict with paymentNonce).
    Raises BookingError if no attempt produced a usable nonce.
    """
    interval = max(0.0, interval_ms / 1000.0)
    if count <= 0:
        # Derive from the remaining launch window when the caller didn't say.
        remaining = deadline - (time.time() + offset)
        count = max(1, int(round(remaining / interval))) if interval > 0 else 1
    # Hard cap. Each attempt is a thread, so an over-large lead, a wrong clock
    # offset or a far-future deadline must not be able to spawn an unbounded
    # number of requests at TTD (or threads here).
    count = max(1, min(int(count), MAX_CONTINUE_BURST_ATTEMPTS))

    results: "queue.Queue[tuple[bool, Any]]" = queue.Queue()
    # Set as soon as one attempt wins, so attempts not yet launched are skipped.
    won_event = Event()

    def attempt(idx: int) -> None:
        # A fresh opener per thread avoids sharing one connection object across
        # threads; the capture layer stays thread-safe per request. Mirrors
        # Client.continue_nonce_race.
        if won_event.is_set():
            results.put((False, "skipped: winner already found"))
            return
        # With pooling, every attempt takes its own warm connection from the
        # shared pool (acquire hands out exclusive connections), so none of
        # them pays a handshake and no connection object is shared across
        # threads. Without pooling, fall back to a fresh opener per thread.
        opener = client.opener if getattr(client, "pool", None) is not None else \
            capture_opener(urllib.request.build_opener(NoRedirect()))
        headers = {
            "Accept": "application/json, text/plain, */*",
            "Content-Type": "application/json", "Origin": BASE, "Referer": BASE + "/",
            "ttd-auth-token": client.token,
            "Cache-Control": "no-cache, no-store, max-age=0", "Pragma": "no-cache",
        }
        request = urllib.request.Request(BASE + "/dms/continue", data=None,
                                         headers=headers, method="POST")
        if won_event.is_set():
            results.put((False, "skipped: winner already found"))
            return
        started = time.monotonic()
        try:
            with opener.open(request, timeout=per_request_timeout) as response:
                raw = response.read(2_000_001)
                elapsed = (time.monotonic() - started) * 1000
                data = json.loads(raw) if raw.strip() else None
                nonce = data.get("paymentNonce") if isinstance(data, dict) else None
                if isinstance(data, dict) and data.get("message") == "SUCCESS" \
                        and isinstance(nonce, str) and nonce:
                    if won_event.is_set():
                        results.put((False, "late: winner already found"))
                        return
                    won_event.set()
                    step(f"/dms/continue burst attempt {idx} WON in {elapsed:.0f} ms; "
                         "dropping the rest.")
                    results.put((True, data))
                else:
                    results.put((False, "no usable nonce"))
        except Exception as exc:  # noqa: BLE001 - a losing attempt must not crash the run
            results.put((False, f"{type(exc).__name__}"))

    launched = 0
    for i in range(count):
        if won_event.is_set():
            break
        if now_ist().date() != original_day:
            raise BookingError("Date changed during Continue burst; no booking submitted.")
        # Stop launching once the lead window has elapsed, so a delayed launch
        # cannot spill past the release. The first attempt always goes out.
        if i > 0 and (time.time() + offset) >= deadline:
            break
        Thread(target=attempt, args=(i + 1,), daemon=True).start()
        launched += 1
        # Stagger the launches; do not wait for replies. Skip the trailing
        # sleep after the last launch so the window is not overshot.
        if i + 1 < count and interval > 0:
            time.sleep(interval)

    # Collect until the first success, or until every launched attempt reports.
    failures = 0
    wait_until = time.monotonic() + per_request_timeout + 1.0
    while failures < launched:
        remaining = wait_until - time.monotonic()
        if remaining <= 0:
            break
        try:
            won, data = results.get(timeout=remaining)
        except queue.Empty:
            break
        if won:
            return data
        failures += 1
    raise BookingError(
        f"All {launched} /dms/continue burst attempts failed to return a "
        f"usable paymentNonce; no booking sent."
    )


def submit_once(client: Client, config: dict, payload: dict, attempt: Path,
                payment_file: Path, reveal_aadhaar: bool = False,
                use_ntp: bool = True, ntp_server: str | None = None,
                force_clear_stale: bool = False):
    configured_gateway(config)
    with submission_file_lock(attempt, payment_file):
        prepare_submission_files(attempt, payment_file, force_clear_stale=force_clear_stale)
        try:
            return _submit_once(client, config, payload, attempt, payment_file,
                                reveal_aadhaar, use_ntp, ntp_server)
        except icici_payment.PaymentError as exc:
            raise BookingError(str(exc)) from exc


def _submit_once(client: Client, config: dict, payload: dict, attempt: Path,
                payment_file: Path, reveal_aadhaar: bool = False,
                use_ntp: bool = True, ntp_server: str | None = None):
    # Login is performed in code by this script, so the old
    # "official_login_and_captcha_completed" acknowledgement is no longer
    # required. The remaining flags are legal declarations the user must make.
    for key in ("indian_citizenship_declared", "corpus_split_accepted", "terms_accepted"):
        if config.get(key) is not True:
            raise BookingError(f"Complete and acknowledge {key} before submitting.")
    original_day = now_ist().date()

    # PHASE 1 — do everything that can be done ahead of time: the 7 prep calls,
    # amount/price validation, gateway resolution, and clock sync. This returns
    # the release time and offset so the countdown needs no further network.
    release, offset, bank, payment_fields = prep_before_release(client, config, payload,
                                                use_ntp=use_ntp, ntp_server=ntp_server)

    # continue_lead_ms: fire /dms/continue this many milliseconds BEFORE the
    # release time to pre-mint the payment nonce, so the booking POST can fire
    # at release+0 instead of release + continue-latency. 0 disables (legacy:
    # continue fires at release, after the fresh quota snapshot). The booking
    # POST still waits for release+0 regardless.
    #
    # Why the lead is seconds, not milliseconds: /dms/continue is the call that
    # collapses under release-time load. It was measured at 21.5 s in a browser
    # HAR and 10.7 s in a packet capture, both when fired AT the release
    # instant. A lead shorter than that leaves the booking waiting on a stalled
    # nonce. Minting a few seconds early steps out of that congestion window.
    #
    # Two separate limits bound how early this can be:
    #   * TTD's nonce TTL. Evidence from a successful booking in the HAR: the
    #     nonce was accepted 8.99 s after it was issued, so a TTL of at least
    #     ~9 s holds. This is NOT the binding constraint at these values.
    #   * Whether TTD will issue a nonce at all before the release opens. This
    #     is the binding one, and it is only demonstrated at ~1 s, which is
    #     what earlier runs used successfully. Hence the 1000 ms default:
    #     the largest lead known to work rather than the largest that fits
    #     inside the TTL. Raise it one step at a time and watch for the burst
    #     returning no usable nonce.
    #
    # With a 1 s lead the cushion absorbs a continue that takes up to ~1 s.
    # Beyond that the booking is delayed by (actual - lead), which is what the
    # simultaneous burst is for: only the fastest of the attempts has to land
    # quickly.
    continue_lead_ms = float(config.get("continue_lead_ms", 0) or 0)
    # Spacing between the /dms/continue attempts in the lead window.
    #   0  = fire them all simultaneously at release - continue_lead_ms
    #   >0 = stagger them this many ms apart across the lead window
    # Read without `or`, so an explicit 0 stays 0 instead of falling back to
    # the 50 ms default that applies only when the key is absent.
    _raw_interval = config.get("continue_burst_interval_ms", 50)
    continue_burst_interval_ms = float(50 if _raw_interval is None else _raw_interval)
    # How many attempts to launch, settable directly with continue_burst_count.
    # When unset it is derived: staggered bursts fill the lead window
    # (lead / interval), and a simultaneous burst (interval 0) cannot be
    # divided that way so it defaults to DEFAULT_SIMULTANEOUS_BURST.
    # The attempts are launched concurrently either way, so this is a real
    # request count, not a best-effort rate: a sequential burst could only fit
    # one request into a 50 ms window, because one /dms/continue takes
    # 145-427 ms.
    continue_burst_count = integer(config.get("continue_burst_count", 0),
                                   "continue_burst_count", 0)
    if continue_burst_count <= 0:
        continue_burst_count = (
            max(1, int(round(continue_lead_ms / continue_burst_interval_ms)))
            if continue_burst_interval_ms > 0 else DEFAULT_SIMULTANEOUS_BURST
        )
    early_continue = continue_lead_ms > 0
    # Resolve the offset the burst/countdown will use (same rule wait_for_release
    # applies) so the burst deadline lines up with the release instant.
    burst_offset = offset if offset is not None else (
        client.clock_offset if client.clock_offset is not None else 0.0)
    release_ts = release_timestamp(release, burst_offset) if early_continue else None
    # If the release time is unusable, there is nothing to pre-empt; fall back
    # to the normal (fire-at-release) path.
    if release_ts is None:
        early_continue = False

    # PHASE 2 — count down to the server's release time using the pre-fetched
    # values (no extra calls during the wait). With an early-continue lead, the
    # first countdown targets release - continue_lead_ms so the burst begins
    # ahead of the open; otherwise it targets release+0.
    # Warm one connection per burst attempt plus one for the booking POST (and
    # the release-time snapshot on the legacy path). Default lead is 3 s:
    # enough for the parallel handshakes, short enough that the connections are
    # still well inside the pool's 15 s idle limit when the burst fires.
    warm_lead_ms = float(config.get("warm_lead_ms", 3000) or 0)
    warm_count = integer(config.get("warm_count", continue_burst_count + 1),
                         "warm_count", 0)
    # clock_resync_lead_ms: re-measure TTD's clock this many ms before the
    # countdown target, so a prep-time offset that is minutes old is corrected
    # before it matters. 0 disables. Only meaningful when the probe is enabled.
    #
    # Default 60 s (00:01:00 remaining). Residual drift over the final minute
    # is negligible -- a 50 ppm crystal moves ~3 ms in 60 s -- and measuring
    # here keeps the probe's 3 s of requests well away from the release, where
    # TTD's backend is already saturated.
    resync_lead_ms = float(config.get("clock_resync_lead_ms", 60000) or 0)
    if config.get("clock_probe_enabled", False) is not True:
        resync_lead_ms = 0.0
    resync_samples = integer(config.get("clock_probe_samples",
                                        DEFAULT_CLOCK_PROBE_SAMPLES),
                             "clock_probe_samples", 1)
    resync_seconds = float(config.get("clock_probe_seconds",
                                      DEFAULT_CLOCK_PROBE_SECONDS) or
                           DEFAULT_CLOCK_PROBE_SECONDS)
    wait_for_release(client, original_day, release=release, offset=offset,
                     fire_after_ms=(-continue_lead_ms if early_continue else 0.0),
                     payload=payload,
                     warm_lead_ms=warm_lead_ms, warm_count=warm_count,
                     resync_lead_ms=resync_lead_ms,
                     resync_samples=resync_samples,
                     resync_seconds=resync_seconds,
                     )

    # PHASE 3 — timer reached the continue target.
    #
    # Fetch a fresh quota snapshot before firing. Skip it when firing Continue
    # early: at release-lead the snapshot adds latency right before the nonce
    # fetch and quota is not open yet, so defer the snapshot to the legacy path.
    if not early_continue:
        step("Fetching fresh quota snapshot at release time...")
        _snap = object_response(client.call("POST", "/dms/darshansummarySrivaniCurrentDay"), "quota")
        print_quota_snapshot(_snap)
        if not payload.get("slotName"):
            live_slot = _snap.get("slottime")
            if isinstance(live_slot, str) and live_slot.strip():
                payload["slotName"] = live_slot.strip()
                ok(f"Reporting Time (slotName) set to: {payload['slotName']}")
    else:
        if now_ist().date() != original_day:
            raise BookingError("Date changed before Continue; no booking submitted.")
        if continue_burst_interval_ms > 0:
            ok(f"Launching {continue_burst_count} concurrent /dms/continue attempts, one every "
               f"{continue_burst_interval_ms:.0f} ms across the last {continue_lead_ms:.0f} ms "
               "before release (stop on first nonce); booking POST still waits for release+0.")
        else:
            ok(f"Launching {continue_burst_count} simultaneous /dms/continue attempts at "
               f"release -{continue_lead_ms:.0f} ms (stop on first nonce); "
               "booking POST still waits for release+0.")

    # Step A: mint a fresh /dms/continue nonce.
    #  - Early path: burst one request every continue_burst_interval_ms during
    #    the lead window, stop on the first usable nonce (drop the rest).
    #  - Legacy path: a single concurrent race at release. Under release-time
    #    load a single continue can stall for seconds; /dms/continue books
    #    nothing, so racing/bursting it is safe; the booking still fires once.
    if early_continue:
        cont_result = continue_burst(
            client, payload, deadline=release_ts,
            interval_ms=continue_burst_interval_ms,
            offset=burst_offset, original_day=original_day,
            count=continue_burst_count,
            per_request_timeout=float(config.get("continue_timeout_seconds", 10.0) or 10.0))
    else:
        race_count = integer(config.get("continue_race_count", 3), "continue_race_count", 1)
        race_timeout = float(config.get("continue_timeout_seconds", 4.0) or 4.0)
        cont_result = client.continue_nonce_race(count=race_count, per_request_timeout=race_timeout)
    nonce = cont_result.get("paymentNonce")
    if cont_result.get("message") != "SUCCESS" or not isinstance(nonce, str) or not nonce:
        raise BookingError("Continue did not return SUCCESS and a fresh paymentNonce.")

    # With an early-continue lead, the nonce is now in hand but quota may not be
    # open yet. Wait out any remaining lead so the booking POST fires at
    # release+0, not before (a pre-release booking would be rejected).
    if early_continue:
        wait_for_release(client, original_day, release=release, offset=offset,
                         fire_after_ms=0.0, payload=payload)
        if now_ist().date() != original_day:
            raise BookingError("Date changed while awaiting release; no booking submitted.")

    # Step B: durably create the exclusive guard before the booking POST. A
    # background write races the request and can lose the guard on a timeout or
    # process exit, or allow a booking despite a failed marker write.
    fingerprint = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
    create_private_json(attempt, {
        "created_at": now_ist().isoformat(), "payload_sha256": fingerprint,
        "state": "submission_may_have_been_sent_check_response_and_TTD_history",
    })

    # Step C: send once, with the guard retained even if the request raises.
    result = client.call("POST", BOOKING_PATH, payload, nonce=nonce)
    ok(f"Booking response received; attempt marker: {attempt}.")
    # Print the full booking response at runtime instead of saving a file.
    print("---------------------------------------------------------------", flush=True)
    print("", flush=True)
    print("BOOKING RESPONSE (srivani-response):", flush=True)
    print("", flush=True)
    print(json.dumps(result, indent=2, ensure_ascii=False), flush=True)
    print("", flush=True)
    print("---------------------------------------------------------------", flush=True)

    # Record the outcome so a new run can archive confirmed failure/success or
    # keep blocking an uncertain attempt. No response file.
    outcome = booking_outcome(result)
    record = {"created_at": now_ist().isoformat(), "state": outcome}
    if outcome == "success":
        record["orderId"] = result["orderId"].strip()
    try:
        replace_private_json(attempt, record)
    except OSError:
        ok("Could not update booking outcome; the original attempt guard is retained.")
    if outcome == "unknown":
        raise UncertainResult("Booking response did not establish a usable orderId. "
                              "Check TTD history; payment was not initiated.")
    if outcome == "failed":
        archive_terminal_outcome(attempt, payment_file)
        raise BookingError("TTD rejected the booking; payment was not initiated. Review the response above.")

    print(f"Order ID: {result['orderId'].strip()}", flush=True)

    # Print the pilgrim details as CONFIRMED BY THE SERVER in the booking reply.
    step("Reading pilgrim details confirmed by the server...")
    print_confirmed_pilgrims(result, reveal_aadhaar=reveal_aadhaar)
    print("Booking request accepted by TTD. Payment is NOT yet done.")

    def continue_payment(browser=None):
        pay = initiate_payment(client, config, bank, result, payment_file, nonce, payment_fields)
        print_payment_handoff(pay)
        if pay and browser is not None:
            observation = browser.open(
                pay["paymentUrl"], client.token, nonce, order_id=pay["orderId"], amount=pay["amount"],
                on_update=lambda observation: save_payment_observation(payment_file, pay, observation))
            if isinstance(observation, dict):
                # The final summary reports what was observed even if storage
                # stayed unavailable; open() explicitly warns about that case.
                return {**pay, **observation}
        elif pay:
            print("Browser opening disabled. The saved URL alone may require authenticated TTD context.")
            print("Do not rerun --submit to reopen payment; review the existing order on TTD.")
        return pay

    if config.get("initiate_payment") is not False and config.get("open_payment_page") is not False:
        # Launch only after an accepted order is recorded. If launch fails,
        # retain that guard and stop before sending the payment-initiation POST.
        step(f"Order created. Opening the browser for {bank['paymentGatewayName']} checkout...")
        with icici_payment.CheckoutBrowser(
                config.get("payment_browser_channel"),
                remote_debugging_port=config.get("payment_remote_debugging_port", 9333)) as browser:
            pay = continue_payment(browser)
    else:
        pay = continue_payment()

    if pay and pay.get("state") == "payment_completion_observed":
        print("Payment completion observed. Darshan receipt remains independently unverified; "
              "review it in TTD transaction history.")
        archive_terminal_outcome(attempt, payment_file)
    elif pay and pay.get("state") == "gateway_success_ttd_unverified":
        print("Paytm success observed, but TTD acknowledgement was not observed. Check TTD history.")
    elif pay and pay.get("state") == "payment_confirmation_conflict":
        print("Conflicting payment evidence requires review in TTD history. Do not repeat payment/booking.")
    else:
        print("Payment completion was not observed. Finish payment and confirm the order in TTD history.")


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--config", type=Path, required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--when", action="store_true", help="Read-only: print the quota release time and how long until it opens.")
    mode.add_argument("--check", action="store_true", help="Check live prerequisites without calling /continue or booking.")
    mode.add_argument("--submit", action="store_true", help="Wait for quota release, submit once, and open checkout for manual payment.")
    parser.add_argument("--tab", help="Google Sheet tab name; overrides sheet.default_tab or pilgrims_sheet_csv.")
    parser.add_argument("--gateway", help="Override the configured bank name; resolved through TTD /common/banks.")
    capture_options = parser.add_mutually_exclusive_group()
    capture_options.add_argument("--capture-file", type=Path,
                                 help="Override the default API capture path under log/payment-api-captures/.")
    capture_options.add_argument("--no-capture", action="store_true", help="Disable the default Python/browser API capture.")
    parser.add_argument("--attempt-file", type=Path, default=DEFAULT_ATTEMPT_FILE,
                        help="Active booking attempt marker (default: srivani-attempt.json; confirmed outcomes archived in log/ on a new run).")
    parser.add_argument("--payment-file", type=Path, default=Path("srivani-payment.json"))
    parser.add_argument("--show-id-proof", "--show-aadhaar", dest="show_aadhaar", action="store_true",
                        help="Show full ID numbers in the pilgrim list (default: masked).")
    parser.add_argument("--no-ntp", action="store_true",
                        help="Do not query NTP for the clock offset; use the TTD Date-header offset.")
    parser.add_argument("--ntp-server", default=None,
                        help=f"NTP server for the clock-offset query (default: {DEFAULT_NTP_SERVER}).")
    parser.add_argument("--continue-race-count", type=int, default=None,
                        help="Override continue_race_count from config (number of concurrent /dms/continue attempts; retry branch 'retry times').")
    parser.add_argument("--continue-lead-ms", type=int, default=None,
                        help="Fire /dms/continue this many ms BEFORE release to pre-mint the nonce "
                             "(overrides continue_lead_ms in config; 0 = fire at release). The booking "
                             "POST still waits for release+0.")
    parser.add_argument("--force-clear-stale", action="store_true",
                        help="Clear a leftover UNCERTAIN attempt marker and book fresh. Use ONLY after "
                             "confirming on TTD that the previous uncertain attempt created no order. "
                             "A present payment file still blocks; a successful attempt is never cleared.")
    args = parser.parse_args(argv)
    capture_stack = ExitStack()
    try:
        config = json.loads(args.config.read_text(encoding="utf-8"))
        if not isinstance(config, dict):
            raise BookingError("Configuration must be a JSON object.")
        if args.gateway is not None and isinstance(config, dict):
            config["payment_gateway"] = args.gateway
        if args.continue_race_count is not None and isinstance(config, dict):
            config["continue_race_count"] = args.continue_race_count
        if args.continue_lead_ms is not None and isinstance(config, dict):
            config["continue_lead_ms"] = args.continue_lead_ms
        # Load once before validation/login so the existing booking checks still apply.
        sheet_url = sheet_source.resolve_tab_url(config, args.tab)
        if sheet_url:
            step("Loading booking data from the configured Google Sheet (CSV)...")
            sheet_timeout = integer(config.get("api_timeout_seconds", 30), "Sheet API timeout in seconds", 1)
            sheet = sheet_source.load_sheet(sheet_url, timeout=sheet_timeout)
            # Booking tabs provide ONLY the pilgrim table. Username, password,
            # UPI, and payment_gateway no longer come from these tabs: login
            # credentials come from env (TTD_USERNAME/TTD_PASSWORD) or the JSON
            # config, and payment_gateway comes only from --gateway or the JSON
            # default.
            config["pilgrims"] = sheet["pilgrims"]
            ok(f"Loaded {len(config['pilgrims'])} pilgrim(s) from the sheet.")
        payload = prepare(config)
        print(f"{payload['darshanDate']}: {payload['noOfPersons']} pilgrims; "
              f"slot {payload['slotName']} (id={payload['slotId']}); "
              f"donation INR {payload['donationAmount']}; "
              f"Darshan INR {payload['darshanAmount']}; total INR {payload['totalAmount']}.")
        print_pilgrims(payload, reveal_aadhaar=args.show_aadhaar)
        if not (args.when or args.check or args.submit):
            print(("Sheet preview only. No booking/payment requests sent. " if sheet_url else
                   "Offline preview only. No requests sent. ") + "Use --when for the quota release time, "
                  "--check for live prerequisites, or --submit for one attempt.")
            return 0
        if args.submit:
            for output in (args.attempt_file, args.payment_file):
                if not output.parent.is_dir():
                    raise BookingError(f"Output directory does not exist: {output.parent}")
            capture_stack.enter_context(submission_file_lock(args.attempt_file, args.payment_file))
            prepare_submission_files(args.attempt_file, args.payment_file)
        if not args.no_capture:
            # Reserve the report before sending any network request. Offline
            # preview creates no report. Save on normal exit, errors or Ctrl+C.
            capture_stack.enter_context(capture_run(args.capture_file))
        # Log in with username/password to obtain both the session token and
        # the account userId. No CAPTCHA is required for this endpoint.
        # Credentials come from env vars first, then config, then a prompt.
        username = os.environ.get("TTD_USERNAME") or config.get("username")
        password = os.environ.get("TTD_PASSWORD") or config.get("password")
        if not password:
            if not sys.stdin.isatty():
                raise BookingError("Set TTD_PASSWORD (and TTD_USERNAME) for non-interactive use.")
            if not username:
                username = input("TTD username (email): ").strip()
            password = getpass.getpass("TTD password (hidden): ")
        if not username:
            raise BookingError("Set TTD_USERNAME or add \"username\" to the config.")

        step(f"Logging in as {username} (POST /v1/authenticate)...")
        token, login_user_id = login(username, password)
        ok(f"Login OK. Authenticated as userId {login_user_id}.")

        # If the config also specifies user_id, it must match the logged-in
        # account; otherwise use the id the server returned.
        if payload.get("userId") and payload["userId"] != login_user_id:
            raise BookingError(
                "Configured user_id does not match the logged-in account. "
                "Remove user_id from config or fix it."
            )
        payload["userId"] = login_user_id

        # connection_reuse: keep TLS connections alive across calls (default).
        # Set false in the config to go back to urllib's connect-per-request.
        reuse_connections = config.get("connection_reuse", True) is not False
        client = Client(token, reuse_connections=reuse_connections)
        capture_stack.callback(client.close)
        if args.when:
            report_release(client, payload)
        elif args.check:
            bank = check_live(client, config, payload)
            print(f"Live checks passed; {bank['paymentGatewayName']} gateway pgId={bank['pgId']}. "
                  "Availability is not a reservation.")
        else:
            submit_once(client, config, payload, args.attempt_file,
                        args.payment_file, reveal_aadhaar=args.show_aadhaar,
                        use_ntp=not args.no_ntp,
                        ntp_server=args.ntp_server or config.get("ntp_server"),
                        force_clear_stale=args.force_clear_stale)
        return 0
    except UncertainResult as exc:
        print(f"UNKNOWN RESULT: {exc}", file=sys.stderr)
        return 3
    except (BookingError, OSError, ValueError, sheet_source.SheetError) as exc:
        print(f"STOPPED: {exc}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("Stopped. If an attempt file exists, check TTD history before another attempt.", file=sys.stderr)
        return 130
    finally:
        capture_stack.close()


if __name__ == "__main__":
    raise SystemExit(main())
