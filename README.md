# TTD SRIVANI Booking Automation

Automates booking a TTD SRIVANI current-day darshan slot at quota-release time,
then opens the bank payment checkout for a human to complete manually. It never
enters payment details or approves UPI itself.

The project is two parts:

- **`js/`** — the booking **engine**: a Node.js CLI that logs in, runs the
  prerequisite calls, times the submission to the quota-release instant, fires
  one booking request, and on success opens the bank checkout. Payment is always
  completed by hand.
- **`dashboard/`** — the **web UI**: a single Node.js **Express** service that
  serves a **React** single-page app plus a JSON/SSE API. It lets you pick a
  sheet tab, bank, and options, launches the `js` engine as a child process, and
  streams its live output to the browser.

> The web layer was previously a Python/Flask app (`server/`); it has been
> replaced by the Express + React stack in `dashboard/`. The engine in `js/` is
> the single source of truth for booking logic.

## Architecture

```
┌───────────────────────────┐
│ Browser (React SPA)        │   dashboard/client  (Vite + React, plain JSX)
└─────────────┬──────────────┘
              │  JSON API + SSE (one port, default 5001)
┌─────────────▼──────────────┐
│ Express web server         │   dashboard/server  (Node, plain JS/ESM)
│  - session-cookie auth     │
│  - /api/config|usernames|  │
│    upi|pilgrims|start|stop │
│  - /stream (SSE log tail)  │
└─────────────┬──────────────┘
              │  spawns: node src/srivaniBooking.js --submit ...
┌─────────────▼──────────────┐
│ Booking engine             │   js/  (Node CLI; unchanged by the UI)
│  - prep, countdown, book   │
│  - payment checkout        │
└────────────────────────────┘
```

The Express server reads the engine's `js/srivani-config.json` and reuses
`js/src/sheetSource.js` for sheet parsing. It never modifies anything under
`js/`; it only reads config and runs the engine.

## Requirements

- **Node.js 18+** (the engine and server are ESM).
- A graphical desktop session for the payment step — the checkout opens a
  **visible browser** you pay in. On a headless server use a desktop, X
  forwarding, or a virtual display (xvfb), or set `"open_payment_page": false`
  in `js/srivani-config.json`.
- **Playwright + Chromium** for the engine's browser automation
  (`cd js && npm run setup`).

## Install

From the repo root:

```sh
./install.sh            # installs the dashboard stack and engine deps
```

Or manually:

```sh
# Web UI (Express server + React client, then build the client bundle)
cd dashboard
npm run install:all
npm run build

# Booking engine
cd ../js
npm install
npx playwright install chromium   # or: npm run setup
```

## Run the web UI

```sh
cd dashboard

# With login protection (recommended):
APP_USERNAME=admin APP_PASSWORD=yourpass \
  APP_SECRET_KEY=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))") \
  npm start
# then open http://127.0.0.1:5001

# Or plainly (uses the built-in default login admin/password — insecure):
npm start
```

Environment variables:

| Var | Meaning | Default |
|---|---|---|
| `PORT` | port the Express service listens on | `5001` |
| `HOST` | bind address | `127.0.0.1` |
| `APP_USERNAME` / `APP_PASSWORD` | primary login account | `admin` / `password` |
| `APP_SECRET_KEY` | signs session cookies (set it so logins survive restarts) | random per start |
| `NODE_BIN` | Node binary used to spawn the engine | `node` on `PATH` |
| `JS_DIR` | override the engine directory | `<repo>/js` |
| `CLIENT_DIST` | override the built React bundle served by Express | `dashboard/client/dist` |

### Payment checkout browser

Booking opens the bank payment page in a **debuggable Chrome** that the engine
attaches to over the DevTools port (default `9333`). Start it before booking:

```sh
./start-chrome-debug.sh        # launches Chrome with --remote-debugging-port=9333
```

The web UI also auto-starts this helper before a run and refuses to book if a
debuggable browser can't be brought up, so no unpayable order is created.

## Dev mode

```sh
cd dashboard
npm run dev     # Vite dev server + Express API together (proxied)
```

## Tests

```sh
cd dashboard && npm test     # Express (node:test) + React (vitest)
cd js        && npm test     # engine unit tests (node --test, fully mocked)
```

## The engine directly (without the UI)

See [`js/README.md`](js/README.md) for the full CLI: `npm run book`, `when`,
`check`, `preview`, `clean`, `status`, `capture`, plus flags like
`--tab`, `--gateway HDFC`, `--lead-ms`, `--continue-race-count`, `--debug`.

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
