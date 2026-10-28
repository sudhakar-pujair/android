# Booking Automation Launcher (Web UI)

A small self-contained Flask web app that lets you choose a Google Sheet tab,
toggle flags, launch the `js` booking engine via Node, and watch its combined
output stream live in the browser.

It only **reads** the engine's config and runs it with Node
(`node src/srivaniBooking.js --submit ...`). It never modifies anything inside
the `js/` engine.

## Prerequisites

- Python 3.10+ (`python3` on your PATH) for the Flask app.
- Node.js 18+ (`node` on your PATH) for the booking engine. Set `NODE_BIN` to
  override the Node executable if it is not on PATH.
- The `js/` engine present at `<project_root>/js` (override its location with
  the `JS_DIR` env var). It must contain `src/srivaniBooking.js` and a
  `srivani-config.json`.

## Quick start

```bash
./run.sh
```

`run.sh` creates/uses a virtualenv at `.venv`, installs `requirements.txt`
(Flask), and starts the server at <http://127.0.0.1:5001>. Open that URL in a
browser.

## Manual setup

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python app.py
```

Then open <http://127.0.0.1:5001>.

## Using the UI

1. The **branch** is the JS engine (the only option).
2. Pick a **sheet tab** (the dropdown is loaded live from the engine's
   `srivani-config.json`; it uses `sheet.tabs`).
3. Pick a **bank** (payment gateway): UNION, ICICI, or HDFC. HDFC routes to the
   Razorpay checkout path.
4. Choose a **username** (read from the "Usernames" tab; the password is looked
   up server-side and passed to the engine via env, never on argv).
5. Toggle flags:
   - **Show Aadhaar / ID proof** -> `--show-aadhaar`
   - **Retry times** -> `--continue-race-count <N>` (1-100).
   - **Continue lead (ms)** -> `--lead-ms <N>` (0-10000).
6. Click **Start**. Live output streams into the output panel.
7. Click **Stop** to terminate the running process (SIGINT first, then escalate).

Only **one run at a time** is allowed. Starting a second run while one is
active returns a clear "a run is already in progress" message.

## How selections map to the engine command

The app runs the engine with Node (no shell) and `cwd` set to the `js/` dir.
Example — tab `A1`, bank HDFC, Show Aadhaar, Retry times 10, Continue lead 100:

```
node src/srivaniBooking.js --config srivani-config.json --submit --tab A1 \
    --show-aadhaar --continue-race-count 10 --lead-ms 100 --gateway HDFC
```

## Endpoints

- `GET /` — the single-page UI.
- `GET /api/config/<branch>` — live config for `js`:
  `{tabs, default_tab, continue_race_count, supports_retry_count,
  continue_lead_ms, supports_continue_lead, payment_gateway, gateways}`.
- `GET /api/usernames/<branch>` — login usernames from the "Usernames" tab.
- `GET /api/upi/<branch>?tab=<tab>` — the UPI ID for the selected booking tab.
- `GET /api/pilgrims/<branch>?tab=<tab>` — the pilgrim list for the tab.
- `POST /api/start` — body
  `{branch, tab, username, gateway, show_aadhaar, continue_race_count,
  continue_lead_ms}`.
- `GET /stream` — Server-Sent Events stream of output lines; a final `end`
  event carries the process exit code.
- `POST /api/stop` — terminates the running process.

## Notes

- The tab is validated server-side against the engine config's `sheet.tabs`
  keys (allowlist). The branch is validated against `{js}`. User input never
  reaches a shell.
- The Google Sheet is read by `server/sheet_source.py` (a stdlib-only CSV
  reader) for the username/UPI/pilgrim endpoints, and by the engine at runtime
  for the booking itself; both need network access.
- The HDFC/Razorpay payment checkout attaches to a debuggable Chrome on the CDP
  port (default 9333). Start one with `./start-chrome-debug.sh` before booking;
  the server pre-flights this and refuses to start a run if no debuggable
  browser is available, so no unpayable order is created.
