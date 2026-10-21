"""Load booking data from a published Google Sheet (CSV), not the JSON file.

Use Google Sheets -> File -> Share -> Publish to web -> pick the tab -> CSV,
and put the resulting export URL in the config as "pilgrims_sheet_csv". Each
tab's URL has its own gid, so one tab can hold one booking.

The sheet has two blocks on one tab:

  1. A pilgrim table under a header row:
       name | age | gender | id_proof_type | id_proof_number | (Age Calculator)
     Up to 4 rows; parsing stops at the first fully blank row. Any extra
     columns (e.g. "Age Calculator") are ignored.

  2. A credentials block under a header row:
       Username | Password | UPI ID | payment_gateway
     with the values in the row directly beneath it.

load_sheet() returns {"pilgrims": [...], "username", "password", "upi_vpa",
"payment_gateway"}.
Fields that are absent in the sheet are omitted so the caller keeps its JSON
/ env values for them. The pilgrim dicts match srivani_booking.prepare()'s
shape, so all existing validation (Aadhaar Verhoeff, gender, dedupe, 1-4
count) still runs after the merge.

SECURITY: a published CSV link is readable by anyone who has the URL. With
secrets in the sheet, that TTD login, the UPI ID, and the Aadhaar numbers are
exposed to anyone with the link. Prefer a private sheet + service account if
that matters; this module implements the public-CSV path by request.
"""
from __future__ import annotations

import csv
import io
import sys
import urllib.error
import urllib.parse
import urllib.request

MAX_CSV_BYTES = 1_000_000
GENDER_MAP = {"m": "M", "male": "M", "f": "F", "female": "F"}
PROOF_MAP = {
    "1015": 1015, "aadhaar": 1015, "aadhar": 1015,
    "aadhaarcard": 1015, "aadharcard": 1015,
    "1013": 1013, "passport": 1013, "passportbook": 1013,
}
# Accepted pilgrim header spellings -> canonical config key.
PILGRIM_HEADERS = {
    "name": "name", "pilgrimname": "name", "piligrimname": "name",
    "age": "age",
    "gender": "gender", "sex": "gender",
    "idprooftype": "id_proof_type", "prooftype": "id_proof_type", "idtype": "id_proof_type",
    "idproof": "id_proof_type",
    "idproofnumber": "id_proof_number", "proofnumber": "id_proof_number",
    "idnumber": "id_proof_number",
}
# Credentials-block header spellings -> canonical key.
CRED_HEADERS = {
    "username": "username", "user": "username", "email": "username", "loginid": "username",
    "password": "password", "pass": "password", "pwd": "password",
    "upiid": "upi_vpa", "upi": "upi_vpa", "vpa": "upi_vpa", "upivpa": "upi_vpa",
    "paymentgateway": "payment_gateway", "gateway": "payment_gateway",
    "bank": "payment_gateway", "paymentbank": "payment_gateway",
}


class SheetError(Exception):
    pass


def _norm(text: str) -> str:
    return "".join(ch for ch in text.lower() if ch.isalnum())


def is_publish_csv_url(url: str) -> bool:
    return (isinstance(url, str)
            and url.startswith("https://docs.google.com/spreadsheets/")
            and ("format=csv" in url or "out:csv" in url))


def fetch_csv(url: str, timeout: int = 30) -> str:
    """Download the published CSV text. Only HTTPS Google Sheets export URLs."""
    if not is_publish_csv_url(url):
        raise SheetError(
            "pilgrims_sheet_csv must be a Google Sheets 'Publish to web' CSV URL "
            "(https://docs.google.com/spreadsheets/.../export?format=csv&gid=...).")
    request = urllib.request.Request(url, method="GET", headers={
        "Accept": "text/csv, text/plain, */*", "Cache-Control": "no-cache",
    })
    # Build an SSL context that works on Windows EC2 where Python does not
    # use the system certificate store by default. On Windows always use an
    # unverified context for this public read-only Google Sheets URL.
    import ssl
    ctx = None
    try:
        import certifi
        ctx = ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        pass
    if ctx is None:
        if sys.platform == "win32":
            ctx = ssl._create_unverified_context()
        else:
            ctx = ssl.create_default_context()
    try:
        with urllib.request.urlopen(request, timeout=timeout, context=ctx) as response:
            if response.status != 200:
                raise SheetError(f"Sheet fetch returned HTTP {response.status}.")
            raw = response.read(MAX_CSV_BYTES + 1)
    except urllib.error.HTTPError as exc:
        code = exc.code
        exc.close()
        raise SheetError(f"Sheet fetch returned HTTP {code}. Is the sheet published to the web?") from None
    except (urllib.error.URLError, OSError, TimeoutError) as exc:
        raise SheetError(f"Could not fetch the sheet: {exc}.") from None
    if len(raw) > MAX_CSV_BYTES:
        raise SheetError("Sheet CSV is unexpectedly large; refusing to parse.")
    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise SheetError("Sheet CSV was not valid UTF-8.") from None


def _rows(csv_text: str) -> list[list[str]]:
    return [[c.strip() for c in row] for row in csv.reader(io.StringIO(csv_text))]


def _find_header(rows: list[list[str]], headers: dict, required: set) -> tuple[int, dict] | None:
    """Return (row_index, {col_index: key}) for the first row mapping the headers.

    When `required` is given, the row must map every required key. When it is
    empty, the row must still map at least one known header (so an unrelated
    row is never mistaken for a header).
    """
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


def parse_pilgrims(rows: list[list[str]]) -> list[dict]:
    required = {"name", "age", "gender", "id_proof_type", "id_proof_number"}
    found = _find_header(rows, PILGRIM_HEADERS, required)
    if found is None:
        raise SheetError(
            "Could not find a pilgrim header row with columns: "
            "name, age, gender, id_proof_type, id_proof_number.")
    header_index, mapping = found
    pilgrims = []
    for offset, row in enumerate(rows[header_index + 1:], start=1):
        record = {key: (row[col].strip() if col < len(row) else "") for col, key in mapping.items()}
        name = record.get("name", "")
        proof_number = record.get("id_proof_number", "")
        # A real pilgrim row has BOTH a name and an ID number. Rows missing
        # either are not pilgrims: a blank spacer row, the credentials header/
        # values below, or leftover template rows (e.g. a stray year in the age
        # column from an Age-Calculator formula, with name/ID blank). The block
        # ends at the first such row, so tabs may hold 1-4 pilgrims cleanly.
        if not name or not proof_number:
            break
        pilgrims.append(_coerce_pilgrim(record, header_index + 1 + offset))
    if not pilgrims:
        raise SheetError("No pilgrim rows found under the header.")
    if len(pilgrims) > 4:
        raise SheetError(f"Found {len(pilgrims)} pilgrims; the portal allows at most 4 per booking.")
    return pilgrims


def _coerce_pilgrim(record: dict, line_no: int) -> dict:
    name = record["name"].strip()
    if not name:
        raise SheetError(f"Row {line_no}: name is empty.")
    age_text = record["age"].strip()
    if not age_text.isdigit():
        raise SheetError(f"Row {line_no}: age must be a whole number (got {age_text!r}).")
    gender = GENDER_MAP.get(record["gender"].strip().lower())
    if gender is None:
        raise SheetError(f"Row {line_no}: gender must be M/F/Male/Female (got {record['gender']!r}).")
    proof_type = PROOF_MAP.get(_norm(record["id_proof_type"]))
    if proof_type is None:
        raise SheetError(
            f"Row {line_no}: id_proof_type must be Aadhaar/1015 or Passport/1013 "
            f"(got {record['id_proof_type']!r}).")
    proof_number = record["id_proof_number"].strip()
    if not proof_number:
        raise SheetError(f"Row {line_no}: id_proof_number is empty.")
    return {"name": name, "age": int(age_text), "gender": gender,
            "id_proof_type": proof_type, "id_proof_number": proof_number}


def parse_credentials(rows: list[list[str]]) -> dict:
    """Read the Username/Password/UPI ID/payment_gateway block if present. Absent fields omitted."""
    found = _find_header(rows, CRED_HEADERS, set())  # match any subset
    creds: dict = {}
    if found is None:
        return creds
    header_index, mapping = found
    # Only treat it as the credentials block if it actually maps a credential
    # header (not just an incidental "email"/"user" column in the pilgrim area).
    if not ({"username", "password", "upi_vpa", "payment_gateway"} & set(mapping.values())):
        return creds
    for row in rows[header_index + 1:]:
        if not any(cell for cell in row):
            continue
        for col, key in mapping.items():
            value = row[col].strip() if col < len(row) else ""
            if value:
                creds[key] = value
        break  # first non-empty row under the header holds the values
    return creds


def extract_upi(rows: list[list[str]]) -> str | None:
    """Find the UPI ID on a booking tab and return it (or None).

    Booking tabs carry a single "UPI ID" label in column A with the value in
    column B of the same row (e.g. 'UPI ID' | 'name@kotak'). gviz trims
    trailing empty rows, so the label is NOT at a fixed index — scan for the
    first row whose column-A cell normalizes to "upiid" / "upi" (so "UPI ID",
    "upi id", "UPIID", "UPI" all match) and return column B stripped when
    non-empty, else None. Returns None when there is no such row.
    """
    for row in rows:
        if not row:
            continue
        if _norm(row[0]) in {"upiid", "upi"}:
            value = row[1].strip() if len(row) > 1 else ""
            return value or None
    return None


def load_sheet(url: str, timeout: int = 30) -> dict:
    """Fetch and parse the published sheet into {pilgrims, username?, password?, upi_vpa?, payment_gateway?}."""
    rows = _rows(fetch_csv(url, timeout))
    if not any(any(cell for cell in row) for row in rows):
        raise SheetError("The sheet appears to be empty.")
    result: dict = {"pilgrims": parse_pilgrims(rows)}
    result.update(parse_credentials(rows))
    # UPI now comes from the booking tab's "UPI ID" label row (column B). Only
    # set it when found so an absent booking-tab UPI never clobbers a value
    # from a credentials block and never adds a None key.
    upi = extract_upi(rows)
    if upi is not None:
        result["upi_vpa"] = upi
    return result


# Backwards-compatible helper for callers that only want the pilgrim list.
def load_pilgrims(url: str, timeout: int = 30) -> list[dict]:
    return load_sheet(url, timeout)["pilgrims"]


def load_usernames(doc_id: str, timeout: int = 30) -> dict:
    """Read the dedicated "Usernames" tab: login accounts only.

    Column A holds usernames (one per row; a cell counts as a username only if
    it contains "@", so a header row and blank cells are skipped). Column B
    holds the row-aligned password (may be ""). The Usernames tab has NO UPI —
    the UPI now lives on the booking tab (see extract_upi).

    Returns {"accounts": [{"username", "password"}, ...]}. Builds the gviz
    by-name URL for the literal tab "Usernames" (no gid needed) and reuses
    fetch_csv/_rows. Propagates SheetError from fetch_csv.
    """
    url = gviz_url(doc_id, "Usernames")
    rows = _rows(fetch_csv(url, timeout))
    accounts: list[dict] = []
    for row in rows:
        user = row[0].strip() if len(row) > 0 else ""
        pwd = row[1].strip() if len(row) > 1 else ""
        if "@" in user:
            accounts.append({"username": user, "password": pwd})
    return {"accounts": accounts}


def _check_doc(doc_id: str) -> str:
    if not isinstance(doc_id, str) or not doc_id.strip():
        raise SheetError("sheet.doc (the spreadsheet id) is missing from the config.")
    if "/" in doc_id or any(ch.isspace() for ch in doc_id):
        raise SheetError(f"sheet.doc looks wrong (use just the id, not a URL): {doc_id!r}.")
    return doc_id.strip()


def export_url(doc_id: str, gid) -> str:
    """Build a published-CSV export URL from a sheet doc id and a tab gid."""
    doc = _check_doc(doc_id)
    try:
        gid_int = int(gid)
    except (TypeError, ValueError):
        raise SheetError(f"Tab gid must be a whole number, got {gid!r}.") from None
    return f"https://docs.google.com/spreadsheets/d/{doc}/export?format=csv&gid={gid_int}"


def gviz_url(doc_id: str, tab_name: str) -> str:
    """Build a CSV export URL that selects a tab by its visible NAME (no gid).

    Uses the gviz endpoint: /gviz/tq?tqx=out:csv&sheet=<name>. Lets 12+ tabs be
    addressed as A1/A2/... without looking up a gid for each.
    """
    doc = _check_doc(doc_id)
    if not isinstance(tab_name, str) or not tab_name.strip():
        raise SheetError("Tab name is empty.")
    name = tab_name.strip()
    if any(ord(c) < 32 for c in name):
        raise SheetError(f"Tab name has unexpected characters: {name!r}.")
    return (f"https://docs.google.com/spreadsheets/d/{doc}"
            f"/gviz/tq?tqx=out:csv&sheet={urllib.parse.quote(name)}")


def resolve_tab_url(config: dict, tab: str | None) -> str | None:
    """Pick the sheet CSV URL for a run.

    Priority:
      1. --tab NAME  -> config["sheet"]["tabs"][NAME] gid (requires a sheet block)
      2. config["sheet"] with a default_tab -> that tab's gid
      3. config["pilgrims_sheet_csv"] -> used as-is (single-tab setups)
    Returns None when no sheet source is configured at all.
    """
    sheet = config.get("sheet")

    def url_for(name: str) -> str:
        # by_name (gviz) addresses a tab by its visible name, no gid needed.
        if isinstance(sheet, dict) and sheet.get("by_name"):
            return gviz_url(sheet.get("doc"), name)
        tabs = sheet.get("tabs") if isinstance(sheet, dict) else None
        if not isinstance(tabs, dict):
            raise SheetError("The config 'sheet' block needs either \"by_name\": true "
                             "or a \"tabs\": {name: gid} map.")
        if name not in tabs:
            available = ", ".join(sorted(map(str, tabs))) or "(none)"
            raise SheetError(f"Tab {name!r} is not in sheet.tabs. Available: {available}.")
        return export_url(sheet.get("doc"), tabs[name])

    if tab is not None:
        if not isinstance(sheet, dict):
            raise SheetError("--tab was given but the config has no 'sheet' block "
                             "({\"doc\":..., \"by_name\": true} or with a \"tabs\" map).")
        return url_for(tab)
    if isinstance(sheet, dict) and sheet.get("default_tab") is not None:
        return url_for(str(sheet["default_tab"]))
    url = config.get("pilgrims_sheet_csv")
    return url if url else None
