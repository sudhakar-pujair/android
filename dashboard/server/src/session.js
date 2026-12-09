/**
 * Saved TTD session metadata.
 *
 * The engine writes the token-bearing session file on --login-only. The server
 * only reads the non-secret fields needed by the UI and never returns the token
 * to the browser.
 */

import fs from 'node:fs';
import { SESSION_FILE } from './config.js';

/**
 * Read the saved session. Returns { username, userId, createdAt, lastActiveAt } or null.
 * @param {string} [file]
 */
export function readSession(file = SESSION_FILE) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object') return null;
    const username = typeof data.username === 'string' ? data.username.trim() : '';
    const userId =
      data.userId !== undefined && data.userId !== null ? String(data.userId).trim() : '';
    const token = typeof data.token === 'string' ? data.token.trim() : '';
    if (!username || !userId || !token) return null;
    return {
      username,
      userId,
      createdAt: data.createdAt || null,
      lastActiveAt: data.lastActiveAt || data.createdAt || null,
    };
  } catch {
    return null;
  }
}

/** Remove the saved session. Returns true when it is gone. */
export function clearSession(file = SESSION_FILE) {
  try {
    fs.unlinkSync(file);
    return true;
  } catch (err) {
    return !!(err && err.code === 'ENOENT');
  }
}

/** True when the saved session belongs to `username` (case-insensitive). */
export function sessionMatches(session, username) {
  return !!(
    session &&
    typeof username === 'string' &&
    session.username.toLowerCase() === username.trim().toLowerCase()
  );
}
