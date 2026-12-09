"""Cross-platform cleanup of local booking/payment marker files.

Usage: python -m srivani_booking.clean
"""
from __future__ import annotations

import os
import sys

from .log import ENGINE_DIR

TARGETS = ("srivani-attempt.json", "srivani-payment.json")


def main() -> int:
    removed = 0
    for name in TARGETS:
        target = name if os.path.exists(name) else str(ENGINE_DIR / name)
        try:
            os.unlink(target)
            sys.stdout.write(f"Deleted {name}\n")
            removed += 1
        except FileNotFoundError:
            continue
        except OSError as err:
            sys.stderr.write(f"Could not delete {name}: {err}\n")
    sys.stdout.write("Markers cleared.\n" if removed > 0 else "No markers to clear.\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
