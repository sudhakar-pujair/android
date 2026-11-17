# SRIVANI Booking

Node.js CLI that books a TTD SRIVANI current-day darshan slot at quota release
time, then opens the bank checkout for you to pay manually. It automates the
prerequisites, times the submission, fires one booking request, and stops — it
never enters payment details or approves UPI.

## Setup

Needs Node.js 18+ (same steps on Windows, macOS, Linux).

```sh
npm install
npx playwright install chromium   # or: npm run setup  (does both)
npm run status                    # verify environment
```

## Configure

Edit `srivani-config.json`:

| Field | Meaning |
|---|---|
| `darshan_date` | `"today"` or `DD-MMM-YYYY` |
| `darshan_price_per_person` | per-person darshan price |
| `donation_per_person` | per-person donation |
| `continue_race_count` | total `/dms/continue` attempts (default 3), sent one at a time and spread evenly from `continue_lead_ms` before the release time to the release time; never more than this many |
| `continue_parallel` | `true` sends all `continue_race_count` attempts at once (first success wins, the rest are cancelled) instead of one at a time. One burst, no second round. Set by the dashboard's "Parallel Continue" checkbox (ticked by default there) or by `--continue-parallel`. When the engine is run directly it stays off unless given |
| `continue_timeout_seconds` | per-request timeout (50 — server can be slow at release) |
| `continue_lead_ms` | fire `/dms/continue` this many ms before release (0 = at release) |
| `warm_lead_ms` | pre-establish pooled TLS connections this many ms before release so release-time requests skip the handshake (default 3000; 0 disables) |
| `warm_count` | how many sockets to pre-warm (default `continue_race_count + 1`; 0 disables) |
| `booking_parameters` | `slot_id`, `slot_name`, `channel_type_id`, `darshan_type_id` |
| `sheet` | Google Sheet id, default tab, and tab→gid map |

Pilgrims come from the Google Sheet (or a JSON `pilgrims` list). Login:
set `TTD_USERNAME` / `TTD_PASSWORD` env vars, or they come from the sheet/config.

## Commands

```sh
npm run book              # new booking attempt (waits for release, submits once)
npm run book:force        # same, but clear old attempt/payment markers first
npm run preview           # show config + pilgrims; sends nothing
npm run when              # print the quota release time (read-only)
npm run check             # verify live prerequisites without booking
npm run clean             # delete attempt/payment marker files
npm run status            # environment check
npm run capture           # observe an existing order's payment (no booking)
```

Add flags after `--`:

```sh
npm run book -- --tab D1              # pick a sheet tab
npm run book -- --gateway UNION       # override payment gateway
npm run book -- --lead-ms 0           # fire continue exactly at release
npm run book -- --debug               # log raw TTD request/response traffic
npm run book -- --force               # clear markers before this run
```

## How it works

1. **Prep** — logs in and runs the 7 prerequisite calls, resolves the bank
   (`pgId`) from TTD's live list, measures the clock offset.
2. **Countdown** — waits to `continue_lead_ms` before the server release time.
3. **Continue** — sends `/dms/continue` one request at a time, at most N times in
   total, evenly spaced from `continue_lead_ms` before release up to the release
   time (N=16, lead 3000 ms: one every 200 ms). The first `SUCCESS` with a
   `paymentNonce` ends it and no more are sent; after N attempts it stops.
   With `continue_parallel` (the dashboard's default) the N requests go out together
   instead, at `continue_lead_ms` before release: the first `SUCCESS` wins and the others
   are cancelled. There is no spacing and no second round, so a burst sent too early is
   refused as "not open yet". In earlier runs requests sent about 2.5 s before release were
   refused, and ones sent about 1.5 to 2 s before were held and then served; keep the lead
   at 2000 ms or less.
4. **Book** — one `POST /dms/srivaniCurrentDayDarshanBooking` with that nonce.
5. **Pay** — on an `orderId`, opens the bank checkout in a browser; you pay
   manually. The app passively observes the result.

## Safety

- The booking POST is **never auto-retried**. On any error (502/timeout/etc.) it
  reports the result as uncertain — check TTD history before retrying.
- Non-booking prep calls retry 502/503/504 (4 tries, 0.5s/1s/2s backoff).
- A file lock + attempt/payment markers prevent double-booking. `--force` or
  `npm run clean` clears them when you knowingly want a fresh run.
- 401/403 stops the run (re-login needed). Unknown bank stops before booking.

## Debugging

`--debug` logs the raw network exchange with TTD — request line, headers
(token/nonce redacted), and the server's **verbatim** response (status, headers,
body). Add `--debug-file <path>` to also write it to a file.

```sh
npm run book:force -- --tab D1 --debug --debug-file log/debug/debug.log
```

## Files

- `src/` — application modules (`srivaniBooking.js` is the engine)
- `srivani-config.json` — your settings
- `log/` — capture reports and archived markers (gitignored)
