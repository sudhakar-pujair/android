/**
 * Load booking data from a published Google Sheet (CSV).
 *
 * Port of sheet_source.py. Uses global fetch (Node 18 built-in) for the CSV
 * GET request — the only place in the JS port where fetch is used for an
 * engine request (all other engine requests use node:https). The Windows
 * unverified-SSL fallback is dropped (Node's TLS stack uses system certs
 * reliably on all platforms).
 *
 * load_sheet(url) returns { pilgrims, username?, password?, upi_vpa?,
 *   payment_gateway? }. Absent sheet fields are omitted so the caller keeps
 *   its JSON/env values.
 *
 * The pilgrim dicts match srivaniBooking.prepare()'s shape:
 *   { name, age, gender, id_proof_type, id_proof_number }
 *
 * SECURITY: a published CSV link is readable by anyone with the URL. With
 * secrets in the sheet, the TTD login, UPI ID, and Aadhaar numbers are
 * exposed. Prefer a private sheet + service account if that matters; this
 * module implements the public-CSV path by request.
 */

import { SheetError } from './errors.js';

const MAX_CSV_BYTES = 1_000_000;

const GENDER_MAP = {
  m: 'M', male: 'M',
  f: 'F', female: 'F',
};

const PROOF_MAP = {
  '1015': 1015, aadhaar: 1015, aadhar: 1015,
  aadhaarcard: 1015, aadharcard: 1015,
  '1013': 1013, passport: 1013, passportbook: 1013,
};

// Accepted pilgrim header spellings -> canonical config key.
const PILGRIM_HEADERS = {
  name: 'name', pilgrimname: 'name', piligrimname: 'name',
  age: 'age',
  gender: 'gender', sex: 'gender',
  idprooftype: 'id_proof_type', prooftype: 'id_proof_type', idtype: 'id_proof_type',
  idproof: 'id_proof_type',
  idproofnumber: 'id_proof_number', proofnumber: 'id_proof_number',
  idnumber: 'id_proof_number',
};

// Credentials-block header spellings -> canonical key.
const CRED_HEADERS = {
  username: 'username', user: 'username', email: 'username', loginid: 'username',
  password: 'password', pass: 'password', pwd: 'password',
  upiid: 'upi_vpa', upi: 'upi_vpa', vpa: 'upi_vpa', upivpa: 'upi_vpa',
  paymentgateway: 'payment_gateway', gateway: 'payment_gateway',
  bank: 'payment_gateway', paymentbank: 'payment_gateway',
};

/** Normalise a header cell: lowercase, keep only alphanumerics. */
function _norm(text) {
  return text.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** True if `url` looks like a Google Sheets "Publish to web" CSV URL. */
export function isPublishCsvUrl(url) {
  return (
    typeof url === 'string' &&
    url.startsWith('https://docs.google.com/spreadsheets/') &&
    (url.includes('format=csv') || url.includes('out:csv'))
  );
}

/**
 * Download the published CSV text. Only HTTPS Google Sheets export URLs.
 * @param {string} url
 * @param {{ timeout?: number }} [opts]
 * @returns {Promise<string>}
 */
export async function fetchCsv(url, { timeout = 30 } = {}) {
  if (!isPublishCsvUrl(url)) {
    throw new SheetError(
      "pilgrims_sheet_csv must be a Google Sheets 'Publish to web' CSV URL " +
      '(https://docs.google.com/spreadsheets/.../export?format=csv&gid=...).'
    );
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout * 1000);

  let response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'text/csv, text/plain, */*',
        'Cache-Control': 'no-cache',
      },
      signal: controller.signal,
      redirect: 'follow',
    });
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new SheetError(`Could not fetch the sheet: request timed out after ${timeout}s.`);
    }
    throw new SheetError(`Could not fetch the sheet: ${err.message}.`);
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw new SheetError(
      `Sheet fetch returned HTTP ${response.status}. Is the sheet published to the web?`
    );
  }

  // Read up to MAX_CSV_BYTES + 1 to detect oversized responses.
  const arrayBuffer = await response.arrayBuffer();
  const raw = new Uint8Array(arrayBuffer);

  if (raw.length > MAX_CSV_BYTES) {
    throw new SheetError('Sheet CSV is unexpectedly large; refusing to parse.');
  }

  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
  } catch {
    throw new SheetError('Sheet CSV was not valid UTF-8.');
  }
}

/**
 * Parse CSV text into an array of rows (each row is an array of trimmed strings).
 * @param {string} csvText
 * @returns {string[][]}
 */
function _rows(csvText) {
  // Simple RFC 4180 parser (handles quoted fields with embedded commas/newlines).
  const rows = [];
  let row = [];
  let i = 0;
  while (i < csvText.length) {
    // Quoted field
    if (csvText[i] === '"') {
      let field = '';
      i++; // skip opening quote
      while (i < csvText.length) {
        if (csvText[i] === '"' && csvText[i + 1] === '"') {
          field += '"';
          i += 2;
        } else if (csvText[i] === '"') {
          i++; // skip closing quote
          break;
        } else {
          field += csvText[i++];
        }
      }
      row.push(field.trim());
    } else {
      // Unquoted field: read until comma or newline
      let field = '';
      while (i < csvText.length && csvText[i] !== ',' && csvText[i] !== '\n' && csvText[i] !== '\r') {
        field += csvText[i++];
      }
      row.push(field.trim());
    }
    // Field separator
    if (i < csvText.length && csvText[i] === ',') {
      i++;
      continue;
    }
    // Row separator
    if (i < csvText.length && (csvText[i] === '\n' || csvText[i] === '\r')) {
      if (csvText[i] === '\r' && csvText[i + 1] === '\n') i++; // CRLF
      i++;
      rows.push(row);
      row = [];
    }
  }
  if (row.length > 0) rows.push(row);
  return rows;
}

/**
 * Find the first row that maps at least the `required` header keys.
 * Returns [rowIndex, { colIndex: canonicalKey }] or null.
 * @param {string[][]} rows
 * @param {Record<string,string>} headers  normalised -> canonical
 * @param {Set<string>} required
 * @returns {[number, Record<number,string>] | null}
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
    if ([...required].every(k => found.has(k))) {
      return [index, mapping];
    }
  }
  return null;
}

/**
 * Parse pilgrim rows from the CSV data.
 * @param {string[][]} rows
 * @returns {object[]}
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
      record[key] = (Number(col) < row.length ? row[Number(col)] : '');
    }
    const name = (record.name || '').trim();
    const proofNumber = (record.id_proof_number || '').trim();
    // Stop at the first row missing either name or ID number.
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
 * Coerce and validate a single pilgrim record from raw cell values.
 * @param {Record<string,string>} record
 * @param {number} lineNo  1-based row number for error messages
 * @returns {object}
 */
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
 * Parse the credentials block from the CSV rows. Returns only fields present.
 * @param {string[][]} rows
 * @returns {Record<string,string>}
 */
export function parseCredentials(rows) {
  const found = _findHeader(rows, CRED_HEADERS, new Set());
  if (found === null) return {};
  const [headerIndex, mapping] = found;

  const credKeys = new Set(['username', 'password', 'upi_vpa', 'payment_gateway']);
  const mappedValues = new Set(Object.values(mapping));
  const hasCredKey = [...credKeys].some(k => mappedValues.has(k));
  if (!hasCredKey) return {};

  const creds = {};
  for (const row of rows.slice(headerIndex + 1)) {
    if (!row.some(cell => cell)) continue; // skip blank rows
    for (const [col, key] of Object.entries(mapping)) {
      const value = (Number(col) < row.length ? row[Number(col)] : '').trim();
      if (value) creds[key] = value;
    }
    break; // first non-empty row holds the values
  }
  return creds;
}

/**
 * Fetch and parse a published Google Sheet into booking data.
 * @param {string} url
 * @param {{ timeout?: number }} [opts]
 * @returns {Promise<{ pilgrims: object[], username?: string, password?: string, upi_vpa?: string, payment_gateway?: string }>}
 */
export async function loadSheet(url, { timeout = 30 } = {}) {
  const csvText = await fetchCsv(url, { timeout });
  const rows = _rows(csvText);
  if (!rows.some(row => row.some(cell => cell))) {
    throw new SheetError('The sheet appears to be empty.');
  }
  const result = { pilgrims: parsePilgrims(rows) };
  Object.assign(result, parseCredentials(rows));
  if (!result.upi_vpa) {
    const upi = parseUpiRow(rows);
    if (upi) result.upi_vpa = upi;
  }
  return result;
}

/**
 * UPI ID written as a label row: "UPI ID" (or "UPI"/"VPA") in column A and
 * the value in column B. This is the layout the dashboard reads; the
 * credentials header block (parseCredentials) is the other supported one.
 * @param {string[][]} rows
 * @returns {string|null}
 */
export function parseUpiRow(rows) {
  for (const row of rows) {
    if (!row || row.length < 2) continue;
    if (['upiid', 'upi', 'vpa', 'upivpa'].includes(_norm(row[0]))) {
      const value = (row[1] || '').trim();
      if (value) return value;
    }
  }
  return null;
}

/**
 * Backwards-compatible helper: load only the pilgrims list.
 * @param {string} url
 * @param {{ timeout?: number }} [opts]
 * @returns {Promise<object[]>}
 */
export async function loadPilgrims(url, { timeout = 30 } = {}) {
  return (await loadSheet(url, { timeout })).pilgrims;
}

/** Validate and return a trimmed sheet doc ID. */
function _checkDoc(docId) {
  if (typeof docId !== 'string' || !docId.trim()) {
    throw new SheetError('sheet.doc (the spreadsheet id) is missing from the config.');
  }
  if (docId.includes('/') || /\s/.test(docId)) {
    throw new SheetError(`sheet.doc looks wrong (use just the id, not a URL): ${JSON.stringify(docId)}.`);
  }
  return docId.trim();
}

/**
 * Build a published-CSV export URL from a doc ID and a tab gid.
 * @param {string} docId
 * @param {string|number} gid
 * @returns {string}
 */
export function exportUrl(docId, gid) {
  const doc = _checkDoc(docId);
  const gidInt = parseInt(gid, 10);
  if (isNaN(gidInt)) {
    throw new SheetError(`Tab gid must be a whole number, got ${JSON.stringify(gid)}.`);
  }
  return `https://docs.google.com/spreadsheets/d/${doc}/export?format=csv&gid=${gidInt}`;
}

/**
 * Build a gviz CSV URL that selects a tab by its visible name (no gid needed).
 * @param {string} docId
 * @param {string} tabName
 * @returns {string}
 */
export function gvizUrl(docId, tabName) {
  const doc = _checkDoc(docId);
  if (typeof tabName !== 'string' || !tabName.trim()) {
    throw new SheetError('Tab name is empty.');
  }
  const name = tabName.trim();
  if ([...name].some(c => c.codePointAt(0) < 32)) {
    throw new SheetError(`Tab name has unexpected characters: ${JSON.stringify(name)}.`);
  }
  return (
    `https://docs.google.com/spreadsheets/d/${doc}` +
    `/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(name)}`
  );
}

/**
 * Resolve the sheet CSV URL for a run.
 *
 * Priority:
 *  1. tabName given -> config.sheet.tabs[tabName] gid (or by_name gviz)
 *  2. config.sheet with default_tab -> that tab's URL
 *  3. config.pilgrims_sheet_csv -> used as-is
 * Returns null when no sheet source is configured at all.
 *
 * @param {object} config
 * @param {string|null} [tabName]
 * @returns {string|null}
 */
export function resolveTabUrl(config, tabName = null) {
  const sheet = config.sheet;

  function urlFor(name) {
    if (sheet && sheet.by_name) {
      return gvizUrl(sheet.doc, name);
    }
    const tabs = (sheet && typeof sheet.tabs === 'object') ? sheet.tabs : null;
    if (!tabs) {
      throw new SheetError(
        'The config \'sheet\' block needs either "by_name": true or a "tabs": {name: gid} map.'
      );
    }
    if (!(name in tabs)) {
      const available = Object.keys(tabs).sort().join(', ') || '(none)';
      throw new SheetError(`Tab ${JSON.stringify(name)} is not in sheet.tabs. Available: ${available}.`);
    }
    return exportUrl(sheet.doc, tabs[name]);
  }

  if (tabName !== null) {
    if (!sheet || typeof sheet !== 'object') {
      throw new SheetError(
        "--tab was given but the config has no 'sheet' block " +
        '({"doc":..., "by_name": true} or with a "tabs" map).'
      );
    }
    return urlFor(tabName);
  }

  if (sheet && typeof sheet === 'object' && sheet.default_tab != null) {
    return urlFor(String(sheet.default_tab));
  }

  const url = config.pilgrims_sheet_csv;
  return url || null;
}
