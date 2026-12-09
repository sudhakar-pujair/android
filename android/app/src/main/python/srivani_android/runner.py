"""Runner stub; the full adapter is added in a later step."""
from __future__ import annotations


def engine_help() -> int:
    """Run the engine CLI with --help and return its exit status.

    The engine prints usage to stderr and exits 2 for --help, so SystemExit is
    translated into its code instead of propagating as an exception.
    """
    from srivani_booking.srivani_booking import main

    try:
        return int(main(["--help"]))
    except SystemExit as exc:
        return int(exc.code or 0)
