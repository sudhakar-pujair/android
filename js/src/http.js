/**
 * HTTP client for the SRIVANI booking engine.
 *
 * Port of the network layer in srivani_booking.py. Uses node:https directly
 * (never fetch, never axios/got/node-fetch). Redirects are never followed.
 *
 * Retry table:
 *   booking path = /dms/srivaniCurrentDayDarshanBooking
 *   On booking: ALL errors -> UncertainResult (no retry ever)
 *   On non-booking 401/403: BookingError(SESSION_REJECTED), no retry
 *   On non-booking 502/503/504: retry with exponential backoff
 *   On non-booking timeout/connect error: BookingError, no retry
 *   On 2xx empty body: UncertainResult on booking; null on non-booking
 *   On 2xx >2MB or non-JSON: UncertainResult on booking; BookingError on non-booking
 *   On 2xx valid JSON: return parsed object
 */

import https from 'node:https';
import { BookingError, UncertainResult } from './errors.js';
import { step, ok, stepDetail, printBookingResponse, responseSummary } from './log.js';
import { applyDnsCache } from './dns.js';
import { isDebug, logRequest, logResponse, logFailure } from './debug.js';

const BASE = 'https://tirupatibalaji.ap.gov.in';
const BOOKING_PATH = '/dms/srivaniCurrentDayDarshanBooking';

/**
 * One shared keep-alive HTTPS agent for every booking-path request.
 *
 * Node's default global agent uses `keepAlive: false`, so each `https.request`
 * opens a brand-new TCP+TLS connection and the server's `Connection: close`
 * tears it down — every call pays a full handshake (~150-250 ms against TTD)
 * before its first byte. This agent keeps established sockets in a free-socket
 * pool so the `/dms/continue` race and the booking POST reuse already-handshaked
 * sockets. `warmConnections()` pre-fills that pool a few seconds before release.
 *
 * `keepAliveMsecs: 15000` mirrors the Python ConnectionPool `max_idle_seconds`
 * of 15 s — TTD reaps idle keep-alives, so a socket left idle longer is not
 * reused. `maxSockets`/`maxFreeSockets` of 64 sit comfortably above any realistic
 * `warm_count`/`continue_race_count` (10+1) so no racer queues behind a busy
 * socket. `scheduling: 'lifo'` reuses the most-recently-released (freshest)
 * socket first.
 */
const bookingAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 64,
  maxFreeSockets: 64,
  keepAliveMsecs: 15000,
  scheduling: 'lifo',
});

/**
 * Low-level HTTPS request. Never follows redirects. Returns the raw response
 * object with status, headers, and body (Buffer).
 *
 * Rejects with:
 *   { kind: 'timeout' }  on response timeout
 *   { kind: 'connect' }  on socket/connection error
 *
 * @param {string} method
 * @param {string} url
 * @param {Record<string,string>} headers
 * @param {Buffer|null} body
 * @param {number} timeoutMs
 * @param {AbortSignal|null} [signal]  abort the in-flight request when fired
 * @returns {Promise<{status:number, headers:Record<string,string>, body:Buffer}>}
 */
function _request(method, url, headers, body, timeoutMs, signal = null) {
  return new Promise((resolve, reject) => {
    // Already aborted before we even started — reject immediately.
    if (signal && signal.aborted) {
      reject({ kind: 'aborted' });
      return;
    }

    const parsed = new URL(url);

    const options = {
      method,
      hostname: parsed.hostname,
      port: parsed.port || 443,
      path: parsed.pathname + parsed.search,
      headers,
      agent: bookingAgent, // reuse pooled keep-alive sockets (no per-call handshake)
      signal: signal || undefined, // abort the socket when the winner fires abort()
      // Never follow redirects
    };
    // Replace hostname with the cached IP (if any) and set TLS SNI to the
    // original hostname so the server certificate still validates.
    applyDnsCache(options);

    const started = Date.now();
    if (isDebug()) {
      logRequest({
        method, url,
        connectHost: options.hostname,
        connectPort: options.port,
        headers, body,
      });
    }

    const req = https.request(options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const bodyBuf = Buffer.concat(chunks);
        if (isDebug()) {
          logResponse({
            method, url,
            status: res.statusCode,
            headers: res.headers,
            body: bodyBuf,
            elapsedMs: Date.now() - started,
          });
        }
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: bodyBuf,
        });
      });
      res.on('error', (err) => {
        if (isDebug()) logFailure({ method, url, kind: 'connect', error: err.message, elapsedMs: Date.now() - started });
        reject({ kind: 'connect', error: err });
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      if (isDebug()) logFailure({ method, url, kind: 'timeout', elapsedMs: Date.now() - started });
      reject({ kind: 'timeout' });
    });

    req.on('error', (err) => {
      // A winner aborted this request: surface it as 'aborted', not a failure.
      if (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')) {
        reject({ kind: 'aborted', error: err });
        return;
      }
      // ECONNRESET and similar after timeout destruction come through here too;
      // treat them all as connection failures.
      if (isDebug()) logFailure({ method, url, kind: 'connect', error: err.message, elapsedMs: Date.now() - started });
      reject({ kind: 'connect', error: err });
    });

    if (body) {
      req.write(body);
    }
    req.end();
  });
}

/**
 * Reduce an HTML error page (TTD 502/503 "Something went wrong") to its visible
 * text so the console shows the actual message, not markup/CSS. Non-HTML bodies
 * (JSON, plain text) are returned unchanged.
 * @param {string} body
 * @returns {string}
 */
function htmlToText(body) {
  const s = typeof body === 'string' ? body : '';
  if (!/<\s*(!doctype|html|body)\b/i.test(s)) return s;
  const text = s
    .replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
  return text || '(HTML error page with no text)';
}

/**
 * Build the exact, verbatim failure report for a fully-failed /dms/continue
 * race. For each racer, print the real TTD HTTP status and raw response body.
 * Timeouts / connection failures are labelled as such (they have no response).
 * No interpretation or "overloaded" guessing.
 *
 * @param {Array<{success:boolean, reason:string, status:number|null, body:string|null, elapsedMs:number|null}>} outcomes
 * @param {number} perRequestTimeout  seconds
 * @returns {string}
 */
function _formatContinueFailure(outcomes, perRequestTimeout) {
  const MAX_BODY = 2000; // cap each body so the message stays readable
  const lines = outcomes.map((o, i) => {
    const n = i + 1;
    if (!o) return `  racer ${n}: no outcome recorded`;
    const ms = (o.elapsedMs === null || o.elapsedMs === undefined) ? '' : ` after ${o.elapsedMs} ms`;
    if (o.status === null || o.status === undefined) {
      // No server response (timeout / connection failure).
      return `  racer ${n}: NO RESPONSE (${o.reason})${ms}`;
    }
    let body = (o.body === null || o.body === undefined) ? '' : htmlToText(o.body);
    if (body.length > MAX_BODY) body = body.slice(0, MAX_BODY) + `... [truncated, ${o.body.length} bytes total]`;
    const bodyText = body.trim() ? body : '(empty body)';
    return `  racer ${n}: HTTP ${o.status}${ms} — TTD response: ${bodyText}`;
  });
  return (
    `All ${outcomes.length} /dms/continue attempts failed to return a usable paymentNonce ` +
    `(per-request timeout ${perRequestTimeout}s). No booking sent. ` +
    `Exact TTD responses:\n${lines.join('\n')}`
  );
}

/**
 * Is a /dms/continue outcome the transient "booking hasn't opened yet" 403?
 *
 * TTD answers an early /dms/continue with HTTP 403 and a body like:
 *   {"message":"Booking opens at 13:10:00 IST. Please try again later."}
 *
 * This is NOT a dead session — the same token succeeds once the clock crosses
 * the release time — so it is the only 403 the race retries. A genuine session
 * rejection (any other 403/401 body) is excluded and must fail fast.
 *
 * Matched case-insensitively on either the "booking opens at" phrase or the
 * "try again later" phrase so wording drift on TTD's side still classifies.
 *
 * @param {number|null|undefined} status  HTTP status
 * @param {string|null|undefined} body    raw response body
 * @returns {boolean}
 */
function _isBookingNotOpenYet(status, body) {
  if (status !== 403) return false;
  if (typeof body !== 'string' || !body.trim()) return false;
  let message = body;
  try {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed === 'object' && typeof parsed.message === 'string') {
      message = parsed.message;
    }
  } catch {
    // Not JSON — fall back to matching the raw body text.
  }
  const lower = message.toLowerCase();
  return lower.includes('booking opens at') || lower.includes('try again later');
}

/**
 * Is a recorded /dms/continue outcome the transient TTD rate limit
 * ("Too many hits. Please try after some time.")? TTD returns this with an
 * HTTP 200 and an {"error":"Too many hits..."} body. It is transient — backing
 * off and retrying (fewer racers / slower) succeeds — and /dms/continue is
 * idempotent, so it is safe to retry. Matched case-insensitively on the body.
 *
 * @param {string|null|undefined} body  raw response body
 * @returns {boolean}
 */
function _isTooManyHitsBody(body) {
  if (typeof body !== 'string' || !body.trim()) return false;
  let message = body;
  try {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed === 'object' && typeof parsed.error === 'string') {
      message = parsed.error;
    }
  } catch {
    // Not JSON — match the raw body text.
  }
  return message.toLowerCase().includes('too many hits');
}

/**
 * Is a failed racer outcome GENUINELY fatal — i.e. retrying cannot help?
 *
 * The only fatal /dms/continue failure is a real session rejection: HTTP 401,
 * or HTTP 403 whose body is NOT the transient "booking not open yet" message.
 * Those mean the token is dead and a human must re-authenticate.
 *
 * Everything else is non-fatal and the race may retry (bounded by the
 * deadline): "booking not open yet" (early fire), "Too many hits" (rate limit),
 * and neutral outcomes with no server response — aborted/late/skipped losers,
 * timeouts, connection errors, parse errors, or a 2xx without a usable nonce.
 *
 * @param {{status:number|null, body:string|null}} o  a failed racer outcome
 * @returns {boolean}
 */
function _isFatalContinueOutcome(o) {
  if (!o) return false;
  const { status, body } = o;
  if (status === 401) return true;
  if (status === 403) return !_isBookingNotOpenYet(status, body);
  return false;
}

/**
 * Should the whole failed race be retried? Yes when the deadline has not
 * passed, NO outcome is genuinely fatal, and at least one outcome is a positive
 * transient signal (booking-not-open-yet or Too-many-hits). Aborted/neutral
 * losers alone are not a reason to retry (nothing says "try again"), so a race
 * of only neutral failures is not retried.
 *
 * @param {Array<{status:number|null, body:string|null}>} outcomes
 * @returns {{ retry: boolean, rateLimited: boolean }}
 */
function _classifyContinueFailure(outcomes) {
  let anyFatal = false;
  let anyNotOpen = false;
  let anyRateLimited = false;
  for (const o of outcomes || []) {
    if (_isFatalContinueOutcome(o)) anyFatal = true;
    if (o && _isBookingNotOpenYet(o.status, o.body)) anyNotOpen = true;
    if (o && _isTooManyHitsBody(o.body)) anyRateLimited = true;
  }
  return {
    retry: !anyFatal && (anyNotOpen || anyRateLimited),
    rateLimited: anyRateLimited,
  };
}

/**
 * HTTP client that carries a TTD session token and implements the full retry
 * table for the booking engine.
 */
export class Client {
  /**
   * @param {string} token  TTD session token (ttd-auth-token header value)
   * @param {{ timeout?: number }} [opts]
   */
  constructor(token, { timeout = 30 } = {}) {
    if (typeof token !== 'string' || !token.trim()) {
      throw new BookingError('Missing or invalid TTD session token.');
    }
    this.token = token;
    this.timeout = timeout;
    /** Clock offset (server epoch seconds − local epoch seconds), or 0. */
    this.clockOffset = 0;
    /** Total attempts per call (1 initial + N-1 retries). */
    this.retryAttempts = 4;
    /** Initial backoff delay in milliseconds. */
    this.retryDelayMs = 500;
    /** Backoff multiplier per retry. */
    this.retryBackoff = 2.0;
  }

  /**
   * Update clockOffset from a response Date header.
   * @param {string|undefined} dateHeader  value of the Date response header
   * @param {number} localMidpointSeconds  (t0 + t1) / 2 in Unix seconds
   */
  _recordServerDate(dateHeader, localMidpointSeconds) {
    if (!dateHeader) return;
    try {
      const serverMs = new Date(dateHeader).getTime();
      if (!Number.isFinite(serverMs)) return;
      this.clockOffset = serverMs / 1000 - localMidpointSeconds;
    } catch {
      // Ignore malformed Date headers; clock offset stays at previous value.
    }
  }

  /**
   * Dispatch a single API call; non-booking 502/503/504 are retried.
   * @param {string} method
   * @param {string} path      Must start with /common/, /dms/, /eDonation/, or /wlpgpayment/
   * @param {*} [body]         JSON-serialisable object, or null/undefined
   * @param {string|null} [nonce]
   * @returns {Promise<*>}     Parsed JSON body, or null
   */
  call(method, path, body = null, nonce = null) {
    return this._callAttempt(method, path, body, nonce, 0);
  }

  /**
   * Pre-establish `count` pooled TLS connections in parallel so the release-time
   * snapshot, every /dms/continue racer and the booking POST all start on an
   * already-handshaked socket. Best-effort: a warm-up failure is tallied and
   * logged but NEVER thrown, so the run proceeds (connecting on demand) exactly
   * as it would with warming disabled.
   *
   * Port of the Python `Client.warm_connections` / `ConnectionPool.warm`.
   * No-op returning 0 when `count <= 0`. Warms against the benign host root
   * (`GET /`), never a booking-sensitive endpoint, so it cannot trip TTD rate
   * limiting. Connects by hostname (via applyDnsCache in _request) so TLS SNI,
   * the Host header and cert validation stay correct and the warmed sockets are
   * reusable by the real requests.
   *
   * @param {number} count  how many sockets to pre-warm
   * @returns {Promise<number>}  the number of warm-ups that succeeded
   */
  async warmConnections(count) {
    count = Math.trunc(Number(count) || 0);
    if (count <= 0) return 0;

    // Mirror Python's `timeout=min(self.timeout, 10.0)`.
    const timeoutMs = Math.min(this.timeout, 10) * 1000;
    const headers = {
      Accept: 'text/html,application/xhtml+xml,*/*',
      'ttd-auth-token': this.token,
      'Cache-Control': 'no-cache, no-store, max-age=0',
      Pragma: 'no-cache',
    };
    const url = BASE + '/';

    // Fire all warm-up requests in parallel; read+discard each body (already
    // drained by _request) so the socket reaches a message boundary and the
    // agent returns it to the free-socket pool for reuse.
    const results = await Promise.allSettled(
      Array.from({ length: count }, () =>
        _request('GET', url, headers, null, timeoutMs, null)
      )
    );

    const errors = [];
    let established = 0;
    for (const r of results) {
      if (r.status === 'fulfilled') {
        established += 1;
      } else {
        const reason = r.reason;
        const kind = reason && reason.kind ? reason.kind : 'error';
        errors.push(kind);
      }
    }

    if (errors.length) {
      ok(
        `${errors.length} of ${count} connection warm-ups failed ` +
          `(${[...new Set(errors)].sort().join(', ')}); ` +
          'the remaining requests will connect on demand.'
      );
    }

    // `ready` = sockets now sitting idle in the shared agent's free pool for
    // this host; `established` = warm-ups that succeeded this call; `reuses` =
    // sockets this warm call reused from an earlier warm (cosmetic, matches the
    // Python message shape).
    const freeForHost = bookingAgent.freeSockets || {};
    const ready = Object.values(freeForHost).reduce(
      (n, list) => n + (Array.isArray(list) ? list.length : 0),
      0
    );
    ok(
      `Connection pool warm: ${ready} ready ` +
        `(${established} newly established, ${this._poolReuses || 0} reuses so far).`
    );
    return established;
  }

  /**
   * Close every pooled keep-alive socket. Safe to call more than once.
   * Mirrors the Python `Client.close()`. Without this the agent's idle sockets
   * keep the Node event loop alive and the process hangs on exit.
   */
  close() {
    try {
      bookingAgent.destroy();
    } catch {
      // Destroying an already-destroyed agent must never raise.
    }
  }

  /**
   * Fire `count` concurrent POST /dms/continue requests and return the first
   * that wins (message === 'SUCCESS' with a non-empty paymentNonce).
   *
   * This is a custom firstSuccess combinator — not bare Promise.race — so that:
   *  - All racers are given the chance to run.
   *  - A winning result aborts the others via AbortController.
   *  - A racer checks the `won` flag before sending AND after receiving.
   *
   * If `retryDeadline` is supplied (a server-clock Unix timestamp) together
   * with `serverNow()`, a full race failure in which EVERY racer got the
   * transient "Booking opens at ...; try again later" 403 is retried: the
   * engine sleeps briefly and races again until a success or until the
   * deadline passes. Any other failure (a genuine session rejection, a
   * timeout, a parse error, etc.) is NOT retried and throws immediately.
   *
   * @param {{ count?: number, perRequestTimeout?: number, retryDeadline?: number|null, serverNow?: (() => number)|null }} opts
   * @returns {Promise<object>}  Winning /dms/continue JSON response
   */
  async continueNonceRace({ count = 3, perRequestTimeout = 4, retryDeadline = null, serverNow = null } = {}) {
    const RETRY_SLEEP_MS = 200;       // gap between rounds for an early-fire 403
    const RATE_LIMIT_SLEEP_MS = 500;  // longer backoff after "Too many hits"
    const canRetry =
      typeof retryDeadline === 'number' &&
      Number.isFinite(retryDeadline) &&
      typeof serverNow === 'function';

    let attemptNo = 0;
    while (true) {
      attemptNo += 1;
      const outcome = await this._continueNonceRaceOnce({ count, perRequestTimeout });
      if (outcome.won) return outcome.data;

      // Retry unless something is genuinely fatal (a real session rejection) or
      // the deadline passed. A mixed round of "booking not open yet" 403s and
      // "Too many hits" rate limits IS retryable (both transient). Neutral
      // losers (aborted/late/timeout) never block a retry, but on their own
      // they are not a reason to retry either.
      const { retry, rateLimited } = _classifyContinueFailure(outcome.outcomes);

      if (canRetry && retry && serverNow() < retryDeadline) {
        const sleepMs = rateLimited ? RATE_LIMIT_SLEEP_MS : RETRY_SLEEP_MS;
        const remain = (retryDeadline - serverNow()).toFixed(1);
        step(
          `/dms/continue attempt ${attemptNo}: ` +
            (rateLimited
              ? `TTD rate limit ("Too many hits"); backing off ${sleepMs} ms`
              : `TTD says booking not open yet; retrying in ${sleepMs} ms`) +
            ` (${remain}s before the retry deadline).`
        );
        await new Promise((r) => setTimeout(r, sleepMs));
        continue;
      }

      // No retry: fatal outcome, nothing retryable, or the deadline has passed.
      if (canRetry && retry) {
        // Was retryable, but we ran out of time.
        throw new BookingError(
          `/dms/continue could not obtain a nonce within the retry window ` +
            `after ${attemptNo} attempt(s) (deadline passed). No booking sent. ` +
            `Last TTD responses:\n${_formatContinueFailure(outcome.outcomes, perRequestTimeout)}`
        );
      }
      throw new BookingError(_formatContinueFailure(outcome.outcomes, perRequestTimeout));
    }
  }

  /**
   * One /dms/continue race. Resolves to { won: true, data } on success, or
   * { won: false, outcomes } with every racer's verbatim outcome on failure.
   * Never throws for a normal race failure (the caller decides whether to
   * retry); only internal errors reject.
   * @private
   */
  async _continueNonceRaceOnce({ count = 3, perRequestTimeout = 4 } = {}) {
    count = Math.max(1, Math.trunc(count));
    if (count === 1) {
      const result = await this.call('POST', '/dms/continue');
      if (!result || typeof result !== 'object') {
        throw new BookingError('Unexpected /dms/continue response schema.');
      }
      return { won: true, data: result };
    }

    let won = false;
    let rateLimited = false; // set when TTD returns "Too many hits"
    const controllers = Array.from({ length: count }, () => new AbortController());

    /** Abort every in-flight racer except `exceptIdx`. */
    const abortOthers = (exceptIdx) => {
      for (let i = 0; i < controllers.length; i++) {
        if (i !== exceptIdx && !controllers[i].signal.aborted) controllers[i].abort();
      }
    };

    /**
     * Does a parsed /dms/continue response say the server is rate-limiting us?
     * TTD returns {"error":"Too many hits.Please try after some time."}.
     * Matched case-insensitively on the "too many hits" substring.
     */
    const isTooManyHits = (d) => {
      const e = d && typeof d === 'object' ? d.error : null;
      return typeof e === 'string' && e.toLowerCase().includes('too many hits');
    };

    /**
     * One racer. Returns { success: true, data } or { success: false, reason }.
     * @param {number} idx  0-based racer index
     */
    const racer = async (idx) => {
      // Check before sending — another racer may have already won.
      if (won) return { success: false, reason: 'skipped: winner already found' };

      const headers = {
        Accept: 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
        Origin: BASE,
        Referer: BASE + '/',
        'ttd-auth-token': this.token,
        'Cache-Control': 'no-cache, no-store, max-age=0',
        Pragma: 'no-cache',
      };

      const url = `${BASE}/dms/continue`;
      const start = Date.now();

      let res;
      try {
        res = await _request('POST', url, headers, null, perRequestTimeout * 1000, controllers[idx].signal);
      } catch (err) {
        // No server response: timeout, connection failure, or aborted because
        // another racer already won (we stop the losers on the wire).
        const kind = err && err.kind ? err.kind : 'error';
        return {
          success: false,
          reason: kind === 'aborted' ? 'aborted: winner already found' : kind,
          status: null,
          body: null,
          elapsedMs: Date.now() - start,
        };
      }

      // Exact TTD response: HTTP status and raw body, kept verbatim.
      const rawBody = res.body.toString('utf8');
      const elapsedMs = Date.now() - start;

      // Check after receiving — another racer may have won while we waited.
      if (won) {
        return { success: false, reason: 'late: winner already found', status: res.status, body: rawBody, elapsedMs };
      }

      let data;
      try {
        data = rawBody.trim() ? JSON.parse(rawBody) : null;
      } catch {
        return { success: false, reason: 'json-parse-error', status: res.status, body: rawBody, elapsedMs };
      }

      // TTD rate limit: "Too many hits". The first racer to see it stops the
      // rest immediately so we don't keep hammering a throttled server.
      if (isTooManyHits(data)) {
        if (!rateLimited) {
          rateLimited = true;
          abortOthers(idx);
          step(`/dms/continue racer ${idx + 1}: TTD rate limit ("Too many hits"); stopping other racers.`);
        }
        return { success: false, reason: 'rate-limited (Too many hits)', status: res.status, body: rawBody, elapsedMs };
      }

      const nonce = data && typeof data === 'object' ? data.paymentNonce : null;
      if (
        data &&
        typeof data === 'object' &&
        data.message === 'SUCCESS' &&
        typeof nonce === 'string' &&
        nonce
      ) {
        if (won) {
          return { success: false, reason: 'late: winner already found', status: res.status, body: rawBody, elapsedMs };
        }
        won = true;
        // Abort all other in-flight requests.
        abortOthers(idx);
        stepDetail(`/dms/continue racer ${idx + 1} WON in ${elapsedMs} ms.`);
        return { success: true, data };
      }

      return { success: false, reason: 'no usable nonce', status: res.status, body: rawBody, elapsedMs };
    };

    stepDetail(
      `Racing ${count} concurrent /dms/continue requests ` +
        `(per-request timeout ${perRequestTimeout}s)...`
    );

    // Launch all racers, then use a custom firstSuccess combinator.
    const promises = Array.from({ length: count }, (_, i) => racer(i));

    // Custom firstSuccess: wait for each promise in arrival order; resolve on
    // the first success. On total failure, resolve with EVERY racer's exact
    // TTD response (HTTP status + raw body) verbatim — no interpretation. The
    // caller (continueNonceRace) decides whether the failure is retryable.
    const result = await new Promise((resolve) => {
      let failures = 0;
      let settled = false;
      const outcomes = new Array(count);

      const record = (i, outcome) => {
        outcomes[i] = outcome;
        if (settled) return;
        if (outcome.success) {
          settled = true;
          resolve({ won: true, data: outcome.data });
          return;
        }
        failures += 1;
        if (failures === count) {
          settled = true;
          resolve({ won: false, outcomes });
        }
      };

      promises.forEach((p, i) => {
        p.then((o) => record(i, o)).catch((err) => {
          record(i, { success: false, reason: `internal-error: ${err && err.message ? err.message : String(err)}`, status: null, body: null, elapsedMs: null });
        });
      });
    });

    return result;
  }

  /**
   * Internal: make one attempt, retrying on eligible non-booking errors.
   * @private
   */
  async _callAttempt(method, path, body, nonce, attempt) {
    if (
      !path.startsWith('/common/') &&
      !path.startsWith('/dms/') &&
      !path.startsWith('/eDonation/') &&
      !path.startsWith('/wlpgpayment/')
    ) {
      throw new BookingError('Unexpected API path.');
    }
    if (path.includes('?') || path.includes('#')) {
      throw new BookingError('Unexpected API path.');
    }

    const headers = {
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      Origin: BASE,
      Referer: BASE + '/',
      'ttd-auth-token': this.token,
      'Cache-Control': 'no-cache, no-store, max-age=0',
      Pragma: 'no-cache',
    };

    if (nonce !== null) {
      if (typeof nonce !== 'string' || !nonce || nonce.includes('\r') || nonce.includes('\n')) {
        throw new BookingError('Missing or invalid fresh payment nonce.');
      }
      headers['x-payment-nonce'] = nonce;
    }

    const payload = body !== null && body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null;

    const booking = path === BOOKING_PATH;
    const traceTiming = booking || path === '/dms/continue';

    let url = BASE + path;
    if (method.toUpperCase() === 'GET') {
      // Cache-busting query param for GETs, matching the Python port.
      url += (path.includes('?') ? '&' : '?') + '_=' + Date.now();
    }

    if (traceTiming) {
      stepDetail(`Starting ${method.toUpperCase()} ${path} (attempt ${attempt + 1}; local IST)...`);
    }

    const t0 = Date.now() / 1000;
    let res;
    try {
      res = await _request(method, url, headers, payload, this.timeout * 1000);
    } catch (err) {
      // timeout or connect error
      const elapsed = (Date.now() / 1000 - t0) * 1000;
      if (traceTiming) {
        step(
          `${method.toUpperCase()} ${path} (attempt ${attempt + 1}): ` +
            `request/response failed (${err.kind}); elapsed ${elapsed.toFixed(1)} ms (local IST).`
        );
      }
      if (booking) {
        throw new UncertainResult(
          'Booking result is unknown. Check TTD transaction history before retrying.'
        );
      }
      throw new BookingError('API connection/JSON response failed; stopped without retries.');
    }

    const t1 = Date.now() / 1000;
    this._recordServerDate(res.headers['date'], (t0 + t1) / 2);

    const { status } = res;

    if (traceTiming) {
      stepDetail(
        `${method.toUpperCase()} ${path} (attempt ${attempt + 1}): ` +
          `response received, HTTP ${status}; elapsed ${((t1 - t0) * 1000).toFixed(1)} ms (local IST).`
      );
    }

    // ---------- Non-2xx status handling ----------
    if (status < 200 || status >= 300) {
      if (booking) {
        // Read the TTD response body so the real reason (e.g. quota exceeded,
        // booking closed) is surfaced instead of a bare HTTP status.
        let bodyText = '';
        try {
          bodyText = res.body ? htmlToText(res.body.toString('utf8').trim()) : '';
        } catch { bodyText = ''; }

        // Print the raw TTD response in the same styled block as a success
        // (full block in the booking log; one line on the console when the
        // body is a plain rejection message).
        let shown;
        let summary = null;
        if (bodyText) {
          try {
            const parsed = JSON.parse(bodyText);
            shown = JSON.stringify(parsed, null, 2);
            summary = responseSummary(parsed);
          } catch {
            shown = bodyText;
            summary = responseSummary(bodyText);
          }
        } else {
          shown = `(no body; HTTP ${status})`;
        }
        printBookingResponse(shown, summary);

        // If the body says the quota is exhausted / booking closed, surface a
        // clear "cannot book" message. Otherwise keep the uncertain warning.
        const lower = bodyText.toLowerCase();
        if (
          lower.includes('quota') ||
          lower.includes('exceed') ||
          lower.includes('sold out') ||
          lower.includes('not available') ||
          lower.includes('full')
        ) {
          throw new UncertainResult(
            `Cannot book — quota exceeded / not available. TTD response: ${bodyText}`
          );
        }

        // Any other non-2xx on the booking path is uncertain — the POST may have landed.
        throw new UncertainResult(
          `Booking returned HTTP ${status}; TTD may have processed the request. ` +
            (bodyText ? `TTD response: ${bodyText}. ` : '') +
            'No automatic retry was sent. Check TTD transaction history before retrying.'
        );
      }

      // Non-booking: session rejection — no retry.
      if (status === 401 || status === 403) {
        throw new BookingError(
          'Session rejected. Complete official login/CAPTCHA again; supply the fresh token.'
        );
      }

      // Non-booking: transient gateway error — retry with backoff.
      if ((status === 502 || status === 503 || status === 504) && attempt < this.retryAttempts - 1) {
        const delay = this.retryDelayMs * Math.pow(this.retryBackoff, attempt);
        ok(
          `HTTP ${status} on ${path} (attempt ${attempt + 1}/${this.retryAttempts}); ` +
            `retrying in ${delay.toFixed(0)} ms...`
        );
        await new Promise((r) => setTimeout(r, delay));
        return this._callAttempt(method, path, body, nonce, attempt + 1);
      }

      throw new BookingError(
        `API returned HTTP ${status} after ${attempt + 1} attempt(s); stopped.`
      );
    }

    // ---------- 2xx body handling ----------
    const rawBody = res.body;

    // Empty body
    if (!rawBody.length || !rawBody.toString('utf8').trim()) {
      if (booking) {
        throw new UncertainResult(
          'Booking result is unknown. Check TTD transaction history before retrying.'
        );
      }
      return null;
    }

    // Oversized body (>2 MB)
    if (rawBody.length > 2_000_000) {
      if (booking) {
        throw new UncertainResult(
          'Booking result is unknown. Check TTD transaction history before retrying.'
        );
      }
      throw new BookingError(`API returned HTTP ${status} after ${attempt + 1} attempt(s); stopped.`);
    }

    // Parse JSON
    let parsed;
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch {
      if (booking) {
        throw new UncertainResult(
          'Booking result is unknown. Check TTD transaction history before retrying.'
        );
      }
      throw new BookingError(`API returned HTTP ${status} after ${attempt + 1} attempt(s); stopped.`);
    }

    return parsed;
  }
}

// Re-export the internal verbatim /dms/continue failure formatter so its
// output contract (verbatim TTD bodies, NO_RESPONSE labelling, no "overloaded"
// interpretation) can be unit-tested directly. Non-behavioural: the function
// is unchanged and still used internally by continueNonceRace above.
export { _formatContinueFailure };

// Export the shared keep-alive agent so pre-warming, shutdown, and tests all
// reference the exact same instance both request call sites use.
export { bookingAgent };
