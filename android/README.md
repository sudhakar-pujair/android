# Srivani Booking for Android

A native Android app (Kotlin, Jetpack Compose) that runs the unmodified Python booking engine
(`engine/srivani_booking`) on the phone through [Chaquopy](https://chaquo.com/chaquopy/) 17.2 and
Python 3.13. The booking hot path (login, quota wait, `/dms/continue` race, the single booking
POST, payment initiation) runs in one Python process inside the app. TTD's payment page opens
in an in-app WebView.

The desktop engine (`engine/`) and dashboard (`dashboard/`) are unchanged and still work as before.

## Layout

| Path | What it is |
| --- | --- |
| `app/src/main/java/com/srivani/booking/` | Kotlin app: `data/` (settings, encrypted session store, Apps Script clients, Chaquopy engine), `domain/` (run controller, run summary, keep-alive), `service/` (foreground service), `checkout/` (WebView payment screen), `ui/` (Compose screens) |
| `app/src/main/python/srivani_android/` | Python adapter: `runner.py` (runs the engine in-process), `checkout.py` (WebView checkout instead of Chrome/CDP), `bridge.py` (sheet reads for Kotlin) |
| `app/build.gradle.kts` | Stages `../engine/srivani_booking/*.py` and `../engine/srivani-config.json` into `build/generated/` at build time; no engine copy is committed |
| `mock-server/mock_server.py` | Loopback mock of TTD, Google Sheets and both Apps Script web apps (used by the end-to-end test only) |
| `scripts/e2e.sh` | Emulator end-to-end test against the mock |
| `scripts/e2e-repeat.sh` | Runs e2e.sh N times from cold boots and summarises |
| `REPORT.md` | Engine changes, dashboard features not ported, what is not verified |

## Build

Needs: JDK 17 to 21 (AGP 8.13 does not run on newer JDKs), the Android SDK (platform 35,
build-tools 35.0.0), and Python 3.13 on the build machine (Chaquopy compiles the Python code with it).

macOS with Homebrew (what this project was built with):

```sh
brew install --cask android-commandlinetools
brew install python@3.13 openjdk@21
export ANDROID_HOME=/opt/homebrew/share/android-commandlinetools
sdkmanager "platforms;android-35" "build-tools;35.0.0" "platform-tools"
echo "sdk.dir=$ANDROID_HOME" > android/local.properties

cd android
JAVA_HOME=/opt/homebrew/opt/openjdk@21 ./gradlew assembleDebug
# APK: android/app/build/outputs/apk/debug/app-debug.apk
```

`app/build.gradle.kts` sets `buildPython("/opt/homebrew/bin/python3.13")`; change that path on
another machine.

A release APK (`./gradlew assembleRelease`) is unsigned. Sign it with your own keystore
(`apksigner sign --ks my.keystore app-release-unsigned.apk`) before installing. Only the debug
build accepts the mock server; the release build has cleartext HTTP disabled.

APK ABIs: `arm64-v8a` (phones, Apple-silicon emulators) and `x86_64` (Intel emulators). Android 10
(API 29) or newer.

## Install

With USB debugging enabled on the phone (Settings > About phone > tap Build number 7 times, then
Settings > System > Developer options > USB debugging):

```sh
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
```

Sideloading without a computer: copy the APK to the phone (USB, cloud drive, chat to yourself),
open it from the Files app, allow "Install unknown apps" for that app when Android asks, then
install. Android may show a Play Protect warning for an app not from the Play Store.

## First start

1. Allow notifications when asked (Android 13+). The run notification, its Stop button and the
   "Payment page is ready" prompt need it.
2. **Settings > Allow background activity** opens Android's battery-optimization prompt. Allow it,
   otherwise Android can pause the app while it waits for the quota release. Some phone makers
   (Xiaomi, Oppo, Vivo, Samsung, OnePlus) also have their own "auto start" or "app battery saver"
   switches; set the app to "No restrictions" there too.
3. **Configuration**: the fields start with the engine's own defaults from
   `engine/srivani-config.json`.
   - Google Sheet id, and Tabs as `NAME=gid` lines (one per booking tab).
   - Username reservation web app URL (`Usernames.gs`, lock/unlock/booked) and Login Details web
     app URL (`LoginDetails.gs`). Leave a URL empty to turn that feature off.
   - Retry times (1-100), Continue lead ms (0-10000), Quota refresh seconds (1-600).
   - Save. "Reset to defaults" goes back to the engine defaults.
   - Settings also has the theme (System / Light / Dark).

## Booking run

On **Run**:

1. Type the username or tap **Load usernames** (non-locked names from the reservation web app),
   pick the tab and the bank (UNION / ICICI / HDFC). There is no tickets field: the **Pilgrims**
   card loads the tab's pilgrims from the sheet (also on tab change and **Refresh**), shows
   `Tickets: N` (N = number of pilgrims, recorded in the Login Details row) and one line per pilgrim.
   IDs are masked unless **Show Aadhaar numbers** is on; the UPI ID is masked (`***@okbank`)
   unless **Show UPI** is on. If the sheet cannot be read the card shows the error and tickets is 0;
   Start stays available because the engine reads the sheet itself.
2. **Log in** reserves the username through the web app (when configured) and logs in to TTD.
   The password comes from the Usernames sheet; it is handed to the engine in memory and is never
   saved by the app. The TTD session (token and cookies) is kept only in
   EncryptedSharedPreferences (Android Keystore).
3. **Start** runs the engine (`--submit`). A foreground notification with a Stop button keeps the
   app alive; a wake lock and a low-latency Wi-Fi lock are held only while the run is active. The
   Status card shows the steps, countdown, quota and order id; the Result card shows the outcome.
4. When the booking is accepted the TTD payment page opens in the in-app browser (or tap the
   "Payment page is ready" notification if Android blocked opening it). Pay there, then tap
   **Close checkout**. UPI app links on the page open the UPI app.
5. **Stop** ends a run like Ctrl+C on the desktop (exit code 130). The booking POST is sent at most
   once per run and is never retried.
6. At run end the app appends one Login Details row and releases the username (or marks it booked
   when payment completion was observed).

**Logs** shows the live output and saved transcripts (`run-YYYYMMDD-HHMMSS-mmm.log`, no secrets) with open and
delete. While the app is open and idle, a logged-in TTD session is refreshed after 8 minutes
without activity (same as the dashboard).

## Tests

```sh
cd android
export JAVA_HOME=/opt/homebrew/opt/openjdk@21 ANDROID_HOME=/opt/homebrew/share/android-commandlinetools
./gradlew testDebugUnitTest                 # JVM tests (run summary golden files, clients, controller)
./gradlew connectedDebugAndroidTest         # device tests, needs an emulator or phone (E2ETest skips itself)
bash scripts/e2e.sh                         # emulator end-to-end against the mock (boots AVD srivani-test if no device)
bash scripts/e2e-repeat.sh 5                # e2e.sh N times, each from a cold-booted emulator, with a summary table
# adapter tests (desktop Python with the engine's test deps):
PYTHONPATH=../engine:app/src/main/python ../engine/.venv/bin/python -m pytest app/src/test/python
```

`scripts/e2e.sh` starts `mock-server/mock_server.py` on `127.0.0.1:18765` (`MOCK_PORT` to
change), uses `adb reverse` so the emulator's `127.0.0.1` reaches it, writes the mock origin to the
debug app's private `no_backup/mock-origin.txt`, runs the `com.srivani.booking.e2e` package
(`EXPECTED_TESTS`, default 6), checks logcat for the test password, token and payment checksum and for
FORTIFY / Fatal signal / tombstone / process-died lines, and stops the mock (and the emulator, if it booted it). It never contacts real
TTD, banks, Google Sheets or Apps Script.

## Limitations

- **UNION / ICICI payment completion is observed in the WebView, not through CDP.** Hooks injected
  into the checkout page report the Paytm status poll (`POST /theia/v1/transactionStatus`) and the
  TTD callback form (`/wlpgpayment/getPaymentResponsePaytm`), and the WebView sees the redirect to
  `#/acknowledgement_Srivani_currentday/...`. The adapter replays that evidence into the engine's own
  `PaymentCompletion`, so the engine decides and prints "Payment completion observed." (the app then
  records booked). This relies on the real Paytm and TTD pages behaving like the ones the desktop
  observer sees (same URLs, scripts allowed to run, hooks installed before the status poll). If
  they do not, the engine prints "Payment completion was not observed" and you must confirm the
  order in TTD history; the username is then released rather than marked booked. HDFC (Razorpay)
  completion is observed because the TTD calls stay in Python.
- No Chrome or remote-debugging browser login: the app always logs in over HTTP (`--no-browser-login`).
- Android 14+ limits `dataSync` foreground services to 6 hours a day; start a run within a few
  hours of the release time.
- Android may still delay a backgrounded app on aggressive OEM battery savers even with the
  exemption; keep the screen on or the app in front near the release time.
- One engine only (no branch selector) and no dashboard login page.
- Not tested against real TTD from a phone yet (see `REPORT.md`).
