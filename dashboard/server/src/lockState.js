/**
 * Server-side record of which username this server currently holds a lock on.
 *
 * The lock must survive across requests (Save -> Start -> finish) and is
 * released on the run-finish signal that only the server sees, so it lives in a
 * single module-level holder (mirrors the single-global `state` in runState.js).
 * One active lock at a time matches the single-run model.
 */

export const lockState = { username: null };

/** Record `username` as the currently-locked one. */
export function setLocked(username) {
  lockState.username = username;
}

/** The currently-locked username, or null. */
export function getLocked() {
  return lockState.username;
}

/** Clear the current lock record. */
export function clearLocked() {
  lockState.username = null;
}
