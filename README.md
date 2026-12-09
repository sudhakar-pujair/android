# TTD SRIVANI Booking Automation

Automates booking a TTD SRIVANI current-day darshan slot at quota-release time,
then opens the bank payment checkout for a human to complete manually. It never
enters payment details or approves UPI itself.

The project is two parts:

- **`engine/`** — the booking **engine**: a Python 3.14 CLI
  (`python -m srivani_booking`) that logs in, runs the prerequisite calls, times the submission to the quota-release instant, fires
  one booking request, and on success opens the bank checkout. Payment is always
  completed by hand.
- **`dashboard/`** — the **web UI**: a single Node.js **Express** service that
  serves a **React** single-page app plus a JSON/SSE API. It lets you pick a
  sheet tab, bank, and options, launches the Python engine as a child process, and
  streams its live output to the browser.

> The web layer was previously a Python/Flask app (`server/`); it has been
> replaced by the Express + React stack in `dashboard/`. The engine in `engine/` is
> the single source of truth for booking logic.

## Architecture

```
┌───────────────────────────┐
│ Browser (React SPA)        │   dashboard/client  (Vite + React, plain JSX)
└─────────────┬──────────────┘
              │  JSON API + SSE (one port, default 5005)
┌─────────────▼──────────────┐
│ Express web server         │   dashboard/server  (Node, plain JS/ESM)
│  - session-cookie auth     │
│  - /api/config|usernames|  │
│    upi|pilgrims|start|stop │
│  - /stream (SSE log tail)  │
└─────────────┬──────────────┘
              │  spawns: python -u -X utf8 -m srivani_booking --submit ...
┌─────────────▼──────────────┐
│ Booking engine             │   engine/  (Python CLI; unchanged by the UI)
│  - prep, countdown, book   │
│  - payment checkout        │
└────────────────────────────┘
```

The Express server reads the engine's `engine/srivani-config.json` and keeps its
own copy of the sheet parser (`dashboard/server/src/lib/sheetSource.js`). It
never modifies anything under `engine/`; it only reads config and runs the
engine.

## Prerequisites

Install these before anything else:

- **Node.js 18 or newer** and **npm** (the dashboard server and client; ESM).
  - macOS: `brew install node`
  - Ubuntu/Debian: `sudo apt-get install -y nodejs npm`
  - Verify: `node --version` (must print v18+).
- **Python 3.14** (the booking engine).
  - macOS: `brew install python@3.14`
  - Windows: `py -3.14 --version`
  - Verify: `python3.14 --version`.
- **git** (to clone the repo).
- **A desktop session with a visible browser** for the payment step. The
  checkout opens a real browser window you pay in by hand. On a headless server
  you need a desktop, X-forwarding, VNC, or a virtual display (xvfb) — or set
  `"open_payment_page": false` in `engine/srivani-config.json` to skip opening it.
- **Google Chrome** (or Chromium/Edge) for the payment checkout.

## Install

### Option 1 — one command (recommended)

From the repo root:

```sh
./install.sh
```

This installs the dashboard dependencies, builds the React client, and creates
`engine/.venv` with the engine's Python requirements plus Playwright + Chromium.
Safe to re-run. On Windows use `.\install.ps1` from PowerShell instead (see
[Windows](#windows)).

### Option 2 — manual, step by step

```sh
# 1. Install + build the web UI (Express server + React client)
cd dashboard
npm run install:all        # installs server and client dependencies
npm run build              # builds the React client into client/dist
cd ..

# 2. Install the booking engine and its browser
cd engine
python3.14 -m venv .venv
.venv/bin/pip install -r requirements.txt     # add requirements-dev.txt for the tests
.venv/bin/python -m playwright install chromium
.venv/bin/python -m srivani_booking.setup_status   # verify Python, packages, Chromium, config
cd ..
```

## Configure

All booking settings live in **`engine/srivani-config.json`** (the Python
engine's config, kept exactly as shipped by python-engine). Open it and set the
fields for your booking:

```jsonc
{
  "darshan_date": "today",            // "today" or "DD-MMM-YYYY"
  "darshan_price_per_person": 500,    // per-person darshan price (INR)
  "donation_per_person": 10000,       // per-person donation (INR)
  "indian_citizenship_declared": true,// required legal declarations — must be true
  "corpus_split_accepted": true,
  "terms_accepted": true,
  "continue_race_count": 3,           // total /dms/continue attempts (1-100)
  "continue_parallel": true,          // optional; false = one at a time across the lead window (dashboard: --continue-sequential)
  "continue_timeout_seconds": 0,      // per-request timeout, 0 = no timeout
  "continue_lead_ms": 0,              // fire /dms/continue this many ms before release
  "quota_refresh_seconds": 120,       // refresh the live quota snapshot this many seconds before release
  "browser_http": false,              // true is not supported by the Python engine (prints a notice)
  "booking_parameters": {
    "slot_id": 31,
    "slot_name": null,
    "channel_type_id": 100002,
    "darshan_type_id": 100077
  },
  "sheet": {
    "doc": "<your Google Sheet ID>",  // the published sheet holding pilgrims + logins
    "tabs": { "A1": 0, "A2": 1422445249 /* tab name -> gid */ }
  }
}
```

> **Defaults changed with the Python engine.** The old JS engine config used
> `continue_lead_ms: 500`, `continue_timeout_seconds: 30` and no
> `quota_refresh_seconds`. The Python engine's config ships `continue_lead_ms: 0`,
> `continue_timeout_seconds: 0` (no timeout), `quota_refresh_seconds: 120` and
> `browser_http: false`; the dashboard shows these values. To get the old
> behaviour back, edit them in `engine/srivani-config.json` (and the pinned
> values in `engine/tests/test_config_defaults.py`). The clock offset is now
> measured against TTD's `Date` header by default (`--ntp` is opt-in, the
> dashboard never sends it).

**Pilgrims and login accounts come from the Google Sheet** named by `sheet.doc`:

- Each booking tab (`A1`, `A2`, …) lists the pilgrims (columns: `name`, `age`,
  `gender`, `id_proof_type`, `id_proof_number`) plus that tab's `UPI ID`.
- A dedicated **`Usernames`** tab holds the TTD login accounts (column A =
  username/email, column B = password). The UI's username dropdown and the
  per-tab login come from here. Passwords are read server-side and passed to the
  engine via environment only — never shown in the UI, never logged.

To point at a different sheet, change `sheet.doc` (and the `tabs` gid map if the
tab layout differs).

### Login protection (set before exposing the app)

The web UI has its own login, separate from the TTD accounts. Configure it with
environment variables:

| Var | Meaning | Default |
|---|---|---|
| `APP_USERNAME` / `APP_PASSWORD` | dashboard login | `admin` / `changeme` |
| `APP_SECRET_KEY` | signs session cookies so logins survive restarts | random per start |
| `PORT` | port the web server listens on | `5005` |
| `HOST` | bind address (`127.0.0.1` = local only; `0.0.0.0` only behind a firewall) | `127.0.0.1` |
| `NODE_BIN` | Node binary used to run the dashboard server (not the engine) | `node` on `PATH` |
| `ENGINE_DIR` | override the engine directory (legacy alias: `JS_DIR`) | `<repo>/engine` |
| `PYTHON_BIN` | Python interpreter that runs the engine | `engine/.venv/bin/python` (Windows: `engine\.venv\Scripts\python.exe`), else `python3`/`python` on `PATH` |
| `CLIENT_DIST` | override the built React bundle served | `dashboard/client/dist` |

Generate a secret key:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## Run

### 1. Start a debuggable Chrome for the payment step

Booking opens the bank payment page in a Chrome the engine attaches to over the
DevTools port (default `9333`). Start it first:

```sh
./start-chrome-debug.sh        # launches Chrome with --remote-debugging-port=9333
```

On Windows: `.\start-chrome-debug.ps1`.

(The web UI also auto-starts this before a run and refuses to book if it can't,
so no unpayable order is ever created.)

### 2. Start the web UI

**Easiest — the process controller** (runs detached; survives Ctrl+C and closing
the terminal):

```sh
./run.sh start       # start in the background
./run.sh status      # check it
./run.sh stop        # stop it
./run.sh restart     # restart
./run.sh logs        # tail the server logs
```

**Or run it in the foreground**, with login protection:

```sh
cd dashboard
APP_USERNAME=admin APP_PASSWORD=your-strong-password \
  APP_SECRET_KEY=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))") \
  npm start
```

On Windows, `.\run.ps1 start|stop|status|restart|logs` does the same. Like
`run.sh`, `run.ps1 start` takes over the port if a leftover dashboard of this
project holds it, and refuses if another program does.

Then open **http://127.0.0.1:5005** and log in. Pick a sheet tab, bank, and
username, click **Start**, and complete the payment in the browser that opens.

> Running plainly (`npm start` with no env vars) uses the insecure default login
> `admin` / `changeme` — fine for localhost, never for an exposed host.

## Dev mode

```sh
cd dashboard
npm run dev     # Vite dev server + Express API together (proxied)
```

## Tests

```sh
cd dashboard && npm test                    # Express (node:test) + React (vitest)
cd engine && .venv/bin/python -m pytest     # engine unit tests (fully mocked)
npm --prefix dashboard/server run test:e2e  # dashboard + engine against a loopback mock TTD/Sheets
```

## The engine directly (without the UI)

See [`engine/README.md`](engine/README.md) for the full CLI. From `engine/`:
`python -m srivani_booking --config srivani-config.json [--submit | --when | --check]`,
`python -m srivani_booking.clean`, `python -m srivani_booking.setup_status`,
`python -m srivani_booking.collect_payment_api --har <file>`, plus flags like
`--tab`, `--gateway HDFC`, `--lead-ms`, `--continue-race-count`, `--debug`.

## Windows

`install.ps1`, `run.ps1` and `start-chrome-debug.ps1` are the PowerShell
counterparts of the shell scripts (they come from python-engine). They have not
been run on a Windows machine as part of this swap; see the engine swap report.

## Payment gateways

The engine routes by the bank's `pgId` resolved live from TTD:

- **UNION / ICICI** (`pgId` 1 / 11) → the WLPG checkout (redirect to
  `sendWLPGRequest.jsp`).
- **HDFC** (`pgId` 15) and other banks → **Razorpay** checkout: the engine
  posts `razorpaymentDetails`, opens Razorpay's checkout for the just-created
  order in the attached Chrome, and finalizes via `getPaymentResponseRazor`.

The UI's Bank dropdown offers **UNION, ICICI, HDFC**.

## Safety

- The booking POST is **never auto-retried**. On any error it reports the
  result as uncertain — check TTD history before retrying.
- A file lock plus attempt/payment markers prevent double-booking.
- Login credentials are passed to the engine via environment only (never on the
  command line, never logged).
- An HTTP 200 or an opened checkout page is **not** payment confirmation.

## Deploy (Ubuntu / systemd)

```sh
./install.sh --deploy          # install + enable the systemd service
# or directly:
sudo ./deploy/install-service.sh
```

Manage it with `systemctl status|restart|stop|disable bal` and
`journalctl -u bal -f`. Set the login password in `dashboard/bal.env` and
restart the service before exposing the app.
