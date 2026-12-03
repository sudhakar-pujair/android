/**
 * HTTP client for the SRIVANI booking engine.
 *
 * Port of the network layer in srivani_booking.py. Uses node:https directly
 * (never fetch, never axios/got/node-fetch). Redirects are never followed.
 *
 * Retry table:
 *   booking path = /dms/srivaniCurrentDayDarshanBooking
 *   On booking fast HTML 502/503/504 (<200 ms): resend the same POST. The front
 *     end served a stored page and did not forward it, so no order exists.
 *   On any other booking error: UncertainResult (no retry — it may have landed)
 *   On non-booking 401/403: BookingError(SESSION_REJECTED), no retry
 *   On non-booking 502/503/504 or timeout/connect error: retry with exponential backoff
 *   On 2xx empty body: UncertainResult on booking; null on non-booking
 *   On 2xx >2MB or non-JSON: UncertainResult on booking; BookingError on non-booking
 *   On 2xx valid JSON: return parsed object
 */

import https from 'node:https';
import { BookingError, UncertainResult, FrontNotForwarded } from './errors.js';
import { step, ok, stepDetail, printBookingResponse, responseSummary, istTime } from './log.js';
import { applyDnsCache } from './dns.js';
import { isDebug, logRequest, logResponse, logFailure } from './debug.js';
import { serverDateIst, formatTiming } from './timing.js';

// Per-connection id and request count, kept on the socket (debug log only).
const CONN_ID = Symbol('connId');
const CONN_USES = Symbol('connUses');
let _connSeq = 0;
export { formatTiming };
// Exported for tests only: lets them aim one request at a local server.
export { _request as _requestForTest };

const BASE = 'https://tirupatibalaji.ap.gov.in';
const BOOKING_PATH = '/dms/srivaniCurrentDayDarshanBooking';

/**
 * A booking reply faster than this, whose body is an HTML page, was served by
 * TTD's front end from a stored error. The booking application did not see the
 * POST (a real answer takes a network round trip plus the server's own work).
 */
export const BOOKING_FRONT_MAX_MS = 200;
/** How many times to resend one nonce after that fast HTML page. 15 × 300 ms. */
export const BOOKING_FRONT_RESENDS = 15;
/** Pause between those resends, long enough for a short stored page to expire. */
export const BOOKING_FRONT_GAP_MS = 300;

/**
 * True only when this booking reply cannot have created an order: a gateway
 * status, an HTML error page, and a response faster than a round trip to TTD.
 * @param {number} status
 * @param {number} elapsedMs
 * @param {string} rawBody
 * @returns {boolean}
 */
export function frontDidNotForward(status, elapsedMs, rawBody) {
  if (status !== 502 && status !== 503 && status !== 504) return false;
  if (!(typeof elapsedMs === 'number' && elapsedMs >= 0 && elapsedMs < BOOKING_FRONT_MAX_MS)) {
    return false;
  }
  const raw = typeof rawBody === 'string' ? rawBody : '';
  return /<\s*(!doctype|html|body)\b/i.test(raw);
}

/**
 * Browser User-Agent sent on every TTD API call. Since 19 Nov 2026 TTD's front
 * end answers some endpoints (e.g. /dms/darshansummarySrivaniCurrentDay) with
 * an HTML 403 page when the request has no User-Agent. Matches login's header.
 */
export const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/124.0.0.0 Safari/537.36';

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
 * `warm_count`/`continue_race_count` (10+1) so no request queues behind a busy
 * socket. `scheduling: 'fifo'` rotates across pooled sockets instead of
 * reusing the same socket repeatedly across retries.
 */
const bookingAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 64,
  maxFreeSockets: 64,
  keepAliveMsecs: 15000,
  scheduling: 'fifo',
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
    // Timing breakdown, filled from socket lifecycle events. `stage` records how
    // far the request got, so a timeout's cause (no connection vs TTD never
    // replied) is clear. See formatTiming() for how this reads.
    const timing = {
      queuedMs: null,
      reused: null,
      tcpMs: null,
      tlsMs: null,
      ttfbMs: null,
      downloadMs: null,
      serverDate: null,
      stage: 'queued',
    };
    let socketAt = null;
    let connectAt = null;
    let firstByteAt = null;

    // Send the body in one write with a Content-Length (as browsers do), not
    // chunked in two writes, so the request is complete in a single segment.
    if (body && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      options.headers = { ...headers, 'Content-Length': String(body.length) };
    }

    let activeSocket = null;
    const req = https.request(options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => {
        if (firstByteAt === null) {
          firstByteAt = Date.now();
          // request fully sent -> first byte: almost all of this is TTD working.
          timing.ttfbMs = firstByteAt - (connectAt ?? socketAt ?? started);
          timing.stage = 'receiving';
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const bodyBuf = Buffer.concat(chunks);
        if (firstByteAt !== null) timing.downloadMs = Date.now() - firstByteAt;
        timing.serverDate = serverDateIst(res.headers && res.headers['date']);
        timing.stage = 'done';
        if (isDebug()) {
          logResponse({
            method, url,
            status: res.statusCode,
            headers: res.headers,
            body: bodyBuf,
            elapsedMs: Date.now() - started,
            timing,
          });
        }
        // Drop sockets that answered with a transient gateway error (502/503/504)
        // so the keep-alive agent never pools and reuses that connection.
        if (_isTransientGatewayStatus(res.statusCode)) {
          const sock = activeSocket || req.socket || res.socket;
          if (sock && typeof sock.destroy === 'function' && !sock.destroyed) {
            sock.destroy();
          }
        }
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: bodyBuf,
          timing,
        });
      });
      res.on('error', (err) => {
        if (isDebug()) logFailure({ method, url, kind: 'connect', error: err.message, elapsedMs: Date.now() - started, timing });
        reject({ kind: 'connect', error: err, timing });
      });
    });

    req.on('socket', (socket) => {
      activeSocket = socket;
      socketAt = Date.now();
      timing.queuedMs = socketAt - started;
      // Number each pooled connection and count its requests, for the debug
      // log's "cache:" line (which connection carried a request).
      if (!socket[CONN_ID]) {
        socket[CONN_ID] = ++_connSeq;
        socket[CONN_USES] = 0;
      }
      socket[CONN_USES] += 1;
      // No Nagle delay: send each write immediately instead of waiting for an ACK.
      if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
      timing.connId = socket[CONN_ID];
      timing.connUses = socket[CONN_USES];
      // A pooled keep-alive socket that is already connected: reused, no handshake.
      if (socket.connecting === false || (socket.readyState && socket.readyState !== 'opening')) {
        timing.reused = true;
        timing.remote = socket.remoteAddress || null;
        connectAt = socketAt;
        timing.stage = 'sent';
        return;
      }
      timing.reused = false;
      timing.stage = 'connecting';
      socket.once('connect', () => {
        timing.tcpMs = Date.now() - socketAt;
        timing.remote = socket.remoteAddress || null;
      });
      socket.once('secureConnect', () => {
        connectAt = Date.now();
        // TLS time is from TCP established to handshake done.
        if (timing.tcpMs !== null) timing.tlsMs = connectAt - socketAt - timing.tcpMs;
        timing.stage = 'sent';
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      if (isDebug()) logFailure({ method, url, kind: 'timeout', elapsedMs: Date.now() - started, timing });
      reject({ kind: 'timeout', timing });
    });

    req.on('error', (err) => {
      // A winner aborted this request: surface it as 'aborted', not a failure.
      if (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')) {
        reject({ kind: 'aborted', error: err, timing });
        return;
      }
      // ECONNRESET and similar after timeout destruction come through here too;
      // treat them all as connection failures.
      if (isDebug()) logFailure({ method, url, kind: 'connect', error: err.message, elapsedMs: Date.now() - started, timing });
      reject({ kind: 'connect', error: err, timing });
    });

    if (body) {
      req.end(body);
    } else {
      req.end();
    }

    // Logged after the request is handed to the socket, so debug logging never
    // delays the send.
    if (isDebug()) {
      logRequest({
        method, url,
        connectHost: options.hostname,
        connectPort: options.port,
        headers: options.headers, body,
      });
    }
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
 * round. For each attempt, print the real TTD HTTP status and raw response body.
 * Timeouts / connection failures are labelled as such (they have no response).
 * No interpretation or "overloaded" guessing.
 *
 * @param {Array<{success:boolean, reason:string, status:number|null, body:string|null, elapsedMs:number|null}>} outcomes
 * @param {number} perRequestTimeout  seconds
 * @returns {string}
 */
function _formatContinueFailure(outcomes, perRequestTimeout) {
  const MAX_BODY = 2000; // cap each body so the message stays readable
  const MAX_HTML_TEXT = 160; // an HTML error page is shown as one short line
  // TTD's gateway answers with a full HTML error page. Show only its visible
  // text, shortened, and merge identical pages from consecutive attempts into one
  // line ("attempts 1-3: HTTP 502 after 20-25 ms") instead of repeating it.
  const looksLikeHtml = (text) => /<\s*(!doctype|html|body)\b/i.test(text);
  const entries = []; // built in attempt order
  outcomes.forEach((o, i) => {
    const n = i + 1;
    if (!o) {
      entries.push({ text: `  attempt ${n}: no outcome recorded` });
      return;
    }
    const ms = (o.elapsedMs === null || o.elapsedMs === undefined) ? '' : ` after ${o.elapsedMs} ms`;
    if (o.status === null || o.status === undefined) {
      // No server response (timeout / connection failure).
      entries.push({ text: `  attempt ${n}: NO RESPONSE (${o.reason})${ms}` });
      return;
    }
    const raw = (o.body === null || o.body === undefined) ? '' : o.body;
    if (looksLikeHtml(raw)) {
      const visible = htmlToText(raw);
      const summary =
        '(HTML error page) ' +
        (visible.length > MAX_HTML_TEXT ? visible.slice(0, MAX_HTML_TEXT) + '...' : visible);
      const key = `${o.status}|${summary}`;
      const last = entries[entries.length - 1];
      if (last && last.key === key) {
        last.ns.push(n);
        if (typeof o.elapsedMs === 'number') last.ms.push(o.elapsedMs);
        return;
      }
      entries.push({
        key,
        status: o.status,
        summary,
        ns: [n],
        ms: typeof o.elapsedMs === 'number' ? [o.elapsedMs] : [],
      });
      return;
    }
    let body = raw;
    if (body.length > MAX_BODY) body = body.slice(0, MAX_BODY) + `... [truncated, ${raw.length} bytes total]`;
    const bodyText = body.trim() ? body : '(empty body)';
    entries.push({ text: `  attempt ${n}: HTTP ${o.status}${ms} — TTD response: ${bodyText}` });
  });
  const lines = entries.map((e) => {
    if (e.text) return e.text;
    const who = e.ns.length === 1 ? `attempt ${e.ns[0]}` : `attempts ${e.ns[0]}-${e.ns[e.ns.length - 1]}`;
    const lo = e.ms.length ? Math.min(...e.ms) : null;
    const hi = e.ms.length ? Math.max(...e.ms) : null;
    const ms = lo === null ? '' : lo === hi ? ` after ${lo} ms` : ` after ${lo}-${hi} ms`;
    return `  ${who}: HTTP ${e.status}${ms} — TTD response: ${e.summary}`;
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
 * the release time.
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
 * off and retrying (slower / fewer requests) succeeds — and /dms/continue is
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
 * One short label for a /dms/continue attempt, for the per-attempt log line.
 * @param {{success:boolean, reason?:string, status:number|null, body:string|null}} o
 * @returns {string}
 */
/**
 * "Where the time went" for one request, for the run log. For a request that got
 * no reply, says how far it got instead (so a timeout is not a mystery).
 * @param {object|null|undefined} timing  from _request
 * @param {string} [reason]  failure kind ('timeout', 'connect', ...), when no reply
 * @returns {string} '' when there is nothing useful to say
 */
function _timingLine(timing, reason = '') {
  if (!timing) return '';
  const base = formatTiming(timing);
  if (timing.stage === 'done') return base;
  const how = {
    queued: 'no connection was available',
    connecting: 'still opening the connection',
    sent: 'request was sent, TTD had not started replying',
    receiving: 'TTD started replying but the reply did not finish',
  }[timing.stage];
  if (!how) return base;
  return `${reason || 'no reply'}: ${how}${base ? `; ${base}` : ''}`;
}

function _attemptResult(o) {
  if (!o) return 'no outcome';
  if (o.success) return 'SUCCESS (nonce received)';
  if (o.status === null || o.status === undefined) return `NO RESPONSE (${o.reason || 'error'})`;
  if (_isTooManyHitsBody(o.body)) return `HTTP ${o.status} Too many hits`;
  if (_isBookingNotOpenYet(o.status, o.body)) return `HTTP ${o.status} booking not open yet`;
  let text = htmlToText(o.body || '').trim();
  if (text.length > 120) text = text.slice(0, 120) + '...';
  return `HTTP ${o.status}${text ? ` ${text}` : ''}`;
}

/**
 * True when a failed /dms/continue outcome is HTTP 401 or HTTP 403 (other than
 * the "booking opens at" / "try again later" message, which is classified under
 * `notOpen`). Still treated as retryable until the retry deadline rather than
 * aborting remaining attempts.
 *
 * @param {{status:number|null, body:string|null}} o  a failed attempt outcome
 * @returns {boolean}
 */
function _isAuthRejectionOutcome(o) {
  if (!o) return false;
  const { status, body } = o;
  if (status === 401) return true;
  if (status === 403) return !_isBookingNotOpenYet(status, body);
  return false;
}

/**
 * True when an HTTP status on /dms/continue is a transient gateway/edge error
 * (e.g. HTTP 502 during release spikes). /dms/continue only issues a nonce and
 * does not book, so retrying after brief backoff is safe.
 *
 * @param {number|null|undefined} status
 * @returns {boolean}
 */
function _isTransientGatewayStatus(status) {
  return status === 502 || status === 503 || status === 504;
}

/**
 * True when a /dms/continue attempt failed with a transient transport error
 * (socket timeout or connection drop/refusal), excluding local 'aborted'
 * cancellations caused by another winning/rate-limited attempt.
 *
 * @param {{status?:number|null, reason?:string|null}|null|undefined} o
 * @returns {boolean}
 */
function _isTransientNetworkOutcome(o) {
  if (!o || (o.status !== null && o.status !== undefined)) return false;
  return o.reason === 'timeout' || o.reason === 'connect';
}

/**
 * Should a whole failed round be retried? Yes when at least one outcome is a
 * retryable signal: booking-not-open-yet, Too-many-hits, transient 502/503/504
 * gateway error, HTTP 401/403, or socket timeout/connect failure. A round of
 * only cancelled/neutral failures is not retried.
 *
 * @param {Array<{status:number|null, body:string|null, reason?:string|null}>} outcomes
 * @returns {{ retry: boolean, rateLimited: boolean, notOpen: boolean, gatewayError: boolean, networkError: boolean }}
 */
function _classifyContinueFailure(outcomes) {
  let anyNotOpen = false;
  let anyRateLimited = false;
  let anyGatewayError = false;
  let anyNetworkError = false;
  let anyAuthRejection = false;
  for (const o of outcomes || []) {
    if (o && _isBookingNotOpenYet(o.status, o.body)) anyNotOpen = true;
    if (o && _isTooManyHitsBody(o.body)) anyRateLimited = true;
    if (o && _isTransientGatewayStatus(o.status)) anyGatewayError = true;
    if (_isTransientNetworkOutcome(o)) anyNetworkError = true;
    if (_isAuthRejectionOutcome(o)) anyAuthRejection = true;
  }
  return {
    retry: anyNotOpen || anyRateLimited || anyGatewayError || anyNetworkError || anyAuthRejection,
    rateLimited: anyRateLimited,
    notOpen: anyNotOpen,
    gatewayError: anyGatewayError,
    networkError: anyNetworkError,
  };
}

const CONTINUE_RETRY_SLEEP_MS = 200;       // gap after transient 403/502/timeout
const CONTINUE_RATE_LIMIT_SLEEP_MS = 500;  // longer backoff after "Too many hits"

/**
 * Shared retry classification, backoff sleep duration, and log reason for
 * both parallel rounds and sequential /dms/continue retries.
 *
 * @param {Array<{status:number|null, body:string|null, reason?:string|null}>} outcomes
 * @returns {{ retry: boolean, rateLimited: boolean, notOpen: boolean, gatewayError: boolean, networkError: boolean, sleepMs: number, why: string }}
 */
function _continueRetryDecision(outcomes) {
  const cls = _classifyContinueFailure(outcomes);
  const authOutcome = (outcomes || []).find(_isAuthRejectionOutcome);
  const sleepMs = cls.rateLimited ? CONTINUE_RATE_LIMIT_SLEEP_MS : CONTINUE_RETRY_SLEEP_MS;
  const why = cls.rateLimited
    ? `TTD rate limit ("Too many hits"); backing off ${sleepMs} ms`
    : cls.notOpen
      ? `TTD says booking not open yet; retrying in ${sleepMs} ms`
      : cls.gatewayError
        ? `TTD gateway error (HTTP 502/503/504); retrying in ${sleepMs} ms`
        : cls.networkError
          ? `network error/timeout on /dms/continue; retrying in ${sleepMs} ms`
          : authOutcome
            ? `TTD returned HTTP ${authOutcome.status} on /dms/continue; retrying in ${sleepMs} ms`
            : `network error/timeout on /dms/continue; retrying in ${sleepMs} ms`;
  return { ...cls, sleepMs, why };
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
    /** Epoch ms when the current token was authenticated/refreshed. */
    this.sessionStartedAt = Date.now();
    /** Server-reported session timeout in seconds (e.g. timeOutPeriod=1200). */
    this.sessionTimeoutSec = null;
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
  /**
   * Dispatch a single API call; non-booking 502/503/504 and transient
   * timeout/connect failures are retried with exponential backoff.
   * @param {string} method
   * @param {string} path      Must start with /common/, /dms/, /eDonation/, or /wlpgpayment/
   * @param {*} [body]         JSON-serialisable object, or null/undefined
   * @param {string|null} [nonce]
   * @param {{ timeout?: number, noRetry?: boolean }} [opts]
   * @returns {Promise<*>}     Parsed JSON body, or null
   */
  call(method, path, body = null, nonce = null, opts = {}) {
    return this._callAttempt(method, path, body, nonce, 0, opts);
  }

  /**
   * Pre-establish `count` pooled TLS connections in parallel so the release-time
   * snapshot, every /dms/continue request and the booking POST all start on an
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
      'User-Agent': USER_AGENT,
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
   * that wins (message === 'SUCCESS' with a non-empty paymentNonce). Same
   * behaviour as the auto-js-user branch:
   *
   *  - One round sends all `count` requests at once. The first SUCCESS wins and
   *    the others are cancelled on the wire.
   *  - If `retryDeadline` (server-clock Unix seconds) and `serverNow()` are
   *    given, a failed round is raced again while the deadline has not passed,
   *    provided nothing was fatal and at least one answer was transient
   *    ("booking not open yet" 403 or "Too many hits"). The gap between rounds
   *    is 200 ms, or 500 ms after "Too many hits".
   *  - A genuine session rejection, or a round of only timeouts/connection
   *    failures, is not retried.
   *
   * @param {{ count?: number, perRequestTimeout?: number, retryDeadline?: number|null, serverNow?: (() => number)|null, parallel?: boolean, spreadFrom?: number|null, spreadTo?: number|null }} opts
   * @returns {Promise<object>}  Winning /dms/continue JSON response
   */
  async continueNonceRace({
    count = 3,
    perRequestTimeout = 30,
    retryDeadline = null,
    serverNow = null,
    parallel = true,
    spreadFrom = null,
    spreadTo = null,
  } = {}) {
    if (!parallel) {
      return this._continueSequential({ count, perRequestTimeout, retryDeadline, spreadFrom, spreadTo, serverNow });
    }
    count = Math.max(1, Math.trunc(count));
    const canRetry =
      typeof retryDeadline === 'number' &&
      Number.isFinite(retryDeadline) &&
      typeof serverNow === 'function';

    let attemptNo = 0;
    while (true) {
      attemptNo += 1;
      const outcome = await this._continueRound({ count, perRequestTimeout, round: attemptNo });
      if (outcome.won) return outcome.data;

      const { retry, sleepMs, why } = _continueRetryDecision(outcome.outcomes);

      if (canRetry && retry && serverNow() < retryDeadline) {
        const remain = (retryDeadline - serverNow()).toFixed(1);
        step(
          `/dms/continue round ${attemptNo}: ${why} (${remain}s before the retry deadline).`
        );
        await new Promise((r) => setTimeout(r, sleepMs));
        continue;
      }

      if (canRetry && retry) {
        throw new BookingError(
          `/dms/continue could not obtain a nonce within the retry window ` +
            `after ${attemptNo} round(s) (deadline passed). No booking sent. ` +
            `Last TTD responses:\n${_formatContinueFailure(outcome.outcomes, perRequestTimeout)}`
        );
      }
      throw new BookingError(_formatContinueFailure(outcome.outcomes, perRequestTimeout));
    }
  }

  /**
   * Sequential mode: send /dms/continue requests ONE AT A TIME and return the
   * first SUCCESS. The initial `count` attempts are spaced evenly across
   * `[spreadFrom, spreadTo]` when given; if `retryDeadline` and `serverNow`
   * are supplied and all `count` attempts fail with a retryable error
   * (502/503/504, timeout/connect, "booking opens at...", "Too many hits", or
   * HTTP 401/403), single sequential retries continue until `retryDeadline`.
   * @private
   */
  async _continueSequential({ count, perRequestTimeout, retryDeadline = null, spreadFrom, spreadTo, serverNow }) {
    count = Math.max(1, Math.trunc(count));
    const canRetry =
      typeof retryDeadline === 'number' &&
      Number.isFinite(retryDeadline) &&
      typeof serverNow === 'function';
    const scheduled =
      count > 1 &&
      typeof serverNow === 'function' &&
      Number.isFinite(spreadFrom) &&
      Number.isFinite(spreadTo);
    const gapMs = scheduled ? Math.max(0, ((spreadTo - spreadFrom) / (count - 1)) * 1000) : 0;
    step(
      `Sending /dms/continue one at a time: ${count} attempt${count === 1 ? '' : 's'}` +
        (scheduled ? `, one every ${Math.round(gapMs)} ms` : ', back to back') +
        ` (per-request timeout ${perRequestTimeout}s)` +
        (canRetry ? ', retrying transient failures until deadline.' : ', no retry rounds.')
    );
    const outcomes = [];
    let notBefore = 0; // earliest local time (ms) the next attempt may go out
    let deadlinePassed = false;
    for (let idx = 0; ; idx += 1) {
      let waitMs = notBefore - Date.now();
      if (scheduled && idx < count) {
        const slotMs = (spreadFrom + (idx * (spreadTo - spreadFrom)) / (count - 1) - serverNow()) * 1000;
        waitMs = Math.max(waitMs, slotMs);
      }
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      const sentAt = istTime();
      const outcome = await this._continueAttempt(perRequestTimeout);
      outcomes.push(outcome);
      ok(
        `/dms/continue attempt ${idx + 1}: sent ${sentAt}, reply ${istTime()}` +
          (Number.isFinite(outcome.elapsedMs) ? ` (${outcome.elapsedMs} ms)` : '') +
          ` — ${_attemptResult(outcome)}`
      );
      const where = _timingLine(outcome.timing, outcome.reason);
      if (where) ok(`  where the time went: ${where}`);
      if (outcome.success) {
        step(`/dms/continue attempt ${idx + 1} succeeded in ${outcome.elapsedMs} ms.`);
        return outcome.data;
      }
      if (idx + 1 < count) {
        if (_isTooManyHitsBody(outcome.body)) {
          step(`/dms/continue attempt ${idx + 1}: TTD rate limit ("Too many hits"); pausing ${CONTINUE_RATE_LIMIT_SLEEP_MS} ms.`);
          notBefore = Date.now() + CONTINUE_RATE_LIMIT_SLEEP_MS;
        }
        continue;
      }
      if (!canRetry) break;
      const decision = _continueRetryDecision([outcome]);
      if (!decision.retry) break;
      if (serverNow() >= retryDeadline) {
        deadlinePassed = true;
        break;
      }
      const remain = (retryDeadline - serverNow()).toFixed(1);
      step(`/dms/continue attempt ${idx + 1}: ${decision.why} (${remain}s before the retry deadline).`);
      notBefore = Date.now() + decision.sleepMs;
    }
    if (deadlinePassed) {
      throw new BookingError(
        `/dms/continue could not obtain a nonce within the retry window ` +
          `after ${outcomes.length} attempt(s) (deadline passed). No booking sent. ` +
          `Last TTD responses:\n${_formatContinueFailure(outcomes, perRequestTimeout)}`
      );
    }
    throw new BookingError(_formatContinueFailure(outcomes, perRequestTimeout));
  }

  /**
   * One round: send all `count` /dms/continue requests at the same moment and
   * take the first SUCCESS. A winner or a "Too many hits" answer
   * cancels the requests still waiting. Resolves to { won: true, data } or
   * { won: false, outcomes } with every attempt's exact outcome.
   * @private
   */
  async _continueRound({ count, perRequestTimeout, round = 1 }) {
    const controllers = Array.from({ length: count }, () => new AbortController());
    const outcomes = new Array(count); // by attempt number, for the failure report
    let winner = null;
    let cancelReason = '';
    const cancelOthers = (exceptIdx, why) => {
      if (!cancelReason) cancelReason = why;
      controllers.forEach((c, i) => {
        if (i !== exceptIdx && !c.signal.aborted) c.abort();
      });
    };
    stepDetail(
      `Racing ${count} concurrent /dms/continue requests` +
        (round > 1 ? ` (round ${round})` : '') +
        ` (per-request timeout ${perRequestTimeout}s)...`
    );
    const sentAt = istTime();
    // Resolves the moment one attempt wins, so the booking is sent without
    // waiting for the cancelled requests to finish closing.
    let announceWin;
    const won = new Promise((resolve) => { announceWin = resolve; });
    const allDone = Promise.all(
      controllers.map(async (c, idx) => {
        const outcome = await this._continueAttempt(perRequestTimeout, c.signal);
        if (outcome.reason === 'aborted') {
          // Cancelled on purpose (see cancelOthers): kept for the report, not logged one by one.
          outcomes[idx] = { ...outcome, reason: `cancelled: ${cancelReason || 'another attempt finished'}` };
          return;
        }
        outcomes[idx] = outcome;
        const late = outcome.success && winner !== null;
        ok(
          `/dms/continue attempt ${idx + 1} of ${count}` + (round > 1 ? ` (round ${round})` : '') +
            `: sent ${sentAt}, reply ${istTime()}` +
            (Number.isFinite(outcome.elapsedMs) ? ` (${outcome.elapsedMs} ms)` : '') +
            ` — ${_attemptResult(outcome)}` +
            (late ? ' (not used: another attempt won first)' : '')
        );
        const where = _timingLine(outcome.timing, outcome.reason);
        if (where) ok(`  where the time went: ${where}`);
        if (outcome.success) {
          if (winner === null) {
            winner = outcome;
            cancelOthers(idx, 'another attempt won');
            announceWin();
          }
          return;
        }
        if (_isTooManyHitsBody(outcome.body)) {
          step(`/dms/continue attempt ${idx + 1}: TTD rate limit ("Too many hits"); cancelling the other requests.`);
          cancelOthers(idx, 'TTD rate limit');
        }
      })
    );
    await Promise.race([won, allDone]);
    if (winner) {
      // The cancelled requests finish closing in the background.
      allDone.catch(() => {});
      // Not finished yet (still closing) or already recorded as cancelled.
      const cancelled = Array.from(outcomes, (o) => o === undefined || /^cancelled/.test(o.reason || ''))
        .filter(Boolean).length;
      stepDetail(
        `/dms/continue won in ${winner.elapsedMs} ms; ${cancelled} other request${cancelled === 1 ? '' : 's'} cancelled.`
      );
      return { won: true, data: winner.data };
    }
    await allDone;
    return { won: false, outcomes };
  }

  /**
   * Send ONE POST /dms/continue and wait for its answer.
   * Returns { success: true, data, elapsedMs } or { success: false, reason,
   * status, body, elapsedMs } with the exact TTD status and body when there was
   * a response.
   * @private
   */
  async _continueAttempt(perRequestTimeout, signal = null) {
    const headers = {
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      Origin: BASE,
      Referer: BASE + '/',
      'ttd-auth-token': this.token,
      'User-Agent': USER_AGENT,
      'Cache-Control': 'no-cache, no-store, max-age=0',
      Pragma: 'no-cache',
    };
    const url = `${BASE}/dms/continue`;
    const start = Date.now();
    let res;
    try {
      res = await _request('POST', url, headers, null, perRequestTimeout * 1000, signal);
    } catch (err) {
      // No server response: timeout, connection failure, or cancelled (parallel mode).
      const kind = err && err.kind ? err.kind : 'error';
      return {
        success: false, reason: kind, status: null, body: null,
        elapsedMs: Date.now() - start, timing: err && err.timing ? err.timing : null,
      };
    }
    // Exact TTD response: HTTP status and raw body, kept verbatim.
    const rawBody = res.body.toString('utf8');
    const elapsedMs = Date.now() - start;
    const timing = res.timing || null;
    let data;
    try {
      data = rawBody.trim() ? JSON.parse(rawBody) : null;
    } catch {
      return { success: false, reason: 'json-parse-error', status: res.status, body: rawBody, elapsedMs, timing };
    }
    const nonce = data && typeof data === 'object' ? data.paymentNonce : null;
    if (
      data &&
      typeof data === 'object' &&
      data.message === 'SUCCESS' &&
      typeof nonce === 'string' &&
      nonce
    ) {
      // When the nonce arrived, for the "Booking POST sent N ms after the
      // nonce" line. The latest success wins; only the first is used.
      if (this.nonceReceivedAt === undefined || this.nonceReceivedAt === null) {
        this.nonceReceivedAt = performance.now();
      }
      return { success: true, data, elapsedMs, timing };
    }
    if (_isTooManyHitsBody(rawBody)) {
      return { success: false, reason: 'rate-limited (Too many hits)', status: res.status, body: rawBody, elapsedMs, timing };
    }
    return { success: false, reason: 'no usable nonce', status: res.status, body: rawBody, elapsedMs, timing };
  }

  /**
   * Internal: make one attempt, retrying on eligible non-booking errors.
   * @private
   */
  async _callAttempt(method, path, body, nonce, attempt, opts = {}) {
    if (
      !path.startsWith('/common/') &&
      !path.startsWith('/dms/') &&
      !path.startsWith('/eDonation/') &&
      !path.startsWith('/wlpgpayment/') &&
      // Calls the TTD website itself makes (seen in a browser capture).
      path !== '/user/getUserContext' &&
      path !== '/content/Timer.json'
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
      'User-Agent': USER_AGENT,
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
    const timeoutSec =
      opts && typeof opts.timeout === 'number' && Number.isFinite(opts.timeout) && opts.timeout > 0
        ? opts.timeout
        : this.timeout;
    const allowRetry = !(opts && opts.noRetry);

    let url = BASE + path;
    if (method.toUpperCase() === 'GET') {
      // Cache-busting query param for GETs, matching the Python port.
      url += (path.includes('?') ? '&' : '?') + '_=' + Date.now();
    }

    const t0 = Date.now() / 1000;
    // The request is written to the socket inside _request before it returns;
    // the progress line comes after, so logging never delays the send.
    const pending = _request(method, url, headers, payload, timeoutSec * 1000);
    if (traceTiming) {
      stepDetail(`Starting ${method.toUpperCase()} ${path} (attempt ${attempt + 1}; local IST)...`);
    }
    let res;
    try {
      res = await pending;
    } catch (err) {
      // timeout or connect error
      const elapsed = (Date.now() / 1000 - t0) * 1000;
      if (traceTiming) {
        step(
          `${method.toUpperCase()} ${path} (attempt ${attempt + 1}): ` +
            `request/response failed (${err.kind}); elapsed ${elapsed.toFixed(1)} ms (local IST).`
        );
        const where = _timingLine(err && err.timing, err && err.kind);
        if (where) step(`  where the time went: ${where}`);
      }
      if (booking) {
        throw new UncertainResult(
          'Booking result is unknown. Check TTD transaction history before retrying.'
        );
      }
      if (!traceTiming) {
        const detailMsg = err && err.error && err.error.message ? `: ${err.error.message}` : '';
        step(
          `${method.toUpperCase()} ${path}: request failed (${err && err.kind}${detailMsg}); ` +
            `elapsed ${elapsed.toFixed(1)} ms.`
        );
      }
      if (allowRetry && attempt < this.retryAttempts - 1) {
        const delay = this.retryDelayMs * Math.pow(this.retryBackoff, attempt);
        ok(
          `${err && err.kind ? err.kind : 'connection error'} on ${path} ` +
            `(attempt ${attempt + 1}/${this.retryAttempts}); retrying in ${delay.toFixed(0)} ms...`
        );
        await new Promise((r) => setTimeout(r, delay));
        return this._callAttempt(method, path, body, nonce, attempt + 1, opts);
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
      const where = _timingLine(res.timing);
      if (where) stepDetail(`  where the time went: ${where}`);
    }

    // ---------- Non-2xx status handling ----------
    if (status < 200 || status >= 300) {
      if (booking) {
        // Read the TTD response body so the real reason (e.g. quota exceeded,
        // booking closed) is surfaced instead of a bare HTTP status.
        let raw = '';
        try { raw = res.body ? res.body.toString('utf8') : ''; } catch { raw = ''; }
        const elapsedMs = (t1 - t0) * 1000;

        // A fast HTML 502/503/504 is TTD's front end handing back a stored
        // page. The booking application never saw this POST, so resending the
        // same nonce cannot create a second order. Anything slower, or a JSON
        // body, may have been processed and is left uncertain below.
        if (frontDidNotForward(status, elapsedMs, raw)) {
          const resends = Number.isFinite(this.bookingFrontResends)
            ? this.bookingFrontResends
            : BOOKING_FRONT_RESENDS;
          const gap = Number.isFinite(this.bookingFrontGapMs)
            ? this.bookingFrontGapMs
            : BOOKING_FRONT_GAP_MS;
          if (attempt < resends) {
            ok(
              `Booking POST was not forwarded (HTTP ${status} HTML page in ${elapsedMs.toFixed(0)} ms). ` +
                `Resending the same request in ${gap} ms (${attempt + 1} of ${resends}).`
            );
            if (gap > 0) await new Promise((r) => setTimeout(r, gap));
            return this._callAttempt(method, path, body, nonce, attempt + 1, opts);
          }
          throw new FrontNotForwarded(
            `Booking POST was not forwarded by TTD's front end ` +
              `(HTTP ${status} HTML page in under ${BOOKING_FRONT_MAX_MS} ms, ${attempt + 1} times). ` +
              'No order was created.'
          );
        }

        let bodyText = '';
        try { bodyText = htmlToText(raw.trim()); } catch { bodyText = ''; }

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
        // TTD's front end returns an HTML error page (not a JSON session error)
        // when it blocks a request itself; say so instead of blaming the login.
        let raw = '';
        try { raw = res.body ? res.body.toString('utf8') : ''; } catch { raw = ''; }
        if (/<\s*(!doctype|html)\b/i.test(raw)) {
          const text = raw
            .replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, ' ')
            .replace(/<[^>]*>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 200);
          throw new BookingError(
            `TTD front end refused ${path} with HTTP ${status} (HTML error page, not a session error). ` +
              `TTD response: ${text || '(no text)'}`
          );
        }
        throw new BookingError(
          'Session rejected. Complete official login/CAPTCHA again; supply the fresh token.'
        );
      }

      // Non-booking: transient gateway error — retry with backoff.
      if (allowRetry && (status === 502 || status === 503 || status === 504) && attempt < this.retryAttempts - 1) {
        const delay = this.retryDelayMs * Math.pow(this.retryBackoff, attempt);
        ok(
          `HTTP ${status} on ${path} (attempt ${attempt + 1}/${this.retryAttempts}); ` +
            `retrying in ${delay.toFixed(0)} ms...`
        );
        await new Promise((r) => setTimeout(r, delay));
        return this._callAttempt(method, path, body, nonce, attempt + 1, opts);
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
export { _formatContinueFailure, _classifyContinueFailure };

// Export the shared keep-alive agent so pre-warming, shutdown, and tests all
// reference the exact same instance both request call sites use.
export { bookingAgent };
