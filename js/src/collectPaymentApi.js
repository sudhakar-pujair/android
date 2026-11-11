/**
 * Capture booking/checkout traffic, observe a manual checkout, or analyse HAR
 * offline.
 *
 * Port of collect_payment_api.py for the Node.js ESM target.
 *
 * Key invariants preserved from the design/Python source:
 *  - MUST-FIX #1: response_record key insertion order is:
 *      status -> response_content_type -> response_body_fields
 *      -> redirect_to (only if Location present) -> updated_at
 *    redirect_to is ALWAYS inserted BEFORE updated_at.
 *  - safe_url control-char threshold: ord < 32 (strictly less than 32).
 *  - checkout_url uses <= 32 (different — kept in iciciPayment.js).
 *  - source in events: 'node' for engine requests, 'browser' for Playwright.
 *  - Atomic save: temp file + fsync + renameSync.
 *  - ISO-8601 timestamps with +00:00 suffix padded to 6 fractional digits.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { URL } from 'node:url';
import { fileOnly } from './log.js';

const MAX_BODY = 1_000_000;
const MAX_EVENTS = 2000;
const STATIC = /\.(js|css|png|jpe?g|svg|gif|ico|woff2?|map)(?:$)/i;

// ---------------------------------------------------------------------------
// Timestamp helpers
// ---------------------------------------------------------------------------

/**
 * Return an ISO-8601 timestamp with +00:00 suffix, padded to 6 fractional
 * digits (microseconds). Example: "2024-01-15T09:30:00.123456+00:00"
 * @returns {string}
 */
function nowIso() {
  const d = new Date();
  // toISOString() gives "2024-01-15T09:30:00.123Z" — rewrite the suffix.
  const base = d.toISOString().replace('Z', '');
  // base ends with ".mmm"; pad to 6 fractional digits.
  const dotIdx = base.lastIndexOf('.');
  const fracPart = (base.slice(dotIdx + 1) + '000').slice(0, 6);
  return base.slice(0, dotIdx + 1) + fracPart + '+00:00';
}

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------

/**
 * Drop query/fragment and mask likely identifiers in path segments.
 * Control-char threshold: charCode < 32 (strictly less than 32).
 *
 * @param {string} raw
 * @returns {string}
 */
export function safe_url(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      return '[non-http URL omitted]';
    }
    const segments = [];
    for (const segment of url.pathname.split('/')) {
      let decoded;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        decoded = segment;
      }
      const prevSegment = segments.length > 0 ? segments[segments.length - 1] : null;
      const sensitive =
        (prevSegment === 'getUserDetail') ||
        Array.from(decoded).some((c) => c.charCodeAt(0) < 32) ||
        decoded.includes('@') ||
        decoded.length > 60 ||
        /\d{6,}/.test(decoded) ||
        /^[a-fA-F0-9-]{24,}$/.test(decoded);
      segments.push(sensitive ? '[id]' : segment);
    }
    const port = url.port ? `:${url.port}` : '';
    return `${url.protocol}//${url.hostname}${port}` + segments.join('/');
  } catch {
    return '[invalid URL omitted]';
  }
}

// ---------------------------------------------------------------------------
// Body-shape helpers
// ---------------------------------------------------------------------------

/**
 * Recursively shape a parsed JSON value: keep structure/keys, redact scalars.
 * @param {*} value
 * @param {number} [depth]
 * @returns {*}
 */
export function shape(value, depth = 0) {
  if (depth > 10) return '[depth limit]';
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const result = {};
    const keys = Object.keys(value).slice(0, 100);
    for (const k of keys) {
      result[String(k).slice(0, 120)] = shape(value[k], depth + 1);
    }
    return result;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 3).map((v) => shape(v, depth + 1));
  }
  return '[redacted]';
}

/**
 * Parse and shape a request/response body for capture.
 * @param {string|null} text
 * @param {string} contentType
 * @returns {*}
 */
export function body_shape(text, contentType) {
  if (!text) return null;
  if (text.length > MAX_BODY) return '[body too large; omitted]';

  // Try JSON first.
  try {
    return shape(JSON.parse(text));
  } catch {
    // fall through
  }

  // Try application/x-www-form-urlencoded.
  if (contentType.toLowerCase().includes('application/x-www-form-urlencoded')) {
    try {
      const params = new URLSearchParams(text);
      let count = 0;
      const result = {};
      for (const [key] of params.entries()) {
        if (count >= 1000) break; // max_num_fields=1000
        result[key.slice(0, 120)] = '[redacted]';
        count++;
      }
      return result;
    } catch {
      // fall through
    }
  }

  return '[non-JSON/form body omitted]';
}

// ---------------------------------------------------------------------------
// Capture record builders
// ---------------------------------------------------------------------------

/**
 * Build the initial request record row.
 * Key order: sequence, url, method, resource_type, status(null),
 *   request_header_names, request_content_type, request_body_fields,
 *   source, started_at.
 *
 * source and started_at are not set here — caller sets them after.
 *
 * @param {string} url
 * @param {string} method
 * @param {string} resourceType
 * @param {Record<string,string>} headers  already lower-cased
 * @param {string|null} body
 * @param {number} sequence
 * @returns {object}
 */
export function request_record(url, method, resourceType, headers, body, sequence) {
  return {
    sequence,
    url: safe_url(url),
    method,
    resource_type: resourceType,
    status: null,
    request_header_names: Object.keys(headers).sort(),
    request_content_type: (headers['content-type'] || '').split(';')[0],
    request_body_fields: body_shape(body, headers['content-type'] || ''),
  };
}

/**
 * Mutate `row` in place with response data.
 *
 * MUST-FIX #1: key insertion order is MANDATORY:
 *   row.status
 *   row.response_content_type
 *   row.response_body_fields
 *   IF headersObj.location THEN row.redirect_to = safe_url(...)  <- BEFORE updated_at
 *   row.updated_at
 *
 * @param {object} row           The request record to mutate
 * @param {number} status        HTTP status code
 * @param {Record<string,string>} headersObj  already lower-cased response headers
 * @param {string|null} [body]
 * @param {string} [baseUrl]
 */
export function response_record(row, status, headersObj, body = null, baseUrl = '') {
  row.status = status;
  row.response_content_type = (headersObj['content-type'] || '').split(';')[0];
  row.response_body_fields = body_shape(body, headersObj['content-type'] || '');

  // MUST-FIX #1: redirect_to is inserted BEFORE updated_at in all code paths.
  if (headersObj.location) {
    const base = baseUrl || row.url;
    let resolved;
    try {
      resolved = new URL(headersObj.location, base).href;
    } catch {
      resolved = headersObj.location;
    }
    row.redirect_to = safe_url(resolved);
  }

  row.updated_at = nowIso();
}

// ---------------------------------------------------------------------------
// Candidate/HAR helpers
// ---------------------------------------------------------------------------

/**
 * True if the URL and resource type should be captured.
 * @param {string} url
 * @param {string} resourceType
 * @returns {boolean}
 */
export function wanted(url, resourceType) {
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      ['xhr', 'fetch', 'document', 'other', ''].includes(resourceType) &&
      !STATIC.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

/**
 * Identify candidate payment-related events in a capture.
 * @param {object[]} events
 * @returns {object[]}
 */
export function candidates(events) {
  const result = [];
  for (const event of events) {
    let parsed;
    try {
      parsed = new URL(event.url);
    } catch {
      continue;
    }
    const text = (parsed.pathname + ' ' + JSON.stringify(event.response_body_fields || null)).toLowerCase();
    const reasons = [];
    if (/payment|checkout|gateway|txntoken|merchant/.test(text)) {
      reasons.push('payment-related path or response field');
    }
    if (/paytm|razorpay|billdesk|ccavenue/.test(parsed.hostname || '')) {
      reasons.push('gateway hostname');
    }
    if (event.redirect_to) {
      reasons.push('HTTP redirect');
    }
    if (reasons.length > 0) {
      result.push({
        sequence: event.sequence,
        method: event.method,
        url: event.url,
        status: event.status,
        reasons,
      });
    }
  }
  return result;
}

/**
 * Build a top-level capture report object.
 * @param {object[]} events
 * @param {string} source
 * @param {boolean} [truncated]
 * @returns {object}
 */
function report_data(events, source, truncated = false) {
  return {
    created_at: nowIso(),
    source,
    note: 'Candidates are hints, not verified payment APIs. HTTP 200 is not payment confirmation.',
    privacy:
      'Payload scalar values, header values, URL queries and fragments omitted. ' +
      'Paths and field names may still contain identifiers; review before sharing.',
    truncated,
    candidates: candidates(events),
    events,
  };
}

// ---------------------------------------------------------------------------
// RunCapture
// ---------------------------------------------------------------------------

/**
 * One redacted capture report spanning Node.js transport and checkout context.
 */
export class RunCapture {
  /**
   * @param {string} capturePath  Absolute path for the output file
   */
  constructor(capturePath) {
    this.path = capturePath;
    this.events = [];
    this.truncated = false;
    this.capture_errors = 0;

    // Reserve the output file before any API request; never overwrite another.
    const fd = fs.openSync(this.path, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    const stream = fs.createWriteStream(null, { fd });
    const placeholder = JSON.stringify({
      source: 'booking-run',
      capture_state: 'recording',
      events: [],
    });
    stream.end(placeholder);
  }

  /**
   * Wrap a function call so observability never crashes a booking.
   * @template T
   * @param {(...args: any[]) => T} func
   * @param  {...any} args
   * @returns {T|null}
   */
  safely(func, ...args) {
    try {
      return func.call(this, ...args);
    } catch {
      this.capture_errors += 1;
      return null;
    }
  }

  /**
   * Record the start of a request. Returns the row, or null if the capture is full.
   * @param {string} url
   * @param {string} method
   * @param {string} resourceType
   * @param {Record<string,string>} headers
   * @param {string|Buffer|null} body
   * @param {string} source   'node' or 'browser'
   * @returns {object|null}
   */
  start(url, method, resourceType, headers, body, source) {
    if (this.events.length >= MAX_EVENTS) {
      this.truncated = true;
      return null;
    }
    // Normalise headers to lower-case keys.
    const lowerHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      lowerHeaders[k.toLowerCase()] = v;
    }
    // Decode body bytes if needed.
    let bodyText = body;
    if (Buffer.isBuffer(body)) {
      bodyText = body.length <= MAX_BODY ? body.toString('utf8') : 'x'.repeat(MAX_BODY + 1);
    }

    const row = request_record(url, method, resourceType, lowerHeaders, bodyText, this.events.length + 1);
    row.source = source;
    row.started_at = nowIso();
    this.events.push(row);
    return row;
  }

  /**
   * Fill in response fields on an existing row.
   * @param {object|null} row
   * @param {number} status
   * @param {Record<string,string>} headers
   * @param {string|Buffer|null} [body]
   */
  response(row, status, headers, body = null) {
    if (row === null) return;
    const lowerHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      lowerHeaders[k.toLowerCase()] = v;
    }
    let bodyText = body;
    if (Buffer.isBuffer(body)) {
      bodyText = body.length <= MAX_BODY ? body.toString('utf8') : 'x'.repeat(MAX_BODY + 1);
    }
    response_record(row, status, lowerHeaders, bodyText);
  }

  /**
   * Mark a row as failed/interrupted.
   * @param {object|null} row
   */
  failure(row) {
    if (row !== null) {
      row.capture_note = 'Request failed or was interrupted; outcome unverified.';
    }
  }

  /**
   * Atomically save the finished capture (temp + fsync + renameSync).
   */
  finish() {
    const report = report_data(this.events, 'booking-run', this.truncated);
    report.capture_state = 'finished';
    report.capture_errors = this.capture_errors;

    const dir = path.dirname(this.path);
    let tmpPath = null;
    try {
      // Write to a temp file in the same directory so rename is atomic.
      const tmp = path.join(dir, `.payment-api-capture-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
      tmpPath = tmp;
      const fd = fs.openSync(tmp, 'w', 0o600);
      const content = JSON.stringify(report, null, 2) + '\n';
      fs.writeSync(fd, content);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fs.renameSync(tmp, this.path);
      tmpPath = null; // rename succeeded — do not delete
    } finally {
      if (tmpPath !== null) {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      }
    }
    // An empty capture (no requests, no payment candidates) is just noise on the
    // console; it still goes to the booking log. Show it when it has content.
    const savedLine =
      `API capture saved: ${this.path} (${this.events.length} requests; ` +
      `${report.candidates.length} payment candidates).\n`;
    if (report.candidates.length > 0) {
      process.stdout.write(savedLine);
    } else {
      fileOnly(() => process.stdout.write(savedLine));
    }
  }
}

// ---------------------------------------------------------------------------
// BrowserCapture — thin Playwright-event wrapper
// ---------------------------------------------------------------------------

/**
 * Attach Playwright event listeners to a browser context and forward traffic
 * to a RunCapture instance.
 */
export class BrowserCapture {
  /**
   * @param {import('playwright').BrowserContext} context
   * @param {RunCapture} capture
   */
  constructor(context, capture) {
    this.capture = capture;
    this.pending = new Map();     // Playwright Request -> row
    this.authenticated = new Set();

    // Store the four bound handlers so they can be removed later via
    // detach(context) (mirrors Python BrowserCapture.detach). This keeps the
    // same four listeners/handlers registered as before — a non-behavioural
    // refactor that only makes them removable so they do not accumulate on a
    // reused attached/persistent context.
    const started      = (req) => capture.safely.call(capture, this.started.bind(this), req);
    const responded    = (res) => capture.safely.call(capture, this.responded.bind(this), res);
    const finished     = (req) => capture.safely.call(capture, this.finished.bind(this), req);
    const failed       = (req) => capture.safely.call(capture, this.failed.bind(this), req);
    this._listeners = [
      ['request', started],
      ['response', responded],
      ['requestfinished', finished],
      ['requestfailed', failed],
    ];
    for (const [event, handler] of this._listeners) {
      context.on(event, handler);
    }
  }

  /**
   * Remove the four context listeners registered in the constructor. Mirrors
   * Python BrowserCapture.detach: safe to call twice (each off() is wrapped in
   * try/catch and the list is cleared afterwards).
   * @param {import('playwright').BrowserContext} context
   */
  detach(context) {
    for (const [event, handler] of this._listeners) {
      try {
        context.off(event, handler);
      } catch {
        // best-effort removal; a second detach is a no-op
      }
    }
    this._listeners = [];
  }

  started(request) {
    if (this.pending.has(request) || !wanted(request.url(), request.resourceType())) return;
    const row = this.capture.start(
      request.url(),
      request.method(),
      request.resourceType(),
      request.headers(),
      request.postData(),
      'browser'
    );
    if (row !== null) {
      const prevRow = this.pending.get(request.redirectedFrom());
      if (prevRow !== undefined) {
        row.redirected_from_sequence = prevRow.sequence;
      }
      this.pending.set(request, row);
    }
  }

  responded(response) {
    const request = response.request();
    if (!this.authenticated.has(request)) {
      this.capture.response(
        this.pending.get(request) || null,
        response.status(),
        response.headers()
      );
    }
  }

  finished(request) {
    if (!this.pending.has(request) || this.authenticated.has(request)) return;
    const response = request.response();
    if (response === null) return;
    this.responded(response);
    const contentType = response.headers()['content-type'] || '';
    if (
      contentType.includes('json') ||
      contentType.includes('application/x-www-form-urlencoded')
    ) {
      const lenStr = response.headers()['content-length'] || '0';
      if (parseInt(lenStr, 10) <= MAX_BODY) {
        const body = response.body();
        this.capture.response(
          this.pending.get(request),
          response.status(),
          response.headers(),
          body
        );
      }
    }
  }

  failed(request) {
    this.capture.failure(this.pending.get(request) || null);
  }

  /**
   * Called by the checkout browser when route.fetch() is used for an
   * authenticated GET. Enriches the existing row rather than creating a second.
   */
  handoff(request, headers, response) {
    this.started(request);
    const row = this.pending.get(request);
    if (row !== undefined) {
      this.authenticated.add(request);
      row.request_header_names = Object.keys(headers).map((k) => k.toLowerCase()).sort();
      row.transport = 'authenticated-checkout-fetch';
      this.capture.response(row, response.status(), response.headers());
    }
  }
}

/**
 * Factory mirroring Python's capture_browser (minus the ACTIVE_CAPTURE
 * ContextVar — the capture is passed in explicitly here). Returns a
 * BrowserCapture bound to the context when `capture` is truthy, else null (so
 * no listeners are attached when capture is disabled).
 *
 * @param {import('playwright').BrowserContext} context
 * @param {RunCapture|null} capture
 * @returns {BrowserCapture|null}
 */
export function captureBrowser(context, capture) {
  return capture ? new BrowserCapture(context, capture) : null;
}

// ---------------------------------------------------------------------------
// HAR analysis
// ---------------------------------------------------------------------------

/**
 * Parse a HAR file and return [events, truncated].
 * @param {string} harPath  Absolute path to the HAR file
 * @returns {[object[], boolean]}
 */
export function analyze_har(harPath) {
  const raw = fs.readFileSync(harPath, 'utf8');
  // Strip BOM if present (utf-8-sig equivalent).
  const text = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  const data = JSON.parse(text);
  const entries = data?.log?.entries;
  if (!Array.isArray(entries)) {
    throw new Error('Expected a HAR object with log.entries');
  }

  const events = [];
  let truncated = false;

  for (const entry of entries) {
    const request = entry.request;
    const response = entry.response;
    const resourceType = entry._resourceType || '';
    if (!wanted(request.url, resourceType)) continue;
    if (events.length >= MAX_EVENTS) {
      truncated = true;
      break;
    }

    const reqHeaders = {};
    for (const h of request.headers || []) {
      reqHeaders[h.name.toLowerCase()] = h.value;
    }
    const post = request.postData || {};
    if (!reqHeaders['content-type'] && post.mimeType) {
      reqHeaders['content-type'] = post.mimeType;
    }

    const row = request_record(
      request.url,
      request.method,
      resourceType,
      reqHeaders,
      post.text || null,
      events.length + 1
    );

    if (!post.text && post.params) {
      row.request_body_fields = Object.fromEntries(
        post.params.map((p) => [p.name, '[redacted]'])
      );
    }

    const content = response.content || {};
    let body = content.text || '';
    if (content.encoding === 'base64') {
      try {
        if (body.length <= MAX_BODY) {
          body = Buffer.from(body, 'base64').toString('utf8');
        } else {
          body = '';
        }
      } catch {
        body = '';
      }
    }

    const resHeaders = {};
    for (const h of response.headers || []) {
      resHeaders[h.name.toLowerCase()] = h.value;
    }
    if (!resHeaders['content-type'] && content.mimeType) {
      resHeaders['content-type'] = content.mimeType;
    }
    if (response.redirectURL && !resHeaders['location']) {
      resHeaders['location'] = response.redirectURL;
    }

    response_record(row, response.status, resHeaders, body, request.url);
    events.push(row);
  }

  return [events, truncated];
}
