/**
 * Logging helpers for the SRIVANI booking engine.
 *
 * Mirrors Python's step()/ok() from srivani_booking.py, including:
 *  - A module-level incrementing step counter (1-based, zero-padded to 2 digits)
 *  - IST timestamps (UTC+05:30) computed by manual epoch shift (+19800s)
 *  - process.stdout.write for unbuffered output (matches Python's flush=True)
 *
 * step(msg) → "[NN] HH:MM:SS.mmm msg\n"
 * ok(msg)   → "     -> msg\n"
 *
 * IST = UTC+05:30. Computed by shifting Date.now() by +19800*1000 ms, then
 * reading UTC fields on the shifted Date object. Milliseconds come from
 * Date.now() % 1000 (the shifted Date's UTC milliseconds are the same).
 * No date library is used.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Resolve the single root log directory for the whole project: <repo>/logs.
 * The engine's logs (debug/, payment-api-logs/, attempt/, payment/, srivani-log/, marker
 * archives) all live directly under it — no per-package "log" dir, no symlink.
 *
 * Resolution order:
 *   1. LOG_ROOT env var (absolute path) if set — lets a deployment relocate it.
 *   2. Otherwise <repo>/logs, resolved from this module's location
 *      (js/src/log.js -> up two levels to the repo root, then "logs"),
 *      so it is independent of the process's current working directory.
 * @returns {string} absolute path to the root logs directory
 */
export function logRoot() {
  if (process.env.LOG_ROOT && process.env.LOG_ROOT.trim()) {
    return path.resolve(process.env.LOG_ROOT.trim());
  }
  return path.resolve(__dirname, '..', '..', 'logs');
}

/**
 * Current time as an IST ISO-8601 string matching Python's
 * datetime.now(IST).isoformat(), e.g. "2026-10-08T13:03:03.565000+05:30".
 *
 * IST is UTC+05:30. Computed by shifting the epoch by +19800s and reading UTC
 * fields on the shifted Date, then appending the "+05:30" offset. JavaScript's
 * Date has millisecond precision only, so microseconds are padded with three
 * trailing zeros ("565" -> "565000") to match Python's 6-digit microsecond
 * field in the state marker files (srivani-attempt.json / srivani-payment.json).
 * @returns {string}
 */
export function nowIstIso() {
  const now = Date.now();
  const ist = new Date(now + 19800 * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const micros = `${p(now % 1000, 3)}000`; // ms -> 6-digit microseconds
  return (
    `${ist.getUTCFullYear()}-${p(ist.getUTCMonth() + 1)}-${p(ist.getUTCDate())}` +
    `T${p(ist.getUTCHours())}:${p(ist.getUTCMinutes())}:${p(ist.getUTCSeconds())}` +
    `.${micros}+05:30`
  );
}

let _stepCount = 0;

/**
 * Format IST time as "HH:MM:SS.mmm".
 * @returns {string}
 */
function _istTimeString() {
  const now = Date.now();
  // Shift by +19800 seconds (5h30m) to get IST as UTC fields
  const ist = new Date(now + 19800 * 1000);
  const hh = String(ist.getUTCHours()).padStart(2, '0');
  const mm = String(ist.getUTCMinutes()).padStart(2, '0');
  const ss = String(ist.getUTCSeconds()).padStart(2, '0');
  const ms = String(now % 1000).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

/** Current IST time as "HH:MM:SS.mmm", same format as the step lines. */
export function istTime() {
  return _istTimeString();
}

/**
 * Print a numbered step line: "[NN] HH:MM:SS.mmm msg\n"
 * Increments the module-level step counter.
 * @param {string} msg
 */
export function step(msg) {
  _stepCount += 1;
  const n = String(_stepCount).padStart(2, '0');
  process.stdout.write(`[${n}] ${_istTimeString()} ${msg}\n`);
}

/**
 * Print a result/detail line: "     -> msg\n"
 * Does not increment the counter.
 * @param {string} msg
 */
export function ok(msg) {
  process.stdout.write(`     -> ${msg}\n`);
}

// ---------------------------------------------------------------------------
// Console vs. booking log file
//
// Every run keeps TWO views of the same output:
//   * the console shows a short, readable summary of the useful lines;
//   * logs/booking/run-<timestamp>.log gets the FULL numbered transcript
//     (every step, timing and response), exactly as --verbose would print it.
//
// installConsoleTee() wraps process.stdout/stderr so everything written is also
// appended to the log file. Routine progress lines are written inside
// fileOnly(), which keeps them OFF the console but still in the file.
// conciseLine() is the reverse: a short console-only replacement for a verbose
// line. With --verbose / VERBOSE=1 nothing is held back and conciseLine() is a
// no-op, so the console equals the file.
// ---------------------------------------------------------------------------

let _verbose = false;
let _fileOnlyDepth = 0;
/** @type {((chunk: any, enc?: any, cb?: any) => boolean)|null} */
let _rawStdout = null;
/** @type {number|null} */
let _logFd = null;
/** @type {string|null} */
let _logPath = null;

/** @param {boolean} on  true = show every line on the console too */
export function setVerbose(on) {
  _verbose = Boolean(on);
}

/** @returns {boolean} */
export function isVerbose() {
  return _verbose;
}

function _chunkText(chunk, enc) {
  if (typeof chunk === 'string') return chunk;
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk).toString(typeof enc === 'string' ? enc : 'utf8');
  }
  return String(chunk);
}

function _appendToLog(chunk, enc) {
  if (_logFd === null) return;
  try {
    fs.writeSync(_logFd, _chunkText(chunk, enc));
  } catch {
    /* a log-file write problem must never break a booking run */
  }
}

/**
 * Wrap process.stdout.write / process.stderr.write so every byte is also
 * appended to the booking log (once startBookingLog() has opened it), and so
 * fileOnly() can keep lines off the console. Safe to call more than once.
 */
export function installConsoleTee() {
  if (_rawStdout) return;
  _rawStdout = process.stdout.write.bind(process.stdout);
  const rawStderr = process.stderr.write.bind(process.stderr);

  process.stdout.write = function write(chunk, enc, cb) {
    _appendToLog(chunk, enc);
    if (_fileOnlyDepth > 0) {
      const done = typeof enc === 'function' ? enc : cb;
      if (typeof done === 'function') process.nextTick(done);
      return true;
    }
    return _rawStdout(chunk, enc, cb);
  };
  process.stderr.write = function write(chunk, enc, cb) {
    _appendToLog(chunk, enc);
    if (_fileOnlyDepth > 0) {
      const done = typeof enc === 'function' ? enc : cb;
      if (typeof done === 'function') process.nextTick(done);
      return true;
    }
    return rawStderr(chunk, enc, cb);
  };
}

/** Filesystem-safe per-run token "YYYYMMDD-HHMMSS-mmm" (IST). */
function _runStamp() {
  const now = Date.now();
  const ist = new Date(now + 19800 * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return (
    `${ist.getUTCFullYear()}${p(ist.getUTCMonth() + 1)}${p(ist.getUTCDate())}-` +
    `${p(ist.getUTCHours())}${p(ist.getUTCMinutes())}${p(ist.getUTCSeconds())}-${p(now % 1000, 3)}`
  );
}

/**
 * Open this run's booking log: <logRoot>/booking/run-<timestamp>.log (a fresh
 * file per run, owner-only). Call after installConsoleTee(). Never throws.
 * @returns {string|null} the path opened, or null if the file could not be made
 */
export function startBookingLog() {
  if (_logFd !== null) return _logPath;
  const target = path.join(logRoot(), 'booking', `run-${_runStamp()}.log`);
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      _logFd = fs.openSync(target, 'wx', 0o600);
    } catch {
      _logFd = fs.openSync(target, 'w', 0o600); // same-millisecond collision
    }
    _logPath = target;
  } catch (err) {
    process.stderr.write(`[LOG] could not open booking log ${target}: ${err.message}\n`);
    _logFd = null;
    _logPath = null;
  }
  return _logPath;
}

/** @returns {string|null} path of this run's booking log, if one is open */
export function bookingLogPath() {
  return _logPath;
}

/**
 * Run fn() with console output held back. Anything it prints still goes to the
 * booking log. Not held back in verbose mode.
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
export function fileOnly(fn) {
  if (_verbose) return fn();
  _fileOnlyDepth += 1;
  try {
    return fn();
  } finally {
    _fileOnlyDepth -= 1;
  }
}

/** Like ok(), but only in the log file unless verbose. */
export function detail(msg) {
  fileOnly(() => ok(msg));
}

/** Like step(), but only in the log file unless verbose. Step numbers still count. */
export function stepDetail(msg) {
  fileOnly(() => step(msg));
}

/** Write straight to the console, skipping the log file (e.g. countdown ticks). */
export function consoleOnly(text) {
  (_rawStdout || process.stdout.write.bind(process.stdout))(text);
}

/**
 * A short console-only line that stands in for a longer log line. Not written
 * to the log file, and skipped in verbose mode (the full line is already shown).
 */
export function conciseLine(text) {
  if (!_verbose) consoleOnly(`${text}\n`);
}

const _RULE = '-'.repeat(63);

/**
 * One-line message for a plain TTD rejection such as
 * {"error":"Cannot book as quota exceeded"}; null when the response is not that
 * simple (so the caller prints the whole thing).
 * @param {any} value  parsed JSON, or a plain-text body
 * @returns {string|null}
 */
export function responseSummary(value) {
  if (typeof value === 'string') {
    const t = value.trim();
    return t && t.length <= 200 && !t.includes('\n') ? t : null;
  }
  if (
    value && typeof value === 'object' && !Array.isArray(value) &&
    typeof value.error === 'string' && value.error.trim() && !value.orderId
  ) {
    return value.error.trim();
  }
  return null;
}

/**
 * Print the booking response. The log file always gets the full block; the
 * console gets one line when the response is a simple rejection.
 * @param {string} bodyText  pretty-printed body for the full block
 * @param {string|null} [summary]  from responseSummary()
 */
export function printBookingResponse(bodyText, summary = null) {
  const block = `${_RULE}\n\nBOOKING RESPONSE (srivani-response):\n\n${bodyText}\n\n${_RULE}\n`;
  if (!_verbose && summary) {
    fileOnly(() => process.stdout.write(block));
    conciseLine(`\nBOOKING RESPONSE (srivani-response): ${summary}`);
  } else {
    process.stdout.write(block);
  }
}
