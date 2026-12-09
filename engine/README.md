# SRIVANI Booking Engine (`js/`)

Clean Node.js booking engine for TTD SRIVANI current-day darshan slots, implementing the verified API sequence in `srivani-apis.txt`. At quota release time it acquires a fresh `/dms/continue` nonce, sends a single booking request (`POST /dms/srivaniCurrentDayDarshanBooking`), and opens the bank checkout tab in your running debug Chrome for manual payment while passively observing completion.

## Setup
Requires **Python 3.14** and Google Chrome (for the payment checkout). From `engine/`:

macOS / Linux:
```sh
python3.14 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt          # add requirements-dev.txt for the tests
python -m playwright install chromium
python -m srivani_booking.setup_status   # verify Python, packages, Chromium, and config
```
Windows (PowerShell):
```powershell
py -3.14 -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
python -m playwright install chromium
python -m srivani_booking.setup_status
```
The dashboard picks up `engine/.venv` automatically (or set `PYTHON_BIN`).

## Configuration (`srivani-config.json`)

| Field | Meaning |
|---|---|
| `darshan_date` | `"today"`, `YYYY-MM-DD`, or `DD-MMM-YYYY` (current IST date only) |
| `darshan_price_per_person` | Per-person darshan ticket price (INR) |
| `donation_per_person` | Per-person SRIVANI donation (INR) |
| `donation_extra` | Optional fixed INR amount added to total donation |
| `continue_race_count` | Concurrent `/dms/continue` requests at release (default `3`) |
| `continue_parallel` | `true` (default) races concurrent requests; `false` (`--continue-sequential`) spaces attempts across the lead window |
| `continue_timeout_seconds` | Per-request `/dms/continue` timeout in seconds (`0` = no timeout; missing defaults to `30`) |
| `continue_lead_ms` | Milliseconds before server `quotaReleaseTime` to fire `/dms/continue` (default `0`) |
| `quota_refresh_seconds` | Seconds before release to refresh `/dms/darshansummarySrivaniCurrentDay` for live `slottime` (default `120`, enabled by default) |
| `quota_wait_interval` | Poll interval in seconds while `Remaining Time` is `N/A` and quota is `0` (default `5`, min `1`) |
| `quota_wait_until` | IST cutoff `HH:MM:SS` after which `Remaining Time N/A` proceeds without waiting (default `"12:00:00"`) |
| `browser_http` | `false` (default) uses the Python HTTPS keep-alive transport. `true` (Chrome HTTP/2) is **not supported** by the Python engine: it prints one notice line and continues with the Python HTTPS transport |
| `booking_parameters` | `slot_id`, `slot_name` (`null` = auto from live `slottime`), `channel_type_id`, `darshan_type_id` |
| `sheet` | Google Sheet `doc`, Apps Script `webapp` / `login_details_webapp`, and `tabs` (`name -> gid`) |

## Commands
Run from `engine/` with the venv active (or use `.venv/bin/python`; on Windows `.venv\Scripts\python.exe`).

| Task | Command |
|---|---|
| Wait for release, submit once, open checkout | `python -m srivani_booking --config srivani-config.json --submit` |
| Archive prior attempt/payment markers and run | `python -m srivani_booking --config srivani-config.json --submit --force` |
| Validate config + sheet pilgrims offline | `python -m srivani_booking --config srivani-config.json` |
| Print today's quota release time (read-only) | `python -m srivani_booking --config srivani-config.json --when` |
| Verify live prerequisites without booking | `python -m srivani_booking --config srivani-config.json --check` |
| Remove local attempt/payment marker files | `python -m srivani_booking.clean` |
| Verify runtime dependencies and Chromium | `python -m srivani_booking.setup_status` |
| Redact and summarize an offline HAR capture | `python -m srivani_booking.collect_payment_api --har <file.har>` |
| Run the test suite | `python -m pytest -q` |

`python -m srivani_booking --help` prints all flags (`--tab`, `--gateway`, `--lead-ms`, `--continue-race-count`, `--debug`, ...).

## Booking Flow (`srivani-apis.txt`)

1. **Auth & Session** — `POST /v1/authenticate` (`--login-only` saves `<logs>/ttd-session.json`, `--session-keepalive` refreshes idle sessions, `--logout` clears it), followed by `POST /user/getUserContext`.
2. **8 Preparation Calls** — `getUserDetail/{userId}`, `isDonorFlag`, `darshansummarySrivaniCurrentDay`, `trustsandsubtrusts`, `getnoOfPersons/{donationAmount}`, `validateAmount`, `getlinkstatus`, and `GET /common/banks` (plus pre-booking payment profile/trust validation and read-only TTD booking server clock offset check; optional `--ntp`). No DNS pre-warming, connection pool pre-warming, or portal bootstrap pre-calls are made.
3. **Countdown & 120s Quota Refresh** — Counts down on the server clock to `release - continue_lead_ms` (default 0 ms; replaced by the measured TTD clock offset when one exists), refreshing `/dms/darshansummarySrivaniCurrentDay` once at `120s` (`quota_refresh_seconds`) before release to capture live `slottime`.
4. **Continue Race & Single Booking POST** — Races `/dms/continue` for the first `SUCCESS` + `paymentNonce`, aborts remaining racers, and immediately sends one `POST /dms/srivaniCurrentDayDarshanBooking`.
5. **Manual Checkout & Passive Observation** — Initiates WLPG (`POST /wlpgpayment/iciciPaymentDetails` 302 handoff for `UNION` / `ICICI`) or Razorpay (`POST /wlpgpayment/razorpaymentDetails` + `checkout.js` + `POST /wlpgpayment/getPaymentResponseRazor` for `HDFC`), attaches to your debug Chrome on port `9333`, and passively records completion evidence in `srivani-payment.json`.

## Safety Guarantees

- `POST /dms/srivaniCurrentDayDarshanBooking` and payment initiation POSTs are **never auto-retried**; any ambiguous failure exits with code `3` (`UNKNOWN RESULT`) and retains markers for human inspection.
- Advisory sidecar file locks (`.srivani-attempt.json.lock`, `.srivani-payment.json.lock`) prevent concurrent runs, while completed/prior markers archive cleanly to `logs/attempt/` and `logs/payment/`.
- Raw network exchanges (with tokens, cookies, nonces, and passwords redacted) are logged per run under `logs/debug/run-<timestamp>.log`, and redacted API shape captures are written under `logs/payment-api-captures/`.
