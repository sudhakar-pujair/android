"""Google Sheets published-CSV loader for pilgrims and optional credentials.

fetch_csv's `timeout` is in SECONDS and preserves a leading UTF-8 BOM so callers
can strip a single leading U+FEFF explicitly; load_sheet() strips it internally.
"""
from __future__ import annotations

import asyncio
import json
import re
from typing import Any
from urllib.parse import quote

import httpx

from .errors import SheetError
from .mock_origin import mock_origin

MAX_CSV_BYTES = 1_000_000
SHEETS_ORIGIN = "https://docs.google.com"

GENDER_MAP = {"m": "M", "male": "M", "f": "F", "female": "F"}
PROOF_MAP = {
    "1015": 1015,
    "aadhaar": 1015,
    "aadhar": 1015,
    "aadhaarcard": 1015,
    "aadharcard": 1015,
    "1013": 1013,
    "passport": 1013,
    "passportbook": 1013,
}
PILGRIM_HEADERS = {
    "name": "name",
    "pilgrimname": "name",
    "piligrimname": "name",
    "age": "age",
    "gender": "gender",
    "sex": "gender",
    "idprooftype": "id_proof_type",
    "prooftype": "id_proof_type",
    "idtype": "id_proof_type",
    "idproof": "id_proof_type",
    "idproofnumber": "id_proof_number",
    "proofnumber": "id_proof_number",
    "idnumber": "id_proof_number",
}
CRED_HEADERS = {
    "username": "username",
    "user": "username",
    "email": "username",
    "loginid": "username",
    "password": "password",
    "pass": "password",
    "pwd": "password",
    "upiid": "upi_vpa",
    "upi": "upi_vpa",
    "vpa": "upi_vpa",
    "upivpa": "upi_vpa",
    "paymentgateway": "payment_gateway",
    "gateway": "payment_gateway",
    "bank": "payment_gateway",
    "paymentbank": "payment_gateway",
}


def _norm(text: Any) -> str:
    return re.sub(r"[^a-z0-9]", "", ("" if text is None else str(text)).lower())


def _js(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False)


def _parse_int(value: Any) -> int | None:
    """JavaScript parseInt(value, 10): leading integer prefix or None (NaN)."""
    m = re.match(r"\s*([+-]?\d+)", str(value))
    return int(m.group(1)) if m else None


def is_publish_csv_url(url: Any) -> bool:
    """True when `url` is a Google Sheets published/export CSV URL over HTTPS."""
    return (
        isinstance(url, str)
        and url.startswith("https://docs.google.com/spreadsheets/")
        and ("format=csv" in url or "out:csv" in url)
    )


async def _download(url: str, timeout: float) -> tuple[int, bytes]:
    """GET `url` (following redirects). The timeout covers headers and body."""
    async with asyncio.timeout(timeout):
        async with httpx.AsyncClient(follow_redirects=True) as client:
            response = await client.get(
                url, headers={"Accept": "text/csv, text/plain, */*", "Cache-Control": "no-cache"}
            )
            return response.status_code, response.content


async def fetch_csv(url: str, timeout: float = 30) -> str:
    """Download published CSV text. `timeout` is in seconds."""
    if not is_publish_csv_url(url):
        raise SheetError(
            "pilgrims_sheet_csv must be a Google Sheets 'Publish to web' CSV URL "
            "(https://docs.google.com/spreadsheets/.../export?format=csv&gid=...)."
        )
    target = url
    override = mock_origin()
    if override:
        target = override + url[len(SHEETS_ORIGIN):]
    try:
        status, raw = await _download(target, timeout)
        if not 200 <= status < 300:
            raise SheetError(f"Sheet fetch returned HTTP {status}. Is the sheet published to the web?")
    except SheetError:
        raise
    except TimeoutError:
        raise SheetError(f"Could not fetch the sheet: request timed out after {timeout:g}s.") from None
    except httpx.TimeoutException:
        raise SheetError(f"Could not fetch the sheet: request timed out after {timeout:g}s.") from None
    except Exception as err:  # noqa: BLE001 - any transport failure maps to SheetError
        raise SheetError(f"Could not fetch the sheet: {err}.") from None
    if len(raw) > MAX_CSV_BYTES:
        raise SheetError("Sheet CSV is unexpectedly large; refusing to parse.")
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        raise SheetError("Sheet CSV was not valid UTF-8.") from None


def _rows(csv_text: Any) -> list[list[str]]:
    """RFC-4180 CSV parser returning trimmed cells per row."""
    text = "" if csv_text is None else str(csv_text)
    if text[:1] == "\ufeff":
        text = text[1:]
    rows: list[list[str]] = []
    row: list[str] = []
    field = ""
    in_quotes = False
    saw_any_field = False
    i = 0
    n = len(text)

    def end_field() -> None:
        nonlocal field, saw_any_field
        row.append(field.strip())
        field = ""
        saw_any_field = True

    def end_row() -> None:
        nonlocal row, saw_any_field
        end_field()
        rows.append(row)
        row = []
        saw_any_field = False

    while i < n:
        ch = text[i]
        if in_quotes:
            if ch == '"':
                if text[i + 1 : i + 2] == '"':
                    field += '"'
                    i += 2
                    continue
                in_quotes = False
                i += 1
                continue
            field += ch
            i += 1
            continue
        if ch == '"':
            in_quotes = True
            saw_any_field = True
            i += 1
            continue
        if ch == ",":
            end_field()
            i += 1
            continue
        if ch == "\r":
            end_row()
            i += 2 if text[i + 1 : i + 2] == "\n" else 1
            continue
        if ch == "\n":
            end_row()
            i += 1
            continue
        field += ch
        saw_any_field = True
        i += 1
    if saw_any_field or field != "" or row:
        end_row()
    return rows


def _find_header(rows: list[list[str]], headers: dict[str, str], required: set[str]):
    for index, row in enumerate(rows):
        mapping: dict[int, str] = {}
        for col, cell in enumerate(row):
            key = headers.get(_norm(cell))
            if key is not None and key not in mapping.values():
                mapping[col] = key
        if not mapping:
            continue
        if required <= set(mapping.values()):
            return index, mapping
    return None


def _coerce_pilgrim(record: dict[str, str], line_no: int) -> dict[str, Any]:
    name = (record.get("name") or "").strip()
    if not name:
        raise SheetError(f"Row {line_no}: name is empty.")
    age_text = (record.get("age") or "").strip()
    if not re.fullmatch(r"[0-9]+", age_text):
        raise SheetError(f"Row {line_no}: age must be a whole number (got {_js(age_text)}).")
    gender = GENDER_MAP.get((record.get("gender") or "").strip().lower())
    if gender is None:
        raise SheetError(
            f"Row {line_no}: gender must be M/F/Male/Female (got {_js(record.get('gender'))})."
        )
    proof_type = PROOF_MAP.get(_norm(record.get("id_proof_type") or ""))
    if proof_type is None:
        raise SheetError(
            f"Row {line_no}: id_proof_type must be Aadhaar/1015 or Passport/1013 "
            f"(got {_js(record.get('id_proof_type'))})."
        )
    proof_number = (record.get("id_proof_number") or "").strip()
    if not proof_number:
        raise SheetError(f"Row {line_no}: id_proof_number is empty.")
    return {
        "name": name,
        "age": int(age_text),
        "gender": gender,
        "id_proof_type": proof_type,
        "id_proof_number": proof_number,
    }


def parse_pilgrims(rows: list[list[str]]) -> list[dict[str, Any]]:
    """Parse 1-4 pilgrim rows under the first matching pilgrim table header."""
    required = {"name", "age", "gender", "id_proof_type", "id_proof_number"}
    found = _find_header(rows, PILGRIM_HEADERS, required)
    if found is None:
        raise SheetError(
            "Could not find a pilgrim header row with columns: "
            "name, age, gender, id_proof_type, id_proof_number."
        )
    header_index, mapping = found
    pilgrims: list[dict[str, Any]] = []
    for offset, row in enumerate(rows[header_index + 1 :]):
        record = {key: (row[col] if col < len(row) else "") for col, key in mapping.items()}
        name = (record.get("name") or "").strip()
        proof_number = (record.get("id_proof_number") or "").strip()
        if not name or not proof_number:
            break
        pilgrims.append(_coerce_pilgrim(record, header_index + 1 + offset + 1))
    if not pilgrims:
        raise SheetError("No pilgrim rows found under the header.")
    if len(pilgrims) > 4:
        raise SheetError(f"Found {len(pilgrims)} pilgrims; the portal allows at most 4 per booking.")
    return pilgrims


def _is_pilgrim_header_row(row: list[str]) -> bool:
    found = {PILGRIM_HEADERS[_norm(c)] for c in row if _norm(c) in PILGRIM_HEADERS}
    return {"name", "age", "gender", "id_proof_type", "id_proof_number"} <= found


def parse_credentials(rows: list[list[str]]) -> dict[str, str]:
    """Parse optional credentials / UPI / gateway fields from sheet rows."""
    cred_keys = {"username", "password", "upi_vpa", "payment_gateway"}

    def map_cred_row(row: list[str]) -> dict[int, str]:
        mapping: dict[int, str] = {}
        for col, cell in enumerate(row):
            key = CRED_HEADERS.get(_norm(cell))
            if key is not None and key not in mapping.values():
                mapping[col] = key
        return mapping

    header_match = None
    single_match = None
    for index, row in enumerate(rows):
        if not row or _is_pilgrim_header_row(row):
            continue
        mapping = map_cred_row(row)
        matched = len(cred_keys & set(mapping.values()))
        if matched >= 2:
            header_match = (index, mapping)
            break
        if matched == 1 and single_match is None:
            col_idx = next(iter(mapping))
            next_cell = str(row[col_idx + 1]).strip() if col_idx + 1 < len(row) else ""
            is_kv_row = col_idx == 0 and bool(next_cell) and CRED_HEADERS.get(_norm(next_cell)) is None
            if not is_kv_row:
                single_match = (index, mapping)

    creds: dict[str, str] = {}
    chosen = header_match or single_match
    if chosen is not None:
        header_index, mapping = chosen
        for row in rows[header_index + 1 :]:
            if not any(row):
                continue
            for col, key in mapping.items():
                value = str(row[col] if col < len(row) else "").strip()
                if value:
                    creds[key] = value
            break
    if not creds.get("upi_vpa"):
        for row in rows:
            if not row or len(row) < 2:
                continue
            if _norm(row[0]) in ("upiid", "upi"):
                val = str(row[1]).strip()
                if val and CRED_HEADERS.get(_norm(val)) is None:
                    creds["upi_vpa"] = val
                    break
    return creds


async def load_sheet(url: str, timeout: float = 30) -> dict[str, Any]:
    """Fetch and parse a sheet into {pilgrims, username?, password?, upi_vpa?, payment_gateway?}."""
    csv_text = await fetch_csv(url, timeout=timeout)
    if csv_text[:1] == "\ufeff":
        csv_text = csv_text[1:]
    rows = _rows(csv_text)
    if not any(any(cell for cell in row) for row in rows):
        raise SheetError("The sheet appears to be empty.")
    return {"pilgrims": parse_pilgrims(rows), **parse_credentials(rows)}


async def load_pilgrims(url: str, timeout: float = 30) -> list[dict[str, Any]]:
    return (await load_sheet(url, timeout=timeout))["pilgrims"]


def _check_doc(doc_id: Any) -> str:
    if not isinstance(doc_id, str) or not doc_id.strip():
        raise SheetError("sheet.doc (the spreadsheet id) is missing from the config.")
    if "/" in doc_id or re.search(r"\s", doc_id):
        raise SheetError(f"sheet.doc looks wrong (use just the id, not a URL): {_js(doc_id)}.")
    return doc_id.strip()


def export_url(doc_id: Any, gid: Any) -> str:
    doc = _check_doc(doc_id)
    gid_int = _parse_int(gid)
    if gid_int is None:
        raise SheetError(f"Tab gid must be a whole number, got {_js(gid)}.")
    return f"https://docs.google.com/spreadsheets/d/{doc}/export?format=csv&gid={gid_int}"


def gviz_url(doc_id: Any, tab_name: Any) -> str:
    doc = _check_doc(doc_id)
    if not isinstance(tab_name, str) or not tab_name.strip():
        raise SheetError("Tab name is empty.")
    name = tab_name.strip()
    if any(ord(c) < 32 for c in name):
        raise SheetError(f"Tab name has unexpected characters: {_js(name)}.")
    encoded = quote(name, safe="-_.!~*'()")  # same unreserved set as encodeURIComponent
    return f"https://docs.google.com/spreadsheets/d/{doc}/gviz/tq?tqx=out:csv&sheet={encoded}"


def resolve_tab_url(config: dict[str, Any], tab_name: str | None = None) -> str | None:
    sheet = config.get("sheet")

    def url_for(name: str) -> str:
        if sheet and sheet.get("by_name"):
            return gviz_url(sheet.get("doc"), name)
        tabs = sheet.get("tabs") if isinstance(sheet, dict) else None
        if not isinstance(tabs, dict):
            raise SheetError(
                'The config \'sheet\' block needs either "by_name": true or a "tabs": {name: gid} map.'
            )
        if name not in tabs:
            available = ", ".join(sorted(tabs)) or "(none)"
            raise SheetError(f"Tab {_js(name)} is not in sheet.tabs. Available: {available}.")
        return export_url(sheet.get("doc"), tabs[name])

    if tab_name is not None:
        if not isinstance(sheet, dict):
            raise SheetError(
                "--tab was given but the config has no 'sheet' block "
                '({"doc":..., "by_name": true} or with a "tabs" map).'
            )
        return url_for(tab_name)
    if isinstance(sheet, dict) and sheet.get("default_tab") is not None:
        return url_for(str(sheet["default_tab"]))
    return config.get("pilgrims_sheet_csv") or None
