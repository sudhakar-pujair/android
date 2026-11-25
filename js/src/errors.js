/**
 * Shared error classes and verbatim message constants for the SRIVANI booking
 * engine. Mirrors the Python hierarchy in srivani_booking.py and
 * collect_payment_api.py exactly so instanceof checks work across modules.
 *
 * Exit-code mapping (reproduced in srivaniBooking.js main()):
 *   UncertainResult  -> print "UNKNOWN RESULT:" and exit 3
 *   BookingError     -> print "STOPPED:" and exit 2
 *   SheetError       -> print "STOPPED:" and exit 2
 *   SIGINT           -> exit 130
 *   success          -> exit 0
 */

// ---------------------------------------------------------------------------
// Booking-engine error hierarchy (srivani_booking.py)
// ---------------------------------------------------------------------------

/** Non-network, recoverable booking configuration or logic error. */
export class BookingError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BookingError';
  }
}

/**
 * A booking request was sent but the outcome is unknown. The caller must NOT
 * retry automatically — the human must check TTD transaction history first.
 * Exits with code 3.
 */
export class UncertainResult extends BookingError {
  constructor(message) {
    super(message);
    this.name = 'UncertainResult';
  }
}

/**
 * The booking POST came back as a fast HTML 502/503/504 page. TTD's front end
 * served a stored error and did not forward the POST, so no order was created
 * and resending the same request cannot double-book. Exits with code 2.
 */
export class FrontNotForwarded extends BookingError {
  constructor(message) {
    super(message);
    this.name = 'FrontNotForwarded';
  }
}

// ---------------------------------------------------------------------------
// Payment-capture error hierarchy (collect_payment_api.py)
// ---------------------------------------------------------------------------

/** Non-retryable payment-capture or initiation error. */
export class PaymentError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PaymentError';
  }
}

/**
 * Payment was initiated but its outcome is unknown; the human must verify
 * before retrying.
 */
export class PaymentUncertain extends PaymentError {
  constructor(message) {
    super(message);
    this.name = 'PaymentUncertain';
  }
}

// ---------------------------------------------------------------------------
// Sheet-source error (sheet_source.py)
// ---------------------------------------------------------------------------

/** Error reading or parsing the published Google Sheet CSV. */
export class SheetError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SheetError';
  }
}

// ---------------------------------------------------------------------------
// Verbatim message constants
// (kept here so every module imports the same string literal — never inline)
// ---------------------------------------------------------------------------

/**
 * Booking POST returned an HTTP error status. Use `{code}` as a placeholder:
 *   UNCERTAIN_BOOKING_HTTP.replace('{code}', status)
 * Verbatim from srivani_booking.py line 680-681.
 */
export const UNCERTAIN_BOOKING_HTTP =
  'Booking returned HTTP {code}; TTD may have processed the request. ' +
  'No automatic retry was sent. Check TTD transaction history before retrying.';

/**
 * Booking POST returned a 2xx but the body was empty, oversized, or
 * unparseable — outcome is unknown.
 * Verbatim from srivani_booking.py line 695.
 */
export const UNCERTAIN_BOOKING_CONN =
  'Booking result is unknown. Check TTD transaction history before retrying.';

/**
 * Non-booking request returned HTTP 401 or 403.
 * Verbatim from srivani_booking.py line 684.
 */
export const SESSION_REJECTED =
  'Session rejected. Complete official login/CAPTCHA again; supply the fresh token.';

/**
 * Advisory file lock is held by another process.
 * Verbatim from srivani_booking.py line 943.
 */
export const LOCK_HELD =
  'Another booking run is active. Wait for it to finish before starting a new booking.';
