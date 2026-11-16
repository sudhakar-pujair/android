/**
 * Where one HTTPS request spent its time, as measured by `_request` in http.js
 * from socket events. The fields are:
 *
 *   queuedMs     time before the request got a socket. Only meaningful (and only
 *                shown) when an existing pooled connection was reused: then it
 *                is the wait for that connection to become free
 *   reused       true = an already-open (pre-warmed) connection was used
 *   tcpMs/tlsMs  opening a new connection (null when reused). tcpMs also
 *                includes the DNS lookup when the address is not already cached
 *                (the engine pre-warms DNS, so it is normally tiny)
 *   ttfbMs       request fully sent -> first byte of TTD's reply. Nearly all of
 *                this is TTD working on the request; the network share is one
 *                round trip (tens of milliseconds)
 *   downloadMs   first byte -> last byte of the reply
 *   serverDate   TTD's own "date" header as an IST clock time: when TTD built
 *                the reply (whole seconds only)
 *   stage        how far the request got: queued, connecting, sent, receiving
 *                or done. Tells a timeout's cause apart.
 *
 * Kept free of imports so both http.js and debug.js can use it without a cycle.
 */

/** TTD's GMT "date" header as an IST clock time, e.g. "11:03:06 IST". */
export function serverDateIst(dateHeader) {
  const ms = Date.parse(dateHeader || '');
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms + 19800 * 1000);
  const p2 = (n) => String(n).padStart(2, '0');
  return `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())} IST`;
}

/**
 * One readable line for a timing object, e.g.
 *   "reused a pre-warmed connection; TTD processing 7830 ms; download 2 ms; TTD clock 11:03:06 IST"
 *   "new connection (TCP 41 ms + TLS 63 ms); TTD processing 120 ms; download 1 ms"
 * Returns '' when there is nothing to show.
 * @param {object|null|undefined} t
 * @returns {string}
 */
export function formatTiming(t) {
  if (!t) return '';
  const parts = [];
  // A queue wait only exists when an existing connection had to be waited for.
  if (t.reused === true && Number.isFinite(t.queuedMs) && t.queuedMs >= 5) {
    parts.push(`waited ${t.queuedMs} ms for a free connection`);
  }
  if (t.reused === true) {
    parts.push('reused a pre-warmed connection');
  } else if (t.reused === false) {
    const conn = [];
    if (Number.isFinite(t.tcpMs)) conn.push(`TCP ${t.tcpMs} ms`);
    if (Number.isFinite(t.tlsMs)) conn.push(`TLS ${t.tlsMs} ms`);
    parts.push(conn.length ? `new connection (${conn.join(' + ')})` : 'new connection');
  }
  if (Number.isFinite(t.ttfbMs)) parts.push(`TTD processing ${t.ttfbMs} ms`);
  if (Number.isFinite(t.downloadMs)) parts.push(`download ${t.downloadMs} ms`);
  if (t.serverDate) parts.push(`TTD clock ${t.serverDate}`);
  return parts.join('; ');
}
