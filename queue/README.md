# SRIVANI booking and bank checkout

The booking client resolves the configured bank from TTD's live `/common/banks`
list and passes its `pgId` to `/wlpgpayment/iciciPaymentDetails`. Names and IDs are
not restricted to a local list. Matching ignores letter case and surrounding spaces.
An unknown bank or invalid/ambiguous catalog response stops before booking; the
client never substitutes a different bank.

The shared initiation endpoint is verified in captures for ICICI and UNION.
Using it for other catalog banks assumes TTD routes them by `pgId`; this has not
been verified in a captured checkout or live test. Catalog membership alone does
not establish payment compatibility. Unexpected payment responses stop without
retry, and an existing order must be reviewed on TTD before another attempt.
ICICI was verified in the earlier HAR captures; UNION was observed in the
6 October 2026 capture in `ch/outputs/srivani-full-network.har` (entries 58 and 203:
initiation HTTP 302 followed by checkout HTML HTTP 200). Raw captures are not
required to run the client or tests. A completed UNION checkout (`pgId: 1`) was
also observed in the 7 October 2026 HAR, including Paytm's terminal success
response and the TTD acknowledgement redirect.

```text
Session context → fresh prerequisites → release countdown → refreshed quota
  → /dms/continue → booking orderId
  → /wlpgpayment/iciciPaymentDetails → HTTP 302 Location
  → authenticated TTD checkout page → Paytm checkout → manual payment
  → observe Paytm terminal success → observe matching TTD acknowledgement redirect
```

It creates an order, initializes checkout and passively observes payment completion
in that browser. It never enters payment credentials, clicks payment controls or
approves UPI. The observed sequence does not independently verify settlement or
ticket issuance. New live TTD payment completion has not been tested by this
implementation.

## Install and run

Use Python 3.10+ on a desktop with a display:

```sh
python3 -m venv .venv-capture
.venv-capture/bin/python -m pip install -r requirements-capture.txt
.venv-capture/bin/python -m playwright install chromium

# Offline config preview: no requests.
.venv-capture/bin/python srivani_booking.py --config srivani-config.json

# For a NEW booking attempt only: use the gateway selected in your config.
./book
```

Alternatively, `bash setup.sh` installs the Python environment and Chromium on
Ubuntu or macOS. On Windows, run `powershell -ExecutionPolicy Bypass -File .\setup.ps1`
from the project folder to install the same requirements and Chromium in
`.venv-capture\Scripts\python.exe` and print PowerShell run/test commands.
The matching PowerShell shortcut for a **new booking attempt** is `.\book.ps1`.
Pass extra flags, for example `.\book.ps1 --no-ntp`.
It uses the project config, adds `--submit`, and runs from the project directory.
If your session blocks scripts, use
`powershell -ExecutionPolicy Bypass -File .\book.ps1`; additional flags still apply.

Check the installed packages on Ubuntu or macOS at any time with:

```sh
bash status.sh
```

On Windows, run `.\status.ps1` or use a temporary script-policy bypass:

```powershell
powershell -ExecutionPolicy Bypass -File .\status.ps1
```

Both status commands check the virtual environment, requirement
versions, Python dependency consistency, and Chromium startup on a headless blank
page; `status.sh` also checks Ubuntu packages when applicable. They share
`setup_status.py`, print `PASS`, `FAIL`, `WARN`, or `SKIP`, and exit with status 1 if a
required check fails, or 0 if all pass. They do not install packages or open
booking pages. A missing graphical display or config is a warning.

Use your existing filled booking config and accept the declarations only when
applicable. Login credentials come from `TTD_USERNAME` / `TTD_PASSWORD`, the config,
or the existing hidden password prompt. Keep personal details and credentials out
of Git. A rejected login stops the script; complete any required official login
checks normally. No old HAR token, nonce, order ID, or payment payload is replayed.

Each pilgrim can use Aadhaar (`id_proof_type: 1015`, exactly 12 ASCII digits with
a valid Verhoeff checksum) or
Passport (`id_proof_type: 1013`, 5–15 ASCII letters or digits). Store
`id_proof_number` as a JSON string. These codes and format rules come from the
captured TTD current-day portal JavaScript in `tirupatibalaji.ap.gov.in (1).har`;
the portal also uppercases Passport numbers before submission, which this client
now follows. The checksum checks input consistency, not identity. Pilgrim ages
are sent as JSON integers. A live Passport booking has not been tested. ID numbers are masked
in the pilgrim tables by default; `--show-id-proof` reveals them, and the existing
`--show-aadhaar` flag remains an alias.

`./book` respects `payment_gateway` in your config, for example `"UNION"`,
`"ICICI"`, `"HDFC"`, `"FEDERAL"`, or `"AB"`, provided TTD currently lists the name.
An explicit `--gateway BANK_NAME` overrides that setting. The bank catalog is
fetched once during preparation, before the countdown and `/dms/continue`.
ICICI is the default when `payment_gateway` is absent. Payment initiation has a
50-second timeout and is never retried automatically.

All live modes check `/user/getUserContext` after login for the matching account
and the captured enabled, active, unexpired, unlocked, SMS/email-verified flags.
Booking prerequisites also require `userCountry` 1001 in the live profile.
Unknown or missing required fields stop the run. CAPTCHA handling is unchanged
by these validation changes; this client does not reproduce the portal's human
form checks and must not be described as implementing the complete browser flow.

Zero quota is permitted during preparation before the release countdown. After
the countdown, the client reads **one fresh quota summary before Continue** and
requires sufficient `quotaCount`, an arrived release time, unchanged price and
valid donation limits. `--check` also requires sufficient quota. The older
`validate_quota_count` setting cannot disable this check. A snapshot does not
reserve seats; the booking API remains authoritative.

The countdown targets the reported release time using the measured clock offset.
The fresh summary request adds latency before `/dms/continue`; there is no longer
a promise to dispatch Continue exactly at release. A changed release time,
insufficient quota, invalid summary, or date rollover stops submission.
`slotName` is taken from the summary's live `slottime`, replacing a null or stale
configured name. Slot/channel/darshan IDs remain explicit configuration.
Booking follows one successful Continue response with its fresh nonce.

Login and JSON API requests default to a 120-second timeout, matching the
captured portal setting. Override with `--api-timeout 90` or config
`"api_timeout_seconds": 90` (positive integer seconds). The payment-initiation
timeout remains 50 seconds. A longer timeout does not fix a received HTTP 502.

A separate browser opens **after** `/dms/srivaniCurrentDayDarshanBooking` returns
an unambiguous `orderId` and the attempt guard is updated. No browser opens during
prerequisites or the release countdown, or for a failed/unknown booking response.
The script then initiates the selected payment gateway and loads the exact TTD checkout redirect.
Complete payment manually and close the checkout tabs when finished. Confirm the
final order/payment status and ticket in TTD history. Completion evidence is saved
as it arrives, before the browser closes.

This launch order means a missing browser/dependency can leave an unpaid booking
order. Install the browser before running `--submit`. If launch fails, payment
initiation is not sent and the booking guard is retained; do not resubmit the
booking to retry opening a browser. Review that existing order on TTD instead.

## Payment settings

These optional fields can be merged into your existing config:

```json
{
  "payment_gateway": "ICICI",
  "initiate_payment": true,
  "open_payment_page": true,
  "icici_payment": {
    "user_id": "a",
    "address": ""
  }
}
```

The `icici_payment` settings object is retained for compatibility and applies to
all selected banks. The payment payload's `userId` is literally `"a"` in the capture; it is distinct
from the authenticated account ID used for booking. This captured default is
configurable because its server-side meaning is not established. An empty address,
`behalf: ""`, `currency: "INR"`, and `modName: "EDON"` likewise match the capture.
Name, nullable last name, email and mobile come from the **live account profile**.
Trust 23/name/activity are checked against the live catalog. The gateway ID is
resolved from the live bank list and carried into the payment payload.
The amount is the validated booking total. All fields except the new order ID are
prepared before booking. Only an unambiguous top-level `orderId` response proceeds
to payment; conflicting or unfamiliar replies stay unknown.

Checkout opens as a new tab in a Chrome you start with remote debugging. The
script attaches to that browser over CDP and opens the checkout as a tab in it;
it never launches or owns a browser itself. If no browser is listening on the
port, booking fails with a clear message telling you how to start it (the order
is not resubmitted).

Easiest setup — use the helper at the repo root (one command, no profile-lock
conflicts, reused automatically if already running):

```
./start-chrome-debug.sh
```

It launches Chrome on port 9333 with a dedicated debug profile
(`~/.chrome-debug-booking`), so it does NOT collide with your everyday Chrome's
profile lock. Then open the launcher (http://127.0.0.1:5001) IN THAT WINDOW and
run your booking. IMPORTANT: leave that Chrome window open for the whole booking
— if you close it the debug port dies and booking will stop before checkout.

Manual alternative (starts the debug port on your DEFAULT profile — you must
FULLY QUIT Chrome first, or you get a `SingletonLock … Operation not permitted`
error because your running Chrome already holds the profile):

```
# macOS
'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' --remote-debugging-port=9333
# Linux
google-chrome --remote-debugging-port=9333
# Windows
chrome.exe --remote-debugging-port=9333
```

`payment_remote_debugging_port` (default `9333`) sets that port; use a free port
if `9333` is already taken on the machine, and start your browser with the same
port (pass it to the helper with `PORT=9444 ./start-chrome-debug.sh`).
`payment_browser_channel` (`"chrome"` or `"msedge"`) is still validated but
only records which browser you intend to use; the script attaches to whatever is
listening on the port. The Playwright dependency remains required. `open_payment_page: false` permits
headless initiation and saves the redirect, but the saved URL alone may not work
in another browser without the original authenticated context. For no automatic
payment-initiation request at all, set `initiate_payment: false`.

The browser uses the current token and the same fresh nonce on the exact TTD JSP
request only, with redirects/retries disabled on that authenticated fetch. It
renders TTD's returned HTML at its official origin and lets that page load Paytm.
TTD token/nonce headers are not installed globally or forwarded to Paytm.
Implementation reference: [Playwright route.fetch](https://playwright.dev/python/docs/api/class-route#route-fetch).

## Saved state and retries

`srivani-attempt.json` is created in the project root before the booking POST;
`srivani-payment.json` is created before the payment POST. Outcomes are replaced
atomically. The payment
file holds the server-issued token-bearing checkout URL with owner-only POSIX
permissions. Session tokens/nonces and profile details are not saved there, and
the checkout URL is not printed to terminal logs.

While checkout is open, the client watches the exact Paytm
`POST /theia/v1/transactionStatus` response. It requires
`body.txnInfo.STATUS: "TXN_SUCCESS"`, `RESPCODE: "01"`,
`isPollingRequired: false`, and an INR amount and order ID matching this booking.
A generic `"Success"` response while polling continues does not confirm payment.
The terminal gateway result changes the saved state to
`gateway_success_ttd_unverified`.

The client then watches the exact TTD
`POST /wlpgpayment/getPaymentResponsePaytm` callback. A matching successful
payment payload with this order ID and amount, followed by HTTP 302 to the official
`/index.html#/acknowledgement_Srivani_currentday` route, changes the state to
`payment_completion_observed`. These observations replace the private payment
file atomically and immediately. Completion metadata saves status, amount and
acknowledgement flags; it does not save raw tokens, checksums or UPI details.
If saving fails, the previous private guard remains and the latest observation
stays pending. The client retries the local write at most once per second for
that observation while checkout is open, and attempts a final save on exit.
It reports if evidence remains unsaved. Closing the original checkout tab keeps
observation running in any remaining payment popup.
The observer correlates the merchant ID, transaction ID and checksum in memory;
this comparison does not cryptographically verify the checksum. Completion
detection remains active with `--no-capture`; the capture report is separate.

Missing or failed responses leave completion unverified. Contradictory valid
transaction identities change the state to `payment_confirmation_conflict` and
require review; a mismatch is not a paid result. Observing
Paytm success alone means TTD acknowledgement remains unverified; observing the
full sequence still does not independently establish settlement, receipt or ticket
issuance. Outcomes retain the booking/payment records until a new booking run
archives a confirmed previous booking as described below. Observation
adds no requests, network retries or payment approvals.

When `./book`, `.\book.ps1`, or `--submit` starts with a confirmed **failed or
successful** previous booking, its active attempt marker is moved to
`log/srivani-attempt-<timestamp>-<id>.json` before login, allowing a new booking.
For a successful previous booking, an existing associated payment record is also
moved to `log/srivani-payment-<timestamp>-<id>.json`. Both archives are established
before either active file is removed, with matching order IDs checked when the
attempt record contains one. Archives preserve contents and permissions; repeated
runs keep separate files. The next booking POST creates a new
`srivani-attempt.json` at the project root. Preview, `--when`, and `--check` leave
these records untouched.

Unknown, timed-out, in-flight, or unreadable attempts remain in place and stop
a new booking. An existing payment record without a successful attempt also
blocks a new run. Archiving a successful booking starts a new order; it does not
resume or retry that order's payment. An OS file lock prevents overlapping runs
from archiving or overwriting each other's attempt/payment files. Its hidden
`.srivani-attempt.json.lock` and `.srivani-payment.json.lock` files stay in place;
the OS releases the locks when the process ends.

An active marker saved at the previous `log/srivani-attempt.json` default is
restored to the root before these checks. If both paths contain a marker,
submission stops without overwriting either. `--attempt-file PATH` overrides
the active marker path and places its archives in a sibling `log/` folder.
Payment archives likewise go to a sibling `log/` folder beside `--payment-file`.

HTTP errors (including 502) and timeouts on Continue/booking/payment POSTs are not retried
automatically. A 502 response does not establish whether TTD created an order;
the attempt remains uncertain until reviewed in TTD history. Known preparation
reads/validations retry HTTP 502/503/504 at most three times, with minimum waits of
0.5, 1, and 2 seconds. A valid `Retry-After` takes precedence when longer; malformed
values or waits over 60 seconds stop the run. HTTP 429 stops without retrying.
Continue is issued once because its nonce/retry semantics are unverified.
Booking starts only after Continue returns a fresh nonce.
These retries can tolerate a brief gateway failure but cannot repair TTD's
upstream service. Do not delete
uncertain markers or rerun `--submit` simply to reopen checkout; a confirmed
previous success will be archived and the command will start a new booking.
A browser failure or timeout does
not prove the order/payment failed: review TTD transaction history first. The
client has no implemented payment-only resume command or independent settlement
or ticket confirmation API.

## Read-only history and receipt evidence

These opt-in commands use endpoints identified in the captured portal JavaScript.
Their successful responses were **not captured in the supplied HAR**, so they
remain live-unverified. They log in, validate session context, and save evidence
for manual review. They do not create orders, resume payment, clear attempt
guards, infer settlement, or declare a ticket issued. An empty history response
does not establish that a timed-out booking failed.

Use identifiers from your existing TTD order. Use the Python command directly:
`./book` and `book.ps1` always add `--submit` and cannot be used for these modes.

```sh
python3 srivani_booking.py --config srivani-config.json --history --output log/history.json
python3 srivani_booking.py --config srivani-config.json --darshan-receipt BOOKING_NUMBER --output log/darshan-receipt.json
python3 srivani_booking.py --config srivani-config.json --donation-receipt OFFERING_ID --output log/donation-receipt.pdf
```

The output directory must exist; use a new filename for each request. Existing
files and booking-state output paths are rejected before login. The read modes
work even when the booking date or pilgrim configuration is no longer valid.
Credential configuration or `TTD_USERNAME`/`TTD_PASSWORD` is still required.

History requires a `srivaniDarshanList` array. Darshan receipt retrieval saves
JSON data, not a generated PDF: the captured receipt controller consumes JSON
despite the endpoint's `Pdf` suffix. Donation receipt retrieval follows the
returned path only under the same TTD `/pdf/edonation/` directory, disables
redirects, and requires a PDF response of at most 10 MB. Recovery requests are
not retried automatically. Output may contain personal information and is
saved atomically without overwriting, with owner-only permissions on POSIX.
The default `log/` directory is excluded from Git.

The booking client still uses the configured slot/channel/darshan IDs and the
server's release time; those values must match the current official flow. Quota
availability and eligibility remain enforced by TTD. Offline preview and `--check`
do not reserve tickets.

## Validation and API evidence

```sh
python3 -m unittest discover -s tests -v

# Optional real-browser test against a local fake server (no TTD traffic).
.venv-capture/bin/python tests/browser_smoke_icici.py
.venv-capture/bin/python tests/browser_smoke_confirmation.py
```

The tests use synthetic profiles, orders, tokens, HTTP responses and browser
callbacks. See [srivani-apis.txt](srivani-apis.txt) for the recorded endpoints and
completion evidence. The captured TTD `getAckDetails` response contains only null
fields and is not used to determine payment status. The receipt endpoint
`/dms/srivaniAdvanceDarshanPdf/{bookingNumber}` was found in captured JavaScript;
no receipt download request was captured. The optional read-only receipt tools
above are therefore unverified against live responses; ticket verification is not
implemented.

## Queue injection

`queue_injecting.py` provides direct queue injection that bypasses the normal
`/dms/continue` flow. It inserts a request at a specific position in the queue —
position 1 = front (processed next) — skipping deduplication and capacity checks.

### Using the inject script

The `./inject` shell script (or `.\inject.ps1` on Windows) runs the full booking
flow with inject mode enabled. It is identical to `./book` but adds `--inject`
automatically:

```sh
./inject                        # inject at position 1 (front)
./inject --inject-position 2    # inject at position 2
./inject --no-ntp               # inject without NTP clock sync
```

On Windows:
```powershell
.\inject.ps1
.\inject.ps1 --inject-position 2
.\inject.ps1 --no-ntp
```

### Inject position

The inject position defaults to `1` (front of queue). You can configure it in
`srivani-config.json` so you don't need to pass it on the CLI every time:

```json
{
  "inject_position": 1
}
```

The CLI `--inject-position` flag overrides the config value when both are set.

### When inject fires

Inject fires **at release time zero** — exactly when the countdown hits zero.
The full booking flow still runs first (login → validation → quota → countdown),
then at the moment of release, the inject bypasses the normal queue and POSTs
directly to `/dms/continue` with the configured position.

### Using `queue_injecting.py` directly

For standalone injection without the full booking flow:

```sh
python3 queue_injecting.py \
  --request-id "your-id" \
  --payload-file path/to/payload.json \
  --inject

# Inject at a specific position
python3 queue_injecting.py \
  --request-id "your-id" \
  --payload-file path/to/payload.json \
  --inject --position 3
```

The payload file must contain a JSON object. The response is printed as JSON;
exit status is 0 for acceptance and 1 for rejection or a connection error.
Use `--timeout` for longer waits and `--auth-header` or `QUEUE_AUTHORIZATION`
for authorization. HTTPS certificate verification is enabled.

### Normal vs inject

| | `./book` | `./inject` |
|---|---|---|
| Login / validation / countdown | ✅ | ✅ |
| `/dms/continue` | Normal flow | Inject bypass |
| Dedup check | Yes | No |
| Capacity check | Yes | No |
| Queue position | Tail | Configurable (default: front) |

## Local queue submission

`queue_injecting.py` submits one user-supplied request to the existing API at
`https://localhost:443/queue/enqueue`. It uses Python's standard library and
requires no extra packages. Run it manually when you want to join the queue,
including during peak load:

```sh
python3 queue_injecting.py --request-id "$QUEUE_REQUEST_ID" --payload-file path/to/request.json
```

Set `QUEUE_REQUEST_ID` to your request's unique ID. The payload file must contain
the JSON object required by your server. The client sends that object unchanged
inside `payload`, your ID as `test_id`, and `allow_duplicate: false`. The existing
server must implement this contract and respond with a boolean `ok`, optionally
a positive integer `position`, `size`, and a rejection `reason`. The response is
printed as JSON; exit status is 0 for acceptance and 1 for rejection or a
connection/response error. Invalid input exits with status 2 before submission.

The default network timeout is 30 seconds; use `--timeout 60` for longer waits.
Set `QUEUE_AUTHORIZATION` or pass `--auth-header` if the API requires authorization.
HTTPS certificate verification is enabled. For a certificate issued by a local
CA, add `--ca-file path/to/local-ca.pem`; the certificate must cover `localhost`.
`--base-url` can select another HTTPS localhost origin.

Running without request input submits nothing. The client generates no requests,
does not retry submissions or follow redirects, and leaves admission and ordering
to the server. If a submission times out or its response cannot be interpreted,
check the server for the supplied ID before submitting again. This command does
not start a server, schedule submissions, or invoke the TTD booking workflow.

## Collect the real payment gateway API

Capture is enabled by default for live runs of `srivani_booking.py`, including
`./book`. The shared collector records Python login, booking and payment initiation
requests, then watches the same checkout browser and its gateway tabs/popups.
The browser still opens only after a successful booking response. Payment remains
manual. Capture adds no API requests or retries.

`./book` uses `.venv-capture/bin/python` when available, then `.venv/bin/python`,
then `python3` from your PATH. Use the setup above to install Playwright in the
project environment for browser checkout.

```sh
./book
# Optional: choose a NEW report filename
./book --capture-file log/payment-api-captures/payment-api-capture-my-run.json
# Optional: disable capture
./book --no-capture
```

Reports from both the booking client and standalone collector default to
`log/payment-api-captures/payment-api-capture-<timestamp>-<id>.json`.
The folder is created automatically for default captures; custom output paths
require an existing parent folder. Close the checkout
browser after completing your manual payment to finish the run and save the report.
Normal errors and Ctrl+C also save it. Offline preview creates no report; `--when`
and `--check` capture only the calls they make. An existing output path stops the
run before login. A forced kill or power loss can leave an empty report marked
`recording`; it is not a completed capture.

Python response fields come from bytes already read by the client. HTTP error and
redirect responses record status/redirect metadata without consuming their bodies.
The report combines events with `source: python` or `source: browser`. NTP, server
to server requests, and unrelated browser sessions are outside this capture.

You can still run `collect_payment_api.py` separately to observe a manual payment
continuation. That standalone mode opens its own browser and never submits a
booking, clicks Pay, replays requests, or approves payment.

One-time setup (live mode):

```sh
python3 -m venv .venv-capture
.venv-capture/bin/python -m pip install -r requirements-capture.txt
.venv-capture/bin/python -m playwright install chromium
```

Start capture on your desktop:

```sh
.venv-capture/bin/python collect_payment_api.py
```

On Windows, replace `.venv-capture/bin/python` with
`.venv-capture\Scripts\python.exe`. You may pass `--channel chrome` or
`--channel msedge` to use that installed browser instead of downloading Chromium.
The collector opens a separate browser session, not your existing profile or the
Python booking session. Complete login/OTP/CAPTCHA normally in that window.

1. Find the existing order's pending-payment option on TTD. Do not create a new
   booking just to capture traffic. If TTD offers no continuation, this collector
   cannot invent one.
2. Before clicking **Continue/Pay**, press Enter in the terminal to start recording.
3. Select the gateway on TTD and let checkout appear. You need not approve payment.
4. Press Enter in the terminal again to save and close the capture browser. Ctrl+C
   also saves collected events during normal interruption. If you intend to finish
   payment in this window, do so manually before stopping the capture.

The timestamped `payment-api-capture-*.json` report contains chronological HTTP
methods, endpoint paths, statuses, request header **names**, JSON/form payload
field structure, response field structure, and HTTP redirect destinations. It
includes requests in gateway popups/tabs within the capture browser context.
It omits static assets and captures at most 2,000 requests. Candidate endpoints
are heuristic hints: inspect the TTD request immediately preceding gateway
checkout. A 404 candidate is evidence of failure, not a usable endpoint, and an
HTTP 200 does not confirm payment.

Payload values and header values are omitted; URL query strings/fragments are
removed and likely path identifiers masked. Reports are created with owner-only
permissions on POSIX and never overwrite existing files. Paths and field names
can still contain identifiers: review before sharing. Raw HAR exports can contain
credentials and should stay private. Both default reports and HAR files are
Git-ignored. Custom `--output` and `--capture-file` paths need equivalent care.

If live capture is unavailable or the portal rejects this browser, use normal
Chrome DevTools: **Network → All**, clear filters, enable **Preserve log**, and
export a HAR covering the manual payment continuation. Analyze it offline with
standard Python (no Playwright installation required):

```sh
python3 collect_payment_api.py --har /path/to/payment.har
```

The report describes the observed API; it does not automatically wire it into
`srivani_booking.py`. The order/session requirements and response must be verified
first. Missing HAR response bodies remain absent from the report. Server-to-server
calls and traffic outside the capture browser context are not visible.

Implementation uses [Playwright network events](https://playwright.dev/python/docs/network).
Run collector tests without contacting TTD:

```sh
python3 -m unittest discover -s tests -v
```

## Google Sheets booking data

Both JSON configuration and the existing published Google Sheets CSV source are
supported. The configured `sheet` block selects the same document and default
`A1` tab as `queue-sheet`. Use `--tab A2` to select another configured tab.
Existing queue/retry and payment settings are unchanged.

```sh
# Preview sheet data; sends no booking or payment request.
python3 srivani_booking.py --config srivani-config.json --tab A2
# Start a new booking using tab A2.
./book --tab A2
```

On Windows, use `.\book.ps1 --tab A2`. The wrappers forward the tab flag.
Use `./inject --tab A2` (or `.\inject.ps1 --tab A2`) for the queue injection workflow.

Each tab contains a pilgrim table headed `name, age, gender, id_proof_type,
id_proof_number`, with one to four pilgrim rows. Extra columns are ignored.
An optional `Username, Password, UPI ID` header and a following values row supply
credentials and the UPI ID. Present sheet values replace their JSON counterparts;
`TTD_USERNAME` and `TTD_PASSWORD` environment variables still take precedence.
Missing credential values keep the JSON/environment fallback. Pilgrim rows still
pass the normal booking validation. These branches keep browser checkout;
reading `UPI ID` does not enable backend UPI payments.

Selection order is `--tab`, then `sheet.default_tab`, then `pilgrims_sheet_csv`.
A `sheet.tabs` map resolves names to numeric gids. Alternatively, set
`sheet.by_name` to `true` to select visible tab names without maintaining a gid
map. A single-tab setup may use `pilgrims_sheet_csv` with a Google CSV export URL.
Remove both sheet settings to use only the existing JSON pilgrim list.
The source must be readable without Google authentication; published CSV contents
are accessible to anyone with the link. No Google account or Sheet is modified.
History and receipt recovery modes skip the sheet and continue using the local/environment login.

Sheet errors stop before login or booking; they do not silently use an old
pilgrim list. The integration tests mock all sheet and booking requests:

```sh
python3 -m unittest discover -s tests -p 'test_sheet_source.py'
```
