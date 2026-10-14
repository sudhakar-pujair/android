"""Read-only history/receipt tools from the captured portal controllers.

These endpoints were found in portal JavaScript, not exercised in the supplied
HAR. Results are evidence for manual review; they never clear booking guards,
declare settlement, or initiate/resume a payment.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import tempfile
import urllib.error
import urllib.parse
import urllib.request


BASE = "https://tirupatibalaji.ap.gov.in"
MAX_PDF_BYTES = 10_000_000


class RecoveryError(Exception):
    pass


def identifier(value: str) -> str:
    if (not isinstance(value, str) or not 1 <= len(value) <= 100
            or not value.isascii() or not all(c.isalnum() or c in "-_" for c in value)):
        raise RecoveryError("Use a valid identifier from the existing order in TTD history.")
    return value


def response_object(data, label):
    if (not isinstance(data, dict) or not data
            or any(data.get(key) for key in ("error", "errMsg", "errorMessage"))
            or data.get("success") is False
            or str(data.get("message", "")).upper() in {"ERROR", "FAILED", "FAILURE"}):
        raise RecoveryError(f"Unexpected or rejected {label} response. Review the order on TTD.")
    return data


def history(client, user_id: str) -> dict:
    data = response_object(client.call(
        "POST", "/eDonation/srivaniAdvanceDarshanHistory/" + identifier(user_id)), "history")
    records = data.get("srivaniDarshanList")
    if not isinstance(records, list) or any(not isinstance(row, dict) for row in records):
        raise RecoveryError("History did not return a list of booking records.")
    return {"source": "TTD SRIVANI history", "verification": "manual_review_required",
            "data": data}


def darshan_receipt(client, booking_number: str) -> dict:
    data = response_object(client.call(
        "POST", "/dms/srivaniAdvanceDarshanPdf/" + identifier(booking_number)), "darshan receipt")
    # No verified receipt contract is available yet. Do not turn an arbitrary
    # HTTP 200 or a null acknowledgement object into a ticket confirmation.
    if not any(value is not None for value in data.values()):
        raise RecoveryError("Darshan receipt returned no usable data.")
    return {"source": "TTD darshan receipt data", "verification": "manual_review_required",
            "requested_booking_number": booking_number, "data": data}


def donation_receipt_url(fragment: str) -> str:
    """Match the portal's PDF base + response.path concatenation exactly."""
    if not isinstance(fragment, str) or not fragment.startswith("/") or fragment.startswith("//"):
        raise RecoveryError("Unexpected donation receipt path.")
    decoded = urllib.parse.unquote(fragment)
    if (any(ord(c) <= 32 for c in decoded) or any(c in decoded for c in "\\?#%:")
            or any(segment in {".", "..", ""} for segment in decoded[1:].split("/"))
            or not decoded.lower().endswith(".pdf")):
        raise RecoveryError("Unexpected donation receipt path.")
    return BASE + "/pdf/edonation" + urllib.parse.quote(decoded, safe="/-_.")


def donation_receipt(client, offering_id: str) -> bytes:
    data = response_object(client.call(
        "GET", "/eDonation/getReceipt/" + identifier(offering_id)), "donation receipt")
    url = donation_receipt_url(data.get("path"))
    request = urllib.request.Request(url, method="GET", headers={
        "Accept": "application/pdf", "ttd-auth-token": client.token,
        "Origin": BASE, "Referer": BASE + "/",
    })
    # Client.opener disables redirects. Token headers go only to this precise
    # same-origin path. No retry, arbitrary URL fetch, or checkout is performed.
    try:
        with client.opener.open(request, timeout=client.timeout) as response:
            content_type = response.headers.get("Content-Type", "").split(";", 1)[0].lower()
            if response.status != 200 or content_type != "application/pdf":
                raise RecoveryError("Donation receipt did not return a PDF.")
            raw = response.read(MAX_PDF_BYTES + 1)
    except urllib.error.HTTPError as exc:
        exc.close()
        raise RecoveryError(f"Donation receipt returned HTTP {exc.code}; stopped.") from None
    except (urllib.error.URLError, OSError, TimeoutError):
        raise RecoveryError("Donation receipt download failed; stopped without retries.") from None
    if len(raw) > MAX_PDF_BYTES or not raw.startswith(b"%PDF-"):
        raise RecoveryError("Donation receipt is oversized or is not a PDF.")
    return raw


def save_new(path: Path, result: dict | bytes) -> None:
    """Publish a complete owner-only result without replacing an existing file."""
    raw = result if isinstance(result, bytes) else (json.dumps(result, indent=2) + "\n").encode("utf-8")
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".srivani-recovery-", delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        os.link(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
