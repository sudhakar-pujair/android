/**
 * Google Apps Script web app client for the "Login Details" sheet.
 *
 * The deployed /exec web app (see dashboard/apps-script/LoginDetails.gs) accepts
 * hostname/username/password/tickets/date params and appends one row
 * [Hostname, Username, Password, Tickets Count, Date] to the "Login Details"
 * tab, returning a JSON {ok:true} / {ok:false, error}. When date is omitted the
 * web app stamps the current date itself, so the column is never blank.
 *
 * This is a SEPARATE web app from the Usernames reservation contract in
 * appsScript.js, bound to a DIFFERENT spreadsheet.
 *
 * SECURITY: the password is sent only as a URL param encoded via
 * URL.searchParams (never string-interpolated). Thrown-error messages carry NO
 * username or password value, so a failure can be logged safely. `timeout` is
 * in SECONDS (matches the sheet.js / appsScript.js convention).
 */

/** Build the /exec URL with the given params, safely encoded. */
function _buildUrl(webappUrl, params) {
  const url = new URL(webappUrl);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    url.searchParams.set(key, String(value));
  }
  return url;
}

/**
 * Append one Login Details row. Returns {ok:true} on success or
 * {ok:false, error} passed through from the web app. Throws a plain Error
 * (message mentions only the action, never a username/password) on a network
 * error, non-2xx, or unparseable body.
 *
 * @param {string} webappUrl  the Login Details web app /exec URL
 * @param {object} row        { hostname, username, password, tickets, date }
 * @param {object} [opts]     { timeout } in seconds (default 15)
 */
export async function appendLoginDetails(
  webappUrl,
  { hostname = '', username = '', password = '', tickets = 0, date = '' } = {},
  { timeout = 15 } = {}
) {
  const url = _buildUrl(webappUrl, { hostname, username, password, tickets, date });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(0, timeout) * 1000);
  let resp;
  try {
    resp = await fetch(url, { signal: controller.signal, redirect: 'follow' });
  } catch {
    throw new Error('login details request failed');
  } finally {
    clearTimeout(timer);
  }
  if (!resp.ok) {
    throw new Error(`login details responded ${resp.status}`);
  }
  let data;
  try {
    data = await resp.json();
  } catch {
    throw new Error('login details returned a non-JSON body');
  }
  if (data && data.ok) return { ok: true };
  return { ok: false, error: (data && data.error) || 'append failed' };
}
