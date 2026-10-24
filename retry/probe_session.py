"""Read-only diagnostic: does a second TTD login invalidate the first session?

This answers the question that decides whether running several servers on ONE
TTD account is viable, and whether the pre-release token refresh in
srivani_booking.py helps or hurts that setup.

It books nothing. It only logs in and issues read-only prep calls
(POST /common/getUserDetail/{userId}), the same ones --check already makes.

Usage (credentials come from the environment, never from a file):
    TTD_USERNAME=... TTD_PASSWORD=... python3 probe_session.py
    TTD_USERNAME=... TTD_PASSWORD=... python3 probe_session.py --idle-minutes 15

What the output means:
  * token A still OK after login B  -> concurrent sessions coexist. Multi-server
    on one account is fine, and the pre-release refresh is safe.
  * token A rejected after login B  -> each login kills the previous session.
    Several servers on ONE account cannot all stay authenticated; they will
    invalidate each other, and a pre-release refresh makes the collision land
    exactly at the release moment. Use one TTD account per server.

--idle-minutes additionally measures how long an idle token survives, which is
the other candidate cause of a release-time HTTP 401/403.
"""
from __future__ import annotations

import argparse
import getpass
import json
import os
import socket
import sys
import time
import urllib.error
import urllib.request

from srivani_booking import BASE, login, now_ist

# Read-only endpoint used for liveness checks (same call prep step 1 makes).
PROBE_PATH = "/common/getUserDetail/"


def probe(token: str, user_id: str, timeout: int = 30) -> tuple[int, str]:
    """Issue one read-only call with `token`. Returns (http_status, note).

    Status 200 means the session is still accepted. 401/403 means it is dead.
    Raw urllib is used deliberately: the Client class now re-authenticates on
    401, which would mask the very result this probe needs to observe.
    """
    request = urllib.request.Request(
        BASE + PROBE_PATH + user_id,
        data=b"",
        headers={
            "Accept": "application/json, text/plain, */*",
            "Content-Type": "application/json",
            "Origin": BASE,
            "Referer": BASE + "/",
            "ttd-auth-token": token,
            "Cache-Control": "no-cache, no-store, max-age=0",
            "Pragma": "no-cache",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            body = response.read(200_000)
            try:
                same = str(json.loads(body).get("userId")) == user_id
            except (ValueError, AttributeError):
                same = False
            return response.status, ("account matches" if same else "unexpected body")
    except urllib.error.HTTPError as exc:
        return exc.code, "rejected"
    except (urllib.error.URLError, TimeoutError, socket.timeout, OSError) as exc:
        return 0, f"connection failed ({type(exc).__name__})"


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--idle-minutes", type=int, default=0,
                        help="also hold a token idle this many minutes, probing "
                             "every 60 s, to measure how long a session survives")
    args = parser.parse_args(argv)

    username = os.environ.get("TTD_USERNAME")
    password = os.environ.get("TTD_PASSWORD")
    if not username or not password:
        if not sys.stdin.isatty():
            print("Set TTD_USERNAME and TTD_PASSWORD for non-interactive use.")
            return 2
        username = username or input("TTD username (email): ").strip()
        password = password or getpass.getpass("TTD password (hidden): ")
    if not username or not password:
        print("Credentials are required.")
        return 2

    print(f"Probing account {username} at {now_ist():%H:%M:%S} IST. "
          "Read-only: nothing is booked.\n")

    print("[1] Logging in (session A)...")
    token_a, user_a = login(username, password)
    print(f"    session A established for userId {user_a}.")

    status, note = probe(token_a, user_a)
    print(f"    session A liveness: HTTP {status} ({note})")
    if status != 200:
        print("\nSession A was not usable even before a second login; "
              "cannot draw a conclusion about concurrent sessions.")
        return 1

    print("\n[2] Logging in a second time (session B), as another server would...")
    token_b, user_b = login(username, password)
    print(f"    session B established for userId {user_b}.")
    if token_a == token_b:
        print("    NOTE: the server returned the SAME token for both logins "
              "(sessions are shared, not per-login).")

    print("\n[3] Re-probing BOTH sessions...")
    status_a, note_a = probe(token_a, user_a)
    status_b, note_b = probe(token_b, user_b)
    print(f"    session A (older): HTTP {status_a} ({note_a})")
    print(f"    session B (newer): HTTP {status_b} ({note_b})")

    print("\n--- VERDICT " + "-" * 56)
    if status_a == 200 and status_b == 200:
        print("Concurrent sessions COEXIST. A second login does not kill the first.")
        print("Running several servers on one TTD account is viable, and the")
        print("pre-release token refresh is safe. A release-time 401/403 is then")
        print("idle expiry or server-side throttling, which the refresh fixes.")
    elif status_a in (401, 403) and status_b == 200:
        print("Each login INVALIDATES the previous session (A died when B logged in).")
        print("Several servers on ONE TTD account cannot all stay authenticated:")
        print("they will keep killing each other's sessions, and a pre-release")
        print("refresh makes that collision land right at the release moment.")
        print("ACTION: use a separate TTD account per server, or run one server.")
        print("        Until then set \"relogin_lead_ms\": 0 in srivani-config.json.")
    else:
        print(f"Inconclusive: A=HTTP {status_a}, B=HTTP {status_b}.")
        print("Re-run once; if it repeats, the portal may be rate-limiting logins.")
    print("-" * 68)

    if args.idle_minutes > 0:
        print(f"\n[4] Measuring idle session lifetime for up to "
              f"{args.idle_minutes} min (probing session B every 60 s)...")
        started = time.monotonic()
        deadline = started + args.idle_minutes * 60
        while time.monotonic() < deadline:
            time.sleep(60)
            elapsed = (time.monotonic() - started) / 60
            status, note = probe(token_b, user_b)
            print(f"    +{elapsed:4.1f} min: HTTP {status} ({note})")
            if status in (401, 403):
                print(f"\nIdle session expired after about {elapsed:.1f} minutes.")
                print("Set relogin_lead_ms comfortably below that, and keep the")
                print("gap between login and release under it.")
                return 0
        print(f"\nSession B still alive after {args.idle_minutes} min idle; "
              "plain idle expiry is unlikely to be the cause on its own.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
