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

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Resolve the single root log directory for the whole project: <repo>/logs.
 * The engine's logs (debug/, payment-api-captures/, srivani-log/, marker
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
