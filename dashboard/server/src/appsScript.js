/**
 * Google Apps Script web app client for the Usernames reservation contract.
 *
 * The deployed /exec web app supports these GET actions:
 *   action=list                       -> {ok, usernames:[{username,password,attempts}]} (non-locked only)
 *   action=lock&username=X            -> {ok:true, action:'locked'} | {ok:false, error:'already_locked'}
 *   action=unlock&username=X          -> {ok:true, action:'unlocked'}
 *   action=booked&username=X&tickets=N-> {ok:true, action:'booked'} (clears the lock)
 * Locks auto-expire after 10 minutes on the Apps Script side.
 *
 * SECURITY: `list` returns passwords; this module STRIPS them before returning
 * so a password never leaves here. Thrown-error messages carry NO username or
 * password value. URL params are set via URL.searchParams (encoded safely, no
 * string interpolation of user values).
 *
 * `timeout` is in SECONDS (matches the sheet.js convention).
 */

/** Build the /exec URL with action + optional params, safely encoded. */
function _buildUrl(webappUrl, params) {
  const url = new URL(webappUrl);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    url.searchParams.set(key, String(value));
  }
  return url;
}

/**
 * Fetch JSON from the web app with an AbortController timeout. Throws a plain
 * Error (message mentions only the action, never a username/password) on a
 * network error, non-2xx, or unparseable body.
 */
async function _getJson(webappUrl, params, action, timeout) {
  const url = _buildUrl(webappUrl, { action, ...params });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(0, timeout) * 1000);
  let resp;
  try {
    resp = await fetch(url, { signal: controller.signal, redirect: 'follow' });
  } catch {
    throw new Error(`apps script request failed (action=${action})`);
  } finally {
    clearTimeout(timer);
  }
  if (!resp.ok) {
    throw new Error(`apps script responded ${resp.status} (action=${action})`);
  }
  let data;
  try {
    data = await resp.json();
  } catch {
    throw new Error(`apps script returned a non-JSON body (action=${action})`);
  }
  return data;
}

/**
 * List available (non-locked) usernames. Returns [{username, attempts, bookedCount}] with
 * the password field STRIPPED. Throws on transport/parse errors.
 */
export async function list(webappUrl, { timeout = 15 } = {}) {
  const data = await _getJson(webappUrl, {}, 'list', timeout);
  const rows = Array.isArray(data && data.usernames) ? data.usernames : [];
  // Drop the password before it can leave this module.
  return rows.map((r) => ({
    username: r.username,
    attempts: r.attempts,
    bookedCount: typeof r.bookedCount === 'number' ? r.bookedCount : 0,
  }));
}

/**
 * Atomically lock a username. Returns {ok:true} on success, {ok:false,
 * error:'already_locked'} when it was just taken, or another {ok:false, error}
 * shape passed through. Throws only on transport/parse errors.
 */
export async function lock(webappUrl, username, { timeout = 15 } = {}) {
  const data = await _getJson(webappUrl, { username }, 'lock', timeout);
  if (data && data.ok) return { ok: true };
  return { ok: false, error: (data && data.error) || 'lock failed' };
}

/** Release a lock. Returns {ok} (best-effort). Throws on transport/parse errors. */
export async function unlock(webappUrl, username, { timeout = 15 } = {}) {
  const data = await _getJson(webappUrl, { username }, 'unlock', timeout);
  return { ok: !!(data && data.ok) };
}

/**
 * Record a booking and clear the lock. `tickets` defaults to 0 (the dashboard
 * has no reliable ticket count). Returns {ok}. Throws on transport/parse errors.
 */
export async function booked(webappUrl, username, tickets = 0, { timeout = 15 } = {}) {
  const data = await _getJson(webappUrl, { username, tickets }, 'booked', timeout);
  return { ok: !!(data && data.ok) };
}
