# Booking Automation Launcher (Web UI)

A small self-contained Flask web app that lets you pick one of two booking
automation branches, choose a Google Sheet tab, toggle flags, launch that
branch's `book` script, and watch its combined output stream live in the
browser.

It only **reads** each branch's config and runs its executable `book`
launcher. It never modifies anything inside the `retry/` or `queue/`
worktrees.

## Prerequisites

- Python 3.10+ (`python3` on your PATH)
- The two worktrees already present:
  - `/Users/sudhakarpujair/Desktop/automation/retry` (branch `automation-retry`)
  - `/Users/sudhakarpujair/Desktop/automation/queue` (branch `automation-queue`)

Each worktree must contain an executable `book` script and a
`srivani-config.json`.

## Quick start

```bash
./run.sh
```

`run.sh` creates/uses a virtualenv at `.venv`, installs `requirements.txt`
(Flask), and starts the server at <http://127.0.0.1:5000>. Open that URL in a
browser.

## Manual setup

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python app.py
```

Then open <http://127.0.0.1:5000>.

## Using the UI

1. Choose a **branch**: Retry or Queue.
2. Pick a **sheet tab** (the dropdown is loaded live from that branch's
   `srivani-config.json`; it preselects `sheet.default_tab`).
3. Toggle flags:
   - **No NTP** -> `--no-ntp`
   - **Show Aadhaar / ID proof** -> `--show-aadhaar`
   - **Inject** (Queue only) -> `--inject` plus `--inject-position <N>`
     (default from the queue config's `inject_position`, sent only when Inject
     is checked).
4. Click **Start**. Live output streams into the output panel.
5. Click **Stop** to terminate the running process.

Only **one run at a time** is allowed. Starting a second run while one is
active returns a clear "a run is already in progress" message.

## How selections map to `book` commands

The app runs `<worktree>/book` directly (no shell) with `cwd` set to the
worktree. `book` forwards everything after `--submit`. Examples:

Queue, tab `B2`, No NTP, Inject at position 2:

```
/Users/sudhakarpujair/Desktop/automation/queue/book --tab B2 --no-ntp --inject --inject-position 2
```

Retry, tab `A1`, Show Aadhaar:

```
/Users/sudhakarpujair/Desktop/automation/retry/book --tab A1 --show-aadhaar
```

The retry branch does **not** support inject; requesting it is rejected.

## Endpoints

- `GET /` — the single-page UI.
- `GET /api/config/<branch>` — live config for `retry` or `queue`:
  `{tabs, default_tab, inject_position, supports_inject}`.
- `POST /api/start` — body `{branch, tab, no_ntp, show_aadhaar, inject, inject_position}`.
- `GET /stream` — Server-Sent Events stream of output lines; a final `end`
  event carries the process exit code.
- `POST /api/stop` — terminates the running process.

## Notes

- The tab is validated server-side against the branch config's `sheet.tabs`
  keys (allowlist). The branch is validated against `{retry, queue}`. Inject is
  rejected for the retry branch. User input never reaches a shell.
- The Google Sheet fetch happens inside the branch's `srivani_booking.py` at
  runtime and needs network access; that is outside this app's scope.
