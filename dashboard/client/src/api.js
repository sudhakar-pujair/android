// Shared fetch wrappers for the SPA. Every call includes credentials so the
// session cookie rides along (same-origin in production; the Vite dev proxy
// forwards the cookie in dev). A 401 {"error":"authentication required"} from
// any API call means the session is gone, so the app flips back to Login.

// Listeners notified when an API call sees a 401 (authentication required).
const unauthorizedListeners = new Set();

// Register a callback invoked whenever an authed API call returns 401. Returns
// an unsubscribe function.
export function onUnauthorized(listener) {
  unauthorizedListeners.add(listener);
  return () => unauthorizedListeners.delete(listener);
}

function notifyUnauthorized() {
  unauthorizedListeners.forEach((fn) => {
    try {
      fn();
    } catch {
      /* ignore listener errors */
    }
  });
}

// GET a JSON endpoint. Returns the parsed JSON body (even on non-2xx, so the
// caller can read the `error` field, matching the template's fetch handlers).
// A 401 fires the unauthorized listeners before returning.
export async function getJson(path) {
  const resp = await fetch(path, { credentials: 'include' });
  let data = null;
  try {
    data = await resp.json();
  } catch {
    data = null;
  }
  if (resp.status === 401) notifyUnauthorized();
  return { ok: resp.ok, status: resp.status, data };
}

// POST a JSON body. Returns {ok, status, data}. A 401 fires listeners.
export async function postJson(path, body) {
  const resp = await fetch(path, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let data = null;
  try {
    data = await resp.json();
  } catch {
    data = null;
  }
  if (resp.status === 401) notifyUnauthorized();
  return { ok: resp.ok, status: resp.status, data };
}

// POST with no body (used by /api/stop). Returns {ok, status, data}.
export async function postEmpty(path) {
  const resp = await fetch(path, { method: 'POST', credentials: 'include' });
  let data = null;
  try {
    data = await resp.json();
  } catch {
    data = null;
  }
  if (resp.status === 401) notifyUnauthorized();
  return { ok: resp.ok, status: resp.status, data };
}

// DELETE an endpoint. Returns {ok, status, data}. A 401 fires listeners.
export async function deleteJson(path) {
  const resp = await fetch(path, { method: 'DELETE', credentials: 'include' });
  let data = null;
  try {
    data = await resp.json();
  } catch {
    data = null;
  }
  if (resp.status === 401) notifyUnauthorized();
  return { ok: resp.ok, status: resp.status, data };
}
// Probe whether the current session is authenticated by hitting a lightweight
// authed endpoint. 200 -> authed, 401 -> not. Used only after the shell loads
// to decide Login-vs-Dashboard (the server catch-all is the primary gate).
export async function probeAuth() {
  const resp = await fetch('/api/config/js', { credentials: 'include' });
  return resp.status !== 401;
}
