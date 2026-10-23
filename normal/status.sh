#!/usr/bin/env bash
# Check the packages installed by setup.sh without installing or updating anything.
# Chromium is briefly launched headlessly on a blank page to check its runtime.
# Usage: ./status.sh (exit 0: packages ready; exit 1: a required check failed).

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)" || exit 1
cd "$SCRIPT_DIR" || exit 1

VENV_DIR=".venv-capture"
VENV_PY="$VENV_DIR/bin/python"
REQUIREMENTS="requirements-capture.txt"
CHECK_SCRIPT="setup_status.py"
FAILED=0

pass() { printf '[PASS] %s\n' "$*"; }
fail() { printf '[FAIL] %s\n' "$*"; FAILED=1; }
warn() { printf '[WARN] %s\n' "$*"; }
skip() { printf '[SKIP] %s\n' "$*"; }

printf 'Checking setup in %s\n\n' "$SCRIPT_DIR"

if command -v apt-get >/dev/null 2>&1; then
  if command -v dpkg-query >/dev/null 2>&1; then
    for package in python3 python3-pip python3-venv; do
      package_status="$(dpkg-query -W -f='${Status}' "$package" 2>/dev/null)"
      if [[ "$package_status" == "install ok installed" ]]; then
        pass "Ubuntu package: $package"
      else
        fail "Ubuntu package missing or not fully installed: $package"
      fi
    done
  else
    fail "dpkg-query is unavailable; Ubuntu packages could not be checked."
  fi
else
  skip "Ubuntu apt packages (apt-get is unavailable on this system)."
fi

SYSTEM_PYTHON=""
for candidate in python3.13 python3.12 python3.11 python3.10 python3 python; do
  if command -v "$candidate" >/dev/null 2>&1 &&
     "$candidate" -c 'import sys; sys.exit(0 if sys.version_info[:2] >= (3, 10) else 1)' 2>/dev/null; then
    SYSTEM_PYTHON="$candidate"
    break
  fi
done

if [[ -n "$SYSTEM_PYTHON" ]]; then
  pass "Python 3.10+ is available: $SYSTEM_PYTHON"
else
  fail "Python 3.10+ was not found on PATH."
fi

if [[ ! -x "$VENV_PY" ]]; then
  fail "Virtual environment interpreter missing: $VENV_PY"
  skip "Venv pip, requirements, and Chromium checks require that interpreter."
elif [[ ! -f "$CHECK_SCRIPT" ]]; then
  fail "Shared status checker missing: $CHECK_SCRIPT"
else
  if PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_DISABLE_PIP_VERSION_CHECK=1 \
     "$VENV_PY" -B -u "$CHECK_SCRIPT" "$REQUIREMENTS" "$VENV_DIR"
  then
    :
  else
    FAILED=1
  fi
fi

if [[ -f srivani-config.json ]]; then
  pass "Config file exists: srivani-config.json (contents not checked)."
else
  warn "Config file missing: srivani-config.json. Run setup.sh and fill in the config before booking."
fi

printf '\n'
if [[ "$FAILED" -eq 0 ]]; then
  printf 'All setup package checks passed. Warnings above may still need attention.\n'
else
  printf 'Setup checks failed. Review the failures above; install missing dependencies with bash setup.sh, then retry bash status.sh.\n'
fi
exit "$FAILED"
