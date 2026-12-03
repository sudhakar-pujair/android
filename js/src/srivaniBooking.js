#!/usr/bin/env node
/**
 * SRIVANI booking engine — Node.js ESM port.
 *
 * Port of srivani_booking.py. Uses node:https for all engine requests
 * (never fetch), proper-lockfile for advisory file locks, and node:dgram
 * for the NTP clock-offset query.
 *
 * Usage: node src/srivaniBooking.js --config srivani-config.json [--when|--check|--submit] [options]
 */

import {
  BookingError,
  UncertainResult,
  FrontNotForwarded,
  SheetError,
  LOCK_HELD,
  SESSION_REJECTED,
  UNCERTAIN_BOOKING_CONN,
  UNCERTAIN_BOOKING_HTTP,
} from './errors.js';
import {
  step, ok, detail, stepDetail, fileOnly, consoleOnly, conciseLine, isVerbose, setVerbose,
  installConsoleTee, startBookingLog, printBookingResponse, responseSummary,
  logRoot, nowIstIso, istTime,
} from './log.js';
import { Client } from './http.js';
import { RunCapture } from './collectPaymentApi.js';
import { prefetchAll, applyDnsCache } from './dns.js';
import { enableDebug, isDebug, logRequest, logResponse, logFailure } from './debug.js';
import * as sheetSource from './sheetSource.js';
import { payment_fields, initiate } from './iciciPayment.js';
import { razorpayBody, PAYMENT_PATH as RAZORPAY_PAYMENT_PATH } from './razorpayPayment.js';
import { PaymentUncertain, PaymentError } from './errors.js';
import { PaymentCompletion } from './paymentConfirmation.js';

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import https from 'node:https';
import dgram from 'node:dgram';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { URL, fileURLToPath } from 'node:url';
import lockfile from 'proper-lockfile';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const BASE = 'https://tirupatibalaji.ap.gov.in';
const BOOKING_PATH = '/dms/srivaniCurrentDayDarshanBooking';
const DEFAULT_ATTEMPT_FILE = 'srivani-attempt.json';
const LEGACY_ATTEMPT_FILE = path.join('log', 'srivani-attempt.json');
const PAYMENT_PATH = '/wlpgpayment/iciciPaymentDetails';
const DEFAULT_NTP_SERVER = 'time.google.com';
const _NTP_UNIX_DELTA = 2208988800;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const ID_PROOF_LABELS = {
  1013: 'Passport', '1013': 'Passport',
  1015: 'Aadhaar', '1015': 'Aadhaar',
};

// Module-level map for re-entrant lock tracking: resolvedPath -> releaseHandle
const heldLocks = new Map();

// ---------------------------------------------------------------------------
// IST helpers
// ---------------------------------------------------------------------------

/** Return current UTC+05:30 Date. */
function nowIst() {
  return new Date(Date.now() + 19800 * 1000);
}

/** Return IST Date for a given unix ms timestamp. */
function toIst(ms) {
  return new Date(ms + 19800 * 1000);
}

/** YYYY-MM-DD string for current IST date. */
function istDateString() {
  const d = nowIst();
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** IST date as { year, month (1-based), day } */
function istDateParts() {
  const d = nowIst();
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

// ---------------------------------------------------------------------------
// Config validation helpers
// ---------------------------------------------------------------------------

/**
 * Validate and return an integer value.
 * Rejects booleans and non-numeric values. Python-verbatim error messages.
 * @param {*} value
 * @param {string} name
 * @param {number} [minimum=0]
 * @returns {number}
 */
function integer(value, name, minimum = 0) {
  if (typeof value === 'boolean' || (typeof value !== 'number' && typeof value !== 'string')) {
    throw new BookingError(`${name} must be a whole number.`);
  }
  const n = parseInt(String(value), 10);
  if (isNaN(n) || String(n) !== String(value).trim()) {
    throw new BookingError(`${name} must be a whole number.`);
  }
  if (n < minimum) {
    throw new BookingError(`${name} must be at least ${minimum}.`);
  }
  return n;
}

/** True only when value parses as a non-bool whole number. */
function _isWholeNumber(value) {
  if (typeof value === 'boolean') return false;
  if (typeof value !== 'number' && typeof value !== 'string') return false;
  const n = parseInt(String(value), 10);
  return !isNaN(n) && String(n) === String(value).trim();
}

/**
 * Inspect the booking payload we are about to send (or just sent) and return a
 * list of human-readable problems for any mandatory field that is missing,
 * empty, null, or malformed. Used to explain TTD's generic "Mandatory fields
 * are missing" rejection by pointing at the exact offending field(s).
 * @param {object} p  the booking payload
 * @returns {string[]} list of problems (empty when everything looks valid)
 */
function diagnoseBookingPayload(p) {
  const problems = [];
  const payload = p && typeof p === 'object' ? p : {};

  const nonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
  const positiveNum = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;
  const positiveIntLike = (v) =>
    (typeof v === 'number' && Number.isInteger(v) && v > 0) ||
    (typeof v === 'string' && /^[0-9]+$/.test(v.trim()) && parseInt(v, 10) > 0);

  if (!nonEmptyStr(payload.darshanDate)) problems.push('darshanDate is missing/empty.');
  if (!nonEmptyStr(payload.userId) && !positiveNum(payload.userId)) problems.push('userId is missing/empty.');
  if (!positiveNum(payload.darshanAmount)) problems.push('darshanAmount is missing or not a positive number.');
  if (!positiveNum(payload.donationAmount)) problems.push('donationAmount is missing or not a positive number.');
  if (!positiveNum(payload.totalAmount)) problems.push('totalAmount is missing or not a positive number.');
  if (!positiveIntLike(payload.noOfPersons)) problems.push('noOfPersons is missing or not a positive whole number.');
  if (!positiveNum(payload.slotId)) problems.push('slotId is missing or not a positive number.');
  // slotName is the field most often null — call it out explicitly.
  if (!nonEmptyStr(payload.slotName)) {
    problems.push('slotName is missing/null — TTD requires a reporting time like "04:00 PM". Set slot_name in booking_parameters or ensure the live slottime is published.');
  }
  if (!positiveNum(payload.channelTypeId)) problems.push('channelTypeId is missing or not a positive number.');
  if (!positiveNum(payload.darshanTypeId)) problems.push('darshanTypeId is missing or not a positive number.');

  const list = payload.darshanBookingPilgrimList;
  if (!Array.isArray(list) || list.length === 0) {
    problems.push('darshanBookingPilgrimList is missing or empty.');
  } else {
    list.forEach((pil, i) => {
      const n = i + 1;
      if (!pil || typeof pil !== 'object') { problems.push(`pilgrim ${n} is not an object.`); return; }
      if (!nonEmptyStr(pil.piligrimName)) problems.push(`pilgrim ${n}: piligrimName is missing/empty.`);
      if (!positiveIntLike(pil.piligrimAge)) problems.push(`pilgrim ${n}: piligrimAge is missing or not a positive number.`);
      if (!nonEmptyStr(pil.piligrimGender)) problems.push(`pilgrim ${n}: piligrimGender is missing/empty.`);
      if (!positiveIntLike(pil.piligrimIdProofType)) problems.push(`pilgrim ${n}: piligrimIdProofType is missing/invalid.`);
      if (!nonEmptyStr(pil.idProofNumber)) problems.push(`pilgrim ${n}: idProofNumber is missing/empty.`);
    });
  }

  return problems;
}

/**
 * Validate and return a required non-placeholder text.
 * @param {*} value
 * @param {string} name
 * @returns {string}
 */
function required_text(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new BookingError(`Fill in ${name}.`);
  }
  const v = value.trim();
  if (v.toUpperCase().includes('REPLACE') || v.includes('<') || v.includes('>')) {
    throw new BookingError(`Replace the placeholder in ${name}.`);
  }
  return v;
}

/**
 * True when the server summary has usable min/max/price amounts.
 */
/**
 * True when the server summary reports current-day quota available to book
 * right now: quotaCount is a whole number of at least `count` pilgrims.
 * Used to decide whether to skip the countdown when no release time is known.
 * @param {object} summary  quota snapshot
 * @param {number} count     pilgrims requested
 * @returns {boolean}
 */
function _quotaAvailable(summary, count) {
  if (!summary || typeof summary !== 'object') return false;
  if (!_isWholeNumber(summary.quotaCount)) return false;
  const available = Number(summary.quotaCount);
  const need = Number.isFinite(count) && count > 0 ? count : 1;
  return available >= need;
}

function _hasAmounts(summary) {
  return ['minAmount', 'maxAmount', 'darshanAmount'].every(k => _isWholeNumber(summary[k]));
}

// ---------------------------------------------------------------------------
// Target date
// ---------------------------------------------------------------------------

/**
 * Resolve and validate the booking date from config. Must be today in IST.
 * @param {object} config
 * @returns {{ day:number, month:number, year:number }}
 */
function targetDate(config) {
  const value = config.darshan_date || 'today';
  let d;
  if (value === 'today') {
    d = istDateParts();
  } else {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!m) {
      throw new BookingError("darshan_date must be 'today' or YYYY-MM-DD.");
    }
    d = { year: parseInt(m[1], 10), month: parseInt(m[2], 10), day: parseInt(m[3], 10) };
  }
  const today = istDateParts();
  if (d.year !== today.year || d.month !== today.month || d.day !== today.day) {
    throw new BookingError(
      'This captured API supports current-day booking only (India time).'
    );
  }
  return d;
}

// ---------------------------------------------------------------------------
// Pilgrim validation
// ---------------------------------------------------------------------------

/**
 * Validate a single pilgrim object. Python-verbatim error messages.
 * @param {*} pilgrim
 * @param {number} index  1-based
 * @param {Set} seenIds
 * @returns {object}  validated pilgrim object in TTD shape
 */
function validate_pilgrim(pilgrim, index, seenIds) {
  if (!pilgrim || typeof pilgrim !== 'object' || Array.isArray(pilgrim)) {
    throw new BookingError(`Pilgrim ${index} must be an object.`);
  }
  const name = required_text(pilgrim.name, `pilgrim ${index} name`);
  const age = integer(pilgrim.age, `pilgrim ${index} age`, 1);
  if (age > 120) {
    throw new BookingError(`Check pilgrim ${index} age.`);
  }
  const gender = required_text(pilgrim.gender, `pilgrim ${index} gender`);
  if (gender !== 'M' && gender !== 'F') {
    throw new BookingError('Only gender codes M and F were verified in this capture.');
  }
  const proof_type = integer(pilgrim.id_proof_type, `pilgrim ${index} id_proof_type`, 1);
  if (proof_type !== 1013 && proof_type !== 1015) {
    throw new BookingError(
      `Pilgrim ${index}: supported proof types are Passport 1013 and Aadhaar 1015.`
    );
  }
  let proof = required_text(pilgrim.id_proof_number, `pilgrim ${index} ID`);
  if (proof_type === 1015) {
    if (proof.length !== 12 || !/^[0-9]{12}$/.test(proof) || !isAscii(proof)) {
      throw new BookingError(`Pilgrim ${index} Aadhaar must contain 12 digits.`);
    }
  } else {
    if (proof.length < 5 || proof.length > 15 || !isAscii(proof) || !/^[a-zA-Z0-9]+$/.test(proof)) {
      throw new BookingError(
        `Pilgrim ${index} Passport must contain 5–15 ASCII letters or digits.`
      );
    }
    proof = proof.toUpperCase();
  }
  if (seenIds.has(proof)) {
    throw new BookingError('Two pilgrims cannot use the same ID in this configuration.');
  }
  seenIds.add(proof);
  return {
    piligrimName: name,
    piligrimAge: String(age),
    piligrimGender: gender,
    piligrimIdProofType: proof_type,
    idProofNumber: proof,
  };
}

/** True if string is pure ASCII (all code points < 128). */
function isAscii(s) {
  return [...s].every(c => c.charCodeAt(0) < 128);
}

/**
 * Validate the pilgrims array in config.
 * @param {object} config
 * @returns {object[]}  array of TTD-shaped pilgrim objects
 */
function validate_pilgrims(config) {
  const people = config.pilgrims;
  if (!Array.isArray(people) || people.length < 1 || people.length > 4) {
    throw new BookingError('Supply 1–4 pilgrims, as allowed by the captured portal.');
  }
  const seenIds = new Set();
  return people.map((p, i) => validate_pilgrim(p, i + 1, seenIds));
}

// ---------------------------------------------------------------------------
// Declaration guards
// ---------------------------------------------------------------------------

/**
 * Validate declaration fields in config. These must be exactly true.
 * @param {object} config
 */
function validate_declarations(config) {
  for (const key of ['indian_citizenship_declared', 'corpus_split_accepted', 'terms_accepted']) {
    if (config[key] !== true) {
      throw new BookingError(`Complete and acknowledge ${key} before submitting.`);
    }
  }
}

// ---------------------------------------------------------------------------
// Validate config
// ---------------------------------------------------------------------------

/**
 * Validate required config keys and return the booking payload.
 * @param {object} config
 * @returns {object}
 */
function validate_config(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new BookingError('Configuration must be a JSON object.');
  }
  const day = targetDate(config);
  const raw_user_id = config.user_id;
  const user_id =
    raw_user_id !== null && raw_user_id !== undefined && raw_user_id !== ''
      ? String(integer(raw_user_id, 'user_id', 1))
      : null;

  const per_person = integer(config.darshan_price_per_person, 'darshan_price_per_person', 1);
  const pilgrims = validate_pilgrims(config);
  const num = pilgrims.length;
  const darshan = per_person * num;

  const donation_per_person = integer(
    config.donation_per_person !== null && config.donation_per_person !== undefined
      ? config.donation_per_person
      : 10000,
    'donation_per_person',
    1
  );
  let donation;
  if (config.donation_amount !== null && config.donation_amount !== undefined && config.donation_amount !== '') {
    donation = integer(config.donation_amount, 'donation_amount', 1);
  } else {
    donation = donation_per_person * num;
  }
  let limit;
  if (config.max_total !== null && config.max_total !== undefined && config.max_total !== '') {
    limit = integer(config.max_total, 'max_total', 1);
  } else {
    limit = donation + darshan;
  }
  if (donation + darshan > limit) {
    throw new BookingError(`Total INR ${donation + darshan} exceeds max_total INR ${limit}.`);
  }

  const route = config.booking_parameters || {};
  if (typeof route !== 'object' || Array.isArray(route)) {
    throw new BookingError('booking_parameters must be an object.');
  }
  if (route.slot_name !== null && route.slot_name !== undefined && typeof route.slot_name !== 'string') {
    throw new BookingError('slot_name must be null or a string from the official flow.');
  }

  const darshanDate = `${String(day.day).padStart(2, '0')}-${MONTHS[day.month - 1]}-${day.year}`;

  return {
    darshanDate,
    userId: user_id,
    darshanAmount: darshan,
    donationAmount: donation,
    totalAmount: donation + darshan,
    noOfPersons: String(num),
    slotId: integer(route.slot_id, 'slot_id', 1),
    slotName: route.slot_name || null,
    channelTypeId: integer(route.channel_type_id, 'channel_type_id', 1),
    darshanTypeId: integer(route.darshan_type_id, 'darshan_type_id', 1),
    darshanBookingPilgrimList: pilgrims,
  };
}

// Alias for Python compat
const prepare = validate_config;

// ---------------------------------------------------------------------------
// Print helpers
// ---------------------------------------------------------------------------

function maskId(number) {
  const s = String(number);
  if (s.length <= 4) return '*'.repeat(s.length);
  return '*'.repeat(s.length - 4) + s.slice(-4);
}

function printPilgrims(payload, revealAadhaar = false) {
  const people = payload.darshanBookingPilgrimList || [];
  const genderLabel = { M: 'Male', F: 'Female' };
  console.log(`Pilgrims to be submitted (${people.length}):`);
  console.log(
    `  ${'#'.padEnd(2)} ${'Name'.padEnd(24)} ${'Age'.padStart(3)}  ${'Gender'.padEnd(7)} ${'ID Proof'.padEnd(10)} ${'ID Number'.padEnd(12)}`
  );
  console.log(
    `  ${'--'.padEnd(2)} ${'------------------------'.padEnd(24)} ${'---'.padStart(3)}  ${'-------'.padEnd(7)} ${'----------'.padEnd(10)} ${'------------'.padEnd(12)}`
  );
  for (let i = 0; i < people.length; i++) {
    const p = people[i];
    const name = String(p.piligrimName || '');
    const age = String(p.piligrimAge || '');
    const gender = genderLabel[p.piligrimGender] || String(p.piligrimGender || '');
    const pt = p.piligrimIdProofType;
    const proof = ID_PROOF_LABELS[pt] || String(pt || '');
    const idNum = String(p.idProofNumber || '');
    const shown = revealAadhaar ? idNum : maskId(idNum);
    console.log(
      `  ${String(i + 1).padEnd(2)} ${name.padEnd(24)} ${age.padStart(3)}  ${gender.padEnd(7)} ${proof.padEnd(10)} ${shown.padEnd(12)}`
    );
  }
}

// `quiet`: used on the submit path, where the console gets one compact summary
// (printQuotaSummary) instead of a snapshot at every stage; the full snapshot
// still goes to the booking log.
function printQuotaSnapshot(summary, { quiet = false } = {}) {
  if (quiet) {
    fileOnly(() => printQuotaSnapshot(summary));
    return;
  }
  const val = (key) => {
    const v = summary[key];
    if (v === null || v === undefined || (typeof v === 'string' && !v.trim())) return 'N/A';
    return String(v);
  };
  const line = (
    `Available Quota (Current Day): ${val('quotaCount')} | ` +
    `Quota Release Time: ${val('quotaReleaseTime')} | ` +
    `Reporting Time: ${val('slottime')} | ` +
    `Payment Pending: ${val('pending')} | ` +
    `Success: ${val('success')}`
  );
  const sep = '-'.repeat(line.length);
  process.stdout.write(sep + '\n');
  process.stdout.write(line + '\n');
  process.stdout.write(sep + '\n');
}

/**
 * Compact console block: the quota snapshot plus the selected bank. Console
 * only (the booking log has the full snapshot); skipped in verbose mode.
 */
function printQuotaSummary(summary, bankName) {
  const val = (key) => {
    const v = summary[key];
    if (v === null || v === undefined || (typeof v === 'string' && !v.trim())) return 'N/A';
    return String(v);
  };
  const row = (label, value) => `${label.padEnd(30)}: ${value}`;
  const title = 'SRIVANI quota summary:';
  conciseLine(
    [
      title,
      '-'.repeat(title.length),
      row('Available Quota (Current Day)', val('quotaCount')),
      row('Quota Release Time', val('quotaReleaseTime')),
      row('Reporting Time', val('slottime')),
      row('Payment Pending', val('pending')),
      row('Success', val('success')),
      row('Bank Selected', bankName),
    ].join('\n')
  );
}

// ---------------------------------------------------------------------------
// object_response helper
// ---------------------------------------------------------------------------

function object_response(data, name) {
  if (!data || typeof data !== 'object') {
    throw new BookingError(`Unexpected ${name} response schema: ${JSON.stringify(data)}`);
  }
  if (data.error || data.errMsg) {
    const message = data.error || data.errMsg;
    throw new BookingError(`TTD rejected ${name}: ${message}`);
  }
  return data;
}

// ---------------------------------------------------------------------------
// NTP offset
// ---------------------------------------------------------------------------

/**
 * Return (true_time - local_time) in seconds via NTP UDP query.
 * Resolves with the offset. Rejects with an error on failure.
 * @param {string} server
 * @param {number} timeoutMs
 * @returns {Promise<number>}
 */
function ntpOffset(server = DEFAULT_NTP_SERVER, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    // NTPv3 client request: first byte 0x1B
    const packet = Buffer.alloc(48, 0);
    packet[0] = 0x1b;

    const sock = dgram.createSocket('udp4');
    let done = false;

    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      sock.close();
      reject(new Error('NTP timeout'));
    }, timeoutMs);

    const t1 = Date.now() / 1000;
    sock.send(packet, 0, 48, 123, server, (err) => {
      if (err) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        sock.close();
        reject(err);
      }
    });

    sock.on('message', (data) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.close();
      const t4 = Date.now() / 1000;
      if (data.length < 48) {
        return reject(new Error('Short NTP response.'));
      }
      // T2: bytes 32-39, T3: bytes 40-47
      const rx_s = data.readUInt32BE(32);
      const rx_f = data.readUInt32BE(36);
      const tx_s = data.readUInt32BE(40);
      const tx_f = data.readUInt32BE(44);
      const t2 = (rx_s - _NTP_UNIX_DELTA) + rx_f / 4294967296;
      const t3 = (tx_s - _NTP_UNIX_DELTA) + tx_f / 4294967296;
      resolve(((t2 - t1) + (t3 - t4)) / 2.0);
    });

    sock.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

const AUTH_PATH = '/v1/authenticate';
const COMMON_HEADERS = {
  Accept: 'application/json, text/plain, */*',
  Origin: BASE,
  Referer: BASE + '/',
  'Cache-Control': 'no-cache, no-store, max-age=0',
  Pragma: 'no-cache',
  'User-Agent': (
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
    'AppleWebKit/537.36 (KHTML, like Gecko) ' +
    'Chrome/124.0.0.0 Safari/537.36'
  ),
};

/**
 * Low-level HTTPS request — no redirect following.
 * @private
 */
function _httpsRequest(method, url, headers, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const options = {
      method,
      hostname: parsed.hostname,
      port: parsed.port || 443,
      path: parsed.pathname + parsed.search,
      headers,
    };
    applyDnsCache(options);
    const started = Date.now();
    if (isDebug()) {
      logRequest({ method, url, connectHost: options.hostname, connectPort: options.port, headers, body });
    }
    const req = https.request(options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const bodyBuf = Buffer.concat(chunks);
        if (isDebug()) {
          logResponse({ method, url, status: res.statusCode, headers: res.headers, body: bodyBuf, elapsedMs: Date.now() - started });
        }
        resolve({ status: res.statusCode, headers: res.headers, body: bodyBuf });
      });
      res.on('error', (e) => {
        if (isDebug()) logFailure({ method, url, kind: 'connect', error: e.message, elapsedMs: Date.now() - started });
        reject(e);
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      if (isDebug()) logFailure({ method, url, kind: 'timeout', elapsedMs: Date.now() - started });
      reject(new Error('timeout'));
    });
    req.on('error', (e) => {
      if (isDebug()) logFailure({ method, url, kind: 'connect', error: e.message, elapsedMs: Date.now() - started });
      reject(e);
    });
    if (body) req.write(body);
    req.end();
  });
}

/**
 * Authenticate with TTD and return [token, userId].
 * Credentials: TTD_USERNAME/TTD_PASSWORD env first, then config, then interactive.
 * @param {object} config
 * @returns {Promise<[string, string]>}
 */
async function login(config) {
  let username = process.env.TTD_USERNAME || config.username;
  let password = process.env.TTD_PASSWORD || config.password;

  if (!password) {
    if (process.stdin.isTTY === false) {
      throw new BookingError(
        'Set TTD_PASSWORD (and TTD_USERNAME) for non-interactive use.'
      );
    }
    if (!username) {
      username = await promptLine('TTD username (email): ');
    }
    password = await promptPassword('TTD password (hidden): ');
  }
  if (!username) {
    throw new BookingError('Set TTD_USERNAME or add "username" to the config.');
  }

  required_text(username, 'username');
  required_text(password, 'password');

  // Prime the session — failure is non-fatal.
  try {
    await _httpsRequest(
      'GET', BASE + '/', { ...COMMON_HEADERS }, null, 10000
    );
  } catch {
    // non-fatal
  }

  const body = Buffer.from(
    `username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`,
    'utf8'
  );
  const headers = {
    ...COMMON_HEADERS,
    'Content-Type': 'application/x-www-form-urlencoded',
  };

  // A 502/503/504 or transient timeout/connect error on /v1/authenticate means
  // TTD's auth gateway dropped or refused the request; nothing was booked, so
  // retry up to 8 times with capped exponential backoff (0.5s..5s).
  const LOGIN_ATTEMPTS = 8;
  const LOGIN_TIMEOUT_MS = 20000;
  const loginBackoffMs = (attempt) => Math.min(5000, 500 * 2 ** (attempt - 1));
  let res;
  for (let attempt = 1; ; attempt += 1) {
    try {
      res = await _httpsRequest('POST', BASE + AUTH_PATH, headers, body, LOGIN_TIMEOUT_MS);
    } catch (err) {
      if (attempt >= LOGIN_ATTEMPTS) {
        throw new BookingError('Login request failed (connection or invalid response).');
      }
      const delay = loginBackoffMs(attempt);
      ok(`Login request failed (${err.message || 'connection error'}, attempt ${attempt}/${LOGIN_ATTEMPTS}); retrying in ${delay} ms...`);
      await new Promise((r) => setTimeout(r, delay));
      continue;
    }
    const gatewayError = res.status === 502 || res.status === 503 || res.status === 504;
    if (!gatewayError || attempt >= LOGIN_ATTEMPTS) break;
    const delay = loginBackoffMs(attempt);
    ok(`Login got HTTP ${res.status} (attempt ${attempt}/${LOGIN_ATTEMPTS}); retrying in ${delay} ms...`);
    await new Promise((r) => setTimeout(r, delay));
  }

  if (res.status === 401 || res.status === 403) {
    throw new BookingError('Login rejected. Check the username and password.');
  }
  if (res.status < 200 || res.status >= 300) {
    throw new BookingError(`Login failed with HTTP ${res.status}.`);
  }

  const token = res.headers['ttd-auth-token'];
  let data = {};
  try {
    const raw = res.body.toString('utf8').trim();
    if (raw) data = JSON.parse(raw);
  } catch {
    throw new BookingError('Login request failed (connection or invalid response).');
  }

  if (!data || typeof data !== 'object' || !data.loginSuccess) {
    throw new BookingError('Login did not succeed. Verify the credentials.');
  }
  if (!token || token.includes('\r') || token.includes('\n')) {
    throw new BookingError('Login succeeded but no valid session token was returned.');
  }
  const userId = data.userId;
  if (
    (typeof userId !== 'string' && typeof userId !== 'number') ||
    !String(userId).trim()
  ) {
    throw new BookingError('Login succeeded but no userId was returned.');
  }
  return [token, String(userId).trim()];
}

/**
 * POST /user/getUserContext right after login, as the TTD website does.
 * Its response includes the account password, so nothing from it is printed
 * (the debug log redacts it). A failure here does not stop the run.
 * @param {Client} client
 * @param {string} loginUserId
 */
async function loadUserContext(client, loginUserId) {
  try {
    const ctx = await client.call('POST', '/user/getUserContext');
    if (ctx && typeof ctx === 'object') {
      if (ctx.userId !== undefined && String(ctx.userId) !== loginUserId) {
        ok(`User context reports userId ${ctx.userId}, but login returned ${loginUserId}; continuing with the login userId.`);
      } else {
        detail('User context loaded (/user/getUserContext).');
      }
      const timeoutSec = parseInt(String(ctx.timeOutPeriod ?? ''), 10);
      if (Number.isInteger(timeoutSec) && timeoutSec > 0) {
        client.sessionTimeoutSec = timeoutSec;
        if (!client.sessionStartedAt) client.sessionStartedAt = Date.now();
      }
    } else {
      detail('User context loaded (/user/getUserContext).');
    }
  } catch (err) {
    ok(`Could not load the user context (/user/getUserContext): ${err.message}. Continuing.`);
  }
}

/**
 * Refresh the TTD auth token via client.refreshSession() when forced (e.g.
 * after a 401/403 during a long wait) or when the current session age
 * approaches timeOutPeriod - bufferSec. Returns true if refreshed.
 * @param {object} client
 * @param {{ force?: boolean, bufferSec?: number }} [opts]
 * @returns {Promise<boolean>}
 */
async function _maybeRefreshSession(client, { force = false, bufferSec = 120 } = {}) {
  if (!client || typeof client.refreshSession !== 'function') return false;
  if (!force) {
    const timeoutSec = client.sessionTimeoutSec;
    const startedAt = client.sessionStartedAt;
    if (!Number.isFinite(timeoutSec) || timeoutSec <= bufferSec || !Number.isFinite(startedAt)) {
      return false;
    }
    const ageSec = (Date.now() - startedAt) / 1000;
    if (ageSec < timeoutSec - bufferSec) return false;
  }
  await client.refreshSession();
  return true;
}

// ---------------------------------------------------------------------------
// Interactive prompt helpers
// ---------------------------------------------------------------------------

function promptLine(prompt) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(prompt, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function promptPassword(prompt) {
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    let password = '';
    const onKeypress = (chunk) => {
      const c = chunk.toString();
      if (c === '\n' || c === '\r') {
        process.stdin.setRawMode(false);
        process.stdin.pause();
        process.stdin.removeListener('data', onKeypress);
        process.stdout.write('\n');
        resolve(password);
      } else if (c === '\u0003') {
        process.exit(130);
      } else if (c === '\u007f' || c === '\b') {
        password = password.slice(0, -1);
      } else {
        password += c;
      }
    };
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
    }
    process.stdin.resume();
    process.stdin.on('data', onKeypress);
  });
}

// ---------------------------------------------------------------------------
// submission_file_lock — proper-lockfile based
// ---------------------------------------------------------------------------

/**
 * Acquire advisory file locks for a submission run. Uses proper-lockfile.
 * Returns an async release function.
 *
 * Implements:
 *  1. Module-level Map heldLocks for re-entrancy (resolvedPath -> release).
 *  2. Symlink rejection via lstatSync.
 *  3. Multi-path: sort resolved paths deterministically, lock in sorted order.
 *  4. Re-entrant: if path in heldLocks, return no-op.
 *  5. proper-lockfile options: retries:0, stale:20000, realpath:false, onCompromised.
 *  6. ELOCKED -> throw BookingError(LOCK_HELD).
 *
 * @param {string} attemptFile  path to the attempt marker
 * @param {string|null} [paymentFile]
 * @returns {Promise<() => Promise<void>>}  release function
 */
async function submission_file_lock(attemptFile, paymentFile = null) {
  // Resolve all paths up-front.
  const resolvedAttempt = path.resolve(attemptFile);
  const paths = paymentFile
    ? [...new Set([resolvedAttempt, path.resolve(paymentFile)])].sort()
    : [resolvedAttempt];

  // Symlink check: lstatSync on each path (only if it exists).
  for (const p of [attemptFile, paymentFile].filter(Boolean)) {
    // We must ensure the file exists before lstatSync (for an exclusive lock,
    // the file may not exist yet). Only check existing paths.
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) {
        throw new BookingError(
          'Booking state files must not be symbolic links.'
        );
      }
    } catch (e) {
      if (e instanceof BookingError) throw e;
      // File doesn't exist yet — that's fine for the lock file.
    }
  }

  const releases = [];

  for (const resolvedPath of paths) {
    // Re-entrant: already held
    if (heldLocks.has(resolvedPath)) {
      releases.push(null); // no-op release
      continue;
    }

    // Lock a SEPARATE sidecar file (".<name>.lock"), never the data file
    // itself. This matches the Python/newtab engine, which flocks a dedicated
    // lock file and leaves srivani-attempt.json / srivani-payment.json absent
    // until a REAL record is written -- so those data files are never left as
    // empty 0-byte placeholders. (The previous port locked the data file
    // directly, which created the empty placeholders.)
    const lockTarget = path.join(
      path.dirname(resolvedPath),
      `.${path.basename(resolvedPath)}.lock`
    );
    // proper-lockfile needs the lock TARGET to exist; create the sidecar only.
    try {
      const fd = fs.openSync(lockTarget, 'a', 0o600);
      fs.closeSync(fd);
    } catch {
      // ignore — may already exist
    }

    let release;
    try {
      release = await lockfile.lock(lockTarget, {
        retries: 0,
        stale: 20000,
        realpath: false,
        onCompromised: () => {
          throw new BookingError('Booking lock was compromised; aborting.');
        },
      });
    } catch (err) {
      // Release any locks already acquired before failing.
      for (const r of releases) {
        if (r) {
          try { await r(); } catch { /* ignore */ }
          heldLocks.delete(paths[releases.indexOf(r)]);
        }
      }
      const code = err && (err.code || (err.message || ''));
      if (
        (typeof code === 'string' && code.includes('ELOCKED')) ||
        (err && err.code === 'ELOCKED')
      ) {
        throw new BookingError(LOCK_HELD);
      }
      throw err;
    }

    heldLocks.set(resolvedPath, release);
    releases.push(release);
  }

  // Return a release function that unlocks all acquired locks.
  return async function releaseAll() {
    for (let i = paths.length - 1; i >= 0; i--) {
      const r = releases[i];
      if (r) {
        try { await r(); } catch { /* ignore */ }
        heldLocks.delete(paths[i]);
      }
    }
  };
}

// ---------------------------------------------------------------------------
// Atomic JSON write
// ---------------------------------------------------------------------------

/**
 * Atomically replace a private state file (temp + fsync + renameSync).
 * @param {string} filePath
 * @param {*} data
 */
function replacePrivateJson(filePath, data) {
  const dir = path.dirname(filePath);
  const tmp = path.join(
    dir,
    `.srivani-state-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
  );
  let fd;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    const content = JSON.stringify(data, null, 2) + '\n';
    fs.writeSync(fd, content);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, filePath);
  } finally {
    if (fd != null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

/**
 * Exclusive create for a new state file.
 * @param {string} filePath
 * @param {*} data
 */
function createPrivateJson(filePath, data) {
  let fd;
  try {
    // Exclusive create: the common path, guaranteeing we never clobber an
    // existing marker with real content.
    fd = fs.openSync(
      filePath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600
    );
  } catch (err) {
    // submission_file_lock creates a zero-byte placeholder of this exact file
    // so proper-lockfile has something to lock. That EMPTY placeholder is not
    // real state (the guard in prepareSubmissionFiles already ran and confirmed
    // no real prior attempt), so overwrite it. A NON-EMPTY existing file is
    // real data and must still never be clobbered -> rethrow EEXIST.
    if (err && err.code === 'EEXIST') {
      let size = null;
      try {
        const st = fs.lstatSync(filePath);
        size = st.isFile() ? st.size : -1; // -1: symlink/other -> treat as real
      } catch {
        size = -1;
      }
      if (size !== 0) throw err; // non-empty or non-regular: do not clobber
      // Empty lock placeholder: truncate and write the real record into it.
      fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_TRUNC, 0o600);
    } else {
      throw err;
    }
  }
  try {
    const content = JSON.stringify(data, null, 2) + '\n';
    fs.writeSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Undo the attempt guard written before the /dms/continue race when no
 * booking was sent (no nonce): empty the marker back to the zero-byte
 * placeholder it replaced. Only a marker that is still exactly ours (same
 * payload fingerprint and state) is touched; anything else is left alone.
 * Best-effort: a failure leaves the (safe-side) marker in place.
 * @param {string} filePath
 * @param {string} fingerprint
 */
function resetUnsentAttemptMarker(filePath, fingerprint) {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile()) return;
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (
      !data ||
      data.payload_sha256 !== fingerprint ||
      data.state !== 'submission_may_have_been_sent_check_response_and_TTD_history'
    ) {
      return;
    }
    const fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_TRUNC);
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // leave the marker as it is
  }
}

// ---------------------------------------------------------------------------
// Attempt record helpers
// ---------------------------------------------------------------------------

/**
 * Read a state record from a JSON file without following symlinks.
 * @param {string} filePath
 * @returns {object|null}
 */
function _attemptRecord(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
  } catch {
    return null;
  }
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return typeof data === 'object' && data !== null && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Archive helpers
// ---------------------------------------------------------------------------

/**
 * Archive a confirmed attempt (and optionally its payment file) to log/.
 * Establishes every hard-link before removing any active file.
 * @param {string} attemptFile
 * @param {string|null} [paymentFile]
 * @returns {string}  path to archived attempt
 */
async function archiveCompletedAttempt(attemptFile, paymentFile = null) {
  const release = await submission_file_lock(attemptFile, paymentFile);
  try {
    const record = _attemptRecord(attemptFile);
    let stAttempt;
    try { stAttempt = fs.lstatSync(attemptFile); } catch { stAttempt = null; }
    if (
      (stAttempt && stAttempt.isSymbolicLink()) ||
      !record ||
      !['failed', 'success'].includes(record.state)
    ) {
      throw new BookingError(
        'Only a confirmed failed or successful attempt can be archived for a new booking.'
      );
    }

    const sources = [attemptFile];
    if (paymentFile !== null) {
      if (path.resolve(attemptFile) === path.resolve(paymentFile)) {
        throw new BookingError('Booking and payment markers must use different file paths.');
      }
      if (record.state !== 'success') {
        throw new BookingError(
          'An existing payment record requires a successful booking before archival.'
        );
      }
      const payment = _attemptRecord(paymentFile);
      let stPay;
      try { stPay = fs.lstatSync(paymentFile); } catch { stPay = null; }
      if ((stPay && stPay.isSymbolicLink()) || !payment) {
        throw new BookingError(
          'Existing payment record is unreadable or invalid. Review the existing order.'
        );
      }
      if (record.orderId && payment.orderId !== record.orderId) {
        throw new BookingError(
          'Existing payment record does not match the previous booking order ID.'
        );
      }
      sources.push(paymentFile);
    }

    const stamp = markerStamp();
    const archives = [];
    // Establish every hard-link before removing any active file. The attempt
    // marker is archived to <logs>/attempt and the payment marker to
    // <logs>/payment, under the single root logs dir (<repo>/logs).
    for (const src of sources) {
      const archiveDir = markerArchiveDir(src === attemptFile ? 'attempt' : 'payment');
      fs.mkdirSync(archiveDir, { recursive: true });
      const ext = path.extname(src);
      const base = path.basename(src, ext);
      const archivePath = path.join(archiveDir, `${base}-${stamp}${ext}`);
      fs.linkSync(src, archivePath);
      archives.push(archivePath);
    }

    const removed = [];
    try {
      for (let i = sources.length - 1; i >= 0; i--) {
        fs.unlinkSync(sources[i]);
        removed.push([sources[i], archives[i]]);
      }
    } catch (err) {
      // Restore any removed files via exclusive link.
      for (const [src, arch] of removed) {
        try { fs.linkSync(arch, src); } catch { /* ignore */ }
      }
      throw err;
    }

    for (const arch of archives) {
      // Booking log only; not shown on the console unless --verbose.
      stepDetail(`Archived previous ${record.state} booking record to ${arch}.`);
    }
    return archives[0];
  } finally {
    await release();
  }
}

/**
 * Restore the guard from LEGACY_ATTEMPT_FILE to DEFAULT_ATTEMPT_FILE if needed.
 * @param {string} attemptFile
 */
async function prepareDefaultAttemptFile(attemptFile) {
  if (path.resolve(attemptFile) !== path.resolve(DEFAULT_ATTEMPT_FILE)) return;

  let legacyStat;
  try { legacyStat = fs.lstatSync(LEGACY_ATTEMPT_FILE); } catch { return; }
  if (!legacyStat.isFile()) return;

  const release = await submission_file_lock(attemptFile, LEGACY_ATTEMPT_FILE);
  try {
    // Re-check inside lock
    try { fs.lstatSync(LEGACY_ATTEMPT_FILE); } catch { return; }

    let attemptStat;
    try { attemptStat = fs.lstatSync(attemptFile); } catch { attemptStat = null; }
    if (attemptStat && attemptStat.isFile()) {
      throw new BookingError(
        `Attempt markers exist at both ${LEGACY_ATTEMPT_FILE} and ${attemptFile}. ` +
        'Review both and TTD history before another booking.'
      );
    }

    fs.linkSync(LEGACY_ATTEMPT_FILE, attemptFile);
    fs.unlinkSync(LEGACY_ATTEMPT_FILE);
    stepDetail(`Restored active attempt marker to ${attemptFile}.`);
  } finally {
    await release();
  }
}

/**
 * Prepare submission files: archive confirmed outcomes, retain uncertain guards.
 * @param {string} attemptFile
 * @param {string} paymentFile
 * @param {object} opts
 * @param {boolean} [opts.force]
 */
/**
 * Where old markers are kept: the attempt marker goes to <logs>/attempt and the
 * payment marker to <logs>/payment (not deleted, not overwritten).
 * @param {'attempt'|'payment'} kind
 * @returns {string}
 */
function markerArchiveDir(kind) {
  return path.join(logRoot(), kind);
}

/** Timestamp used in archived marker names, e.g. 20261115-110609-89ed43e1. */
function markerStamp() {
  const now = nowIst();
  return (
    String(now.getUTCFullYear()) +
    String(now.getUTCMonth() + 1).padStart(2, '0') +
    String(now.getUTCDate()).padStart(2, '0') +
    '-' +
    String(now.getUTCHours()).padStart(2, '0') +
    String(now.getUTCMinutes()).padStart(2, '0') +
    String(now.getUTCSeconds()).padStart(2, '0') +
    '-' +
    crypto.randomBytes(4).toString('hex')
  );
}

/**
 * Move a marker file into its archive folder as <name>-<stamp>.<ext>.
 * Rename when possible; copy then remove if the folders are on different disks.
 * @returns {string} destination path
 */
function moveMarkerToArchive(src, kind, stamp) {
  const dir = markerArchiveDir(kind);
  fs.mkdirSync(dir, { recursive: true });
  const ext = path.extname(src);
  const dest = path.join(dir, `${path.basename(src, ext)}-${stamp}${ext}`);
  try {
    fs.renameSync(src, dest);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
    fs.unlinkSync(src);
  }
  return dest;
}

async function prepareSubmissionFiles(attemptFile, paymentFile, { force = false } = {}) {
  if (path.resolve(attemptFile) === path.resolve(paymentFile)) {
    throw new BookingError('Booking and payment markers must use different file paths.');
  }
  const release = await submission_file_lock(attemptFile, paymentFile);
  try {
    await prepareDefaultAttemptFile(attemptFile);

    // Every execution starts with fresh markers. The previous run's
    // srivani-attempt.json moves to <logs>/attempt and srivani-payment.json to
    // <logs>/payment (kept as history, never deleted or overwritten), so an old
    // marker never blocks or leaks into this run. Done inside the lock.
    const stamp = markerStamp();
    stepDetail(`Checking for previous markers (${path.basename(attemptFile)}, ${path.basename(paymentFile)})...`);
    let movedAny = false;
    for (const [f, kind] of [[attemptFile, 'attempt'], [paymentFile, 'payment']]) {
      let st = null;
      try { st = fs.lstatSync(f); } catch { st = null; }
      // Any existing marker is moved, whatever it holds (empty, failed, success,
      // unknown). The lock itself uses separate sidecar files, so an empty marker
      // here is a leftover, not part of the lock.
      if (!st) {
        detail(`${path.basename(f)}: not present.`);
        continue;
      }
      try {
        const dest = moveMarkerToArchive(f, kind, stamp);
        movedAny = true;
        detail(`${path.basename(f)}: found, moved to ${dest}.`);
        if (force) process.stderr.write(`WARNING: --force moved ${f} out of the way before this run.\n`);
      } catch (e) {
        if (e.code === 'ENOENT') {
          detail(`${path.basename(f)}: not present.`);
          continue;
        }
        // Could not move it: stop here rather than start with an old marker in place.
        throw new BookingError(
          `Could not move the previous ${path.basename(f)} to ${markerArchiveDir(kind)} (${e.message}). ` +
          'Fix the folder permissions and start again.'
        );
      }
    }
    if (!movedAny) detail('No previous markers; starting clean.');

    const record = _attemptRecord(attemptFile);

    let stAttempt;
    try { stAttempt = fs.lstatSync(attemptFile); } catch { stAttempt = null; }
    // submission_file_lock creates zero-byte attempt/payment files so
    // proper-lockfile has something to lock. An EMPTY regular file is that lock
    // placeholder, NOT a prior attempt, so it must not trip the guard. Only a
    // NON-EMPTY attempt file (a real record) or a symlink (a mid-flight marker)
    // represents an actual prior attempt that should block.
    const attemptIsRealFile = !!(stAttempt && stAttempt.isFile() && stAttempt.size > 0);
    let paymentStat;
    try { paymentStat = fs.lstatSync(paymentFile); } catch { paymentStat = null; }
    // Likewise, an empty payment file is the lock placeholder, not real payment
    // evidence. Only a non-empty file or a symlink counts as an existing payment.
    const hasPayment = !!(
      paymentStat &&
      ((paymentStat.isFile() && paymentStat.size > 0) || paymentStat.isSymbolicLink())
    );

    if (
      (stAttempt && stAttempt.isSymbolicLink()) ||
      (attemptIsRealFile && (!record || !['failed', 'success'].includes(record.state)))
    ) {
      throw new BookingError(
        'Attempt already exists. Check TTD history before another booking. ' +
          `Existing attempt file: ${path.resolve(attemptFile)}` +
          (hasPayment ? `; payment file: ${path.resolve(paymentFile)}` : '')
      );
    }
    if (record && record.state === 'success') {
      await archiveCompletedAttempt(attemptFile, hasPayment ? paymentFile : null);
    } else if (hasPayment) {
      throw new BookingError(
        'Payment file already exists. Review the existing order; do not repeat payment/booking. ' +
          `Existing payment file: ${path.resolve(paymentFile)}`
      );
    } else if (attemptIsRealFile) {
      await archiveCompletedAttempt(attemptFile);
    }
  } finally {
    await release();
  }
}

/**
 * Archive a terminal (success/failed) outcome to log/.
 * Called at end of run; failures are non-fatal.
 * @param {string} attemptFile
 * @param {string} paymentFile
 */
async function archiveTerminalOutcome(attemptFile, paymentFile) {
  try {
    const record = _attemptRecord(attemptFile);
    if (!record || !['failed', 'success'].includes(record.state)) return;
    let hasPayment;
    try {
      const st = fs.lstatSync(paymentFile);
      hasPayment = st.isFile() || st.isSymbolicLink();
    } catch { hasPayment = false; }
    if (record.state === 'success' && hasPayment) {
      await archiveCompletedAttempt(attemptFile, paymentFile);
    } else {
      await archiveCompletedAttempt(attemptFile);
    }
    stepDetail(`Terminal outcome reached; markers archived to ${markerArchiveDir('attempt')} and ${markerArchiveDir('payment')}.`);
  } catch (err) {
    ok(`Could not archive the booking markers (${err.message}); guards retained for review.`);
  }
}

// ---------------------------------------------------------------------------
// booking_outcome
// ---------------------------------------------------------------------------

/**
 * Determine booking state from the response data.
 * @param {*} data
 * @returns {'success'|'failed'|'unknown'}
 */
function booking_outcome(data) {
  if (!data || typeof data !== 'object') return 'unknown';
  const order = data.orderId;
  const accepted = typeof order === 'string' && order.trim().length > 0;
  const message = String(data.message || '').trim().toUpperCase();
  let rejected = !!(data.error || data.errMsg || data.errorMessage);
  rejected =
    rejected ||
    message === 'FAILED' ||
    message === 'FAILURE' ||
    message === 'ERROR' ||
    data.success === false;
  if (rejected) {
    const otherSuccess =
      message === 'SUCCESS' || data.success === true || _findBookingReference(data);
    return accepted || otherSuccess ? 'unknown' : 'failed';
  }
  return accepted ? 'success' : 'unknown';
}

function _findBookingReference(result) {
  const refKeys = new Set([
    'bookingId', 'bookingID', 'booking_id', 'bookingRefId', 'referenceId',
    'referenceNo', 'transactionId', 'txnId', 'orderId', 'dmsBookingId',
  ]);
  const stack = [result];
  while (stack.length) {
    const cur = stack.pop();
    if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
      for (const [k, v] of Object.entries(cur)) {
        if (refKeys.has(k) && typeof v !== 'boolean' && (typeof v === 'string' || typeof v === 'number') && String(v).trim()) {
          return String(v).trim();
        }
        if (v && typeof v === 'object') stack.push(v);
      }
    } else if (Array.isArray(cur)) {
      for (const v of cur) {
        if (v && typeof v === 'object') stack.push(v);
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// resolveBank
// ---------------------------------------------------------------------------

/**
 * Resolve the configured payment bank from GET /common/banks.
 * Match by .trim().toUpperCase() only (no internal-space normalization).
 * @param {object} config
 * @param {Client} client
 * @returns {Promise<{pgId:number, paymentGatewayName:string}>}
 */
async function resolveBank(config, client) {
  const gateway = configuredGateway(config);
  stepDetail('Fetching payment gateways (GET /common/banks)...');
  const response = object_response(await client.call('GET', '/common/banks'), 'bank catalog');
  const banks = response.bankList;
  if (!Array.isArray(banks) || !banks.length) {
    throw new BookingError('TTD returned no usable payment gateway list.');
  }
  const names = banks
    .filter(b => b && typeof b === 'object' && typeof b.paymentGatewayName === 'string' && b.paymentGatewayName.trim())
    .map(b => b.paymentGatewayName.trim().toUpperCase());
  const matches = banks.filter(
    b => b && typeof b === 'object' &&
      typeof b.paymentGatewayName === 'string' &&
      b.paymentGatewayName.trim().toUpperCase() === gateway
  );
  if (!matches.length) {
    throw new BookingError(
      `Bank '${gateway}' is not listed by TTD. Available banks: ${[...new Set(names)].sort().join(', ')}`
    );
  }
  if (matches.length > 1) {
    throw new BookingError(`TTD returned ambiguous entries for bank '${gateway}'.`);
  }
  const pgId = integer(matches[0].pgId, 'server payment gateway ID', 1);
  detail(`${gateway} gateway selected (pgId=${pgId}, from TTD).`);
  return { pgId, paymentGatewayName: gateway };
}

function configuredGateway(config) {
  const gateway = config.payment_gateway || 'ICICI';
  if (typeof gateway !== 'string' || !gateway.trim()) {
    throw new BookingError('payment_gateway must be a non-empty bank name.');
  }
  return gateway.trim().toUpperCase();
}

// WLPG/ICICI pgIds route to the capture-verified 302 -> sendWLPGRequest.jsp path;
// everything else (including HDFC, pgId 15) is driven by the page-driven Razorpay
// path. This mirrors the TTD frontend's bankName switch, restricted per the
// authoritative user instruction to "1/11 -> WLPG, else -> Razorpay".
const WLPG_PG_IDS = new Set([1, 11]);

/**
 * True when the resolved integer pgId routes to the Razorpay path.
 * @param {{pgId:*}} bank
 * @returns {boolean}
 */
function usesRazorpay(bank) {
  const pgId = integer(bank.pgId, 'selected payment gateway ID', 1);
  return !WLPG_PG_IDS.has(pgId);
}

// ---------------------------------------------------------------------------
// release-time → server-clock Unix timestamp
// ---------------------------------------------------------------------------

/**
 * Convert an HH:MM:SS IST release time (today's IST date) into a Unix
 * timestamp on the SERVER clock, optionally shifted by `extraSeconds`.
 *
 * Uses the same IST-midnight math as wait_for_release so the two agree to the
 * millisecond. Returns release + extraSeconds expressed on the server clock
 * (i.e. the value is comparable against Date.now()/1000 + serverClockOffset).
 *
 * @param {string} releaseTime      HH:MM:SS IST
 * @param {number} serverClockOffset seconds (server_time - local_time)
 * @param {number} [extraSeconds]   added to the release instant (default 0)
 * @returns {number}  Unix seconds on the server clock, or NaN if unparseable
 */
function releaseInstantServerClock(releaseTime, serverClockOffset, extraSeconds = 0) {
  const m = /^(\d{2}):(\d{2}):(\d{2})$/.exec(String(releaseTime).trim());
  if (!m) return NaN;
  const [, rh, rm, rs] = m.map(Number);
  const nowIstMs = Date.now() + 19800 * 1000;
  const nowIstDate = new Date(nowIstMs);
  const istMidnight =
    Date.UTC(
      nowIstDate.getUTCFullYear(),
      nowIstDate.getUTCMonth(),
      nowIstDate.getUTCDate()
    ) / 1000 - 19800;
  // releaseAt is already on the server clock (istMidnight derives from the
  // same wall clock wait_for_release uses with serverTime()).
  const releaseAt = istMidnight + rh * 3600 + rm * 60 + rs;
  return releaseAt + extraSeconds;
}

// ---------------------------------------------------------------------------
// wait_for_release
// ---------------------------------------------------------------------------

/**
 * Count down to the server's quotaReleaseTime; return at releaseTime.
 * Coarse sleeps far out, 0.5ms steps under 2s, busy-spin last 2ms.
 * @param {string} releaseTime  HH:MM:SS IST
 * @param {number} serverClockOffset  seconds (server_time - local_time)
 * @param {object} [payload]  booking payload for slotName injection
 * @param {Client} [client]  for 30s quota snapshot fetch
 * @param {boolean} [quotaRefresh=true]  false skips the quota snapshot fetch
 * @param {number} [quotaRefreshSeconds=30]  seconds before release to fetch it
 */
async function wait_for_release(releaseTime, serverClockOffset, payload = null, client = null, leadMs = 1000, warmLeadMs = 0, warmCount = 0, quotaRefresh = true, quotaRefreshSeconds = 30) {
  const m = /^(\d{2}):(\d{2}):(\d{2})$/.exec(releaseTime.trim());
  if (!m) {
    ok(`Unrecognized release time format: ${JSON.stringify(releaseTime)}. Use HH:MM:SS.`);
    throw new BookingError('Unrecognized quota release time format.');
  }
  const [, rh, rm, rs] = m.map(Number);

  /**
   * Fire /dms/continue this many milliseconds BEFORE the reported release time.
   * User-adjustable via --lead-ms or config continue_lead_ms (default 1000).
   * The booking POST follows the continue nonce; starting the continue slightly
   * early lands the request at the backend right as quota opens instead of
   * joining the rush a beat late. If the server rejects an early /dms/continue
   * with "Booking opens at ...; try again later", the race retries until a
   * deadline a few seconds past release (see continueNonceRace).
   */
  const LEAD_MS = Number.isFinite(leadMs) && leadMs >= 0 ? leadMs : 1000;

  /** Unix timestamp on the server clock. */
  const serverTime = () => Date.now() / 1000 + serverClockOffset;

  const originalDay = istDateString();

  // Build release_dt: today's date in IST with the release HH:MM:SS, on server clock.
  const nowIstMs = Date.now() + 19800 * 1000;
  const nowIstDate = new Date(nowIstMs);
  // midnight IST in Unix seconds
  const istMidnight =
    Date.UTC(
      nowIstDate.getUTCFullYear(),
      nowIstDate.getUTCMonth(),
      nowIstDate.getUTCDate()
    ) / 1000 - 19800;
  const releaseAt = istMidnight + rh * 3600 + rm * 60 + rs;
  // Target LEAD_MS before release.
  const fireAt = releaseAt - LEAD_MS / 1000;

  /** Format a server-clock Unix timestamp as IST "HH:MM:SS". */
  const istClock = (unixSeconds) => {
    const ist = new Date((unixSeconds + 19800) * 1000);
    const hh = String(ist.getUTCHours()).padStart(2, '0');
    const mm = String(ist.getUTCMinutes()).padStart(2, '0');
    const ss = String(ist.getUTCSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  };

  // Report the opening time from TTD's own perspective: TTD's current clock
  // (from its Date header / NTP offset), the TTD-reported release time, and
  // how long TTD itself says remains — not the local machine's clock.
  const nowServer = serverTime();
  const remainingToOpen = releaseAt - nowServer;
  const remAbs = Math.abs(remainingToOpen);
  const remHms =
    `${String(Math.floor(remAbs / 3600)).padStart(2, '0')}:` +
    `${String(Math.floor((remAbs % 3600) / 60)).padStart(2, '0')}:` +
    `${String(Math.floor(remAbs % 60)).padStart(2, '0')}`;
  detail(
    `TTD server time now: ${istClock(nowServer)} IST. ` +
    `/dms/continue opens (TTD quotaReleaseTime): ${releaseTime} IST — ` +
    (remainingToOpen >= 0 ? `in ${remHms} (TTD clock).` : `${remHms} ago (TTD clock).`)
  );

  detail(
    `Release time ${releaseTime} IST (server clock). /dms/continue target: release -${LEAD_MS} ms.`
  );

  if (serverTime() >= fireAt) {
    detail('Scheduled /dms/continue start has already arrived (server clock). Proceeding now.');
    return;
  }

  const interactive = process.stdout.isTTY;
  let lastShown = null;
  let slotFetched = false;
  // Pre-establish pooled TLS connections once, shortly before release, so the
  // release-time snapshot, every /dms/continue request and the booking POST all
  // start on an already-handshaked socket. Latched so it fires exactly once.
  let poolWarmed = false;
  let lastSessionRefreshAttemptAt = 0;

  while (true) {
    const ts = serverTime();
    // Check IST date hasn't rolled over
    if (istDateString() !== originalDay) {
      process.stdout.write('\n');
      throw new BookingError(
        "India's calendar date changed during the wait. Start with a fresh configuration."
      );
    }
    const rem_s = fireAt - ts;
    if (rem_s <= 0) break;
    const total = Math.floor(rem_s);

    // Keep long (>20 min) countdowns authenticated without touching the final
    // 3 minutes before release.
    if (rem_s > 180 && Date.now() - lastSessionRefreshAttemptAt >= 60_000) {
      try {
        const refreshed = await _maybeRefreshSession(client, { bufferSec: 180 });
        if (refreshed) lastSessionRefreshAttemptAt = Date.now();
      } catch (err) {
        lastSessionRefreshAttemptAt = Date.now();
        ok(`Session refresh during countdown failed (${err.message}); continuing.`);
      }
    }

    // Shortly before the target, open the pooled connections the release-time
    // calls will use, so none of them pays a TCP+TLS handshake. Fires ONCE,
    // non-blocking and best-effort: never await it inside the countdown loop,
    // so a slow/hung warm-up socket can never delay /dms/continue past fireAt.
    // Never fires inside the final 50 ms (rem_s > 0.05). Disabled when
    // warmLeadMs <= 0 or warmCount <= 0.
    if (
      !poolWarmed &&
      warmLeadMs > 0 &&
      warmCount > 0 &&
      rem_s <= warmLeadMs / 1000 &&
      rem_s > 0.05 &&
      client
    ) {
      poolWarmed = true;
      try {
        Promise.resolve(client.warmConnections(warmCount)).catch((err) => {
          ok(`Connection warm-up failed (${err.message}); requests will connect on demand.`);
        });
      } catch (err) {
        ok(`Connection warm-up failed (${err.message}); requests will connect on demand.`);
      }
    }

    // At 30 seconds remaining, fetch live quota snapshot and inject slotName.
    if (quotaRefresh && !slotFetched && rem_s <= quotaRefreshSeconds && client) {
      slotFetched = true;
      try {
        detail(`${quotaRefreshSeconds} s to release: fetching live quota snapshot from server...`);
        const snapTimeout = Math.max(2, Math.min(30, Math.floor(rem_s) - 2));
        const snap = object_response(
          await client.call('POST', '/dms/darshansummarySrivaniCurrentDay', null, null, { timeout: snapTimeout, noRetry: true }),
          'quota'
        );
        printQuotaSnapshot(snap, { quiet: true });
        if (payload && !_captureDynamicSlot(payload, snap, 'Reporting Time (slotName) set to') && !payload.slotName) {
          detail('slottime not yet available in server response; slotName remains unset.');
        }
      } catch (err) {
        ok(`Could not fetch quota snapshot at ${quotaRefreshSeconds} s (${err.message}).`);
      }
    }

    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;

    if (rem_s > 0.002 && total !== lastShown) {
      const line =
        `     Remaining Time ${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')} (release ${releaseTime} IST)`;
      // Countdown ticks go to the console only: one per second would swamp the
      // booking log (the dashboard reads these lines from the console stream).
      if (interactive) {
        consoleOnly('\r' + line + '   ');
      } else {
        consoleOnly(line + '\n');
      }
      lastShown = total;
    }

    if (rem_s > 2.0) {
      await new Promise(r => setTimeout(r, Math.min(250, (rem_s - 1.0) * 1000)));
    } else if (rem_s > 0.002) {
      await new Promise(r => setTimeout(r, 0.5));
    }
    // else: busy-spin
  }

  if (interactive) process.stdout.write('\n');
}

// ---------------------------------------------------------------------------
// wait_for_quota
// ---------------------------------------------------------------------------

// Payloads whose slotName was populated dynamically from a TTD quota summary
// rather than fixed explicitly in config/--slot-name. Stored in a WeakSet so
// no extra keys ever serialize into the booking POST body.
const _dynamicSlotPayloads = new WeakSet();

/**
 * Store summary.slottime onto payload.slotName unless the user fixed a custom
 * slotName in config / --slot-name. Prevents an unnecessary blocking snapshot
 * on the release hot path when prep already received slottime.
 */
function _captureDynamicSlot(payload, summary, logPrefix = null) {
  if (!payload || !summary || typeof summary !== 'object') return false;
  if (payload.slotName && !_dynamicSlotPayloads.has(payload)) return false;
  const liveSlot = summary.slottime;
  if (typeof liveSlot === 'string' && liveSlot.trim()) {
    const nextSlot = liveSlot.trim();
    const changed = payload.slotName !== nextSlot;
    payload.slotName = nextSlot;
    _dynamicSlotPayloads.add(payload);
    if (changed && logPrefix) {
      ok(`${logPrefix}: ${nextSlot}`);
    }
    return true;
  }
  return false;
}

/** quotaCount from a quota summary as a number (missing or not numeric: 0). */
function quotaCountOf(summary) {
  const n = Number(summary && summary.quotaCount);
  return Number.isFinite(n) ? n : 0;
}

/** True when a post-release summary reports confirmed bookings exhausting released quota with zero pending. */
function _isQuotaSoldOutSummary(summary, count) {
  if (!summary || typeof summary !== 'object') return false;
  if (quotaCountOf(summary) >= count) return false;
  if (!_isWholeNumber(summary.success) || Number(summary.success) <= 0) return false;
  if (!_isWholeNumber(summary.pending) || Number(summary.pending) !== 0) return false;
  if (!_isWholeNumber(summary.released)) return false;
  const released = Number(summary.released);
  return released === 0 || Number(summary.success) >= released;
}

/** True when an HH:MM:SS IST release time is already behind the server/local clock (unparseable: false). */
function releaseHasPassed(releaseTime, serverClockOffset = 0) {
  const offset = Number.isFinite(serverClockOffset) ? serverClockOffset : 0;
  const at = releaseInstantServerClock(releaseTime, offset);
  return Number.isFinite(at) && at < Date.now() / 1000 + offset;
}

/**
 * Poll the quota summary until quotaCount >= requested, within a window.
 *
 * Around the release moment quota can flip from 0 to available with a small
 * delay, and a few seconds of late start shouldn't cause a stop. This polls
 * briefly and stops with a clear message if quota never opens in the window
 * (which means slots are genuinely unavailable/exhausted). It does NOT hammer
 * the server: interval and window are bounded and configurable.
 *
 * Config keys (all optional):
 *   quota_poll_seconds   total time to keep polling   (default 20)
 *   quota_poll_interval  seconds between polls         (default 1.0)
 *
 * @param {Client} client
 * @param {object} payload
 * @param {object} config
 * @param {string} originalDay  IST date (YYYY-MM-DD) at the start of the wait
 * @returns {Promise<void>}
 */
async function waitForQuota(client, payload, config, originalDay) {
  const count = integer(payload.noOfPersons, 'noOfPersons');
  const window = integer(config.quota_poll_seconds ?? 20, 'quota_poll_seconds', 0);
  let interval = Number(config.quota_poll_interval ?? 1.0) || 1.0;
  if (interval < 0.5) {
    interval = 0.5; // never poll faster than twice a second
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  step(`Waiting for quota to open (up to ${window}s, checking every ${interval}s)...`);
  const deadline = Date.now() + window * 1000;
  let attemptNum = 0;
  let lastQuota = null;
  for (;;) {
    attemptNum += 1;
    if (istDateString() !== originalDay) {
      throw new BookingError("India's calendar date changed while waiting for quota. Start fresh.");
    }
    const summary = object_response(
      await client.call('POST', '/dms/darshansummarySrivaniCurrentDay'),
      'quota'
    );
    const quota = integer(summary.quotaCount, 'server quotaCount');
    if (quota !== lastQuota) {
      ok(`Poll ${attemptNum}: quotaCount=${quota} (need ${count}).`);
      lastQuota = quota;
    }
    if (quota >= count) {
      _captureDynamicSlot(payload, summary);
      ok(`Quota is open (quotaCount=${quota}). Proceeding.`);
      return;
    }
    if (Date.now() >= deadline) {
      throw new BookingError(
        `Quota did not open within ${window}s (quotaCount stayed below ${count}). ` +
        'Slots appear unavailable/exhausted; no booking submitted.'
      );
    }
    await sleep(interval * 1000);
  }
}

// ---------------------------------------------------------------------------
// prep_before_release
// ---------------------------------------------------------------------------

/**
 * Execute all preparation endpoints before the countdown.
 * Returns { release, offset, bank, paymentFields }.
 * @param {object} config
 * @param {Client} client
 * @param {object} payload
 * @param {{ useNtp?: boolean, ntpServer?: string }} [opts]
 */
async function prep_before_release(config, client, payload, { useNtp = true, ntpServer = null } = {}) {
  const count = parseInt(payload.noOfPersons, 10);
  const donation = payload.donationAmount;

  if (!payload.userId) {
    throw new BookingError('No userId resolved from login. Cannot prepare.');
  }

  stepDetail('[prep 1/7] Account profile (/common/getUserDetail)...');
  const profile = object_response(
    await client.call('POST', `/common/getUserDetail/${payload.userId}`),
    'profile'
  );
  if (String(profile.userId) !== payload.userId) {
    throw new BookingError('Authenticated account does not match the logged-in user_id.');
  }
  detail('Profile matches the authenticated account.');
  conciseLine('Profile matches the authenticated account.');

  stepDetail('[prep 2/7] Donor flag (/common/isDonorFlag)...');
  await client.call('POST', '/common/isDonorFlag');
  detail('Donor flag fetched.');

  stepDetail('[prep 3/7] SRIVANI quota summary (/dms/darshansummarySrivaniCurrentDay)...');
  const summary = object_response(
    await client.call('POST', '/dms/darshansummarySrivaniCurrentDay'),
    'quota'
  );
  printQuotaSnapshot(summary, { quiet: true });
  _captureDynamicSlot(payload, summary, 'Reporting Time (slotName) noted from quota summary');

  if (_hasAmounts(summary)) {
    const lower = integer(summary.minAmount, 'server minAmount', 1);
    const upper = integer(summary.maxAmount, 'server maxAmount', 1);
    if (donation < lower || donation > upper) {
      throw new BookingError('Donation is outside the current server minimum/maximum.');
    }
    const livePrice = integer(summary.darshanAmount, 'server darshanAmount', 1);
    if (livePrice * count !== payload.darshanAmount) {
      throw new BookingError(
        'Darshan price changed. Review the live portal and update the configuration.'
      );
    }
    detail(`Amounts OK: donation INR ${donation} in [${lower},${upper}]; price INR ${livePrice}/person.`);
  } else {
    detail(
      'Server has not published min/max/price yet (quota not open); ' +
      'deferring amount validation (the booking response is authoritative).'
    );
  }

  let release = summary.quotaReleaseTime;
  // When the server reports a release time still ahead, follow the countdown.
  // When it reports none ("Remaining Time N/A") or the release time already
  // passed, gate on Available Quota: if quotaCount >= requested and release
  // passed, book now; otherwise warn if sold out (and stop if configured)
  // before waiting for quota via waitForQuota.
  // null is the fire-immediately sentinel consumed by wait_for_release below.
  const hasRelease = typeof release === 'string' && release.trim() !== '';
  const serverOffset = client && Number.isFinite(client.clockOffset) ? client.clockOffset : 0;
  if (!hasRelease || releaseHasPassed(release, serverOffset)) {
    const quota = quotaCountOf(summary);
    if (hasRelease && quota >= count) {
      ok(
        `Remaining Time N/A (release time ${release.trim()} IST has passed); ` +
          `Available Quota ${quota} (need ${count}). Booking now.`
      );
      ok('Quota is available; will fire /dms/continue immediately.');
      release = null;
    } else {
      if (hasRelease && _isQuotaSoldOutSummary(summary, count)) {
        ok(
          `WARNING: Today's released quota appears exhausted (success=${summary.success}, ` +
            `released=${summary.released}, pending=${summary.pending}, quotaCount=${quota}, ` +
            `release=${release.trim()} IST passed).`
        );
        if (config && config.stop_when_sold_out === true) {
          throw new BookingError(
            `Today's SRIVANI quota is already sold out (success=${summary.success}/${summary.released}, pending=0). ` +
              'Start before quotaReleaseTime on the next booking day.'
          );
        }
      }
      ok(
        hasRelease
          ? `Remaining Time N/A (release time ${release.trim()} IST has passed); checking Available Quota before booking.`
          : 'Remaining Time N/A (server did not report a quota release time); checking Available Quota before booking.'
      );
      await waitForQuota(client, payload, config, istDateString());
      ok('Quota is available; will fire /dms/continue immediately.');
      release = null;
    }
  }

  stepDetail('[prep 4/7] Trusts and sub-trusts (/eDonation/trustsandsubtrusts)...');
  // TTD sometimes answers HTTP 200 with {"trusts":null}. Refetch up to 3 times,
  // 1 s apart, before giving up; the payment check later needs trust 23.
  const TRUST_ATTEMPTS = 3;
  let trusts = null;
  for (let attempt = 1; attempt <= TRUST_ATTEMPTS; attempt += 1) {
    trusts = await client.call('POST', '/eDonation/trustsandsubtrusts');
    const list = trusts && Array.isArray(trusts.trusts) ? trusts.trusts : null;
    if (list && list.length > 0) {
      detail(`${istTime()} Trust list fetched (${list.length} trusts).`);
      break;
    }
    const shown = trusts && trusts.trusts === null ? 'a null' : 'an empty';
    detail(`${istTime()} TTD returned ${shown} trust list (attempt ${attempt} of ${TRUST_ATTEMPTS}).`);
    if (attempt < TRUST_ATTEMPTS) await new Promise((r) => setTimeout(r, 1000));
  }

  stepDetail(`[prep 5/7] Donation entitlement (/dms/getnoOfPersons/${donation})...`);
  // TTD returns {"NoOfPersons":"null"} before the quota is published.
  // Retry up to 10 times with a 2s gap before treating it as fatal.
  let persons;
  let entitled;
  for (let attempt = 1; attempt <= 10; attempt++) {
    persons = object_response(
      await client.call('POST', `/dms/getnoOfPersons/${donation}`),
      'pilgrim count'
    );
    const raw = persons.NoOfPersons;
    // TTD returns the string "null" before quota is published — retry.
    if (raw === 'null' || raw === null || raw === undefined) {
      ok(`Donation entitlement not yet published by TTD (attempt ${attempt}/10); retrying in 2s...`);
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    entitled = integer(raw, 'server NoOfPersons', 1);
    break;
  }
  if (entitled === undefined) {
    throw new BookingError('TTD did not publish donation entitlement after 10 attempts. Try again closer to quota release time.');
  }
  if (entitled !== count) {
    throw new BookingError('The donation entitlement does not match the configured pilgrim count.');
  }
  detail(`Donation entitles ${entitled} person(s); requested ${count}.`);

  stepDetail('[prep 6/7] Validate amount (/dms/validateAmount)...');
  const result = await client.call('POST', '/dms/validateAmount', { amount: String(donation) });
  if (result !== null) {
    throw new BookingError(
      'Amount validation changed: expected the captured empty response. Review before proceeding.'
    );
  }
  detail('Amount accepted.');

  stepDetail('[prep 7/7] Link status (/common/getlinkstatus)...');
  await client.call('POST', '/common/getlinkstatus');
  detail('Link status fetched.');

  const bank = await resolveBank(config, client);
  // Console: the quota snapshot from prep 3 plus the bank, as one block.
  printQuotaSummary(summary, bank.paymentGatewayName);

  let paymentFields = null;
  if (config.initiate_payment !== false) {
    paymentFields = payment_fields(profile, trusts, payload, config, bank);
    detail(`${bank.paymentGatewayName} payment profile, trust and total checked before booking.`);
  }

  // Clock offset measurement
  let offset = 0.0;
  if (useNtp) {
    const server = ntpServer || DEFAULT_NTP_SERVER;
    stepDetail(`Measuring clock offset via NTP (${server})...`);
    try {
      offset = await ntpOffset(server, 5000);
      detail(`NTP clock offset ${(offset * 1000).toFixed(0).replace(/^([^-])/, '+$1')} ms (read-only; system clock unchanged).`);
    } catch (err) {
      ok(`NTP query failed (${err.message}); falling back to the TTD Date-header offset.`);
      offset = client.clockOffset || 0.0;
      ok(`Using offset ${(offset * 1000).toFixed(0).replace(/^([^-])/, '+$1')} ms.`);
    }
  } else {
    offset = client.clockOffset || 0.0;
    detail(`NTP disabled; using TTD Date-header offset ${(offset * 1000).toFixed(0).replace(/^([^-])/, '+$1')} ms.`);
  }

  stepDetail('Preparation complete. Only /dms/continue and booking remain after the timer.');
  // Warm the DNS cache for all hosts now so lookups are cached before the
  // countdown. Eliminates per-request DNS latency (~58 s TTL) at release time.
  await prefetchAll();
  // release is null in the "quota already available, no release time" path.
  return { release: release === null ? null : release.trim(), offset, bank, paymentFields };
}

// ---------------------------------------------------------------------------
// Pilgrim / confirmed pilgrim print
// ---------------------------------------------------------------------------

function _findPilgrimList(data) {
  const nameKeys = new Set(['piligrimName', 'pilgrimName', 'name', 'PILIGRIM_NAME', 'piligrimname']);
  const looksLikePilgrims = (v) =>
    Array.isArray(v) && v.length > 0 &&
    v.every(x => x && typeof x === 'object') &&
    nameKeys.has(Object.keys(v[0]).find(k => nameKeys.has(k)));
  if (looksLikePilgrims(data)) return data;
  const stack = [data];
  while (stack.length) {
    const cur = stack.pop();
    if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
      for (const v of Object.values(cur)) {
        if (looksLikePilgrims(v)) return v;
        if (v && typeof v === 'object') stack.push(v);
      }
    } else if (Array.isArray(cur)) {
      for (const v of cur) {
        if (v && typeof v === 'object') stack.push(v);
      }
    }
  }
  return null;
}

function printConfirmedPilgrims(result, revealAadhaar = false) {
  const people = _findPilgrimList(result);
  if (!people) {
    console.log('Server response did not contain a recognizable pilgrim list.');
    console.log(
      'Review the BOOKING RESPONSE printed above for the exact fields TTD returned.'
    );
    return;
  }
  const genderLabel = { M: 'Male', F: 'Female' };
  const first = (d, ...keys) => {
    for (const k of keys) {
      if (k in d && d[k] !== null && d[k] !== undefined && d[k] !== '') return String(d[k]);
    }
    return '';
  };
  console.log(`Pilgrims confirmed by the server (${people.length}):`);
  console.log(
    `  ${'#'.padEnd(2)} ${'Name'.padEnd(24)} ${'Age'.padStart(3)}  ${'Gender'.padEnd(7)} ${'ID Proof'.padEnd(10)} ${'ID Number'.padEnd(12)}`
  );
  console.log(
    `  ${'--'.padEnd(2)} ${'------------------------'.padEnd(24)} ${'---'.padStart(3)}  ${'-------'.padEnd(7)} ${'----------'.padEnd(10)} ${'------------'.padEnd(12)}`
  );
  for (let i = 0; i < people.length; i++) {
    const p = people[i];
    const name = first(p, 'piligrimName', 'pilgrimName', 'name');
    const age = first(p, 'piligrimAge', 'pilgrimAge', 'age');
    const g = first(p, 'piligrimGender', 'pilgrimGender', 'gender');
    const gender = genderLabel[g] || g;
    const pt = p.piligrimIdProofType ?? p.idProofType ?? '';
    const proof = ID_PROOF_LABELS[pt] || (pt !== null && pt !== undefined && pt !== '' ? String(pt) : '');
    const idNum = first(p, 'idProofNumber', 'piligrimIdProofNumber', 'aadhaar');
    const shown = revealAadhaar ? idNum : maskId(idNum);
    console.log(
      `  ${String(i + 1).padEnd(2)} ${name.padEnd(24)} ${age.padStart(3)}  ${gender.padEnd(7)} ${proof.padEnd(10)} ${shown.padEnd(12)}`
    );
  }
}

// ---------------------------------------------------------------------------
// check_live / report_release
// ---------------------------------------------------------------------------

async function check_live(client, config, payload) {
  const count = parseInt(payload.noOfPersons, 10);

  step('Verifying userId resolved from login...');
  if (!payload.userId) {
    throw new BookingError('No userId resolved from login. Cannot run live checks.');
  }
  ok(`userId ${payload.userId}`);

  step('Fetching account profile (/common/getUserDetail)...');
  const profile = object_response(
    await client.call('POST', `/common/getUserDetail/${payload.userId}`),
    'profile'
  );
  if (String(profile.userId) !== payload.userId) {
    throw new BookingError('Authenticated account does not match the logged-in user_id.');
  }
  ok('Profile matches the authenticated account.');

  step('Fetching SRIVANI current-day quota summary (/dms/darshansummarySrivaniCurrentDay)...');
  const summary = object_response(
    await client.call('POST', '/dms/darshansummarySrivaniCurrentDay'),
    'quota'
  );
  printQuotaSnapshot(summary);

  step('Checking quota release time...');
  const release = summary.quotaReleaseTime;
  if (typeof release !== 'string') {
    throw new BookingError('No quota release time in the server response.');
  }
  if (!/^\d{2}:\d{2}:\d{2}$/.test(release.trim())) {
    throw new BookingError('Unexpected quota release time format.');
  }
  const nowIstTime = (() => {
    const d = nowIst();
    return d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds();
  })();
  const [rh, rm, rs] = release.trim().split(':').map(Number);
  const releaseSeconds = rh * 3600 + rm * 60 + rs;
  const istStr = (() => {
    const d = nowIst();
    return `${String(d.getUTCHours()).padStart(2,'0')}:${String(d.getUTCMinutes()).padStart(2,'0')}:${String(d.getUTCSeconds()).padStart(2,'0')}`;
  })();
  ok(`Release time ${release.trim()}; now ${istStr} IST.`);
  if (nowIstTime < releaseSeconds) {
    throw new BookingError(
      'The reported quota release time has not arrived. No booking submitted.'
    );
  }

  step('Validating donation against server min/max...');
  const donation = payload.donationAmount;
  const lower = integer(summary.minAmount, 'server minAmount', 1);
  const upper = integer(summary.maxAmount, 'server maxAmount', 1);
  ok(`Donation INR ${donation}; allowed range INR ${lower}-${upper}.`);
  if (donation < lower || donation > upper) {
    throw new BookingError('Donation is outside the current server minimum/maximum.');
  }

  step('Confirming live darshan price...');
  const livePrice = integer(summary.darshanAmount, 'server darshanAmount', 1);
  ok(`Server price INR ${livePrice}/person x ${count} = INR ${livePrice * count}; config INR ${payload.darshanAmount}.`);
  if (livePrice * count !== payload.darshanAmount) {
    throw new BookingError(
      'Darshan price changed. Review the live portal and update the configuration.'
    );
  }

  step(`Checking donation entitlement (/dms/getnoOfPersons/${donation})...`);
  let persons2;
  let entitled2;
  for (let attempt = 1; attempt <= 10; attempt++) {
    persons2 = object_response(
      await client.call('POST', `/dms/getnoOfPersons/${donation}`),
      'pilgrim count'
    );
    const raw = persons2.NoOfPersons;
    if (raw === 'null' || raw === null || raw === undefined) {
      ok(`Donation entitlement not yet published by TTD (attempt ${attempt}/10); retrying in 2s...`);
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    entitled2 = integer(raw, 'server NoOfPersons', 1);
    break;
  }
  if (entitled2 === undefined) {
    throw new BookingError('TTD did not publish donation entitlement after 10 attempts.');
  }
  ok(`Donation entitles ${entitled2} person(s); requested ${count}.`);
  if (entitled2 !== count) {
    throw new BookingError('The donation entitlement does not match the configured pilgrim count.');
  }

  step('Validating amount (/dms/validateAmount)...');
  const amtResult = await client.call('POST', '/dms/validateAmount', { amount: String(donation) });
  if (amtResult !== null) {
    throw new BookingError(
      'Amount validation changed: expected the captured empty response. Review before proceeding.'
    );
  }
  ok('Amount accepted.');

  const bank = await resolveBank(config, client);
  step('All live prerequisites passed.');
  return bank;
}

async function report_release(client, payload) {
  const count = parseInt(payload.noOfPersons, 10);
  step('Fetching SRIVANI current-day quota summary (/dms/darshansummarySrivaniCurrentDay)...');
  const summary = object_response(
    await client.call('POST', '/dms/darshansummarySrivaniCurrentDay'),
    'quota'
  );

  const quota = summary.quotaCount;
  const release = summary.quotaReleaseTime;
  ok(`Current server quotaCount=${quota}; you requested ${count} pilgrim(s).`);

  if (!release || typeof release !== 'string' || !release.trim()) {
    ok('Server did not report a quotaReleaseTime for today.');
    step('Done (read-only).');
    return;
  }
  ok(`Server-reported quota release time: ${release.trim()} IST.`);

  if (!/^\d{2}:\d{2}:\d{2}$/.test(release.trim())) {
    ok('Release time format was unexpected; showing raw value only.');
    step('Done (read-only).');
    return;
  }

  const nowMs = Date.now();
  const istNow = nowIst();
  const istNowSecs = istNow.getUTCHours() * 3600 + istNow.getUTCMinutes() * 60 + istNow.getUTCSeconds();
  const [rh, rm, rs] = release.trim().split(':').map(Number);
  const relSecs = rh * 3600 + rm * 60 + rs;
  const diffSecs = relSecs - istNowSecs;

  if (diffSecs > 0) {
    const hrs = Math.floor(diffSecs / 3600);
    const mins = Math.floor((diffSecs % 3600) / 60);
    const secs = diffSecs % 60;
    const nowStr = `${String(istNow.getUTCHours()).padStart(2,'0')}:${String(istNow.getUTCMinutes()).padStart(2,'0')}:${String(istNow.getUTCSeconds()).padStart(2,'0')}`;
    ok(`Now ${nowStr} IST. Quota opens in ${String(hrs).padStart(2,'0')}:${String(mins).padStart(2,'0')}:${String(secs).padStart(2,'0')} (at ${release.trim()} IST).`);
    ok(`Run --submit at or just after ${release.trim()} IST today.`);
  } else {
    const nowStr = `${String(istNow.getUTCHours()).padStart(2,'0')}:${String(istNow.getUTCMinutes()).padStart(2,'0')}:${String(istNow.getUTCSeconds()).padStart(2,'0')}`;
    ok(`Now ${nowStr} IST. The release time ${release.trim()} has already passed today.`);
    if (typeof quota === 'number' && quota >= count) {
      ok('Quota appears open now. You can run --submit.');
    } else {
      ok('Release time passed but quotaCount is not sufficient (slots may already be exhausted).');
    }
  }
  step('Done (read-only).');
}

// ---------------------------------------------------------------------------
// initiate_payment
// ---------------------------------------------------------------------------

/**
 * Open a URL in the operating system's default browser.
 *
 * Used as the checkout fallback when no Playwright-driven CheckoutBrowser is
 * available on this build: once initiate_payment has written paymentUrl to
 * srivani-payment.json, we hand that URL to the system browser so the user can
 * complete payment. Fire-and-forget; a launch failure is non-fatal because the
 * URL is already saved in the payment file for manual use.
 *
 * @param {string} url  the checkout paymentUrl
 * @returns {boolean}   true if a launcher process was spawned
 */
function openInSystemBrowser(url) {
  if (typeof url !== 'string' || !url.trim()) return false;
  let command;
  let args;
  if (process.platform === 'darwin') {
    command = 'open';
    args = [url];
  } else if (process.platform === 'win32') {
    command = 'cmd';
    args = ['/c', 'start', '', url];
  } else {
    command = 'xdg-open';
    args = [url];
  }
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', (err) => {
      ok(`Could not launch the system browser (${err.message}). ` +
         `Open the paymentUrl saved in the payment file manually.`);
    });
    child.unref();
    return true;
  } catch (err) {
    ok(`Could not launch the system browser (${err.message}). ` +
       `Open the paymentUrl saved in the payment file manually.`);
    return false;
  }
}

async function initiate_payment(client, config, bank, bookingResult, paymentFile, nonce, fields) {
  if (config.initiate_payment === false) {
    step('Automatic payment initiation disabled. Continue via your TTD account.');
    return null;
  }
  const gateway = bank.paymentGatewayName;
  const expectedId = integer(bank.pgId, 'selected payment gateway ID', 1);
  if (
    gateway !== configuredGateway(config) ||
    !fields ||
    fields.pgId !== String(expectedId)
  ) {
    throw new BookingError('Payment prerequisites do not match the selected gateway.');
  }
  if (booking_outcome(bookingResult) !== 'success') {
    throw new UncertainResult('No unambiguous orderId; payment was not initiated.');
  }
  const orderId = bookingResult.orderId.trim();
  const body = { ...fields, orderId };
  const record = {
    created_at: nowIstIso(),
    orderId,
    state: 'payment_initiation_may_have_been_sent',
    paymentGatewayName: gateway,
    amount: fields.amount,
    currency: 'INR',
  };
  createPrivateJson(paymentFile, record);

  if (usesRazorpay(bank)) {
    // Script-driven Razorpay (Option B): the exclusive marker above is already
    // written, so razorpaymentDetails -- which the SCRIPT now POSTs from the
    // browser layer after this -- is the consequential, guarded act. Validate
    // the razorpaymentDetails body matches the captured contract, then
    // transition the guard to the ready state; the browser layer issues the
    // POSTs and opens the Razorpay checkout page. There is no server-issued
    // checkout URL for Razorpay, so the pay record carries no paymentUrl.
    try {
      razorpayBody(fields, orderId);
    } catch (err) {
      if (err && err.name === 'PaymentError') {
        throw new BookingError(err.message);
      }
      throw err;
    }
    step(
      `Preparing ${gateway} (Razorpay) checkout; the script will POST ` +
      `${RAZORPAY_PAYMENT_PATH} after the guard is written, then open ` +
      'the Razorpay payment page in your browser.'
    );
    const pay = { ...record, state: 'checkout_ready_payment_unverified' };
    try {
      replacePrivateJson(paymentFile, pay);
      ok(`Private Razorpay payment guard saved to ${paymentFile}.`);
    } catch {
      ok('Could not update the payment guard; the original guard is retained.');
    }
    return pay;
  }

  step(`Initiating ${gateway} checkout (POST ${PAYMENT_PATH})...`);
  let url;
  try {
    url = await initiate(client.token, nonce, body);
  } catch (err) {
    if (err && err.name === 'PaymentUncertain') {
      throw new UncertainResult(err.message);
    }
    throw new UncertainResult(err.message || String(err));
  }
  const pay = {
    ...record,
    state: 'checkout_ready_payment_unverified',
    paymentUrl: url,
  };
  try {
    replacePrivateJson(paymentFile, pay);
    ok(`Private checkout redirect saved to ${paymentFile}.`);
  } catch {
    ok('Could not save the checkout URL; the original payment guard is retained.');
  }
  return pay;
}

function printPaymentHandoff(pay) {
  if (pay) {
    console.log(
      `Order created: ${pay.orderId}. ${pay.paymentGatewayName} checkout is ready; payment is NOT confirmed.`
    );
    console.log(
      'The token-bearing checkout URL is kept in the private payment file, not printed.'
    );
  } else {
    console.log(
      `Review the existing order in your TTD account: ${BASE}/#/devotee-dashboard/dashboard`
    );
  }
}

function savePaymentObservation(paymentFile, pay, observation) {
  const updated = { ...pay, ...observation, updated_at: new Date().toISOString() };
  try {
    replacePrivateJson(paymentFile, updated);
  } catch {
    return false;
  }
  Object.assign(pay, updated);
  const state = observation.state;
  const confirmation =
    observation.confirmation && typeof observation.confirmation === 'object'
      ? observation.confirmation
      : {};
  const gateway = confirmation.gateway || pay.paymentGatewayName || 'The gateway';
  if (state === 'payment_completion_observed') {
    process.stdout.write(
      `${gateway} payment success and the matching TTD acknowledgement were observed. ` +
      'Check your darshan receipt in TTD history.\n'
    );
  } else if (state === 'gateway_success_ttd_unverified') {
    process.stdout.write(
      `${gateway} reported payment success. Waiting for the matching TTD acknowledgement.\n`
    );
  } else if (state === 'payment_confirmation_conflict') {
    process.stdout.write(
      'Payment evidence contains conflicting transaction identities. ' +
      'Review the order in TTD history before taking further action.\n'
    );
  } else if (state === 'payment_failed') {
    // Paytm and then TTD usually report the same failure; print it once.
    const line = `Payment failed: ${paymentFailureText(confirmation, gateway)}`;
    const reason = `${confirmation.response_code}|${confirmation.response_message}`;
    if (reason !== lastFailureReason) process.stdout.write(`${line}\n`);
    lastFailureReason = reason;
  }
  return true;
}

// Reason of the last printed live payment failure (see savePaymentObservation).
let lastFailureReason = null;

/** One line describing a failed payment from the observed confirmation. */
function paymentFailureText(confirmation, gateway = 'The gateway') {
  const c = confirmation && typeof confirmation === 'object' ? confirmation : {};
  const who = c.source === 'ttd_callback' ? 'TTD' : c.gateway || gateway;
  const why = c.response_message ? ` "${c.response_message}"` : '';
  const code = c.response_code ? ` (code ${c.response_code})` : '';
  return `${who} reported the payment as failed${why}${code}. ` +
    'The order is not paid; check TTD history before trying again.';
}

// ---------------------------------------------------------------------------
// submit
// ---------------------------------------------------------------------------

/**
 * The full booking flow inside a submission_file_lock.
 * @param {object} config
 * @param {Client} client
 * @param {string} attemptFile
 * @param {string} paymentFile
 * @param {object} payload
 * @param {object} opts
 */
async function submit(config, client, attemptFile, paymentFile, payload, {
  revealAadhaar = false,
  useNtp = true,
  ntpServer = null,
  force = false,
  leadMs = 1000,
  warmLeadMs = 0,
  warmCount = 0,
  quotaRefresh = true,
  quotaRefreshSeconds = 30,
  capture = null,
} = {}) {
  configuredGateway(config); // validate gateway name early

  const release = await submission_file_lock(attemptFile, paymentFile);
  try {
    await prepareSubmissionFiles(attemptFile, paymentFile, { force });
    try {
      await _submit_once(
        config, client, attemptFile, paymentFile, payload,
        { revealAadhaar, useNtp, ntpServer, leadMs, warmLeadMs, warmCount, quotaRefresh, quotaRefreshSeconds, capture }
      );
    } catch (err) {
      if (err && err.name === 'PaymentError') {
        throw new BookingError(err.message);
      }
      throw err;
    }
  } finally {
    await release();
  }
}

async function _submit_once(config, client, attemptFile, paymentFile, payload, {
  revealAadhaar = false,
  useNtp = true,
  ntpServer = null,
  leadMs = 1000,
  warmLeadMs = 0,
  warmCount = 0,
  quotaRefresh = true,
  quotaRefreshSeconds = 30,
  capture = null,
} = {}) {
  validate_declarations(config);
  const originalDay = istDateString();

  // PHASE 1 — prep calls
  const { release, offset, bank, paymentFields } = await prep_before_release(
    config, client, payload, { useNtp, ntpServer }
  );

  // PHASE 2 — countdown (skipped when quota is already available and there is
  // no release time: prep_before_release returns release=null in that case).
  if (release) {
    await wait_for_release(release, offset, payload, client, leadMs, warmLeadMs, warmCount, quotaRefresh, quotaRefreshSeconds);
  } else {
    ok('No release time to wait for; quota already available — booking immediately.');
  }

  // PHASE 3 — at release time
  // When the slot name is already known (custom Slot name, config, or already
  // cached during prep/T-30s refresh), skip the blocking snapshot here so
  // /dms/continue fires immediately at the target instant.
  let snap = null;
  if (payload.slotName) {
    const source = _dynamicSlotPayloads.has(payload) ? 'cached from quota summary' : 'fixed';
    ok(`Reporting Time (slotName) ${source}: ${payload.slotName} — not delaying /dms/continue.`);
  } else {
    stepDetail('Fetching fresh quota snapshot at release time...');
    // Single fast attempt (2s cap, no retry). If it fails or times out, carry
    // on to /dms/continue immediately rather than delaying release over a slot label.
    try {
      snap = object_response(
        await client.call('POST', '/dms/darshansummarySrivaniCurrentDay', null, null, { timeout: 2, noRetry: true }),
        'quota'
      );
    } catch (err) {
      ok(`Quota snapshot failed (${err.message}).`);
    }
    if (!snap) {
      payload.slotName = null;
      ok('Quota snapshot unavailable; continuing without it (slotName null). Booking may be rejected if TTD requires a slot.');
    }
  }
  if (snap) {
    printQuotaSnapshot(snap, { quiet: true });
    const liveSlot = snap.slottime;
    if (typeof liveSlot === 'string' && liveSlot.trim()) {
      payload.slotName = liveSlot.trim();
      _dynamicSlotPayloads.add(payload);
      ok(`Reporting Time (slotName) set to: ${payload.slotName}`);
    } else {
      payload.slotName = null;
      ok('TTD reports no Reporting Time (slottime null); sending slotName null, as the TTD website does.');
    }
  }

  // Step A: /dms/continue race (concurrent rounds until release + grace)
  const raceCount = integer(
    config.continue_race_count !== undefined ? config.continue_race_count : 3,
    'continue_race_count',
    1
  );
  const raceTimeout = parseFloat(
    config.continue_timeout_seconds !== undefined && config.continue_timeout_seconds !== null
      ? config.continue_timeout_seconds
      : 30.0
  ) || 30.0;

  // Server-clock "now" in Unix seconds, matching wait_for_release's serverTime().
  const serverNow = () => Date.now() / 1000 + offset;
  // Prefer the release time just reported by the at-release quota snapshot;
  // fall back to the one measured during prep.
  const liveRelease =
    snap && typeof snap.quotaReleaseTime === 'string' && snap.quotaReleaseTime.trim()
      ? snap.quotaReleaseTime.trim()
      : release;
  // Retry window: keep re-racing /dms/continue until at least this many seconds
  // past both the release time and the actual start of the race so transient
  // "Booking opens at...", "Too many hits", and 502/503/504 spikes still retry
  // even if prep/snapshot finished after quotaReleaseTime.
  const retryGraceSeconds = (() => {
    const cfg = config.continue_retry_grace_seconds;
    if (typeof cfg === 'number' && Number.isFinite(cfg) && cfg >= 0) return cfg;
    return 8.0;
  })();
  const releaseDeadline = releaseInstantServerClock(liveRelease, offset, retryGraceSeconds);
  const startDeadline = serverNow() + retryGraceSeconds;
  const retryDeadline = Number.isFinite(releaseDeadline)
    ? Math.max(releaseDeadline, startDeadline)
    : startDeadline;

  // "Parallel Continue" (config continue_parallel, default true): all attempts
  // at once, with retry rounds until the deadline. false: one attempt at a time,
  // spread evenly from (release - Continue lead) to the release time, no rounds.
  const parallel = config.continue_parallel !== false;
  const leadSeconds = (Number.isFinite(leadMs) && leadMs >= 0 ? leadMs : 1000) / 1000;
  const releaseInstant = releaseInstantServerClock(liveRelease, offset, 0);
  const spreadTo = Number.isFinite(releaseInstant) ? releaseInstant : null;
  const spreadFrom = spreadTo === null ? null : spreadTo - leadSeconds;

  // Exclusive attempt guard, written (and fsynced) BEFORE the race rather than
  // between the nonce and the booking POST, so its ~2-4 ms disk flush is not
  // on the hot path. It errs on the safe side: while it exists the attempt
  // counts as possibly sent. If no booking is sent (no nonce), it is reset to
  // the empty lock placeholder below, as if it was never written.
  const fingerprint = crypto
    .createHash('sha256')
    .update(JSON.stringify(
      Object.keys(payload).sort().reduce((o, k) => { o[k] = payload[k]; return o; }, {})
    ))
    .digest('hex');
  createPrivateJson(attemptFile, {
    created_at: nowIstIso(),
    payload_sha256: fingerprint,
    state: 'submission_may_have_been_sent_check_response_and_TTD_history',
  });
  const resetAttemptGuard = () => resetUnsentAttemptMarker(attemptFile, fingerprint);

  let contResult;
  try {
    contResult = await client.continueNonceRace({
      count: raceCount,
      perRequestTimeout: raceTimeout,
      retryDeadline: Number.isFinite(retryDeadline) ? retryDeadline : null,
      serverNow,
      parallel,
      spreadFrom,
      spreadTo,
    });
  } catch (err) {
    // If the attempts failed due to "Too many hits", print each attempt's TTD response
    const msg = err && typeof err.message === 'string' ? err.message : '';
    if (msg.toLowerCase().includes('too many hits')) {
      process.stdout.write('---------------------------------------------------------------\n\n');
      process.stdout.write('TTD RATE LIMIT RESPONSE (srivani-response):\n\n');
      // Each attempt line format: "  attempt N: HTTP 200 after X ms — TTD response: <body>"
      const attemptPattern = /attempt (\d+):.*?TTD response:\s*(.+?)(?=\n\s*attempt |\s*$)/gs;
      let match;
      let found = false;
      while ((match = attemptPattern.exec(msg)) !== null) {
        found = true;
        const attemptNum = match[1];
        const raw = match[2].trim();
        process.stdout.write(`Attempt ${attemptNum}:\n`);
        try {
          process.stdout.write(JSON.stringify(JSON.parse(raw), null, 2) + '\n\n');
        } catch {
          process.stdout.write(raw + '\n\n');
        }
      }
      if (!found) {
        process.stdout.write(msg + '\n');
      }
      process.stdout.write('---------------------------------------------------------------\n');
    }
    resetAttemptGuard(); // no nonce, so no booking was sent
    throw err;
  }
  let nonce = contResult.paymentNonce;
  if (contResult.message !== 'SUCCESS' || typeof nonce !== 'string' || !nonce) {
    resetAttemptGuard(); // no usable nonce, so no booking was sent
    // Print the raw TTD /dms/continue response so the real reason is visible
    // (e.g. {"message":"INTERNAL_ERROR"} or a quota/closed message).
    process.stdout.write('---------------------------------------------------------------\n\n');
    process.stdout.write('CONTINUE RESPONSE (dms/continue):\n\n');
    try {
      process.stdout.write(JSON.stringify(contResult, null, 2) + '\n\n');
    } catch {
      process.stdout.write(String(contResult) + '\n\n');
    }
    process.stdout.write('---------------------------------------------------------------\n');

    const ttdMsg = contResult && contResult.message ? String(contResult.message) : '';
    throw new BookingError(
      'Continue did not return SUCCESS and a fresh paymentNonce.' +
        (ttdMsg ? ` TTD response message: ${ttdMsg}.` : '')
    );
  }

  // ---- Measure the actual quota-open gap (observed, not a probe) ----
  // We just learned the quota is actually open: /dms/continue returned SUCCESS
  // with a nonce. Compare the instant that happened (on TTD's own clock) to the
  // PUBLISHED quotaReleaseTime instant (extraSeconds = 0). A NEGATIVE gap means
  // the backend opened EARLY (before the published time); positive means late.
  // This reads only the response we already needed — it adds no extra hit — and
  // lets you tune continue_lead_ms from real evidence instead of guessing.
  // Measured now (when the nonce arrived) but printed after the booking POST
  // is sent, so the log line does not delay it.
  const publishedInstant = releaseInstantServerClock(liveRelease, offset, 0);
  const gapMs = Number.isFinite(publishedInstant)
    ? Math.round((serverNow() - publishedInstant) * 1000)
    : null;
  // When the winning /dms/continue reply finished arriving (set by the client).
  let nonceAtMs = Number.isFinite(client.nonceReceivedAt) ? client.nonceReceivedAt : performance.now();

  // Step B (the attempt guard) was written before the race, above.
  // Step C: send. client.call() writes the request to the socket before it
  // returns, so the lines below run while TTD is working on it. A fast HTML
  // 502/503/504 is resent inside call() (the front end never forwarded it).
  // If those resends still do not get through, one fresh nonce is fetched and
  // the booking is sent once more. Any other failure is not retried.
  let result;
  let gapPrinted = false;
  let refreshedNonce = false;
  while (true) {
    const bookingPending = client.call('POST', BOOKING_PATH, payload, nonce);
    const sendMs = performance.now() - nonceAtMs;
    detail(`Booking POST sent ${sendMs.toFixed(2)} ms after the nonce arrived.`);
    if (gapMs !== null && !gapPrinted) {
      gapPrinted = true;
      const when =
        gapMs < 0
          ? `${-gapMs} ms EARLY (backend opened before the published time)`
          : gapMs > 0
          ? `${gapMs} ms late`
          : 'exactly on time';
      detail(
        `Quota-open gap: /dms/continue first succeeded ${when} vs published ` +
          `${liveRelease} IST (release ${gapMs >= 0 ? '+' : ''}${gapMs} ms, TTD clock; ` +
          'measured after the response, so it includes ~1 network RTT — the true ' +
          'open is a bit earlier than shown). Tune continue_lead_ms from this over several runs.'
      );
    }
    try {
      result = await bookingPending;
      break;
    } catch (err) {
      if (!(err instanceof FrontNotForwarded) || refreshedNonce) throw err;
      refreshedNonce = true;
      step('TTD front end did not forward the booking. Getting one fresh nonce and sending it again.');
      client.nonceReceivedAt = null;
      let again;
      try {
        again = await client.continueNonceRace({
          count: 1,
          perRequestTimeout: raceTimeout,
          retryDeadline: serverNow() + 8,
          serverNow,
        });
      } catch (contErr) {
        const why = contErr && contErr.message ? contErr.message : String(contErr);
        throw new FrontNotForwarded(
          `${err.message} A fresh nonce could not be obtained. ${why}`
        );
      }
      const fresh = again && again.paymentNonce;
      if (!again || again.message !== 'SUCCESS' || typeof fresh !== 'string' || !fresh) {
        throw err;
      }
      nonce = fresh;
      nonceAtMs = Number.isFinite(client.nonceReceivedAt) ? client.nonceReceivedAt : performance.now();
    }
  }
  detail(`Booking response received; attempt marker: ${attemptFile}.`);
  // Log file: the full response block. Console: one line for a plain rejection
  // such as {"error":"Cannot book as quota exceeded"}, the full block otherwise.
  printBookingResponse(JSON.stringify(result, null, 2), responseSummary(result));

  // If TTD rejected the request for missing/invalid input, inspect the payload
  // we sent and report exactly which mandatory fields look empty or wrong.
  const respText = JSON.stringify(result || {}).toLowerCase();
  if (respText.includes('mandatory') || respText.includes('invalid input') || respText.includes('missing')) {
    const problems = diagnoseBookingPayload(payload);
    process.stdout.write('\nPAYLOAD FIELD CHECK (what we sent):\n\n');
    if (problems.length) {
      for (const p of problems) process.stdout.write(`  ✗ ${p}\n`);
    } else {
      process.stdout.write('  All mandatory fields are present and well-formed on our side.\n');
      process.stdout.write('  TTD rejected it anyway — likely an expired nonce/session or a\n');
      process.stdout.write('  server-side value (slotId / channelTypeId / darshanTypeId) TTD no longer accepts.\n');
    }
    process.stdout.write('\n---------------------------------------------------------------\n');
  }

  const outcome = booking_outcome(result);
  const record = { created_at: nowIstIso(), state: outcome };
  if (outcome === 'success') {
    record.orderId = result.orderId.trim();
  }
  try {
    replacePrivateJson(attemptFile, record);
  } catch {
    ok('Could not update booking outcome; the original attempt guard is retained.');
  }

  if (outcome === 'unknown') {
    throw new UncertainResult(
      'Booking response did not establish a usable orderId. ' +
      'Check TTD history; payment was not initiated.'
    );
  }
  if (outcome === 'failed') {
    await archiveTerminalOutcome(attemptFile, paymentFile);
    const rejected = new BookingError(
      'TTD rejected the booking; payment was not initiated. Review the response above.'
    );
    // The BOOKING RESPONSE line above already says why, so main() keeps this
    // message in the booking log but off the console. The exit code is unchanged.
    rejected.consoleQuiet = true;
    throw rejected;
  }

  process.stdout.write(`Order ID: ${result.orderId.trim()}\n`);

  step('Reading pilgrim details confirmed by the server...');
  printConfirmedPilgrims(result, revealAadhaar);
  process.stdout.write('Booking request accepted by TTD. Payment is NOT yet done.\n');

  const razorpay = usesRazorpay(bank);

  const continuePay = async (browser = null) => {
    const pay = await initiate_payment(
      client, config, bank, result, paymentFile, nonce, paymentFields
    );
    printPaymentHandoff(pay);
    if (pay && browser !== null) {
      // Playwright checkout path
      const onUpdate = (obs) => savePaymentObservation(paymentFile, pay, obs);
      let observation;
      if (razorpay) {
        // Script-driven (Option B): the browser layer POSTs razorpaymentDetails
        // (the consequential act, already guarded by the marker initiate_payment
        // wrote), opens the Razorpay checkout page for THIS order, then POSTs
        // getPaymentResponseRazor to finalize. paymentFields carries the
        // captured body shape; capture is the RunCapture threaded from main()
        // (null when capture is disabled).
        observation = await browser.run(client.token, nonce, {
          orderId: pay.orderId,
          amount: pay.amount,
          fields: paymentFields,
          capture,
          onUpdate,
        });
      } else {
        observation = await browser.open(
          pay.paymentUrl, client.token, nonce,
          {
            order_id: pay.orderId, amount: pay.amount, upi_vpa: config.upi_vpa || null,
            // Set "upi_auto_pay": false in srivani-config.json to fill only.
            upi_auto_pay: config.upi_auto_pay !== false,
          },
          onUpdate,
          capture
        );
      }
      if (observation && typeof observation === 'object') {
        return { ...pay, ...observation };
      }
    } else if (pay && pay.paymentUrl) {
      // No Playwright CheckoutBrowser on this build: open the saved checkout
      // paymentUrl (now in the payment file) in the system default browser.
      // Razorpay has no paymentUrl, so this branch never runs for Razorpay.
      if (openInSystemBrowser(pay.paymentUrl)) {
        ok(`Opening checkout in your default browser for order ${pay.orderId}.`);
      }
      process.stdout.write(
        'Checkout opened in your default browser. Complete payment there. ' +
        'The paymentUrl is also saved in the payment file if you need to reopen it.\n'
      );
      process.stdout.write(
        'Do not rerun --submit to reopen payment; review the existing order on TTD.\n'
      );
    } else if (pay) {
      // Razorpay + no attached browser: completion requires the authenticated
      // TTD browser context; there is no URL to open in a plain browser.
      process.stdout.write(
        'Browser opening disabled. Completing payment needs the authenticated TTD browser context.\n'
      );
      process.stdout.write(
        'Do not rerun --submit to reopen payment; review the existing order on TTD.\n'
      );
    }
    return pay;
  };

  let pay;
  if (config.initiate_payment !== false && config.open_payment_page !== false) {
    const port = config.payment_remote_debugging_port ?? 9333;
    step(`Order created. Opening the browser for ${bank.paymentGatewayName} checkout...`);
    // Dynamically import Playwright only when needed.
    try {
      let b;
      if (razorpay) {
        // Razorpay attaches over CDP to the user's Chrome (never self-launch);
        // start() must run before run() to establish the attached context.
        const { RazorpayCheckoutBrowser } = await import('./razorpayPayment.js');
        b = new RazorpayCheckoutBrowser(config.payment_browser_channel, {
          remoteDebuggingPort: port,
        });
        await b.start();
      } else {
        // UNION/ICICI (WLPG) now also attaches over CDP to the user's running
        // debug Chrome and opens the checkout in a NEW TAB (never self-launches
        // a separate window); start() establishes the attached context.
        const icici = await import('./iciciPayment.js');
        const CheckoutBrowser = icici.CheckoutBrowser;
        b = CheckoutBrowser
          ? new CheckoutBrowser(config.payment_browser_channel, { remoteDebuggingPort: port })
          : null;
        if (b) await b.start();
      }
      if (b) {
        try {
          pay = await continuePay(b);
        } finally {
          // Release the Playwright client: prefer the async-dispose method,
          // fall back to close(). Symbol.asyncDispose is a symbol, not a
          // function, so it must be indexed (not called) to look up the method.
          const dispose = b[Symbol.asyncDispose] ?? b.close;
          if (typeof dispose === 'function') await dispose.call(b);
        }
      } else {
        pay = await continuePay();
      }
    } catch (err) {
      // An actionable payment error (e.g. no attached debug Chrome for the
      // Razorpay path, or an uncertain POST) must surface -- the order already
      // exists and must never be re-initiated through a browserless fallback.
      if (err && (err.name === 'PaymentError' || err.name === 'PaymentUncertain')) {
        throw err;
      }
      pay = await continuePay();
    }
  } else {
    pay = await continuePay();
  }

  if (pay && pay.state === 'payment_completion_observed') {
    process.stdout.write(
      'Payment completion observed. Darshan receipt remains independently unverified; ' +
      'review it in TTD transaction history.\n'
    );
    await archiveTerminalOutcome(attemptFile, paymentFile);
  } else if (pay && pay.state === 'gateway_success_ttd_unverified') {
    process.stdout.write(
      'Gateway success observed, but TTD acknowledgement was not observed. Check TTD history.\n'
    );
  } else if (pay && pay.state === 'payment_confirmation_conflict') {
    process.stdout.write(
      'Conflicting payment evidence requires review in TTD history. Do not repeat payment/booking.\n'
    );
  } else if (pay && pay.state === 'payment_failed') {
    // Already printed live when the failure was observed; print it here only
    // if it was not.
    if (lastFailureReason === null) {
      process.stdout.write(
        `Payment failed: ${paymentFailureText(pay.confirmation, pay.paymentGatewayName)}\n`
      );
    }
  } else {
    process.stdout.write(
      'Payment completion was not observed. Finish payment and confirm the order in TTD history.\n'
    );
  }
}

// ---------------------------------------------------------------------------
// CLI parser
// ---------------------------------------------------------------------------

/**
 * Hand-rolled CLI argument parser (no dependency).
 * Flags: --config (required), --when/--check/--submit (mutually exclusive),
 *   --capture-file xor --no-capture, --tab, --gateway, --release-time,
 *   --attempt-file, --payment-file, --show-id-proof/--show-aadhaar,
 *   --no-ntp, --ntp-server, --lead-ms, --continue-race-count,
 *   --debug/--no-debug, --debug-file.
 * Debug logging is ON by default (--no-debug to disable).
 * Invalid combinations exit 2.
 * @param {string[]} argv
 * @returns {object}
 */
function parseCli(argv) {
  const args = {
    config: null,
    when: false,
    check: false,
    submit: false,
    captureFile: null,
    noCapture: false,
    tab: null,
    gateway: null,
    slotName: null,
    releaseTime: null,
    attemptFile: DEFAULT_ATTEMPT_FILE,
    paymentFile: 'srivani-payment.json',
    showAadhaar: false,
    noNtp: false,
    ntpServer: null,
    force: false,
    leadMs: null,
    quotaRefresh: true,
    quotaRefreshSeconds: null,
    continueRaceCount: null,
    continueParallel: null,
    continueSequential: false,
    verbose: false,
    debug: true,
    debugFile: null,
    help: false,
  };

  const flags = argv.slice(2);
  let i = 0;

  const usage = (msg = null) => {
    if (msg) process.stderr.write(`Error: ${msg}\n`);
    process.stderr.write(
      'Usage: srivani-book --config <file> [--when|--check|--submit] [options]\n' +
      '  --config <file>         Config JSON file (required)\n' +
      '  --when                  Read-only: print quota release time\n' +
      '  --check                 Check live prerequisites without booking\n' +
      '  --submit                Wait for release, submit once, open checkout\n' +
      '  --tab <name>            Google Sheet tab name\n' +
      '  --gateway <name>        Override payment_gateway in config\n' +
      '  --slot-name "HH:MM AM|PM" Use this reporting time instead of reading it from the website\n' +
      '  --release-time HH:MM:SS Override quota_release_time\n' +
      '  --attempt-file <path>   Booking attempt marker (default: srivani-attempt.json)\n' +
      '  --payment-file <path>   Payment marker (default: srivani-payment.json)\n' +
      '  --capture-file <path>   Override API capture path\n' +
      '  --no-capture            Disable API capture\n' +
      '  --show-id-proof         Show full ID numbers\n' +
      '  --no-ntp                Skip NTP clock offset query\n' +
      '  --ntp-server <host>     NTP server host (default: time.google.com)\n' +
      '  --force                 Delete existing attempt/payment markers before run\n' +
      '  --lead-ms <ms>          Fire /dms/continue this many ms before release (default: 1000)\n' +
      '  --no-quota-refresh      Skip the quota snapshot refresh before release (default: refresh)\n' +
      '  --quota-refresh-seconds N  Refresh quota N s before release (1-600, default: 30)\n' +
      '  --continue-race-count N Concurrent /dms/continue requests per round (1-100)\n' +
      '  --continue-parallel     Accepted for compatibility; parallel rounds are the default\n' +
      '  --continue-sequential   Send /dms/continue attempts one at a time, spread over the lead window (default: all at once)\n' +
      '  --verbose, -v           Print the full numbered transcript on the console too\n' +
      '                          (always saved to logs/booking/run-<timestamp>.log;\n' +
      '                          also enabled by VERBOSE=1)\n' +
      '  --debug                 Log raw network traffic and verbatim TTD server responses\n' +
      '                          (ON by default; each run writes its own log under\n' +
      '                          log/debug/run-<timestamp>.log)\n' +
      '  --no-debug              Disable network debug logging for this run\n' +
      '  --debug-file <path>     Write this run\'s debug log here; a per-run timestamp is\n' +
      '                          inserted (use {ts} in the path to place it yourself)\n'
    );
    process.exit(2);
  };

  while (i < flags.length) {
    const f = flags[i];
    if (f === '--help' || f === '-h') {
      args.help = true;
      i++;
    } else if (f === '--config') {
      args.config = flags[++i] ?? usage('--config requires a value');
      i++;
    } else if (f === '--when') {
      args.when = true;
      i++;
    } else if (f === '--check') {
      args.check = true;
      i++;
    } else if (f === '--submit') {
      args.submit = true;
      i++;
    } else if (f === '--tab') {
      args.tab = flags[++i] ?? usage('--tab requires a value');
      i++;
    } else if (f === '--slot-name') {
      const raw = (flags[++i] ?? usage('--slot-name requires a value')).trim();
      if (!/^\d{1,2}:\d{2}\s?(AM|PM)$/i.test(raw)) {
        usage('--slot-name must look like "04:00 PM"');
      }
      args.slotName = raw.toUpperCase().replace(/^(\d):/, '0$1:').replace(/\s?(AM|PM)$/, ' $1');
      i++;
    } else if (f === '--gateway') {
      args.gateway = flags[++i] ?? usage('--gateway requires a value');
      i++;
    } else if (f === '--release-time') {
      args.releaseTime = flags[++i] ?? usage('--release-time requires a value');
      i++;
    } else if (f === '--attempt-file') {
      args.attemptFile = flags[++i] ?? usage('--attempt-file requires a value');
      i++;
    } else if (f === '--payment-file') {
      args.paymentFile = flags[++i] ?? usage('--payment-file requires a value');
      i++;
    } else if (f === '--capture-file') {
      args.captureFile = flags[++i] ?? usage('--capture-file requires a value');
      i++;
    } else if (f === '--no-capture') {
      args.noCapture = true;
      i++;
    } else if (f === '--show-id-proof' || f === '--show-aadhaar') {
      args.showAadhaar = true;
      i++;
    } else if (f === '--no-ntp') {
      args.noNtp = true;
      i++;
    } else if (f === '--ntp-server') {
      args.ntpServer = flags[++i] ?? usage('--ntp-server requires a value');
      i++;
    } else if (f === '--force') {
      args.force = true;
      i++;
    } else if (f === '--quota-refresh-seconds') {
      const raw = flags[++i] ?? usage('--quota-refresh-seconds requires a value');
      let n;
      try {
        n = integer(raw, 'quota_refresh_seconds', 1);
      } catch {
        usage('--quota-refresh-seconds must be an integer >= 1');
      }
      if (n > 600) {
        usage('--quota-refresh-seconds must be between 1 and 600');
      }
      args.quotaRefreshSeconds = n;
      i++;
    } else if (f === '--no-quota-refresh') {
      args.quotaRefresh = false;
      i++;
    } else if (f === '--continue-parallel') {
      args.continueParallel = true;
      i++;
    } else if (f === '--continue-sequential') {
      args.continueSequential = true;
      i++;
    } else if (f === '--lead-ms') {
      const raw = flags[++i] ?? usage('--lead-ms requires a value');
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) {
        usage('--lead-ms must be a non-negative number of milliseconds');
      }
      args.leadMs = n;
      i++;
    } else if (f === '--continue-race-count') {
      const raw = flags[++i] ?? usage('--continue-race-count requires a value');
      let n;
      try {
        n = integer(raw, 'continue_race_count', 1);
      } catch {
        usage('--continue-race-count must be an integer >= 1');
      }
      if (n > 100) {
        usage('--continue-race-count must be between 1 and 100');
      }
      args.continueRaceCount = n;
      i++;
    } else if (f === '--verbose' || f === '-v') {
      args.verbose = true;
      i++;
    } else if (f === '--debug') {
      args.debug = true;
      i++;
    } else if (f === '--no-debug') {
      args.debug = false;
      i++;
    } else if (f === '--debug-file') {
      args.debugFile = flags[++i] ?? usage('--debug-file requires a value');
      i++;
    } else {
      usage(`Unknown flag: ${f}`);
    }
  }

  if (args.help) {
    usage();
  }

  // Validate mutually exclusive mode flags
  const modes = [args.when, args.check, args.submit].filter(Boolean).length;
  if (modes > 1) {
    usage('--when, --check, and --submit are mutually exclusive.');
  }

  // --capture-file and --no-capture are mutually exclusive
  if (args.captureFile && args.noCapture) {
    usage('--capture-file and --no-capture are mutually exclusive.');
  }

  if (!args.config) {
    usage('--config is required.');
  }

  return args;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  process.on('SIGINT', () => {
    process.stderr.write(
      '\nStopped. If an attempt file exists, check TTD history before another attempt.\n'
    );
    process.exit(130);
  });

  const args = parseCli(process.argv);

  // Console shows a short summary; the full numbered transcript of every run
  // goes to logs/booking/run-<timestamp>.log. --verbose (or VERBOSE=1) prints
  // the full transcript on the console as well.
  setVerbose(
    args.verbose ||
    ['1', 'true', 'yes'].includes(String(process.env.VERBOSE || '').toLowerCase())
  );
  installConsoleTee();
  if (args.when || args.check || args.submit) {
    startBookingLog();
  }

  // Network debug logging is ON by default; every run writes its own fresh
  // file under log/debug/run-<timestamp>.log (never shared/appended). Turn it
  // off with --no-debug or DEBUG=0 / DEBUG=false. Override the path with
  // --debug-file / DEBUG_FILE (a per-run timestamp is still inserted).
  const debugOff =
    args.debug === false ||
    process.env.DEBUG === '0' ||
    process.env.DEBUG === 'false';
  if (!debugOff) {
    enableDebug({ file: args.debugFile || process.env.DEBUG_FILE || null });
  }

  let capture = null;
  let client = null;
  try {
    let configText;
    try {
      configText = fs.readFileSync(args.config, 'utf8');
    } catch (err) {
      throw new BookingError(`Could not read config file: ${err.message}`);
    }
    let config;
    try {
      config = JSON.parse(configText);
    } catch (err) {
      throw new BookingError(`Config file is not valid JSON: ${err.message}`);
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new BookingError('Configuration must be a JSON object.');
    }

    if (args.gateway !== null) {
      config.payment_gateway = args.gateway;
    }
    if (args.releaseTime !== null) {
      config.quota_release_time = args.releaseTime;
    }
    if (args.continueRaceCount != null) {
      config.continue_race_count = args.continueRaceCount;
    }
    if (args.continueSequential) {
      config.continue_parallel = false;
    } else if (args.continueParallel) {
      config.continue_parallel = true;
    }

    // Load sheet if configured
    const sheetUrl = sheetSource.resolveTabUrl(config, args.tab);
    if (sheetUrl) {
      stepDetail('Loading booking data from the configured Google Sheet (CSV)...');
      const sheetTimeout = (() => {
        try { return integer(config.api_timeout_seconds ?? 30, 'Sheet API timeout in seconds', 1); }
        catch { return 30; }
      })();
      const sheet = await sheetSource.loadSheet(sheetUrl, { timeout: sheetTimeout });
      config.pilgrims = sheet.pilgrims;
      for (const key of ['username', 'password', 'upi_vpa']) {
        if (sheet[key]) config[key] = sheet[key];
      }
      if (args.gateway === null && sheet.payment_gateway) {
        config.payment_gateway = sheet.payment_gateway;
      }
      detail(`Loaded ${config.pilgrims.length} pilgrim(s) from the sheet.`);
    }

    const payload = validate_config(config);
    // A reporting time given on the command line (the dashboard's Slot name) wins
    // over the config and over the website's live value.
    if (args.slotName) payload.slotName = args.slotName;
    fileOnly(() =>
      process.stdout.write(
        `${payload.darshanDate}: ${payload.noOfPersons} pilgrims; ` +
        `slot ${payload.slotName} (id=${payload.slotId}); ` +
        `donation INR ${payload.donationAmount}; ` +
        `Darshan INR ${payload.darshanAmount}; total INR ${payload.totalAmount}.\n`
      )
    );
    if (payload.slotName) {
      ok(`Reporting Time (slotName) fixed: ${payload.slotName} — will not read from the website.`);
    } else {
      ok('Reporting Time (slotName) Auto — will read slottime from the website.');
    }
    printPilgrims(payload, args.showAadhaar);

    if (!args.when && !args.check && !args.submit) {
      process.stdout.write(
        (sheetUrl
          ? 'Sheet preview only. No booking/payment requests sent. '
          : 'Offline preview only. No requests sent. ') +
        'Use --when for the quota release time, ' +
        '--check for live prerequisites, or --submit for one attempt.\n'
      );
      process.exitCode = 0;
      return;
    }

    if (args.submit) {
      for (const output of [args.attemptFile, args.paymentFile]) {
        const dir = path.dirname(path.resolve(output));
        if (!fs.existsSync(dir)) {
          throw new BookingError(`Output directory does not exist: ${dir}`);
        }
      }
    }

    // Reserve capture file before any network request.
    if (!args.noCapture) {
      const captureDir = args.captureFile
        ? path.dirname(path.resolve(args.captureFile))
        : path.join(logRoot(), 'payment-api-logs');
      fs.mkdirSync(captureDir, { recursive: true });
      const capturePath = args.captureFile
        ? path.resolve(args.captureFile)
        : path.join(
            captureDir,
            `payment-api-capture-${Date.now()}.json`
          );
      try {
        capture = new RunCapture(capturePath);
      } catch (err) {
        ok(`Could not reserve capture file (${err.message}); capture disabled.`);
        capture = null;
      }
    }

    // Login
    const loginName = config.username || process.env.TTD_USERNAME || '(prompt)';
    stepDetail(`Logging in as ${loginName} (POST /v1/authenticate)...`);
    const [token, loginUserId] = await login(config);
    detail(`Login OK. Authenticated as userId ${loginUserId}.`);
    conciseLine(`Logged in as ${loginName}`);

    if (payload.userId && payload.userId !== loginUserId) {
      throw new BookingError(
        'Configured user_id does not match the logged-in account. ' +
        'Remove user_id from config or fix it.'
      );
    }
    payload.userId = loginUserId;

    client = new Client(token);
    await loadUserContext(client, loginUserId);
    if ((process.env.TTD_USERNAME || config.username) && (process.env.TTD_PASSWORD || config.password)) {
      client.refreshSession = async () => {
        step('Refreshing TTD session token before expiry (POST /v1/authenticate)...');
        const [newToken, newUserId] = await login(config);
        if (newUserId !== loginUserId) {
          throw new BookingError('Re-authenticated account does not match the logged-in userId.');
        }
        client.token = newToken;
        client.sessionStartedAt = Date.now();
        ok('TTD session token refreshed.');
        await loadUserContext(client, loginUserId);
        return newToken;
      };
    }

    if (args.when) {
      await report_release(client, payload);
    } else if (args.check) {
      const bank = await check_live(client, config, payload);
      process.stdout.write(
        `Live checks passed; ${bank.paymentGatewayName} gateway pgId=${bank.pgId}. ` +
        'Availability is not a reservation.\n'
      );
    } else {
      const resolvedLeadMs = (() => {
        if (args.leadMs !== null) return args.leadMs;            // CLI wins
        const cfg = config.continue_lead_ms;
        if (typeof cfg === 'number' && Number.isFinite(cfg) && cfg >= 0) return cfg;
        return 1000;                                             // default
      })();
      // Connection pre-warming (keep-alive TLS pooling). warm_lead_ms: how many
      // ms before release to pre-establish sockets (default 3000, 0 disables).
      // warm_count: how many sockets to warm (default continue_race_count + 1,
      // 0 disables). Mirrors the Python newtab defaults.
      const resolvedWarmLeadMs = (() => {
        const cfg = config.warm_lead_ms;
        if (typeof cfg === 'number' && Number.isFinite(cfg) && cfg >= 0) return cfg;
        return 3000;                                             // default
      })();
      const resolvedWarmCount = (() => {
        // One warmed connection per /dms/continue request plus one kept free
        // for the booking POST, so nothing waits for a connection at release.
        const rc = config.continue_race_count;
        const raceCount =
          typeof rc === 'number' && Number.isFinite(rc) && rc >= 1 ? Math.trunc(rc) : 3;
        const needed = raceCount + 1;
        const cfg = config.warm_count;
        if (typeof cfg === 'number' && Number.isFinite(cfg) && cfg >= 0) {
          const n = Math.trunc(cfg);
          if (n === 0) return 0; // 0 disables warming
          if (n < needed) {
            detail(
              `warm_count ${n} raised to ${needed} (${raceCount} /dms/continue requests + 1 for the booking), ` +
                'so no request waits for a free connection at release.'
            );
            return needed;
          }
          return n;
        }
        return needed;
      })();
      await submit(config, client, args.attemptFile, args.paymentFile, payload, {
        revealAadhaar: args.showAadhaar,
        useNtp: !args.noNtp,
        ntpServer: args.ntpServer || config.ntp_server || null,
        force: args.force,
        leadMs: resolvedLeadMs,
        warmLeadMs: resolvedWarmLeadMs,
        warmCount: resolvedWarmCount,
        quotaRefresh: args.quotaRefresh,
        quotaRefreshSeconds: (() => {
          if (args.quotaRefreshSeconds !== null) return args.quotaRefreshSeconds; // CLI wins
          const cfg = config.quota_refresh_seconds;
          if (Number.isInteger(cfg) && cfg >= 1 && cfg <= 600) return cfg;
          return 30;                                                              // default
        })(),
        capture,
      });
    }

    process.exitCode = 0;
  } catch (err) {
    if (err instanceof UncertainResult) {
      process.stderr.write(`UNKNOWN RESULT: ${err.message}\n`);
      process.exitCode = 3;
    } else if (
      err instanceof BookingError ||
      err instanceof SheetError ||
      err instanceof Error
    ) {
      const stoppedLine = `STOPPED: ${err.message}\n`;
      if (err.consoleQuiet === true) {
        fileOnly(() => process.stderr.write(stoppedLine));
      } else {
        process.stderr.write(stoppedLine);
      }
      process.exitCode = 2;
    } else {
      process.stderr.write(`STOPPED: ${String(err)}\n`);
      process.exitCode = 2;
    }
  } finally {
    if (capture) {
      try { capture.finish(); } catch { /* ignore */ }
    }
    // Close the shared keep-alive agent's pooled sockets so they do not keep
    // the Node event loop alive after a run. Mirrors the Python Client.close().
    if (client) {
      try { client.close(); } catch { /* ignore */ }
    }
  }
}

// ---------------------------------------------------------------------------
// Entry point guard
// ---------------------------------------------------------------------------

// Only run main() when this file is executed directly.
if (
  import.meta.url === new URL(process.argv[1], 'file:').href
) {
  main();
}

// ---------------------------------------------------------------------------
// Test-facing exports
// ---------------------------------------------------------------------------

// Additive named exports so the mocked JS test suite can exercise the pure
// dispatch predicate and the N/A quota-gating logic directly without a live
// run. Non-behavioural: the CLI entry point above is unchanged and these
// symbols keep their internal definitions/usages.
export {
  WLPG_PG_IDS,
  usesRazorpay,
  waitForQuota,
  prep_before_release,
  wait_for_release,
  prepareSubmissionFiles,
  login,
  _submit_once,
  _isQuotaSoldOutSummary,
  releaseHasPassed,
};
