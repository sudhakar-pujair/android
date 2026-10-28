/**
 * Session-based authentication, reproducing server/app.py exactly.
 *
 * - Constant-time credential check against EXTRA_ACCOUNTS plus the primary
 *   APP_USERNAME/APP_PASSWORD, with no early exit.
 * - Open-redirect guard isSafeNext.
 * - cookie-session config (signed, stateless cookie = Flask's model;
 *   persistent via a long maxAge = session.permanent).
 * - requireAuth middleware returning JSON 401 for API/stream routes.
 */

import { timingSafeEqual, randomBytes } from 'node:crypto';
import cookieSession from 'cookie-session';
import { logger } from './logging.js';

// Primary account (env overrides). Defaults are insecure and intended only for
// out-of-the-box local use.
const APP_USERNAME = process.env.APP_USERNAME || 'admin';
const APP_PASSWORD = process.env.APP_PASSWORD ?? 'password';
if (!process.env.APP_PASSWORD) {
  logger.warning(
    "APP_PASSWORD is not set; using the default password 'password'. This is " +
    'insecure — set APP_PASSWORD before exposing the app beyond localhost.'
  );
}

// Additional login accounts accepted alongside APP_USERNAME/APP_PASSWORD.
const EXTRA_ACCOUNTS = {
  muneeswar_9146: 'Qweasd@12345',
};

// Secret key for signing session cookies. Prefer the env var so sessions
// survive a restart; otherwise fall back to a random key and warn.
let SECRET_KEY = process.env.APP_SECRET_KEY;
if (!SECRET_KEY) {
  SECRET_KEY = randomBytes(32).toString('hex');
  logger.warning(
    'APP_SECRET_KEY is not set; using a random key. Sessions will NOT persist ' +
    'across restarts. Set APP_SECRET_KEY to keep users logged in.'
  );
}

/**
 * Constant-time compare with the same observable contract as Python's
 * hmac.compare_digest: constant-time, no early exit, tolerates unequal lengths
 * without throwing. Pads both sides to the max length so timingSafeEqual (which
 * requires equal length) never throws; the final length guard is a non-secret
 * boolean.
 */
export function safeEqual(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  const len = Math.max(ba.length, bb.length, 1);
  const pa = Buffer.alloc(len);
  ba.copy(pa);
  const pb = Buffer.alloc(len);
  bb.copy(pb);
  const equal = timingSafeEqual(pa, pb);
  return equal && ba.length === bb.length;
}

/**
 * Constant-time compare against the configured accounts. Iterates EVERY account
 * with no early exit so timing does not reveal which usernames exist. Matches
 * server/app.py _check_credentials.
 */
export function checkCredentials(username, password) {
  username = username || '';
  password = password || '';

  const accounts = { ...EXTRA_ACCOUNTS };
  if (APP_PASSWORD) {
    accounts[APP_USERNAME] = APP_PASSWORD;
  }
  if (Object.keys(accounts).length === 0) {
    return false;
  }

  let matched = false;
  for (const [acctUser, acctPass] of Object.entries(accounts)) {
    const userOk = safeEqual(username, acctUser);
    const passOk = safeEqual(password, acctPass);
    matched = matched || (userOk && passOk);
  }
  return matched;
}

/**
 * Allow only local paths to prevent open-redirect: must start with a single
 * '/' and must not be scheme-relative ('//') or contain a scheme/backslash.
 */
export function isSafeNext(target) {
  if (!target || !target.startsWith('/')) return false;
  if (target.startsWith('//')) return false;
  if (target.includes('://') || target.includes('\\')) return false;
  return true;
}

/** cookie-session middleware configured once, mirroring Flask's signed cookie. */
export const sessionMiddleware = cookieSession({
  name: 'session',
  keys: [SECRET_KEY],
  maxAge: 30 * 24 * 60 * 60 * 1000, // persistent, mirrors session.permanent
  httpOnly: true,
  sameSite: 'lax',
  secure: false, // plain-HTTP localhost today; set true behind TLS
});

/**
 * Require an authenticated session for API/stream routes: respond JSON 401 when
 * not logged in.
 */
export function requireAuth(req, res, next) {
  if (!req.session || !req.session.logged_in) {
    return res.status(401).json({ ok: false, error: 'authentication required' });
  }
  return next();
}
