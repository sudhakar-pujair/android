#!/usr/bin/env bash
# End-to-end run of the debug app on an emulator against the loopback mock server.
#
#   bash android/scripts/e2e.sh
#
# Starts the mock (python3, 127.0.0.1 only), boots the AVD headless when no device is online,
# builds and installs the debug + androidTest APKs, `adb reverse`s the mock port, points the debug
# app at it (SRIVANI_MOCK_ORIGIN via <noBackupFilesDir>/mock-origin.txt) and runs
# every test in the com.srivani.booking.e2e package. Then it greps logcat for the test password and token.
# It never contacts real TTD, banks, Google Sheets or Apps Script. Everything it started is stopped
# on exit (mock, adb reverse, and the emulator only if this script booted it).
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ANDROID_DIR="$(cd "$HERE/.." && pwd)"
# AGP 8.13 needs JDK 17-21 (the system default may be newer), so JAVA_HOME is forced unless E2E_JAVA_HOME is set.
export JAVA_HOME="${E2E_JAVA_HOME:-/opt/homebrew/opt/openjdk@21}"
export ANDROID_HOME="${ANDROID_HOME:-/opt/homebrew/share/android-commandlinetools}"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
ADB="${ADB:-adb}"
AVD="${AVD:-srivani-test}"
PORT="${MOCK_PORT:-18765}"
PKG=com.srivani.booking
TEST_PKG=$PKG.test
USER_NAME="e2e.user@example.com"
PASSWORD="e2e-secret-pw"
TOKEN="e2e-token-0123456789"
CHECKSUM="chk-E2E-CHECKSUM-0001"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/srivani-e2e.XXXXXX")"

MOCK_PID=""
EMU_PID=""
STARTED_EMU=0
RC=1
# Number of tests in the e2e package (later features bump this).
EXPECTED_TESTS="${EXPECTED_TESTS:-10}"

log() { printf '[e2e] %s\n' "$*"; }

cleanup() {
  set +e
  [ -n "$MOCK_PID" ] && kill "$MOCK_PID" 2>/dev/null && wait "$MOCK_PID" 2>/dev/null
  if "$ADB" get-state >/dev/null 2>&1; then
    "$ADB" shell run-as "$PKG" rm -f no_backup/mock-origin.txt 2>/dev/null
    "$ADB" shell am force-stop "$PKG" 2>/dev/null
    "$ADB" reverse --remove "tcp:$PORT" 2>/dev/null
  fi
  if [ "$STARTED_EMU" = 1 ]; then
    "$ADB" emu kill >/dev/null 2>&1
    for _ in $(seq 1 30); do
      kill -0 "$EMU_PID" 2>/dev/null || break
      sleep 1
    done
    kill "$EMU_PID" 2>/dev/null
  fi
  rm -rf "$WORK"
  log "cleanup done (mock stopped$([ "$STARTED_EMU" = 1 ] && echo ', emulator stopped'))"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# ---- mock server
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  log "port $PORT is already in use; set MOCK_PORT to a free port"
  exit 1
fi
python3 "$ANDROID_DIR/mock-server/mock_server.py" --port "$PORT" --username "$USER_NAME" --password "$PASSWORD" \
  >"$WORK/mock.log" 2>&1 &
MOCK_PID=$!
for _ in $(seq 1 50); do
  grep -q MOCK_READY "$WORK/mock.log" 2>/dev/null && break
  sleep 0.1
done
grep -q MOCK_READY "$WORK/mock.log" || { log "mock server did not start"; cat "$WORK/mock.log"; exit 1; }
log "mock server on 127.0.0.1:$PORT (pid $MOCK_PID)"

# ---- emulator
"$ADB" start-server >/dev/null 2>&1
if ! "$ADB" get-state >/dev/null 2>&1; then
  log "booting AVD $AVD headless"
  "$ANDROID_HOME/emulator/emulator" -avd "$AVD" -no-window -no-audio -no-snapshot -no-boot-anim -gpu "${E2E_GPU:-swiftshader_indirect}" \
    >"$WORK/emulator.log" 2>&1 &
  EMU_PID=$!
  STARTED_EMU=1
  "$ADB" wait-for-device
  for _ in $(seq 1 180); do
    [ "$("$ADB" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ] && break
    sleep 2
  done
  [ "$("$ADB" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ] || { log "emulator did not boot"; exit 1; }
  sleep 5
else
  log "using the already running device"
fi
"$ADB" shell settings put global window_animation_scale 0 >/dev/null 2>&1
"$ADB" shell settings put global transition_animation_scale 0 >/dev/null 2>&1
"$ADB" shell settings put global animator_duration_scale 0 >/dev/null 2>&1

# ---- build and install
log "building debug and androidTest APKs"
(cd "$ANDROID_DIR" && ./gradlew --console=plain -q assembleDebug assembleDebugAndroidTest) || { log "build failed"; exit 1; }
APK="$ANDROID_DIR/app/build/outputs/apk/debug/app-debug.apk"
TEST_APK="$ANDROID_DIR/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk"
"$ADB" install -r -t "$APK" >/dev/null || { log "install failed"; exit 1; }
"$ADB" install -r -t "$TEST_APK" >/dev/null || { log "test install failed"; exit 1; }
# Start from empty app data: a session, schedule or settings left by an interrupted earlier run
# would otherwise be read by the Run screen before the tests' setUp clears them.
"$ADB" shell pm clear "$PKG" >/dev/null || { log "could not clear app data"; exit 1; }
"$ADB" shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS >/dev/null 2>&1
# Scheduled-start tests need the exact-alarm allowance (a user toggle in Settings on a real phone).
"$ADB" shell appops set "$PKG" SCHEDULE_EXACT_ALARM allow >/dev/null 2>&1

# ---- wire the app to the mock
"$ADB" reverse "tcp:$PORT" "tcp:$PORT" >/dev/null
"$ADB" shell am force-stop "$PKG"
"$ADB" shell "run-as $PKG sh -c 'mkdir -p no_backup && echo http://127.0.0.1:$PORT > no_backup/mock-origin.txt'" \
  || { log "could not write mock-origin.txt"; exit 1; }
"$ADB" logcat -c

# ---- run the test
# TTD's quotaReleaseTime is a same-day IST HH:MM:SS, and the mock derives it from the clock
# (sold-out: now - 10 min; open: now + up to 180 s). Near IST midnight those wrap to the other
# side of the day, so the engine and StartPlanner (correctly) read them as ~24 h away or already
# passed and the tests fail. Wait until 00:12 IST when the suite would overlap 23:45-00:12 IST.
IST_SECS=$(( 10#$(TZ=Asia/Kolkata date +%H) * 3600 + 10#$(TZ=Asia/Kolkata date +%M) * 60 + 10#$(TZ=Asia/Kolkata date +%S) ))
if [ "$IST_SECS" -ge 85500 ] || [ "$IST_SECS" -lt 720 ]; then
  WAIT_SECS=$(( (720 - IST_SECS + 86400) % 86400 ))
  log "IST time is near midnight; waiting ${WAIT_SECS}s until 00:12 IST so mock release times stay on one IST day"
  sleep "$WAIT_SECS"
  # The screen may have timed out meanwhile.
  "$ADB" shell input keyevent KEYCODE_WAKEUP >/dev/null 2>&1
  "$ADB" shell wm dismiss-keyguard >/dev/null 2>&1
  "$ADB" logcat -c
fi
log "running e2e tests"
if [ -n "${E2E_TEST:-}" ]; then FILTER=(-e class "$E2E_TEST"); else FILTER=(-e package "$PKG.e2e"); fi
"$ADB" shell am instrument -w -r "${FILTER[@]}" \
  "$TEST_PKG/androidx.test.runner.AndroidJUnitRunner" >"$WORK/instrument.txt" 2>&1
grep -E "^(INSTRUMENTATION_STATUS: (test|stack)=|INSTRUMENTATION_STATUS_CODE|INSTRUMENTATION_RESULT|INSTRUMENTATION_CODE)" "$WORK/instrument.txt" | head -80
"$ADB" logcat -b all -d >"$WORK/logcat.txt" 2>&1
# Screenshots saved by com.srivani.booking.shots.ScreenshotTour (only when asked for).
if [ -n "${E2E_SHOTS_DIR:-}" ]; then
  mkdir -p "$E2E_SHOTS_DIR"
  "$ADB" pull "/sdcard/Android/data/$PKG/files/shots/." "$E2E_SHOTS_DIR" >/dev/null 2>&1 \
    && log "screenshots pulled to $E2E_SHOTS_DIR" || log "no screenshots to pull"
fi

FAIL=0
# Raw instrumentation status codes: 1 start, 0 pass, -1 error, -2 failure, -3 ignored, -4 assumption failure (skipped).
PASSED=$(grep -c "^INSTRUMENTATION_STATUS_CODE: 0" "$WORK/instrument.txt")
if grep -Eq "^INSTRUMENTATION_STATUS_CODE: (-1|-2|-3|-4)" "$WORK/instrument.txt"; then FAIL=1; fi
if ! grep -q "^INSTRUMENTATION_CODE: -1" "$WORK/instrument.txt"; then FAIL=1; fi
if [ -z "${E2E_TEST:-}" ] && [ "$PASSED" -ne "$EXPECTED_TESTS" ]; then log "expected $EXPECTED_TESTS passing tests, saw $PASSED"; FAIL=1; fi
log "$PASSED test(s) passed (expected $EXPECTED_TESTS)"
grep -E "^INSTRUMENTATION_STATUS: test=" "$WORK/instrument.txt" | sort -u | sed 's/^INSTRUMENTATION_STATUS: test=/[e2e]   test: /'
# Process aborts: any of these in logcat is a failure even when the tests passed.
if grep -E "FORTIFY|Fatal signal|tombstone|Process com\.srivani\.booking has died" "$WORK/logcat.txt" >"$WORK/abort.txt"; then
  log "FAIL: process abort markers in logcat:"
  head -10 "$WORK/abort.txt"
  FAIL=1
else
  log "no FORTIFY / Fatal signal / tombstone / process-died lines in logcat"
fi
if [ -n "${E2E_LOG_DIR:-}" ] && [ -d "$E2E_LOG_DIR" ]; then
  # Redact the test-only secrets before keeping a copy.
  sed -e "s/$PASSWORD/<pw>/g" -e "s/$TOKEN/<token>/g" "$WORK/logcat.txt" >"$E2E_LOG_DIR/logcat.txt"
  grep -E "^INSTRUMENTATION" "$WORK/instrument.txt" >"$E2E_LOG_DIR/instrument.txt"
fi

# No secrets in logcat (password, token, payment checksum).
if grep -F -e "$PASSWORD" -e "$TOKEN" -e "$CHECKSUM" "$WORK/logcat.txt" >/dev/null; then
  log "FAIL: password, token or payment checksum found in logcat"
  FAIL=1
else
  log "logcat clean: no password or token ($(wc -l <"$WORK/logcat.txt" | tr -d ' ') lines checked)"
fi
if grep -F -e "$PASSWORD" -e "$TOKEN" "$WORK/mock.log" >/dev/null; then
  log "FAIL: secret in mock log"
  FAIL=1
fi

if [ "$FAIL" = 0 ]; then
  log "E2E OK"
  RC=0
else
  log "E2E FAILED"
  cp "$WORK/logcat.txt" "${E2E_LOG_DIR:-${TMPDIR:-/tmp}}/srivani-e2e-logcat.txt" 2>/dev/null \
    && log "logcat saved to ${E2E_LOG_DIR:-${TMPDIR:-/tmp}}/srivani-e2e-logcat.txt (may hold test-only credentials on failure runs)"
  tail -40 "$WORK/instrument.txt"
  RC=1
fi
exit "$RC"
