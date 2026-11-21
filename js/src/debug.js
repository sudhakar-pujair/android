/**
 * Network debug logging for the SRIVANI booking engine.
 *
 * When enabled, logs the raw HTTP exchange with the TTD destination server:
 * the request line, request headers (token redacted), and — most importantly —
 * the EXACT response the server returned: HTTP status, every response header
 * TTD sent (Server, Date, Set-Cookie, Content-Type, etc.), and the raw body.
 *
 * These logs are the server's own output, not this application's interpreted
 * step()/ok() narration. Lines are tagged:
 *   [NET  >>]  what we sent to the server
 *   [NET  <<]  what the server sent back (status, headers, body) — verbatim
 *   [NET  !!]  transport failures (timeout / connection error — no server reply)
 *
 * Enable with the --debug CLI flag or the DEBUG=1 environment variable.
 * Optionally tee to a file with --debug-file <path> (or DEBUG_FILE=<path>).
 *
 * Nothing here is emitted unless debug is enabled, so normal runs are unchanged.
 */

import fs from 'node:fs';
import path from 'node:path';
import { logRoot } from './log.js';
import { formatTiming } from './timing.js';
import { dnsCacheState } from './dns.js';

/** Hostname of a URL, or '' when it does not parse. */
function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/**
 * One "cache:" line for a response: TTD's cache status (x-cache-status), the
 * connection that carried it, and the DNS warm-up state of its host.
 */
function cacheLine(url, headers, timing) {
  const parts = [];
  const lower = Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
  const status = lower['x-cache-status'];
  if (status) parts.push(`TTD cache ${Array.isArray(status) ? status.join(', ') : status}`);
  if (timing && timing.connId) {
    const via = timing.reused === true ? 'reused' : timing.reused === false ? 'new' : 'unknown';
    parts.push(
      `connection #${timing.connId} (${via}${timing.connUses ? `, request ${timing.connUses} on it` : ''}` +
      `${timing.remote ? `, ${timing.remote}` : ''})`
    );
  }
  const host = hostOf(url);
  if (host) parts.push(dnsCacheState(host));
  return parts.join('; ');
}

let _enabled = false;
/** @type {number|null} */
let _fileFd = null;
/** @type {string|null} resolved path of the debug file actually opened */
let _filePath = null;
/** @type {string[]} Header names whose values are redacted in request logs. */
const REDACT_REQUEST_HEADERS = ['ttd-auth-token', 'x-payment-nonce', 'cookie', 'authorization'];

/**
 * A filesystem-safe per-run timestamp token, "YYYYMMDD-HHMMSS-mmm" in IST.
 * Unique per run (millisecond precision) so every run gets its own log file.
 * @returns {string}
 */
function _runStamp() {
  const now = Date.now();
  const ist = new Date(now + 19800 * 1000);
  const yyyy = ist.getUTCFullYear();
  const MM = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(ist.getUTCDate()).padStart(2, '0');
  const hh = String(ist.getUTCHours()).padStart(2, '0');
  const mm = String(ist.getUTCMinutes()).padStart(2, '0');
  const ss = String(ist.getUTCSeconds()).padStart(2, '0');
  const ms = String(now % 1000).padStart(3, '0');
  return `${yyyy}${MM}${dd}-${hh}${mm}${ss}-${ms}`;
}

/**
 * Resolve the debug-file path for this run so every run writes a fresh file.
 *
 *  - If `file` is given and contains the literal token "{ts}", the token is
 *    replaced with the per-run timestamp.
 *  - If `file` is given without "{ts}", a per-run timestamp is inserted before
 *    its extension (e.g. "run.log" -> "run-20261027-131000-123.log") so an
 *    explicit path is still unique per run instead of being overwritten.
 *  - If `file` is null/empty, a path is generated under "log/debug/".
 *
 * @param {string|null} file
 * @returns {string}  resolved per-run path
 */
export function resolveDebugFilePath(file = null) {
  const stamp = _runStamp();
  if (file && String(file).trim()) {
    const f = String(file).trim();
    if (f.includes('{ts}')) return f.replace(/\{ts\}/g, stamp);
    const dir = path.dirname(f);
    const ext = path.extname(f);
    const base = path.basename(f, ext);
    return path.join(dir, `${base}-${stamp}${ext}`);
  }
  return path.join(logRoot(), 'debug', `run-${stamp}.log`);
}

/**
 * Enable network debug logging. Each run opens its own fresh debug file
 * (see resolveDebugFilePath); files are never shared or appended across runs.
 *
 * @param {{ file?: string|null }} [opts]  optional explicit path or "{ts}" template
 * @returns {string|null}  the path actually opened, or null if file logging is off/failed
 */
export function enableDebug({ file = null } = {}) {
  _enabled = true;
  const target = resolveDebugFilePath(file);
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // 'wx' = create exclusively; a fresh file per run. On the rare collision
    // (same-millisecond restart), fall back to a plain truncating create.
    try {
      _fileFd = fs.openSync(target, 'wx', 0o600);
    } catch {
      _fileFd = fs.openSync(target, 'w', 0o600);
    }
    _filePath = target;
  } catch (err) {
    process.stderr.write(`[NET] could not open debug file ${target}: ${err.message}\n`);
    _fileFd = null;
    _filePath = null;
  }
  return _filePath;
}

/** @returns {boolean} whether debug logging is on */
export function isDebug() {
  return _enabled;
}

/** @returns {string|null} path of the debug file opened for this run, if any */
export function debugFilePath() {
  return _filePath;
}

/** IST "HH:MM:SS.mmm" timestamp (UTC+05:30), matching log.js. */
function _ts() {
  const now = Date.now();
  const ist = new Date(now + 19800 * 1000);
  const hh = String(ist.getUTCHours()).padStart(2, '0');
  const mm = String(ist.getUTCMinutes()).padStart(2, '0');
  const ss = String(ist.getUTCSeconds()).padStart(2, '0');
  const ms = String(now % 1000).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

/**
 * Write a single debug line to the debug file only — never to the terminal.
 * If no file could be opened, the line is dropped (debug output is file-only).
 */
function _emit(line) {
  if (!_enabled || _fileFd === null) return;
  const full = `${_ts()} ${line}\n`;
  try { fs.writeSync(_fileFd, full); } catch { /* non-fatal */ }
}

/**
 * Log an outgoing request: method, full URL, the real connection target
 * (host:port, which may be an IP if DNS-cached), and request headers with
 * sensitive values redacted.
 *
 * @param {object} info
 * @param {string} info.method
 * @param {string} info.url            full request URL (hostname form)
 * @param {string} info.connectHost    actual hostname/IP connected to
 * @param {number} info.connectPort
 * @param {Record<string,string>} [info.headers]
 * @param {Buffer|string|null} [info.body]
 */
export function logRequest({ method, url, connectHost, connectPort, headers = {}, body = null }) {
  if (!_enabled) return;
  _emit(`[NET  >>] ${method} ${url}  (connect ${connectHost}:${connectPort})`);
  for (const [k, v] of Object.entries(headers)) {
    const redacted = REDACT_REQUEST_HEADERS.includes(k.toLowerCase());
    _emit(`[NET  >>]   ${k}: ${redacted ? '<redacted>' : v}`);
  }
  if (body) {
    const text = Buffer.isBuffer(body) ? body.toString('utf8') : String(body);
    _emit(`[NET  >>]   body: ${text.length > 4000 ? text.slice(0, 4000) + `... [${text.length} bytes]` : text}`);
  }
}

/**
 * Log the server's EXACT response: HTTP status, every response header the
 * server sent, and the raw body — all verbatim from TTD.
 *
 * @param {object} info
 * @param {string} info.method
 * @param {string} info.url
 * @param {number} info.status         HTTP status code from the server
 * @param {Record<string,string|string[]>} [info.headers]  server response headers
 * @param {Buffer|string} [info.body]  raw server response body
 * @param {number} [info.elapsedMs]
 */
export function logResponse({ method, url, status, headers = {}, body = '', elapsedMs, timing = null }) {
  if (!_enabled) return;
  const ms = (elapsedMs === undefined || elapsedMs === null) ? '' : `  (${elapsedMs} ms)`;
  _emit(`[NET  <<] ${method} ${url} — HTTP ${status}${ms}`);
  // Where the time went: connection setup vs TTD's processing vs download.
  const where = formatTiming(timing);
  if (where) _emit(`[NET  <<]   timing: ${where}`);
  const cache = cacheLine(url, headers, timing);
  if (cache) _emit(`[NET  <<]   cache: ${cache}`);
  for (const [k, v] of Object.entries(headers)) {
    const val = Array.isArray(v) ? v.join(', ') : v;
    _emit(`[NET  <<]   ${k}: ${val}`);
  }
  const text = Buffer.isBuffer(body) ? body.toString('utf8') : String(body || '');
  _emit(`[NET  <<]   body: ${text.length > 8000 ? text.slice(0, 8000) + `... [${text.length} bytes total]` : (text || '(empty)')}`);
}

/**
 * Log a transport failure (no server response: timeout or connection error).
 *
 * @param {object} info
 * @param {string} info.method
 * @param {string} info.url
 * @param {string} info.kind           'timeout' | 'connect' | ...
 * @param {string} [info.error]        underlying error message, if any
 * @param {number} [info.elapsedMs]
 */
export function logFailure({ method, url, kind, error, elapsedMs, timing = null }) {
  if (!_enabled) return;
  const ms = (elapsedMs === undefined || elapsedMs === null) ? '' : `  (${elapsedMs} ms)`;
  _emit(`[NET  !!] ${method} ${url} — NO SERVER RESPONSE: ${kind}${error ? ` (${error})` : ''}${ms}`);
  // How far it got before failing, e.g. "connected and sent, TTD never replied".
  if (timing && timing.stage) {
    const how = {
      queued: 'no connection was available',
      connecting: 'still opening the connection',
      sent: 'request sent, TTD had not started replying',
      receiving: 'TTD had started replying, but the reply did not finish',
      done: 'reply finished',
    }[timing.stage];
    const where = formatTiming(timing);
    _emit(`[NET  !!]   stage: ${how || timing.stage}${where ? `; ${where}` : ''}`);
  }
  const cache = cacheLine(url, {}, timing);
  if (cache) _emit(`[NET  !!]   cache: ${cache}`);
}
