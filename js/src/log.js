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
