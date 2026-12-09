"""Error hierarchy and canonical message constants for the SRIVANI booking engine.

Exit-code contract (see __main__):
  UncertainResult -> "UNKNOWN RESULT: ..." (exit 3)
  BookingError    -> "STOPPED: ..."        (exit 2)
  SheetError      -> "STOPPED: ..."        (exit 2)
  SIGINT          -> exit 130
  success         -> exit 0
"""
from __future__ import annotations


class BookingError(Exception):
    """Recoverable configuration, validation, session, or pre-booking error."""


class UncertainResult(BookingError):
    """A booking or payment-initiation request was dispatched with an uncertain
    outcome. Never auto-retry; inspect TTD transaction history first."""


class PaymentError(Exception):
    """Non-retryable payment setup, validation, or browser checkout error."""


class PaymentUncertain(PaymentError):
    """Payment initiation or finalization returned an uncertain outcome; human
    verification is required before taking any further action."""


class SheetError(Exception):
    """Error fetching or parsing a published Google Sheet CSV."""


UNCERTAIN_BOOKING_HTTP = (
    "Booking returned HTTP {code}; TTD may have processed the request. "
    "No automatic retry was sent. Check TTD transaction history before retrying."
)
UNCERTAIN_BOOKING_CONN = "Booking result is unknown. Check TTD transaction history before retrying."
SESSION_REJECTED = "Session rejected. Complete official login/CAPTCHA again; supply the fresh token."
LOCK_HELD = "Another booking run is active. Wait for it to finish before starting a new booking."
