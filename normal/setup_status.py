"""Shared read-only package and Chromium checks for status.sh and status.ps1."""

import sys

sys.dont_write_bytecode = True

import importlib.metadata
import os
from pathlib import Path
import subprocess
import textwrap

failed = False


def report(status, message):
    global failed
    print(f"[{status}] {message}")
    if status == "FAIL":
        failed = True


def detail(message):
    if message.strip():
        print(textwrap.indent(message.strip(), "       "))


if len(sys.argv) != 3:
    report("FAIL", "Usage: setup_status.py <requirements file> <virtual environment>")
    sys.exit(1)

pip_environment = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", PIP_DISABLE_PIP_VERSION_CHECK="1")
expected_venv = Path(sys.argv[2]).resolve()
if (sys.prefix == sys.base_prefix or Path(sys.prefix).resolve() != expected_venv
        or sys.version_info[:2] < (3, 10)):
    report("FAIL", ".venv-capture must be a valid virtual environment using Python 3.10+.")
    report("SKIP", "Package and browser checks require a valid virtual environment.")
    sys.exit(1)

report("PASS", f"Virtual environment: .venv-capture (Python {sys.version.split()[0]})")

for arguments, label in ((["--version"], "Venv pip"), (["check"], "Python dependency consistency")):
    try:
        result = subprocess.run(
            [sys.executable, "-m", "pip", *arguments],
            capture_output=True, text=True, timeout=30, env=pip_environment,
        )
        if result.returncode == 0:
            report("PASS", f"{label}: {result.stdout.strip()}")
        else:
            report("FAIL", label)
            detail(result.stdout + result.stderr)
    except (OSError, subprocess.TimeoutExpired) as exc:
        report("FAIL", f"{label}: {exc}")

requirements = Path(sys.argv[1])
try:
    from pip._vendor.packaging.requirements import Requirement

    for raw_line in requirements.read_text().splitlines():
        line = raw_line.split(" #", 1)[0].strip()
        if not line or line.startswith("#"):
            continue
        requirement = Requirement(line)
        if requirement.marker and not requirement.marker.evaluate():
            report("SKIP", f"Requirement does not apply to this platform: {requirement}")
            continue
        try:
            version = importlib.metadata.version(requirement.name)
        except importlib.metadata.PackageNotFoundError:
            report("FAIL", f"Required Python package is missing: {requirement}")
            continue
        if requirement.specifier.contains(version, prereleases=True):
            report("PASS", f"Requirement {requirement}: installed {version}")
        else:
            report("FAIL", f"Requirement {requirement}: installed {version} is incompatible")
except Exception as exc:
    report("FAIL", f"Could not verify {requirements}: {exc}")

try:
    from playwright.sync_api import sync_playwright

    with sync_playwright() as playwright:
        executable = Path(playwright.chromium.executable_path)
        if not executable.is_file() or not os.access(executable, os.X_OK):
            report("FAIL", f"Playwright Chromium executable missing or not executable: {executable}")
            report("SKIP", "Chromium runtime check requires the installed browser.")
        else:
            report("PASS", f"Playwright Chromium executable: {executable}")
            browser = None
            try:
                # Use the full Chromium binary that visible capture uses, rather
                # than the separate headless-shell download. Visit no website.
                browser = playwright.chromium.launch(
                    executable_path=str(executable), headless=True, timeout=15000,
                )
                page = browser.new_page()
                if page.evaluate("1 + 1") != 2:
                    raise RuntimeError("Chromium did not respond to the blank-page check.")
                report("PASS", "Chromium runtime and system dependencies (headless blank-page check)")
            finally:
                if browser is not None:
                    browser.close()
except Exception as exc:
    report("FAIL", "Playwright/Chromium runtime check")
    detail("\n".join(line for line in str(exc).splitlines() if "<launching>" not in line))

if sys.platform.startswith("linux") and not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
    report("WARN", "No graphical display configured; visible capture and checkout need a display session.")

sys.exit(1 if failed else 0)
