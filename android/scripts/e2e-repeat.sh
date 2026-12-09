#!/usr/bin/env bash
# Runs e2e.sh N times, each from a cold-booted emulator, and prints a summary.
#
#   bash android/scripts/e2e-repeat.sh [N=5]
#
# Before every iteration any running emulator is killed (`adb emu kill`) and the script waits for
# the device to disappear, so e2e.sh boots its own AVD cold (and stops it again). Per iteration it
# records exit code, wall time and whether logcat held FORTIFY / Fatal signal / tombstone /
# "Process com.srivani.booking has died" (e2e.sh fails on those too). Exits non-zero if any
# iteration failed. Does not touch port 5005 or Docker.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
N="${1:-5}"
case "$N" in ''|*[!0-9]*) echo "usage: e2e-repeat.sh [N]" >&2; exit 2;; esac
export ANDROID_HOME="${ANDROID_HOME:-/opt/homebrew/share/android-commandlinetools}"
ADB="${ADB:-adb}"
OUT="$(mktemp -d "${TMPDIR:-/tmp}/srivani-e2e-repeat.XXXXXX")"
CHILD=""
log() { printf '[e2e-repeat] %s\n' "$*"; }
kill_emulator() {
  "$ADB" get-state >/dev/null 2>&1 || return 0
  "$ADB" emu kill >/dev/null 2>&1
  for _ in $(seq 1 60); do
    "$ADB" get-state >/dev/null 2>&1 || return 0
    sleep 1
  done
  return 1
}
on_exit() {
  set +e
  [ -n "$CHILD" ] && kill "$CHILD" 2>/dev/null && wait "$CHILD" 2>/dev/null
  kill_emulator
}
trap on_exit EXIT
trap 'exit 130' INT TERM
RESULTS=()
FAILED=0
for i in $(seq 1 "$N"); do
  if ! kill_emulator; then
    log "iteration $i: could not stop the running emulator"
    RESULTS+=("$i|ERROR|0|n/a")
    FAILED=$((FAILED + 1))
    continue
  fi
  D="$OUT/run$i"
  mkdir -p "$D"
  log "iteration $i/$N (cold boot), log dir $D"
  START=$(date +%s)
  E2E_LOG_DIR="$D" bash "$HERE/e2e.sh" >"$D/e2e.out" 2>&1 &
  CHILD=$!
  wait "$CHILD"
  RC=$?
  CHILD=""
  SECS=$(( $(date +%s) - START ))
  ABORTS=$(grep -Ec "FORTIFY|Fatal signal|tombstone|Process com\.srivani\.booking has died" "$D/logcat.txt" 2>/dev/null || true)
  [ -f "$D/logcat.txt" ] || ABORTS="no-logcat"
  STATUS=PASS
  if [ "$RC" != 0 ] || [ "$ABORTS" != 0 ]; then STATUS=FAIL; FAILED=$((FAILED + 1)); tail -15 "$D/e2e.out"; fi
  RESULTS+=("$i|$STATUS|$SECS|$ABORTS|$RC")
  log "iteration $i: $STATUS rc=$RC ${SECS}s abort-lines=$ABORTS"
done
echo
echo "iter  status  secs  abort-lines  exit"
for r in "${RESULTS[@]}"; do IFS='|' read -r a b c d e <<<"$r"; printf '%-5s %-7s %-5s %-12s %s\n' "$a" "$b" "$c" "$d" "${e:-}"; done
PASSED=$((N - FAILED))
echo "$PASSED/$N passed (logs: $OUT)"
[ "$FAILED" = 0 ]
