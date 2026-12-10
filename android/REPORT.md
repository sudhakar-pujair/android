# Android app report

Branch `android` (from `python-ui`). The app lives in `android/`; `engine/` and `dashboard/`
are unchanged.

## New UI (overview with sections)

The Compose UI follows the mockups in `docs/design/` (copied from `android-designs/overview-sections`;
the r1-r5 Run / Settings revisions take precedence over 02 / 06 / 12). Tabs: Overview, Run, Pilgrims,
History, Settings (the old Configuration and Logs tabs are gone). Account and Quota open from Overview;
the log view opens from History; the checkout screen keeps its WebView and bridge and only got the
new header, order banner and payment-watch card.

- Booking process as 7 checkpoints (Reserve username, TTD login, Prepare, Countdown & quota refresh,
  Get nonce, Book (sent once), Pay & confirm) on the Run tab before, during and after a run
  (`domain/Checkpoints.kt`, from the transcript; the golden `RunSummary` JSON is unchanged).
- Run options (racers, parallel Continue, lead, quota refresh, refresh seconds, default bank) and the
  start mode (Scheduled / Immediate) are in Settings now. The Run tab has one Login / Logout button
  and the UPI section with Copy.
- Data additions: `AppSettings` gained `continueParallel`, `quotaRefresh`, `defaultBank`, `startMode`,
  `showAadhaar`, `showUpi`; `AppsScriptUser` gained optional `locked`, `lockedBy`, `bookedToday`;
  run statistics (`RunStats.kt`), race info (`Racers.kt`), pilgrim checks, suggestions and log-view
  tabs/redaction (`LogView.kt`) are computed from saved transcripts. No new network calls.
- Settings keeps editable fields the mockup shows read-only or leaves out (Sheet id, Tabs, both web app
  URLs, schedule threshold), because the app has no other place to set them.
- History now refreshes its list when the tab is shown and when a run ends (before, runs finished while
  the app was open did not appear until a restart). Text uses CSS-like line height (1.2 em, no
  letter spacing) to match the mockups; the live log cuts long lines with "…".

### Values shown as "unavailable"

Never invented; shown as `unavailable` (or not shown, where noted):

- Hedges: the engine prints no hedge lines, so hedge counts are unavailable; only racers and the
  winner (`racer N WON in X ms`) are shown. "Avg nonce" is that winner time, not the design's hedge
  timing, and unavailable when no saved run has it.
- Apps Script: the deployed `Usernames.gs` list returns only non-locked usernames, so "locked by
  others" and "booked today" are unavailable; "available" is the list size.
- Overview / Quota: Fires at (local), Released, Failed, Website timer, Donation range, Darshan per
  person, Persons allowed, clock-offset uncertainty are always unavailable. Release time, Available,
  Success / Pending, reporting slot and clock offset appear only after a run printed them. Bank
  amount shows `BANK · unavailable`. Quota Refresh re-reads local state only.
- Account: next keep-alive time is unavailable (not tracked). The design's "password stored
  encrypted" is not shown: the password is never stored (read from the sheet at login); only the
  session token is encrypted, and the screen says so. The TTD session shows "saved", not "valid"
  (validity is not checked offline).
- Pilgrims: Total (donation) and the persons-vs-donation check are unavailable (donation not known).
- Run result: "Marked booked in sheet" and "Login Details row" are unavailable (the app does not
  track their outcome on screen; the mock confirms both happen). Settings "Engine Python" is
  unavailable until the interpreter started.
- Checkpoint times: from transcript line stamps; checkpoint 1 has no time unless the controller
  supplies it; checkpoint 7 uses the last stamp before the payment line. Prepare shows the engine's
  `[prep k/N]` count (7 or 8).
- Checkout: bank and order come from the run summary, `unavailable` if absent. Log-view tabs are
  derived (Booking = without debug/trace lines, Debug = all, Payment = lines about payment); the
  engine has no separate streams.

### Screenshots

`docs/screenshots/*.png` are emulator screenshots (AVD `srivani-test`, 1080x2400, mock data) taken by
`androidTest/.../shots/ScreenshotTour.kt` with `UiAutomation.takeScreenshot()` (the same frame buffer
as `adb exec-out screencap`, taken from inside the test so each state is captured at the right
moment) and pulled by `e2e.sh` when `E2E_SHOTS_DIR` is set. Screens: Overview (empty and after runs),
Run (logged out, logged in, scheduled, live, failed, success), Account, Quota, Pilgrims, Checkout,
History, Log view, Settings, and dark Settings / Overview / Run / History.
`docs/screenshots/comparison-board.png` (from `comparison-board.html`, headless Chrome; no PIL or
ImageMagick on this machine) shows each next to its mockup. Remaining visible differences: the
emulator's density and system font make everything larger than the 390 pt mockups; mock data differs
from the mockup data; the success banner is light green instead of the mockup's solid green; the
design's hedge and "locked by others" values are unavailable (above).

### Verification of the new UI

Run on branch `android`, AVD `srivani-test` (Android 15, arm64-v8a), 10 Dec 2026 IST:

- `./gradlew assembleDebug testDebugUnitTest lint connectedDebugAndroidTest`: assembleDebug,
  testDebugUnitTest (78 JVM tests, 0 failures) and lint (0 errors, 44 warnings) passed. The first
  `connectedDebugAndroidTest` on the freshly booted emulator failed: the e2e tests found a stale
  `mock-origin.txt` with no mock running (ConnectException), and `CheckoutBridgeTest.razorpayResultReachesTheBridge`
  timed out once while the emulator was still settling. After clearing the stale file the rerun passed:
  55 tests, 11 skipped (e2e package and `ScreenshotTour` skip themselves without the mock), 0 failed.
- `bash scripts/e2e.sh`: E2E OK, 10/10 tests through the new UI (Run tab, username picker, one
  Login / Logout button asserted to flip, checkpoint states asserted after the full booking
  (1-6 done, 7 not done) and the sold-out run (1-5 done, 6 failed)), booking POST count 1 per run,
  no FORTIFY / Fatal signal / tombstone / process-died lines, logcat free of the test password, token and
  payment checksum. Test change: `openTab("Run")` dismisses a result view left by the previous test with
  **New booking** (the controller is shared across tests); the 9 failures before that fix were
  all "no picker-username node".
- `bash scripts/e2e-repeat.sh 3`: 3/3 PASS from cold boots (362, 365, 562 s), 0 abort lines.
- `ScreenshotTour` through `e2e.sh`: E2E OK, 2 booking POSTs for its 2 runs (one each), 19 screenshots.
- Adapter pytest: 58 passed. Engine pytest: 88 passed, 1 skipped (same as before).
- `git status` shows no changes under `engine/` or `dashboard/`; the dashboard tests were not rerun
  (nothing they cover changed, and running them here could disturb the dashboard on :5005).

## Engine changes

None. `git diff python-ui -- engine dashboard` is empty.

The engine is staged into the APK at build time (Gradle `Sync` of `engine/srivani_booking/*.py`
and `engine/srivani-config.json` into `android/app/build/generated/`). Device-specific behaviour
is added by the adapter `android/app/src/main/python/srivani_android/runner.py`, which patches
module attributes for the length of one run and restores them afterwards:

| Engine name | Replaced with | Why |
| --- | --- | --- |
| `srivani_booking.srivani_booking.read_session_file` / `write_session_file` / `clear_session_file` | functions backed by the Kotlin `SecureStore` (EncryptedSharedPreferences) | the TTD token and cookies never touch a plain file |
| `srivani_booking.srivani_booking._install_sigint` | no-op | signal handlers only work on the main thread; Stop cancels the engine task instead (exit 130, same stop message) |
| `icici_payment.CheckoutBrowser`, `razorpay_payment.RazorpayCheckoutBrowser` | `checkout.AndroidCheckoutBrowser`, `checkout.AndroidRazorpayBrowser` | WebView checkout instead of Chrome over CDP |
| `sys.stdout` / `sys.stderr` | line writer to Kotlin that redacts the password and token | live output and transcripts |
| `http.BASE` / `http.MOCK_HOST` | re-applied from `SRIVANI_MOCK_ORIGIN` per run (debug builds only) | `BASE` is computed at import time |

The engine always runs with `--no-browser-login` (there is no CDP browser on the phone). The
password reaches the engine only through `os.environ["TTD_PASSWORD"]` during the call.

## Dashboard features not ported

| Dashboard feature | Status in the app |
| --- | --- |
| Password gate (`/login`, `/logout`, auth cookie, `authRoutes.js`) | Not ported. The phone's own lock screen protects the app. |
| SSE stream (`/stream`) | Replaced by an in-app `StateFlow` (Run and Logs screens). |
| Branch selector (`/api/config/:branch`, multiple engines) | Not ported. One engine is bundled. |
| Chrome launch and CDP payment observer (`chrome.js`, `cdp.py`) | Replaced by the WebView checkout screen. UNION / ICICI completion is observed by page hooks and WebView redirects whose evidence is replayed into the engine's `PaymentCompletion` (`checkout.py` `_Evidence`, `checkout/EvidenceFilter.kt`); see Limitations in README. |
| Clear attempt marker (`POST /api/attempt/clear`) | Not ported. Before each run the app moves leftover attempt/payment markers to `<noBackupFilesDir>/engine/attempt/` and `.../engine/payment/` (port of the dashboard's `archiveMarkers`), so no manual clear is needed. |
| Log clear endpoints (`DELETE /api/logs/:kind`) | Not ported. Saved transcripts can be opened and deleted one at a time on the Logs screen. Engine debug logs (`debug/run-*.log`) and payment captures stay in private app storage and are not shown. |
| Pilgrims and UPI preview (`/api/pilgrims/:branch`, `/api/upi/:branch`) | Ported: the Run screen's Pilgrims card (one sheet fetch via `bridge.load_tab_preview`), masked IDs and UPI like the dashboard, read-only `Tickets: N` = pilgrim count. |
| `/api/hostname` | The Login Details row uses the phone model (`Build.MODEL`) as hostname. |
| Usernames list, lock / unlock / booked, Login Details append, session, keep-alive, start / stop, run summary | Ported to Kotlin (`AppsScriptClient`, `LoginDetailsClient`, `RunController`, `SessionKeepAlive`, `RunSummary`). `RunSummary` is checked against golden output of `dashboard/server/src/runSummary.js` for 16 fixture transcripts. |

## Foreground service type and scheduled start
- `RunService` stays `dataSync`: a run is a network sync with TTD. Android 14+ caps `dataSync` at
  6 hours per 24 hours (Android 15 calls `onTimeout`). `specialUse` has no cap, but it needs a Play
  special-use declaration and would only hide the limit, so the design keeps each run well under
  it instead.
- A start whose release is more than the threshold (default 5 h) away runs no service while it
  waits. An exact alarm (`setAlarmClock`, permission `SCHEDULE_EXACT_ALARM` with a Settings prompt;
  `USE_EXACT_ALARM` is not declared because Play restricts it to alarm and calendar apps) fires
  at release minus the lead (default 30 min) and starts the `dataSync` service from the alarm, which
  Android allows for exact alarms. The run therefore lasts about 30 min plus the booking.
- Session keep-alive while waiting is alarm driven: `setExactAndAllowWhileIdle` every 10 min starts
  `KeepAliveService` (type `shortService`, 3 min limit, `onTimeout` stops it), which runs one
  keep-alive ping. Exit 4 (session expired) clears the session and posts a notification; the session
  is re-created at the start alarm with the password read from the Usernames sheet again.
- `BootReceiver` (`BOOT_COMPLETED`, `MY_PACKAGE_REPLACED`) sets the alarms again and never starts a
  `dataSync` service from boot (not allowed on Android 15). If the wake-up time passed while the phone
  was off but the release is still ahead, it posts "Scheduled start was missed" and drops the schedule.
- `RunService.onTimeout` (`TimeoutPolicy.decide`): no run -> stop the service; run and no booking POST
  yet -> stop it like the Stop button (exit 130, username released) with a notification; booking POST
  sent (the engine output reached the winning `/dms/continue` racer line or "Booking POST sent") ->
  never cancel, notification "finish payment in the app", detach the notification and stop the service.
  The flag is coarse and set from the winner line, which the engine prints just before the POST.
- When Android refuses the `dataSync` start (budget used up, Android 14+/15), `RunService` posts a
  notification and still runs the engine in the process.
- The schedule (`ScheduleStore`, a JSON file in `noBackupFilesDir`) holds the run options only, never
  the password or the TTD token.
## Verified
- `bash android/scripts/e2e.sh`: exit 0. It boots AVD `srivani-test` (Android 15, arm64-v8a)
  headless and runs 10 e2e tests (3 in `E2ETest`, 3 in `PaymentE2ETest`, 3 in `ScheduledStartE2ETest`, 1 in `FgsTimeoutE2ETest`) through the real UI against `mock-server/mock_server.py`
  over `adb reverse`:
  - Full booking: lock through the reservation web app, TTD login with the sheet password,
    session in EncryptedSharedPreferences, quota summary, a 25 s countdown, 2-way
    `/dms/continue` race, exactly one booking POST, one WLPG initiation, the checkout URL loaded in
    the WebView with `ttd-auth-token` and `x-payment-nonce` on the request, Close checkout, exit 0,
    Status (order id) and Result on screen, one Login Details row (tickets 1), username unlocked,
    transcript saved with `BOOKING RESPONSE`.
  - Sold-out quota: the engine warns and still races; the mock rejects the single booking POST as
    TTD does ("Quota exceeded"); no payment initiation, no checkout, exit 2, Result on screen, one
    Login Details row, username unlocked.
  - Payment completion (`PaymentE2ETest`): with the mock Paytm flow the page's status poll and callback
    form are captured by the WebView hooks, replayed into the engine's `PaymentCompletion`, and after
    Close checkout the app prints "Payment completion observed.", records booked once and does not
    unlock. With the failure flow nothing is booked and the username is unlocked. HDFC: the Razorpay
    handler result is completed directly (the real `checkout.js` cannot load offline), the finalize
    POST goes once through the TTD client, booked is recorded once. Booking POST count is 1 in each.
  - No test password, token or payment checksum in any file under the app's data directory, in the transcript, or
    in logcat.
- Scheduled start (`ScheduledStartE2ETest`, shortened timings: threshold 20 s, lead 15 s, keep-alive 10 s,
  `appops set ... SCHEDULE_EXACT_ALARM allow` by `e2e.sh`):
  - Release 75 s out, Start: the Scheduled card appears, the schedule fires 15 s before the release,
    `AlarmManager.nextAlarmClock` equals it, no engine run (run id unchanged), no `RunService`
    (`dumpsys`), 0 booking POSTs. The alarm-driven keep-alive adds `/dms/darshansummarySrivaniCurrentDay`
    requests before the fire time. The alarm then starts the run with no click (run id increments),
    one booking POST, checkout opens, exit 0, the schedule and the alarm are gone.
  - Cancel scheduled start: alarm and schedule cleared, username unlocked, nothing runs past the
    fire time, 0 booking POSTs, 0 `/dms/continue`.
  - A release inside the threshold starts at once with no schedule.
- Android 15 dataSync timeout on the emulator (`FgsTimeoutE2ETest`): the test sets
  `device_config put activity_manager data_sync_fgs_timeout_duration 20000`, starts a run with a
  180 s countdown and sends the app to the background (the budget only counts while the app is not
  on top). The system logs "FGS (dataSync) timed out", `onTimeout` stops the run like Stop: exit 130,
  no booking POST, no `/dms/continue`, username unlocked, the "6-hour limit" notification posted. The
  config value is deleted afterwards. The "booking already sent" branch is covered by
  `TimeoutPolicyTest` only (the mock cannot hold a run after the POST for long enough).
- Reboot re-arm, by hand on the emulator (once): a schedule file with a fire time 3 h ahead was
  written with `run-as`, the app was launched once (so it is not in the stopped state), then
  `adb shell svc power reboot`. After boot `dumpsys alarm` showed the `StartAlarmReceiver` alarm clock at
  the stored fire time and the `KeepAliveReceiver` alarm 10 min out. Without the app launch after
  `am force-stop` Android delivers no `BOOT_COMPLETED` (stopped state), as for every app.
- JVM scheduled-start tests: `StartPlannerTest` (8.5 h out -> scheduled at release minus 30 min, 4 h /
  passed / missing -> immediate, lead >= threshold rejected, IST parsing), `TimeoutPolicyTest`, controller
  tests (schedule persisted, cancel, fire once, second fire no-op, re-login once when the session expired,
  failed login releases the username, booking-POST flag), settings and schedule store tests.
- Final integration run of all features together (branch `android`, AVD `srivani-test`, Android 15):
  - `./gradlew assembleDebug testDebugUnitTest lint`: BUILD SUCCESSFUL, 56 JVM tests, 0 failures; lint
    0 errors (28 warnings).
  - `./gradlew connectedDebugAndroidTest` on the headless AVD: 44 tests, 34 passed, 10 skipped (the e2e
    package skips itself without `mock-origin.txt`), 0 failed. This includes the Compose screen tests
    (`RunScreenTest` pilgrim card and scheduled card, `ConfigurationScreenTest`, `SettingsScreenTest`),
    `CheckoutBridgeTest` and `EngineSmokeTest` with the concurrent Python start.
  - Adapter pytest (`app/src/test/python`): 58 passed.
  - `bash scripts/e2e-repeat.sh 5` with the final 10-test e2e suite: 5/5 PASS, each from a cold boot
    (326 to 332 s per iteration, 0 abort lines, logcat free of the test password, token and payment
    checksum, emulator stopped afterwards). These ran between 07:25 and 07:55 IST, so the sold-out test
    used the mock's shifted clock; earlier full passes of the same suite ran after 12:00 IST.
- Desktop regression: engine pytest 88 passed, 1 skipped (same as the baseline before the
  Android work). Dashboard server tests (`npm --prefix server test`, the first half of `npm test`, run
  in a temporary copy of `dashboard/` and `engine/` with the main checkout's `node_modules` linked
  read-only): 149 tests, 143 pass, 6 fail; the recorded `python-ui` baseline is 141 pass / 8 fail. The
  failures are environment-dependent (engine `parse_cli` and the Python-engine e2e need the engine
  venv) and `git diff python-ui -- engine dashboard` is empty, so they are not caused by this branch.
  The client tests (`vitest run`, not reached by `npm test` because the server step fails) give
  88 pass / 11 fail on the same unchanged code.

## Not verified
- Scheduled start: a real 8.5 h wait, real Doze and OEM alarm behaviour, an automated reboot test
  (the re-arm was checked once by hand, see Verified; the missed-start notification after a reboot
  past the fire time was not), `onTimeout` on a physical phone and its "booking already sent" branch on
  any device (`TimeoutPolicyTest` only), the refusal of the `dataSync` start when the daily budget is
  used up, and the Settings screen that grants exact alarms (the E2E grants it with `appops`).
- A start on a sold-out day before 12:00 IST: the engine (unchanged) polls for quota until 12:00 IST
  and then books, so a `dataSync` run started early in the morning can reach the 6-hour limit and be
  stopped by `onTimeout` before the booking POST. Only the policy is tested (`TimeoutPolicyTest`, the
  20 s emulator timeout); no long real wait was run.
- No run against real TTD, a real bank gateway, real Google Sheets or the deployed Apps Script web
  apps. In particular: TTD's real WLPG redirect chain inside a WebView (the auth headers go on the
  first request only, as the desktop Playwright route did), Razorpay's real `checkout.js` and UPI
  intents, and Apps Script's cross-host 302 redirect through `HttpURLConnection`.
- Real Paytm / WLPG page behaviour for payment completion: the page scripts, whether the XHR / form
  hooks are installed before the status poll, CSP effects, the real status-poll cadence, and that
  the real status poll comes from `https://securegw.paytm.in`. Only the mock pages were exercised.
- The HDFC (Razorpay) path with the real `checkout.js`. The e2e completes the checkout request
  directly; the WebView with an offline page is covered by `CheckoutBridgeTest`.
- A physical phone, the `x86_64` ABI, a signed release build, OEM battery savers, the Android 14+
  6-hour `dataSync` limit, Stop pressed during a real countdown on a device (covered by JVM
  controller tests and adapter pytest), and session keep-alive timing on a device.
- Startup abort on a cold emulator boot (`FORTIFY: pthread_mutex_lock called on a destroyed mutex`
  in `hwuiTask`, seen in early runs even for `EngineSmokeTest`). A mutex used after destruction in
  `hwuiTask` is a process that is already exiting, so the abort is a symptom of the process being
  torn down (instrumentation ending or the emulator being stopped), not of Python start. The
  cause was not reproduced again after these changes, so it is not proven to be a single bug.
  Hardening: Python now starts through one path, `data/PythonRuntime.ensureStarted` (synchronized,
  idempotent) used by `App`, `ChaquopyEngine`, `PythonSheets` and `EngineSmokeTest`, and `App`
  starts it once on a 16 MB-stack thread so it never starts lazily during the first frame.
  `e2e.sh` fails on `FORTIFY`, `Fatal signal`, `tombstone` or `Process ... has died` in logcat.
  Result: `bash scripts/e2e-repeat.sh 5` passed 5/5 from cold boots with the 2-test suite of that
  step (65 to 67 s each, no abort lines, "python started in 1.1 to 1.8 s"), and again with the final
  10-test suite (see Verified). No FORTIFY, Fatal signal, tombstone or process-died line appeared in
  any of the cold-boot runs since. One earlier attempt lost its emulator because the tool session that
  launched the script was killed, not because of the app.
- E2E failures seen during the final runs that were test-setup problems, not app bugs, and are fixed
  in `e2e.sh` and the mock: (1) near IST midnight the mock's same-day release times wrapped
  (`FgsTimeoutE2ETest` saw a passed release and booked at once; the sold-out test saw a release
  23 h away and Start scheduled instead of running); (2) before 12:00 IST the sold-out test never
  ended, because the engine waits for quota until `quota_wait_until` (12:00 IST) before booking;
  (3) app data left by an interrupted run gave the Run screen a stale "Logged in as" label.
## Other additions

- Homebrew: `python@3.13` (Chaquopy needs a build Python of the same minor version;
  `brotli` has no Chaquopy wheel for 3.14), plus `android-commandlinetools`, `gradle` (wrapper
  bootstrap only) and SDK packages through `sdkmanager`.
