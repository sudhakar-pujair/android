/**
 * Logging: access.log for activity, error.log for errors.
 *
 * Analogue of server/app.py's RotatingFileHandler setup. Two rotating files
 * under dashboard/server/src/logs/ (5 MB x 5), access.log at INFO+, error.log
 * at WARNING+. Nothing is echoed to stdout/stderr (Flask cleared console
 * handlers and disabled propagation).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStream } from 'rotating-file-stream';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// All logs live under one directory at the project root: <repo>/logs.
// dashboard/server/src -> up three levels to the repo root, then logs/server.
// Overridable with LOG_ROOT (absolute path) for non-standard layouts.
const LOG_ROOT =
  process.env.LOG_ROOT || path.resolve(__dirname, '..', '..', '..', 'logs');
const LOG_DIR = path.join(LOG_ROOT, 'server');
fs.mkdirSync(LOG_DIR, { recursive: true });

const rfsOptions = { size: '5M', maxFiles: 5 };

const accessStream = createStream('access.log', { ...rfsOptions, path: LOG_DIR });
const errorStream = createStream('error.log', { ...rfsOptions, path: LOG_DIR });

/** Format a timestamp as "YYYY-MM-DD HH:MM:SS" (matches Flask's datefmt). */
function _timestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

function _format(level, name, msg) {
  return `${_timestamp()} ${level} ${name}: ${msg}\n`;
}

/**
 * Tiny logger facade. info -> access.log; warning/error -> error.log (errors
 * include a stack when an Error is passed). Nothing goes to stdout/stderr.
 */
export const logger = {
  info(msg) {
    accessStream.write(_format('INFO', 'access', msg));
  },
  warning(msg) {
    errorStream.write(_format('WARNING', 'error', msg));
  },
  error(msg, err) {
    let line = msg;
    if (err && err.stack) {
      line += `\n${err.stack}`;
    }
    errorStream.write(_format('ERROR', 'error', line));
  },
};

/**
 * Mirror Flask's request.full_path.rstrip("?"): path + query string, with a
 * trailing bare "?" stripped when there is no query.
 */
function _fullPath(req) {
  const url = req.originalUrl || req.url || '';
  const qIndex = url.indexOf('?');
  if (qIndex === -1) return url;
  const queryPart = url.slice(qIndex + 1);
  if (queryPart === '') return url.slice(0, qIndex); // strip bare trailing '?'
  return url;
}

/**
 * Write one access line per request on the response 'finish' event, matching
 * Flask's after_request logger:
 *   "<remoteAddr> <METHOD> <fullPathNoTrailingQ> -> <status>"
 */
export function requestLogger(req, res, next) {
  res.on('finish', () => {
    const remoteAddr = req.ip || req.socket?.remoteAddress || '-';
    logger.info(`${remoteAddr} ${req.method} ${_fullPath(req)} -> ${res.statusCode}`);
  });
  next();
}
