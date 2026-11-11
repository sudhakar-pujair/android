/**
 * Read-only log viewer API for the Settings tab.
 *
 *   GET /api/logs               -> { booking: [file...], debug: [...], payment: [...] }
 *   GET /api/logs/:kind/:name   -> { name, kind, size, mtimeMs, truncated, text }
 *
 * Kinds:
 *   booking  <logRoot>/booking/*.log            per-run booking transcript
 *   debug    <logRoot>/debug/*.log              per-run network debug logs
 *   payment  srivani-payment*.json in the engine dir (live marker) and in
 *            <logRoot>/srivani-log/ (archived markers)
 *
 * Safety:
 *   - Only the fixed directories above are read; a request can name a file but
 *     never a path (names must match SAFE_NAME and the kind's pattern).
 *   - Symlinks are never followed (lstat / Dirent.isFile()).
 *   - At most the last MAX_VIEW_BYTES of a file are returned.
 *   - Obvious secrets (passwords, cookies, auth tokens, signatures) are masked
 *     before the text leaves the server, because debug logs hold raw HTTP
 *     exchanges.
 *   - Mounted behind requireAuth in app.js; responses are never cached.
 */

import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT, JS_DIR } from '../config.js';

export const MAX_VIEW_BYTES = 256 * 1024;
const MAX_LISTED = 50;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Root logs dir: LOG_ROOT env if set, else <repo>/logs (same as the engine). */
export function defaultLogRoot() {
  if (process.env.LOG_ROOT && process.env.LOG_ROOT.trim()) {
    return path.resolve(process.env.LOG_ROOT.trim());
  }
  return path.join(PROJECT_ROOT, 'logs');
}

const KINDS = {
  booking: {
    label: 'Booking logs',
    dirs: ({ logRoot }) => [path.join(logRoot, 'booking')],
    pattern: /\.log$/,
  },
  debug: {
    label: 'Debug logs',
    dirs: ({ logRoot }) => [path.join(logRoot, 'debug')],
    pattern: /\.log$/,
  },
  payment: {
    label: 'Payment log',
    dirs: ({ logRoot, markerDirs }) => [...markerDirs, path.join(logRoot, 'srivani-log')],
    pattern: /srivani-payment[A-Za-z0-9._-]*\.json$/,
  },
};

/**
 * Mask secrets in log text. Best effort: covers JSON "password": "..." style
 * fields, password=... form/query params, and header-style lines for cookies
 * and auth tokens.
 * @param {string} text
 * @returns {string}
 */
export function redact(text) {
  return String(text)
    .replace(
      /("(?:password|passwd|pwd|access_token|auth_token|authtoken|token|razorpay_signature|signature)"\s*:\s*")([^"]*)(")/gi,
      '$1<redacted>$3'
    )
    .replace(/\b((?:password|passwd|pwd)=)[^&\s"']+/gi, '$1<redacted>')
    .replace(
      /\b((?:set-cookie|cookie|authorization|ttd-auth-token|x-payment-nonce)\s*:\s*).*$/gim,
      '$1<redacted>'
    );
}

/**
 * @param {object} [opts]
 * @param {() => string} [opts.logRoot]     returns the logs root dir
 * @param {() => string[]} [opts.markerDirs] dirs holding the live payment marker
 */
export function createLogRouter({
  logRoot = defaultLogRoot,
  markerDirs = () => [JS_DIR],
} = {}) {
  const router = express.Router();
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  const ctx = () => ({ logRoot: logRoot(), markerDirs: markerDirs() });
  const matches = (kind, name) => SAFE_NAME.test(name) && kind.pattern.test(name);

  function listKind(kind) {
    const seen = new Set();
    const out = [];
    for (const dir of kind.dirs(ctx())) {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue; // dir doesn't exist yet
      }
      for (const entry of entries) {
        if (!entry.isFile() || seen.has(entry.name) || !matches(kind, entry.name)) continue;
        try {
          const st = fs.lstatSync(path.join(dir, entry.name));
          seen.add(entry.name);
          out.push({ name: entry.name, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
        } catch {
          /* vanished between readdir and lstat */
        }
      }
    }
    out.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? 1 : -1));
    return out.slice(0, MAX_LISTED);
  }

  router.get('/', (req, res) => {
    const body = {};
    for (const [key, kind] of Object.entries(KINDS)) body[key] = listKind(kind);
    return res.json(body);
  });

  router.get('/:kind/:name', (req, res) => {
    const kind = Object.prototype.hasOwnProperty.call(KINDS, req.params.kind)
      ? KINDS[req.params.kind]
      : null;
    if (!kind) return res.status(404).json({ error: 'unknown log type' });
    const name = req.params.name;
    if (!matches(kind, name)) return res.status(400).json({ error: 'invalid log name' });

    for (const dir of kind.dirs(ctx())) {
      const file = path.join(dir, name);
      let st;
      try {
        st = fs.lstatSync(file);
      } catch {
        continue;
      }
      if (!st.isFile()) continue; // symlinks / dirs are never served

      const start = Math.max(0, st.size - MAX_VIEW_BYTES);
      const len = st.size - start;
      let text = '';
      try {
        const fd = fs.openSync(file, 'r');
        try {
          const buf = Buffer.alloc(len);
          const read = fs.readSync(fd, buf, 0, len, start);
          text = buf.toString('utf8', 0, read);
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        return res.status(500).json({ error: 'could not read log' });
      }
      const truncated = start > 0;
      if (truncated) {
        // Drop the (likely partial) first line of the tail.
        const nl = text.indexOf('\n');
        if (nl !== -1) text = text.slice(nl + 1);
      }
      return res.json({
        name,
        kind: req.params.kind,
        size: st.size,
        mtimeMs: Math.round(st.mtimeMs),
        truncated,
        text: redact(text),
      });
    }
    return res.status(404).json({ error: 'log not found' });
  });

  return router;
}
