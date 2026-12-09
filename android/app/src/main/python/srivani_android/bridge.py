"""Sheet facade for Kotlin: JSON in, JSON out, built on the engine's ``sheet_source``.

Kotlin never parses sheet CSV. These functions return plain JSON text with the
same data the dashboard's ``/api/usernames``, ``/api/pilgrims`` and ``/api/upi``
routes expose. Failures are reported as ``{"error": "<short message>"}``; the
message never contains a password.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import os
from typing import Any, Iterator, Optional

from srivani_booking import sheet_source
from srivani_booking.errors import SheetError

PROOF_LABEL = {1015: "Aadhaar", 1013: "Passport"}


def _strip_bom(text: str) -> str:
    return text[1:] if text[:1] == "\ufeff" else text


async def _rows_for(url: str, timeout: float) -> list[list[str]]:
    return sheet_source._rows(_strip_bom(await sheet_source.fetch_csv(url, timeout=timeout)))


def _run(coro: Any) -> Any:
    return asyncio.run(coro)


def _error(exc: BaseException) -> str:
    return json.dumps({"error": str(exc) or type(exc).__name__}, ensure_ascii=False)


@contextlib.contextmanager
def _mock_origin(origin: Optional[str]) -> Iterator[None]:
    """Debug builds only: point the engine's sheet fetches at a loopback mock for this call."""
    if not origin:
        yield
        return
    saved = os.environ.get("SRIVANI_MOCK_ORIGIN")
    os.environ["SRIVANI_MOCK_ORIGIN"] = origin
    try:
        yield
    finally:
        if saved is None:
            os.environ.pop("SRIVANI_MOCK_ORIGIN", None)
        else:
            os.environ["SRIVANI_MOCK_ORIGIN"] = saved
def load_usernames(doc_id: str, timeout: float = 15, mock_origin: Optional[str] = None) -> str:
    """``{"accounts": [{"username", "password"}]}`` from the Usernames tab (rows whose first cell holds an "@")."""
    try:
        with _mock_origin(mock_origin):
            rows = _run(_rows_for(sheet_source.gviz_url(doc_id, "Usernames"), timeout))
    except SheetError as exc:
        return _error(exc)
    accounts = []
    for row in rows:
        user = (row[0] if row else "").strip()
        pwd = (row[1] if len(row) > 1 else "").strip()
        if "@" in user:
            accounts.append({"username": user, "password": pwd})
    return json.dumps({"accounts": accounts}, ensure_ascii=False)


def _tab_rows(config_json: str, tab: str, timeout: float) -> list[list[str]]:
    config = json.loads(config_json)
    url = sheet_source.resolve_tab_url(config, tab)
    if not url:
        raise SheetError("No sheet URL is configured for this tab.")
    return _run(_rows_for(url, timeout))


def _pilgrims_json(rows: list[list[str]]) -> list[dict[str, Any]]:
    return [
        {
            "name": p["name"],
            "age": p["age"],
            "gender": p["gender"],
            "id_proof_type": PROOF_LABEL.get(p["id_proof_type"], str(p["id_proof_type"])),
            "id_proof_number": p["id_proof_number"],
        }
        for p in sheet_source.parse_pilgrims(rows)
    ]


def load_pilgrims(config_json: str, tab: str, timeout: float = 15, mock_origin: Optional[str] = None) -> str:
    """``{"pilgrims": [...]}`` for a booking tab, shaped like ``/api/pilgrims``."""
    try:
        with _mock_origin(mock_origin):
            rows = _tab_rows(config_json, tab, timeout)
        out = _pilgrims_json(rows)
    except SheetError as exc:
        return _error(exc)
    return json.dumps({"pilgrims": out}, ensure_ascii=False)


def extract_upi(rows: list[list[str]]) -> Any:
    """Column B of the first row whose column A is "UPI ID" / "UPI" (dashboard sheet.js extractUpi)."""
    for row in rows:
        if row and sheet_source._norm(row[0]) in ("upiid", "upi"):
            value = row[1].strip() if len(row) > 1 else ""
            return value or None
    return None


def load_upi(config_json: str, tab: str, timeout: float = 15, mock_origin: Optional[str] = None) -> str:
    """``{"upi_vpa": str|null}`` for a booking tab, shaped like ``/api/upi``."""
    try:
        with _mock_origin(mock_origin):
            rows = _tab_rows(config_json, tab, timeout)
    except SheetError as exc:
        return _error(exc)
    return json.dumps({"upi_vpa": extract_upi(rows)}, ensure_ascii=False)


def load_tab_preview(config_json: str, tab: str, timeout: float = 15, mock_origin: Optional[str] = None) -> str:
    """``{"pilgrims": [...], "upi_vpa": str|null}`` from a single sheet fetch."""
    try:
        with _mock_origin(mock_origin):
            rows = _tab_rows(config_json, tab, timeout)
        out = _pilgrims_json(rows)
    except SheetError as exc:
        return _error(exc)
    return json.dumps({"pilgrims": out, "upi_vpa": extract_upi(rows)}, ensure_ascii=False)
