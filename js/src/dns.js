/**
 * DNS warm-up for the SRIVANI booking engine.
 *
 * All requests connect by hostname (e.g. tirupatibalaji.ap.gov.in), never by
 * raw IP. Connecting by hostname keeps TLS SNI, the HTTP Host header, and
 * certificate validation automatically correct, and avoids the server-side
 * 301 redirects that IP-based requests trigger.
 *
 * Node.js has no built-in DNS cache, so this module pre-warms the OS resolver
 * for the known hostnames during preparation (before the countdown). After a
 * warm-up lookup the OS resolver holds the record, so the hostname connection
 * at release time does not pay a cold DNS round trip. The cache deals only in
 * hostnames; it never stores or exposes an IP.
 *
 * All lookups are non-blocking and non-fatal: a failure silently falls back to
 * normal per-request OS DNS.
 *
 * Known hostnames:
 *   tirupatibalaji.ap.gov.in  booking + payment API
 *   docs.google.com           Google Sheets CSV
 *   securegw.paytm.in         Paytm payment gateway
 */

import dns from 'node:dns/promises';
import { ok, detail } from './log.js';

// ---------------------------------------------------------------------------
// Known hostnames
// ---------------------------------------------------------------------------

export const BOOKING_HOST = 'tirupatibalaji.ap.gov.in';
export const SHEETS_HOST  = 'docs.google.com';
export const PAYTM_HOST   = 'securegw.paytm.in';

/** All hostnames the engine contacts — warmed during preparation. */
const ALL_HOSTS = [BOOKING_HOST, SHEETS_HOST, PAYTM_HOST];

// ---------------------------------------------------------------------------
// Warm-set: hostnames whose OS resolver entry we've primed, with an expiry.
// Keyed and valued by hostname only — no IP is ever stored.
// ---------------------------------------------------------------------------

/** @type {Map<string, number>} hostname -> warmed-until timestamp (ms). */
const _warmed = new Map();

/**
 * Warm-up lifetime per host (ms). The booking host DNS TTL was ~58 s in live
 * captures, so we re-warm at 55 s to stay within it. Others use 60 s.
 */
const WARM_TTL_MS = {
  [BOOKING_HOST]: 55_000,
  [SHEETS_HOST]:  60_000,
  [PAYTM_HOST]:   60_000,
};

// ---------------------------------------------------------------------------
// Core warm-up
// ---------------------------------------------------------------------------

/**
 * Prime the OS resolver for a hostname. Performs a lookup to populate the
 * resolver cache but keeps no IP — only records that the hostname is warm.
 *
 * @param {string} hostname
 * @returns {Promise<boolean>} true if the resolver lookup succeeded
 */
async function _warm(hostname) {
  const now = Date.now();
  const warmUntil = _warmed.get(hostname);
  if (warmUntil && now < warmUntil) {
    return true; // still warm; no need to re-resolve
  }
  try {
    // The lookup primes the OS resolver cache; the resolved address is not kept.
    await dns.lookup(hostname);
    _warmed.set(hostname, now + (WARM_TTL_MS[hostname] ?? 60_000));
    return true;
  } catch {
    // Non-fatal: fall back to normal per-request DNS.
    return false;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Warm the OS resolver for all known hostnames.
 * Call once at the end of preparation, before the countdown starts.
 * Safe to call multiple times; skips hosts still warm.
 *
 * @returns {Promise<void>}
 */
export async function prefetchAll() {
  const results = await Promise.allSettled(ALL_HOSTS.map(h => _warm(h)));
  const warmed = [];
  const failed = [];

  ALL_HOSTS.forEach((h, i) => {
    const r = results[i];
    if (r.status === 'fulfilled' && r.value) warmed.push(h);
    else failed.push(h);
  });

  if (warmed.length > 0) {
    detail(`DNS resolver warmed for: ${warmed.join(', ')}.`);
  }
  if (failed.length > 0) {
    ok(`DNS warm-up could not reach: ${failed.join(', ')} (will use per-request DNS).`);
  }
}

/**
 * Warm the OS resolver for a single hostname.
 * @param {string} hostname
 * @returns {Promise<boolean>}
 */
export async function resolve(hostname) {
  return _warm(hostname);
}

/**
 * Whether a hostname's resolver entry is currently warm.
 * @param {string} hostname
 * @returns {boolean}
 */
export function isWarm(hostname) {
  const warmUntil = _warmed.get(hostname);
  return !!(warmUntil && Date.now() < warmUntil);
}

/**
 * The DNS warm-up state of a hostname for the debug log, e.g.
 * "DNS warm (42 s left)", "DNS warm-up expired 3 s ago", "DNS not warmed".
 * @param {string} hostname
 * @returns {string}
 */
export function dnsCacheState(hostname) {
  const warmUntil = _warmed.get(hostname);
  if (!warmUntil) return 'DNS not warmed';
  const left = Math.round((warmUntil - Date.now()) / 1000);
  return left > 0 ? `DNS warm (${left} s left)` : `DNS warm-up expired ${-left} s ago`;
}

/**
 * No-op kept so existing https call sites can call it uniformly. All requests
 * connect by hostname; this never swaps in an IP, overrides TLS SNI, or sets
 * the Host header.
 *
 * @param {object} options  node:https request options (left unchanged)
 * @returns {void}
 */
export function applyDnsCache(options) {
  void options;
}
