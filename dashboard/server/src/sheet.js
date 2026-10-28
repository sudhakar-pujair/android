/**
 * Sheet access — reuses the engine's js/src/sheetSource.js exported functions
 * and ports the pieces that are either unexported or diverge from Flask.
 *
 * REUSED (behavior matches Flask): parseCredentials, resolveTabUrl, exportUrl,
 * gvizUrl, fetchCsv, isPublishCsvUrl.
 *
 * PORTED LOCALLY from server/sheet_source.py (single source of truth so they
 * stay mutually consistent):
 *   - _norm, _rows  (Python csv.reader semantics: preserve blank/trailing rows;
 *                    do NOT use the JS module's internal _rows/_norm)
 *   - extractUpi, loadUsernames
 *   - parsePilgrims (full Python PILGRIM_HEADERS incl. the `idproof` alias that
 *                    the JS export is missing)
 *
 * fetchCsv's `timeout` option is in SECONDS; pass {timeout:15} = 15s.
 * fetchCsv keeps a leading BOM (ignoreBOM:true); fetchRows strips a single
 * leading \uFEFF after decoding to match Python's utf-8-sig.
 */

import {
  parseCredentials,
  resolveTabUrl,
  exportUrl,
  gvizUrl,
  fetchCsv,
  isPublishCsvUrl,
} from '../../../js/src/sheetSource.js';
import { SheetError } from '../../../js/src/errors.js';

export { parseCredentials, resolveTabUrl, exportUrl, gvizUrl, fetchCsv, isPublishCsvUrl };

const GENDER_MAP = { m: 'M', male: 'M', f: 'F', female: 'F' };
const PROOF_MAP = {
  '1015': 1015, aadhaar: 1015, aadhar: 1015,
  aadhaarcard: 1015, aadharcard: 1015,
  '1013': 1013, passport: 1013, passportbook: 1013,
};

// Accepted pilgrim header spellings -> canonical key. INCLUDES the `idproof`
// alias (the JS module's PILGRIM_HEADERS omits it).
const PILGRIM_HEADERS = {
  name: 'name', pilgrimname: 'name', piligrimname: 'name',
  age: 'age',
  gender: 'gender', sex: 'gender',
  idprooftype: 'id_proof_type', prooftype: 'id_proof_type', idtype: 'id_proof_type',
  idproof: 'id_proof_type',
  idproofnumber: 'id_proof_number', proofnumber: 'id_proof_number',
  idnumber: 'id_proof_number',
};

/** Normalize a cell: lowercase, keep only alphanumerics. Ported from _norm. */
export function _norm(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * CSV-text-to-rows splitter with Python csv.reader semantics: RFC-4180 quoting
 * (embedded commas/newlines/escaped quotes), per-cell trim, and crucially
 * PRESERVE every row csv.reader yields including fully blank rows (does not
 * drop a trailing empty row). Ported from server/sheet_source.py `_rows`.
 *
 * Python's csv.reader yields one row per record; a trailing newline does not
 * produce an extra empty row, and a blank line produces a one-element [''] row.
 */
export function _rows(csvText) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  const n = csvText.length;
  let sawAnyField = false; // whether the current record has started

  const endField = () => {
    row.push(field);
    field = '';
    sawAnyField = true;
  };
  const endRow = () => {
    endField();
    rows.push(row.map((c) => c.trim()));
    row = [];
    sawAnyField = false;
  };

  while (i < n) {
    const ch = csvText[i];
    if (inQuotes) {
      if (ch === '"') {
        if (csvText[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      sawAnyField = true;
      i++;
      continue;
    }
    if (ch === ',') {
      endField();
      i++;
      continue;
    }
    if (ch === '\r') {
      // Handle CRLF and lone CR as a single record terminator.
      endRow();
      if (csvText[i + 1] === '\n') i += 2;
      else i++;
      continue;
    }
    if (ch === '\n') {
      endRow();
      i++;
      continue;
    }
    field += ch;
    sawAnyField = true;
    i++;
  }
  // Flush a trailing record only if there is pending content (a field char,
  // an open field, or a pending column) — mirrors csv.reader not emitting a
  // phantom empty row after a final newline.
  if (sawAnyField || field !== '' || row.length > 0) {
    endRow();
  }
  return rows;
}

/**
 * Find (rowIndex, {colIndex: key}) for the first row mapping the headers.
 * When `required` is non-empty the row must map every required key; when empty
 * the row must still map at least one known header. Ported from _find_header.
 */
function _findHeader(rows, headers, required) {
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const mapping = {};
    for (let col = 0; col < row.length; col++) {
      const key = headers[_norm(row[col])];
      if (key !== undefined && !Object.values(mapping).includes(key)) {
        mapping[col] = key;
      }
    }
    if (Object.keys(mapping).length === 0) continue;
    const found = new Set(Object.values(mapping));
    if ([...required].every((k) => found.has(k))) {
      return [index, mapping];
    }
  }
  return null;
}

function _coercePilgrim(record, lineNo) {
  const name = (record.name || '').trim();
  if (!name) throw new SheetError(`Row ${lineNo}: name is empty.`);

  const ageText = (record.age || '').trim();
  if (!/^\d+$/.test(ageText)) {
    throw new SheetError(`Row ${lineNo}: age must be a whole number (got ${JSON.stringify(ageText)}).`);
  }

  const gender = GENDER_MAP[(record.gender || '').trim().toLowerCase()];
  if (gender === undefined) {
    throw new SheetError(
      `Row ${lineNo}: gender must be M/F/Male/Female (got ${JSON.stringify(record.gender)}).`
    );
  }

  const proofType = PROOF_MAP[_norm(record.id_proof_type || '')];
  if (proofType === undefined) {
    throw new SheetError(
      `Row ${lineNo}: id_proof_type must be Aadhaar/1015 or Passport/1013 ` +
      `(got ${JSON.stringify(record.id_proof_type)}).`
    );
  }

  const proofNumber = (record.id_proof_number || '').trim();
  if (!proofNumber) throw new SheetError(`Row ${lineNo}: id_proof_number is empty.`);

  return {
    name,
    age: parseInt(ageText, 10),
    gender,
    id_proof_type: proofType,
    id_proof_number: proofNumber,
  };
}

/**
 * Parse pilgrim rows. Ported from server/sheet_source.py parse_pilgrims (full
 * PILGRIM_HEADERS incl. `idproof`). Output: {name, age (number), gender,
 * id_proof_type (1015/1013 numeric), id_proof_number}; 1-4 rows; stop at the
 * first row missing either name or ID number.
 */
export function parsePilgrims(rows) {
  const required = new Set(['name', 'age', 'gender', 'id_proof_type', 'id_proof_number']);
  const found = _findHeader(rows, PILGRIM_HEADERS, required);
  if (found === null) {
    throw new SheetError(
      'Could not find a pilgrim header row with columns: ' +
      'name, age, gender, id_proof_type, id_proof_number.'
    );
  }
  const [headerIndex, mapping] = found;
  const pilgrims = [];
  const dataRows = rows.slice(headerIndex + 1);
  for (let offset = 0; offset < dataRows.length; offset++) {
    const row = dataRows[offset];
    const record = {};
    for (const [col, key] of Object.entries(mapping)) {
      const c = Number(col);
      record[key] = c < row.length ? row[c].trim() : '';
    }
    const name = record.name || '';
    const proofNumber = record.id_proof_number || '';
    if (!name || !proofNumber) break;
    pilgrims.push(_coercePilgrim(record, headerIndex + 1 + offset + 1));
  }
  if (pilgrims.length === 0) {
    throw new SheetError('No pilgrim rows found under the header.');
  }
  if (pilgrims.length > 4) {
    throw new SheetError(`Found ${pilgrims.length} pilgrims; the portal allows at most 4 per booking.`);
  }
  return pilgrims;
}

/**
 * Find the UPI ID on a booking tab (column A label normalizing to upiid/upi,
 * value in column B). Ported from extract_upi. Returns the trimmed col-B value
 * or null.
 */
export function extractUpi(rows) {
  for (const row of rows) {
    if (!row || row.length === 0) continue;
    if (['upiid', 'upi'].includes(_norm(row[0]))) {
      const value = row.length > 1 ? row[1].trim() : '';
      return value || null;
    }
  }
  return null;
}

/**
 * Fetch a published CSV and split into rows, stripping a single leading BOM
 * first (to match Python's utf-8-sig, since the reused JS fetchCsv keeps the
 * BOM). `timeout` is in SECONDS.
 */
export async function fetchRows(url, { timeout = 15 } = {}) {
  let text = await fetchCsv(url, { timeout });
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return _rows(text);
}

/**
 * Read the dedicated "Usernames" tab: col-A usernames (counted only when they
 * contain "@", so a header row and blank cells are skipped), col-B passwords.
 * Returns {accounts: [{username, password}, ...]}. Ported from load_usernames.
 * `timeout` is in SECONDS.
 */
export async function loadUsernames(docId, { timeout = 15 } = {}) {
  const url = gvizUrl(docId, 'Usernames');
  const rows = await fetchRows(url, { timeout });
  const accounts = [];
  for (const row of rows) {
    const user = row.length > 0 ? (row[0] ?? '').trim() : '';
    const pwd = row.length > 1 ? (row[1] ?? '').trim() : '';
    if (user.includes('@')) {
      accounts.push({ username: user, password: pwd });
    }
  }
  return { accounts };
}
