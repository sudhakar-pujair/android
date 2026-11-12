/**
 * Server-side record of which username this server currently holds a lock on.
 *
 * The lock must survive across requests (Save -> Start -> finish) and is
 * released on the run-finish signal that only the server sees, so it lives in a
 * single module-level holder (mirrors the single-global `state` in runState.js).
 * One active lock at a time matches the single-run model.
 */

export const lockState = { username: null, branch: null };

/**
 * Record `username` as the currently-locked one. `branch` (optional) is kept so
 * the lock can still be released at shutdown when no run was ever started.
 */
export function setLocked(username, branch = null) {
  lockState.username = username;
  lockState.branch = branch;
}
/** The branch the current lock was taken on, or null. */
export function getLockedBranch() {
  return lockState.branch;
}

/** The currently-locked username, or null. */
export function getLocked() {
  return lockState.username;
}

/** Clear the current lock record. */
export function clearLocked() {
  lockState.username = null;
  lockState.branch = null;
}
