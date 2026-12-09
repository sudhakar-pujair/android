# Android app report

Branch `android` (from `python-ui`). The app lives in `android/`; `engine/` and `dashboard/`
are unchanged.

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

## Verified

- `bash android/scripts/e2e.sh`: exit 0. It boots AVD `srivani-test` (Android 15, arm64-v8a)
  headless and runs 6 e2e tests (3 in `E2ETest`, 3 in `PaymentE2ETest`) through the real UI against `mock-server/mock_server.py`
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
- JVM tests, adapter pytest, Compose/instrumented tests and lint from earlier steps (see the
  commit messages on this branch).
- Desktop regression: engine pytest 88 passed, 1 skipped (same as the baseline before the
  Android work). Dashboard `npm test`: same 141 pass / 8 fail as the `python-ui` baseline; the
  8 failures predate this branch and are unrelated to Android.

## Not verified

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
  Result: `bash scripts/e2e-repeat.sh 5` passed 5/5 from cold boots (65 to 67 s each, no abort
  lines, "python started in 1.1 to 1.8 s"). One earlier attempt lost its emulator because the
  tool session that launched the script was killed, not because of the app.
## Other additions

- Homebrew: `python@3.13` (Chaquopy needs a build Python of the same minor version;
  `brotli` has no Chaquopy wheel for 3.14), plus `android-commandlinetools`, `gradle` (wrapper
  bootstrap only) and SDK packages through `sdkmanager`.
