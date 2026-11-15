/**
 * Read-only log viewer API for the Settings tab.
 *
 *   GET /api/logs               -> { booking: [file...], debug: [...], payment: [...] }
 *   GET /api/logs/:kind/:name   -> { name, kind, size, mtimeMs, truncated, text }
 *   DELETE /api/logs/:kind      -> { ok, deleted, failed }  (clears that kind's logs)
 *   DELETE /api/logs            -> { ok, deleted, failed }  (clears every kind)
 *
 * Kinds:
 *   booking  <logRoot>/booking/*.log            per-run booking transcript
 *   debug    <logRoot>/debug/*.log              per-run network debug logs
 *   payment  srivani-payment*.json in the engine dir (live marker) and in
 *            <logRoot>/payment/ (archived markers; older ones in <logRoot>/srivani-log/)
 *   payapi   <logRoot>/payment-api-logs/*.json   payment API captures
 *   srivani  <logRoot>/attempt/*.json            archived attempt records
 *            (older ones in <logRoot>/srivani-log/; payment markers there are
 *            listed under "payment")
 *   server   <logRoot>/server/*.log              dashboard access.log / error.log (+ rotated)
 *            The two live files are emptied, not deleted: the running server keeps
 *            them open, and deleting would silently stop its logging.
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
    dirs: ({ logRoot, markerDirs }) => [
      ...markerDirs,
      path.join(logRoot, 'payment'),
      path.join(logRoot, 'srivani-log'), // older archives
    ],
    pattern: /srivani-payment[A-Za-z0-9._-]*\.json$/,
  },
  payapi: {
    label: 'Payment API logs',
    dirs: ({ logRoot }) => [path.join(logRoot, 'payment-api-logs')],
    pattern: /\.json$/,
  },
  srivani: {
    label: 'Srivani logs',
    // Archived attempts: logs/attempt now, logs/srivani-log for older ones.
    dirs: ({ logRoot }) => [path.join(logRoot, 'attempt'), path.join(logRoot, 'srivani-log')],
    pattern: /^(?!.*srivani-payment)[A-Za-z0-9][A-Za-z0-9._-]*\.json$/,
  },
  server: {
    label: 'Server logs',
    dirs: ({ logRoot }) => [path.join(logRoot, 'server')],
    pattern: /\.log$/,
    // Open by the running server: empty these instead of deleting them.
    keepOpen: /^(access|error)\.log$/,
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
 * @param {() => boolean} [opts.isRunning]  true while a run is active (clearing is refused)
 */
export function createLogRouter({
  logRoot = defaultLogRoot,
  markerDirs = () => [JS_DIR],
  isRunning = () => false,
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

  // Clear one kind of log. Uses Node's fs (not a shell command), so it behaves
  // the same on macOS, Linux and Windows. Only files that match the kind's
  // name pattern, directly inside its fixed folders, are removed: never
  // sub-folders, symlinks or anything else. Refused while a run is active,
  // because that run is still writing its logs.
  function clearKind(kind) {
    let deleted = 0;
    let failed = 0;
    for (const dir of kind.dirs(ctx())) {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue; // dir doesn't exist yet
      }
      for (const entry of entries) {
        if (!entry.isFile() || !matches(kind, entry.name)) continue;
        try {
          const file = path.join(dir, entry.name);
          if (kind.keepOpen && kind.keepOpen.test(entry.name)) {
            if (fs.lstatSync(file).size > 0) {
              fs.truncateSync(file, 0);
              deleted += 1;
            }
          } else {
            fs.unlinkSync(file);
            deleted += 1;
          }
        } catch {
          failed += 1;
        }
      }
    }
    return { deleted, failed };
  }
  const RUNNING = { error: 'A run is in progress. Stop it before clearing logs.' };
  // Clear every kind at once (the "Clear all" button on the Logs page).
  router.delete('/', (req, res) => {
    if (isRunning()) return res.status(409).json(RUNNING);
    let deleted = 0;
    let failed = 0;
    for (const kind of Object.values(KINDS)) {
      const r = clearKind(kind);
      deleted += r.deleted;
      failed += r.failed;
    }
    return res.json({ ok: failed === 0, deleted, failed });
  });
  router.delete('/:kind', (req, res) => {
    const kind = Object.prototype.hasOwnProperty.call(KINDS, req.params.kind)
      ? KINDS[req.params.kind]
      : null;
    if (!kind) return res.status(404).json({ error: 'unknown log type' });
    if (isRunning()) return res.status(409).json(RUNNING);
    const { deleted, failed } = clearKind(kind);
    return res.json({ ok: failed === 0, deleted, failed });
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
